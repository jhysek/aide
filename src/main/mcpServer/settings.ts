import { eq } from 'drizzle-orm'
import { DEFAULT_MCP_ACCESS_SETTINGS, type McpAccessSettings } from '@shared/mcpAccess'
import { getDb, schema } from '../db'

const KEY = 'mcpAccess'
const ID = /^[A-Za-z0-9_-]{1,128}$/

export function validateMcpSettings(value: unknown): McpAccessSettings {
  const s = value as Partial<McpAccessSettings> | null
  if (!s || typeof s !== 'object' || typeof s.enabled !== 'boolean') throw Error('invalid_settings')
  const port = s.port ?? DEFAULT_MCP_ACCESS_SETTINGS.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) throw Error('invalid_port')
  const ids = s.projectIds ?? []
  if (!Array.isArray(ids) || ids.length > 1000 || ids.some((id) => typeof id !== 'string' || !ID.test(id))) throw Error('invalid_settings')
  return { enabled: s.enabled, port, projectIds: [...new Set(ids)] }
}
export function getMcpSettings(): McpAccessSettings {
  const row = getDb().select().from(schema.appSettings).where(eq(schema.appSettings.key, KEY)).get()
  if (!row) return { ...DEFAULT_MCP_ACCESS_SETTINGS, projectIds: [] }
  try { return validateMcpSettings(row.value) } catch { return { ...DEFAULT_MCP_ACCESS_SETTINGS, projectIds: [] } }
}
export function saveMcpSettings(input: unknown): McpAccessSettings {
  const value = validateMcpSettings(input)
  getDb().insert(schema.appSettings).values({ key: KEY, value }).onConflictDoUpdate({ target: schema.appSettings.key, set: { value } }).run()
  return value
}
