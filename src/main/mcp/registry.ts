import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import type { McpServerConfig, McpServerView } from '@shared/mcp'
import { getDb, schema } from '../db'

export interface SecureStorage {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}
export interface McpSecret {
  token?: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  clientId?: string
  clientSecret?: string
  redirectUri?: string
  tokenEndpoint?: string
  needsLogin?: boolean
}
let secureStorage: SecureStorage | undefined
export function configureMcpStorage(storage: SecureStorage): void { secureStorage = storage }
export function requireSecureStorage(): SecureStorage {
  if (!secureStorage?.isEncryptionAvailable() || secureStorage.getSelectedStorageBackend?.() === 'basic_text') {
    throw Error('System secure storage is unavailable. Unlock your keychain and retry.')
  }
  return secureStorage
}
const httpUrl = z.string().trim().max(4096).refine((value) => {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.hash
  } catch { return false }
}, 'Use an http(s) URL without embedded credentials or a fragment.')
export const serverSchema = z.object({
  id: z.uuid(),
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/),
  transport: z.enum(['http', 'sse', 'stdio']),
  url: httpUrl.optional(),
  command: z.string().trim().min(1).max(4096).optional(),
  args: z.array(z.string().max(8192)).max(100).optional(),
  env: z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/), z.string().max(8192)).optional(),
  auth: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }), z.object({ kind: z.literal('bearer') }),
    z.object({ kind: z.literal('header'), headerName: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/).refine((name) => !['host', 'content-length', 'content-type', 'connection', 'transfer-encoding', 'mcp-session-id', 'mcp-protocol-version'].includes(name.toLowerCase()), 'Choose an authentication header.') }),
    z.object({ kind: z.literal('oauth'), clientId: z.string().trim().min(1).optional(), scopes: z.string().trim().optional() })
  ]),
  enabledByDefault: z.boolean(),
  allowReadOnlyRoles: z.boolean().default(false),
  allowAgent: z.boolean().default(false)
}).superRefine((s, ctx) => {
  if (s.transport === 'stdio') {
    if (!s.command) ctx.addIssue({ code: 'custom', message: 'A stdio server needs a command.' })
    if (s.auth.kind !== 'none') ctx.addIssue({ code: 'custom', message: 'Header and OAuth authentication require HTTP or SSE.' })
  } else if (!s.url) ctx.addIssue({ code: 'custom', message: 'A remote server needs a URL.' })
})
export function validateServer(input: unknown): McpServerConfig {
  const result = serverSchema.safeParse(input)
  if (!result.success) throw Error('Invalid MCP server. Use a unique name (1–40 letters, digits, _ or -), a valid URL or command, and valid authentication settings.')
  const s = result.data
  // Discard fields from a previous transport so unused config cannot retain credentials.
  return s.transport === 'stdio'
    ? { ...s, url: undefined }
    : { ...s, command: undefined, args: undefined, env: undefined }
}
function setting(key: string): unknown {
  return getDb().select().from(schema.appSettings).where(eq(schema.appSettings.key, key)).get()?.value
}
function writeSetting(key: string, value: unknown): void {
  getDb().insert(schema.appSettings).values({ key, value }).onConflictDoUpdate({ target: schema.appSettings.key, set: { value } }).run()
}
export function listServers(): McpServerConfig[] {
  return z.array(serverSchema).parse(setting('mcpServers') ?? [])
}
export function getServer(id: string): McpServerConfig {
  const server = listServers().find((s) => s.id === id)
  if (!server) throw Error('MCP server not found.')
  return server
}
function secretMap(): Record<string, string> {
  return z.record(z.string(), z.string()).parse(setting('mcpSecrets') ?? {})
}
export function getSecret(id: string): McpSecret | null {
  const value = secretMap()[id]
  if (!value) return null
  try { return JSON.parse(requireSecureStorage().decryptString(Buffer.from(value, 'base64'))) as McpSecret }
  catch { return null }
}
export function setSecret(id: string, secret: McpSecret | null): void {
  const values = secretMap()
  if (secret) {
    const storage = requireSecureStorage()
    try { values[id] = storage.encryptString(JSON.stringify(secret)).toString('base64') }
    catch { throw Error('Could not encrypt MCP credentials. Unlock system secure storage and retry.') }
  } else delete values[id]
  writeSetting('mcpSecrets', values)
}
export function serverView(s: McpServerConfig): McpServerView {
  const secret = getSecret(s.id)
  const authStatus = s.auth.kind === 'none' ? 'n/a' : s.auth.kind === 'oauth'
    ? !secret?.accessToken || secret.needsLogin ? 'needs_login' : secret.expiresAt && secret.expiresAt <= Date.now() ? 'expired' : 'ok'
    : secret?.token ? 'ok' : 'needs_login'
  return { ...s, hasSecret: !!(secret?.token || secret?.accessToken), authStatus, tokenExpiresAt: s.auth.kind === 'oauth' ? secret?.expiresAt : undefined }
}
export const listServerViews = (): McpServerView[] => listServers().map(serverView)
export function saveServer(input: unknown, secret?: string): McpServerView {
  const raw = input as McpServerConfig
  const server = validateServer({ ...raw, id: raw?.id || randomUUID() })
  const servers = listServers()
  if (servers.some((s) => s.id !== server.id && s.name.toLowerCase() === server.name.toLowerCase())) throw Error('An MCP server with this name already exists.')
  if (secret !== undefined && (typeof secret !== 'string' || /[\r\n\0]/.test(secret) || secret.length > 32768)) throw Error('Invalid authentication token.')
  const previous = servers.find((s) => s.id === server.id)
  const authChanged = previous && (previous.url !== server.url || previous.transport !== server.transport || JSON.stringify(previous.auth) !== JSON.stringify(server.auth))
  getDb().transaction(() => {
    if (authChanged || server.auth.kind === 'none') setSecret(server.id, null)
    if (secret && ['bearer', 'header'].includes(server.auth.kind)) setSecret(server.id, { token: secret })
    writeSetting('mcpServers', [...servers.filter((s) => s.id !== server.id), server])
  })
  return serverView(server)
}
export function deleteServer(id: string): void {
  getDb().transaction(() => {
    writeSetting('mcpServers', listServers().filter((s) => s.id !== id))
    setSecret(id, null)
    for (const project of getDb().select().from(schema.projects).all()) {
      if (!Object.hasOwn(project.settings.mcpOverrides ?? {}, id)) continue
      const mcpOverrides = { ...project.settings.mcpOverrides }
      delete mcpOverrides[id]
      getDb().update(schema.projects).set({ settings: { ...project.settings, mcpOverrides } }).where(eq(schema.projects.id, project.id)).run()
    }
  })
}
