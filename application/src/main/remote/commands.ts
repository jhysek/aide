import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { ServiceError } from '../services/errors'
import { remoteError } from './errors'
import type { RemoteResponse, CommandState } from './protocol'

import { operationContext } from '../services/operationContext'

const table = schema.remoteCommands
const key = (deviceId: string, commandId: string) => and(eq(table.deviceId, deviceId), eq(table.commandId, commandId))

/** Canonical key order; image bytes contribute a digest, never an image in the ledger. */
function canonical(value: unknown): string {
  if (value instanceof Uint8Array) return JSON.stringify({ sha256: createHash('sha256').update(value).digest('hex'), bytes: value.byteLength })
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value !== null && typeof value === 'object') return '{' + Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'
  return JSON.stringify(value)
}
export function paramsHash(op: string, params: unknown): string {
  return createHash('sha256').update(canonical({ op, params })).digest('hex')
}
export function lookupCommand(deviceId: string, commandId: string) {
  return getDb().select().from(table).where(key(deviceId, commandId)).get()
}
export function commandStatus(deviceId: string, commandId: string): CommandState {
  const row = lookupCommand(deviceId, commandId)
  if (!row) throw new ServiceError('not_found', 'Command not found.')
  return { commandId, op: row.op, status: row.status, result: row.result, error: row.error, createdAt: row.createdAt, completedAt: row.completedAt }
}

export async function executeCommand(deviceId: string, commandId: string, op: string, params: Record<string, unknown>, run: () => unknown): Promise<RemoteResponse> {
  const db = getDb()
  const hash = paramsHash(op, params)
  // Claim in one SQL statement; only the insert winner may execute the effect.
  const claimed = db.insert(table).values({ commandId, deviceId, op, paramsHash: hash, projectId: typeof params.projectId === 'string' ? params.projectId : null, taskId: typeof params.taskId === 'string' ? params.taskId : null, status: 'pending', createdAt: Date.now() })
    .onConflictDoNothing({ target: [table.deviceId, table.commandId] }).returning({ commandId: table.commandId }).get()
  if (!claimed) {
    const existing = lookupCommand(deviceId, commandId)!
    if (existing.paramsHash !== hash || existing.op !== op) throw new ServiceError('conflict', 'Command id was already used with different parameters.')
    if (existing.status === 'succeeded') return { ok: true, result: existing.result }
    if (existing.status === 'failed') return { ok: false, error: existing.error! }
    return {
      ok: false,
      error: { code: existing.status, message: existing.status === 'pending'
        ? 'Command is still pending. Query commands.status before taking further action.'
        : 'Command was interrupted. Query commands.status to reconcile its outcome.' },
      state: commandStatus(deviceId, commandId)
    }
  }
  return operationContext.run({ ...operationContext.getStore(), checkpoint: (result) => {
    db.update(table).set({ result }).where(key(deviceId, commandId)).run()
  } }, async () => {
    let response: RemoteResponse
    try {
      const result = await run() ?? null
      response = { ok: true, result }
    } catch (error) {
      response = { ok: false, error: remoteError(error) }
    }
    // A failed final write leaves a pending receipt, never permission to execute again.
    db.update(table).set(response.ok
      ? { status: 'succeeded', result: response.result, completedAt: Date.now() }
      : { status: 'failed', error: response.error, completedAt: Date.now() }).where(key(deviceId, commandId)).run()
    return response
  })
}
