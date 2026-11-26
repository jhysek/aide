import { eq } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { ServiceError } from '../services/errors'
import * as repo from '../repo'
import { killRemoteTerminals } from './terminal'
import { unwatchDevice } from './watches'
import { clearPhonePresence } from './presence'

export type Device = typeof schema.remoteDevices.$inferSelect
export type Permission = 'read' | 'control'

/** Called only by a future authenticated pairing flow, never by a remote operation. */
export function registerDevice(input: { id: string; name: string; canRead: boolean; canControl: boolean; projectIds?: string[] | null }): Device {
  return getDb().insert(schema.remoteDevices).values({ ...input, projectIds: input.projectIds ?? null, revokedAt: null, createdAt: Date.now() }).returning().get()
}
export function revokeDevice(id: string): void {
  getDb().update(schema.remoteDevices).set({ revokedAt: Date.now() }).where(eq(schema.remoteDevices.id, id)).run()
  unwatchDevice(id)
  clearPhonePresence(id)
  killRemoteTerminals({ deviceId: id })
}
export function lookupDevice(id: string): Device | undefined {
  return getDb().select().from(schema.remoteDevices).where(eq(schema.remoteDevices.id, id)).get()
}
export function requireDevice(id: string, permission?: Permission): Device {
  const device = lookupDevice(id)
  if (!device || device.revokedAt !== null) throw new ServiceError('unauthorized', 'Unknown or revoked device.')
  if (permission && !(permission === 'read' ? device.canRead : device.canControl)) throw new ServiceError('forbidden', 'Device lacks the required permission.')
  return device
}
export function allowsProject(device: Device, projectId: string): boolean {
  return device.projectIds === null || device.projectIds.includes(projectId)
}
/** Stable authorization scope for cursors and in-flight response checks. */
export function deviceScope(device: Device): string {
  return JSON.stringify([device.id, device.canRead, device.canControl, device.projectIds === null ? null : [...new Set(device.projectIds)].sort()])
}
export function requireProject(device: Device, projectId: string): void {
  if (!allowsProject(device, projectId)) throw new ServiceError('forbidden', 'Project is outside the device scope.')
  repo.getProject(projectId)
}
