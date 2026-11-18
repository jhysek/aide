import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import type { OpenRouterConnection } from '@shared/openrouter'
import { getDb, schema } from '../db'
import { requireSecureStorage } from '../mcp/registry'

export const OPENROUTER_API = 'https://openrouter.ai/api/v1'
const listeners = new Set<() => void>()
export const onOpenRouterChanged = (fn: () => void): (() => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
export function changed(): void { for (const fn of listeners) { try { fn() } catch { /* A closed window cannot affect billing. */ } } }
export function setting<T>(key: string, fallback: T): T {
  return (getDb().select().from(schema.appSettings).where(eq(schema.appSettings.key, key)).get()?.value as T | undefined) ?? fallback
}
export function writeSetting(key: string, value: unknown): void {
  getDb().$client.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
}
interface Credentials { active: string | null; encrypted: Record<string, string> }
const credentials = (): Credentials => setting('openrouter.credentials', { active: null, encrypted: {} })
export function credential(id = credentials().active): { id: string; key: string } | null {
  if (!id) return null
  const value = credentials().encrypted[id]
  if (!value) return null
  try { return { id, key: requireSecureStorage().decryptString(Buffer.from(value, 'base64')) } }
  catch { return null }
}
export function pruneCredentials(): void {
  const values = credentials()
  const pending = getDb().$client.prepare('SELECT DISTINCT credential_id FROM openrouter_requests WHERE actual_units IS NULL').all() as { credential_id: string }[]
  const needed = new Set([values.active, ...pending.map((r) => r.credential_id)])
  const encrypted = Object.fromEntries(Object.entries(values.encrypted).filter(([id]) => needed.has(id)))
  if (Object.keys(encrypted).length !== Object.keys(values.encrypted).length) writeSetting('openrouter.credentials', { ...values, encrypted })
}
export function connection(): OpenRouterConnection {
  let secureStorage = true
  try { requireSecureStorage() } catch { secureStorage = false }
  const hasKey = !!credentials().active
  const status = !hasKey ? 'missing' : !secureStorage || !credential() ? 'unavailable' : setting<OpenRouterConnection['status']>('openrouter.status', 'untested')
  return { hasKey, secureStorage, status, catalogStatus: setting('openrouter.catalogStatus', 'unavailable'),
    message: status === 'missing' ? 'Add an OpenRouter key to use API models.'
      : status === 'invalid' ? 'OpenRouter rejected this key. Replace it and test again.'
      : status === 'unavailable' ? 'OpenRouter or secure credential storage is unavailable. Retry when connected and your keychain is unlocked.' : undefined }
}
export function saveKey(input: unknown): OpenRouterConnection {
  const parsed = z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{16,512}$/).optional() }).strict().safeParse(input)
  if (!parsed.success) throw Error('Invalid OpenRouter key. Paste a key without spaces, control characters, or quotes.')
  if (parsed.data.key !== undefined) {
    const storage = requireSecureStorage()
    let encrypted: string
    try { encrypted = storage.encryptString(parsed.data.key).toString('base64') }
    catch { throw Error('Could not encrypt OpenRouter credentials. Unlock system secure storage and retry.') }
    const values = credentials()
    const id = randomUUID()
    // Keep encrypted old credentials only while needed to reconcile an outstanding charge.
    const pending = getDb().$client.prepare('SELECT DISTINCT credential_id FROM openrouter_requests WHERE actual_units IS NULL').all() as { credential_id: string }[]
    const retained = Object.fromEntries(pending.flatMap((r) => values.encrypted[r.credential_id] ? [[r.credential_id, values.encrypted[r.credential_id]]] : []))
    getDb().transaction(() => {
      writeSetting('openrouter.credentials', { active: id, encrypted: { ...retained, [id]: encrypted } })
      writeSetting('openrouter.status', 'untested')
    })
    changed()
  }
  return connection()
}
export function removeKey(): OpenRouterConnection {
  // Explicit removal also deletes retained keys. Unresolved charges stay reserved.
  writeSetting('openrouter.credentials', { active: null, encrypted: {} })
  writeSetting('openrouter.status', 'missing')
  changed()
  return connection()
}
export async function testConnection(): Promise<OpenRouterConnection> {
  const auth = credential()
  if (!auth) return connection()
  let status: OpenRouterConnection['status'] = 'unavailable'
  try {
    const response = await fetch(`${OPENROUTER_API}/key`, { headers: { Authorization: `Bearer ${auth.key}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) })
    status = response.ok ? 'ok' : [401, 403].includes(response.status) ? 'invalid' : 'unavailable'
    await response.body?.cancel()
  } catch { /* Never propagate network errors that might include request headers. */ }
  if (credentials().active === auth.id) { writeSetting('openrouter.status', status); changed() }
  return connection()
}
