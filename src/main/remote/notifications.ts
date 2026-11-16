import { eq, lt } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { ServiceError } from '../services/errors'
import { allowsProject, requireProject, type Device } from './devices'

export const NOTIFICATION_TTL = 7 * 86400_000
export function getNotification(device: Device, hint: string) {
  const row = getDb().select().from(schema.remoteNotifications).where(eq(schema.remoteNotifications.hint, hint)).get()
  if (!row || row.deviceId !== device.id || row.createdAt < Date.now() - NOTIFICATION_TTL || !allowsProject(device, row.projectId)) throw new ServiceError('not_found', 'Notification not found.')
  try { requireProject(device, row.projectId) } catch { throw new ServiceError('not_found', 'Notification not found.') }
  return { kind: row.kind, projectId: row.projectId, taskId: row.taskId, createdAt: row.createdAt }
}
export function purgeNotifications(): void {
  getDb().delete(schema.remoteNotifications).where(lt(schema.remoteNotifications.createdAt, Date.now() - NOTIFICATION_TTL)).run()
}
