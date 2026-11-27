export type McpTransport = 'http' | 'sse' | 'stdio'
export type McpAuth =
  | { kind: 'none' }
  | { kind: 'bearer' }
  | { kind: 'header'; headerName: string }
  | { kind: 'oauth'; clientId?: string; scopes?: string }

export interface McpServerConfig {
  id: string
  name: string
  transport: McpTransport
  url?: string
  command?: string
  args?: string[]
  /** Non-secret environment variables only. */
  env?: Record<string, string>
  auth: McpAuth
  enabledByDefault: boolean
  allowReadOnlyRoles: boolean
  /** Allow Agent-mode chat and guarded tasks to use this server's tools without aIDE approval. */
  allowAgent: boolean
}
export interface McpServerView extends McpServerConfig {
  hasSecret: boolean
  authStatus: 'ok' | 'needs_login' | 'expired' | 'n/a'
  tokenExpiresAt?: number
}
export interface McpTestResult {
  ok: boolean
  toolCount?: number
  toolNames?: string[]
  error?: string
}
export interface McpApi {
  list(): Promise<McpServerView[]>
  save(config: McpServerConfig, secret?: string): Promise<McpServerView>
  delete(id: string): Promise<void>
  login(id: string): Promise<void>
  cancelLogin(id: string): Promise<void>
  logout(id: string): Promise<void>
  test(id: string): Promise<McpTestResult>
}
