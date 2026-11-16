import { and, eq, isNull, isNotNull, lt, sql } from 'drizzle-orm'
import type { RemotePhone } from '@shared/remoteAccess'
import { getDb, schema } from '../../db'
import { revokeDevice, type Device } from '../devices'
import type { Peer } from './vendor/protocol'

const table = schema.remoteDevices
export const allDevices = (): Device[] => getDb().select().from(table).all()
export const activeDevices = (url: string): Device[] => allDevices().filter((d) => d.revokedAt === null && d.pairedAt !== null && d.publicKey && d.relayUrl === url)
export function cleanStalePins(): void {
  getDb().delete(table).where(and(isNotNull(table.publicKey), isNull(table.pairedAt), lt(table.createdAt, Date.now() - 600_000))).run()
}
export function persistPin(peer: Peer, url: string): void {
  // Only a fresh, verified pairing confirmation can restore trust in an old row.
  const pin = { publicKey: peer.publicKey, relayUrl: url, canRead: true, canControl: true, projectIds: null, createdAt: Date.now(), pairedAt: null, lastSeenAt: null, revokedAt: null, relayRevokePending: false }
  getDb().insert(table).values({ ...pin, id: peer.deviceId, name: `Phone ${peer.deviceId.slice(0, 6)}` })
    .onConflictDoUpdate({ target: table.id, set: pin }).run()
}
export function completePin(id: string): void {
  getDb().update(table).set({ pairedAt: Date.now(), lastSeenAt: Date.now() }).where(and(eq(table.id, id), isNull(table.revokedAt))).run()
}
export function localRevoke(id: string): void {
  revokeDevice(id)
  getDb().update(table).set({ relayRevokePending: true }).where(eq(table.id, id)).run()
}
export function revokeAcknowledged(id: string): void {
  getDb().update(table).set({ relayRevokePending: false }).where(eq(table.id, id)).run()
}
export function nextEventSeq(id: string): number {
  const row = getDb().update(table).set({ eventSeq: sql`${table.eventSeq} + 1` }).where(and(eq(table.id, id), isNull(table.revokedAt))).returning({ seq: table.eventSeq }).get()
  if (!row || !Number.isSafeInteger(row.seq)) throw Error('Device unavailable')
  return row.seq
}
export function touchDevice(id: string): void {
  getDb().update(table).set({ lastSeenAt: Date.now() }).where(and(eq(table.id, id), sql`(${table.lastSeenAt} IS NULL OR ${table.lastSeenAt} < ${Date.now() - 30_000})`)).run()
}
export function phoneView(d: Device, url: string, hasSession: (id: string) => boolean): RemotePhone {
  return { id: d.id, name: d.name, pairedAt: d.pairedAt, lastSeenAt: d.lastSeenAt, online: d.relayUrl === url && hasSession(d.id), otherRelay: d.relayUrl !== url }
}
export function renamePhone(id: string, name: string): void {
  if (typeof id !== 'string' || typeof name !== 'string' || !name.trim() || name.trim().length > 80) throw Error('Invalid device name')
  getDb().update(table).set({ name: name.trim() }).where(eq(table.id, id)).run()
}
