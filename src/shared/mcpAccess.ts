/** Local MCP server (loopback Streamable HTTP) used by Marvin through marvin-link. */
export interface McpAccessSettings {
  enabled: boolean
  /** Integer 1024..65535, default 8766. */
  port: number
  /** Allowed projects; empty means none. Never "all". */
  projectIds: string[]
}
export type McpAccessErrorCode = 'secure_storage_unavailable' | 'no_token' | 'port_in_use' | 'start_failed'
export interface McpAccessStatus {
  state: 'disabled' | 'running' | 'error'
  port: number | null
  hasToken: boolean
  errorCode?: McpAccessErrorCode
}
/** One tool call; never contains parameters, prompts, comments or tokens. */
export interface McpAuditEntry {
  ts: number
  tool: string
  projectId?: string
  taskId?: string
  ok: boolean
  errorCode?: string
}
export const MCP_DEFAULT_PORT = 8766
export const DEFAULT_MCP_ACCESS_SETTINGS: McpAccessSettings = { enabled: false, port: MCP_DEFAULT_PORT, projectIds: [] }
export interface McpAccessApi {
  getSettings(): Promise<McpAccessSettings>
  setSettings(settings: McpAccessSettings): Promise<McpAccessSettings>
  getStatus(): Promise<McpAccessStatus>
  /** Returns the plaintext token exactly once; generates one when none exists. */
  rotateToken(): Promise<string>
  /** Most recent entries (up to 100), newest first. */
  getAudit(): Promise<McpAuditEntry[]>
  onStatus(cb: (status: McpAccessStatus) => void): () => void
}
