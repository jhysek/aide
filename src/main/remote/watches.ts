import { eq } from 'drizzle-orm'
import { getDb, schema } from '../db'

/** Which phones care about which task. Only watchers receive task notifications;
 * desktop actions never create a watch. Rows are removed with their task (foreign
 * key cascade) and on device revocation. */
const table = schema.remoteTaskWatches

/** Idempotent. Ignores a task removed or a device revoked while the operation ran,
 * so a later re-pairing cannot resurrect a stale watch. */
export function watchTask(taskId: string, deviceId: string): void {
  const device = getDb().select().from(schema.remoteDevices).where(eq(schema.remoteDevices.id, deviceId)).get()
  const task = getDb().select({ id: schema.tasks.id }).from(schema.tasks).where(eq(schema.tasks.id, taskId)).get()
  if (!task || !device || device.revokedAt !== null) return
  getDb().insert(table).values({ taskId, deviceId, createdAt: Date.now() }).onConflictDoNothing().run()
}

/** Watchers of the task and of its ancestors, so pipeline-created subtasks inherit. */
export function taskWatchers(taskId: string): string[] {
  const devices = new Set<string>()
  const seen = new Set<string>()
  let id: string | null = taskId
  while (id && !seen.has(id)) {
    seen.add(id)
    for (const row of getDb().select().from(table).where(eq(table.taskId, id)).all()) devices.add(row.deviceId)
    id = getDb().select({ parentId: schema.tasks.parentId }).from(schema.tasks).where(eq(schema.tasks.id, id)).get()?.parentId ?? null
  }
  return [...devices]
}

/* Chat attribution is exact: a remote chat.send records its device against the
 * assistant message id of the turn it started. That id is the agent bridge session's
 * messageId, so every task the turn creates (aide_agent.create_task, or response
 * tasks in consult mode) is attributed to that phone. Desktop and autonomous turns
 * (schedules, watches, follow-ups) have their own message ids and no origin. The map
 * is in memory because a turn never survives a process restart. */
const chatOrigins = new Map<string, string>()

export function setChatOrigin(messageId: string, deviceId: string): void {
  chatOrigins.set(messageId, deviceId)
}
export function clearChatOrigin(messageId: string): void {
  chatOrigins.delete(messageId)
}
export function watchChatTask(messageId: string, taskId: string): void {
  const deviceId = chatOrigins.get(messageId)
  if (deviceId) watchTask(taskId, deviceId)
}

export function unwatchTask(taskId: string): void {
  getDb().delete(table).where(eq(table.taskId, taskId)).run()
}

export function unwatchDevice(deviceId: string): void {
  getDb().delete(table).where(eq(table.deviceId, deviceId)).run()
  for (const [messageId, id] of chatOrigins) if (id === deviceId) chatOrigins.delete(messageId)
}
