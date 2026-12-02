import { getDb, schema } from '../db'
import { lookupDevice, revokeDevice } from '../remote/devices'

/** Pseudo-device the local MCP server dispatches as. It has no public key and is never
 * paired, so relay pairing, push and phone listings ignore it. */
export const LOCAL_MCP_DEVICE_ID = 'local-mcp'
export const LOCAL_MCP_DEVICE_NAME = 'Marvin (local MCP)'

/** Creates or reactivates local-mcp with read+control scoped to an explicit project list.
 * projectIds is always an array: null would mean every project. */
export function upsertLocalMcpDevice(projectIds: readonly string[]): void {
  const values = { name: LOCAL_MCP_DEVICE_NAME, canRead: true, canControl: true, projectIds: [...new Set(projectIds)], publicKey: null, relayUrl: null, pairedAt: null, revokedAt: null, relayRevokePending: false }
  getDb().insert(schema.remoteDevices).values({ ...values, id: LOCAL_MCP_DEVICE_ID, createdAt: Date.now() })
    .onConflictDoUpdate({ target: schema.remoteDevices.id, set: values }).run()
}
export function revokeLocalMcpDevice(): void {
  const device = lookupDevice(LOCAL_MCP_DEVICE_ID)
  if (device && device.revokedAt === null) revokeDevice(LOCAL_MCP_DEVICE_ID)
}
