import type { McpAccessErrorCode, McpAccessSettings, McpAccessStatus, McpAuditEntry } from '@shared/mcpAccess'
import type { AideEvent, RemoteRequest, RemoteResponse } from '@shared/remote'
import { dispatch as remoteDispatch } from '../remote/dispatcher'
import { subscribeRemote } from '../remote/sync'
import { LOCAL_MCP_DEVICE_ID, revokeLocalMcpDevice, upsertLocalMcpDevice } from './device'
import { createMcpHttpServer, type McpHttpDeps, type McpHttpServer } from './httpServer'
import { getMcpSettings, saveMcpSettings } from './settings'
import type { McpTokenStore } from './tokenStore'
import type { McpAudit } from './audit'

export interface McpAccessOptions {
  tokens: McpTokenStore
  audit: McpAudit
  onStatus?: (status: McpAccessStatus) => void
  version?: string
  dispatch?: (request: RemoteRequest) => Promise<RemoteResponse>
  /** Test hook, e.g. a custom rate limiter. */
  serverDeps?: Partial<McpHttpDeps>
}
const START_ERRORS: McpAccessErrorCode[] = ['secure_storage_unavailable', 'no_token', 'port_in_use', 'start_failed']

/** Owns the loopback MCP server lifecycle: it runs only while enabled with a token in secure
 * storage, and the local-mcp pseudo-device is active only while the server runs. */
export class McpAccess {
  private settings: McpAccessSettings = { enabled: false, port: 8766, projectIds: [] }
  private status: McpAccessStatus = { state: 'disabled', port: null, hasToken: false }
  private server?: McpHttpServer
  private queue: Promise<void> = Promise.resolve()
  private quitting = false
  constructor(private options: McpAccessOptions) {}

  getSettings = (): McpAccessSettings => ({ ...this.settings, projectIds: [...this.settings.projectIds] })
  getStatus = (): McpAccessStatus => ({ ...this.status })
  getAudit = (): McpAuditEntry[] => this.options.audit.recent(100)
  /** Port actually bound (differs from settings only when the settings port is 0 in tests). */
  get boundPort(): number | null { return this.server?.port ?? null }

  async init(): Promise<void> {
    this.settings = getMcpSettings()
    await this.restart()
  }
  async setSettings(input: unknown): Promise<McpAccessSettings> {
    const previous = this.settings
    this.settings = saveMcpSettings(input)
    if (previous.enabled !== this.settings.enabled || previous.port !== this.settings.port || !this.server) await this.restart()
    else upsertLocalMcpDevice(this.settings.projectIds)
    return this.getSettings()
  }
  /** Returns the new plaintext token once; existing connections, long-polls and push/deploy
   * confirmations end immediately. */
  async rotateToken(): Promise<string> {
    const token = this.options.tokens.rotate()
    this.server?.dropSessions()
    if (this.server) this.publish('running')
    else await this.restart()
    return token
  }
  shutdown(): Promise<void> {
    this.quitting = true
    return this.restart()
  }

  private publish(state: McpAccessStatus['state'], errorCode?: McpAccessErrorCode): void {
    this.status = { state, port: state === 'running' ? this.server?.port ?? null : null, hasToken: this.options.tokens.hasToken(), ...(errorCode ? { errorCode } : {}) }
    try { this.options.onStatus?.(this.getStatus()) } catch { /* Window may have closed. */ }
  }
  private restart(): Promise<void> {
    this.queue = this.queue.then(() => this.apply(), () => this.apply())
    return this.queue
  }
  private async apply(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server) await server.close().catch(() => {})
    if (!this.settings.enabled || this.quitting) {
      if (!this.quitting) revokeLocalMcpDevice()
      this.publish('disabled')
      return
    }
    try {
      const tokens = this.options.tokens
      if (!tokens.available()) throw Error('secure_storage_unavailable')
      if (tokens.getHash() === null) throw Error('no_token')
      upsertLocalMcpDevice(this.settings.projectIds)
      this.server = await createMcpHttpServer({
        port: this.settings.port,
        version: this.options.version,
        deviceId: LOCAL_MCP_DEVICE_ID,
        getTokenHash: () => { try { return tokens.getHash() } catch { return null } },
        dispatch: this.options.dispatch ?? remoteDispatch,
        subscribe: (listener: (event: AideEvent) => void) => {
          try { return subscribeRemote(LOCAL_MCP_DEVICE_ID, listener) } catch { return () => {} }
        },
        audit: (entry) => this.options.audit.record(entry),
        ...this.options.serverDeps
      })
      this.publish('running')
    } catch (error) {
      revokeLocalMcpDevice()
      const code = error instanceof Error && START_ERRORS.includes(error.message as McpAccessErrorCode) ? error.message as McpAccessErrorCode : 'start_failed'
      this.publish('error', code)
    }
  }
}
