import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { AideEvent, RemoteRequest, RemoteResponse } from '@shared/remote'
import type { McpAuditEntry } from '@shared/mcpAccess'
import { ConfirmationStore } from './confirmations'
import { MAX_BODY_BYTES, RateLimiter } from './limits'
import { registerTools } from './tools'

export const LOOPBACK = '127.0.0.1'
export interface McpHttpDeps {
  /** 0 picks a free port (tests). */
  port: number
  version?: string
  deviceId: string
  /** sha256 of the bearer token, or null when no token exists (every request is then 401). */
  getTokenHash: () => Buffer | null
  dispatch: (request: RemoteRequest) => Promise<RemoteResponse>
  subscribe: (listener: (event: AideEvent) => void) => () => void
  audit: (entry: McpAuditEntry) => void
  confirmations?: ConfirmationStore
  rateLimiter?: RateLimiter
}
export interface McpHttpServer {
  readonly port: number
  readonly confirmations: ConfirmationStore
  /** Ends every open connection and pending long-poll and forgets confirmation tokens. */
  dropSessions(): void
  close(): Promise<void>
}

function reply(res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) { res.destroy(); return }
  const body = JSON.stringify({ error })
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', ...headers })
  res.end(body)
}
/** Hard cap on bytes drained after the limit; larger declared bodies end the connection at once. */
const MAX_DRAIN_BYTES = 8 * MAX_BODY_BYTES
function readBody(req: IncomingMessage): Promise<Buffer | 'too_large'> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_DRAIN_BYTES) { resolve('too_large'); return }
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      // Over the limit: stop buffering but drain, so the client can read the 413.
      if (size > MAX_BODY_BYTES) { chunks.length = 0; if (size > MAX_DRAIN_BYTES && !settled) { settled = true; resolve('too_large') } return }
      chunks.push(chunk)
    })
    req.on('end', () => { if (!settled) { settled = true; resolve(size > MAX_BODY_BYTES ? 'too_large' : Buffer.concat(chunks)) } })
    req.on('error', (error) => { if (!settled) { settled = true; reject(error) } })
  })
}
const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

/** Loopback-only Streamable HTTP MCP endpoint (POST /mcp), stateless: a new MCP server and
 * transport per request. Checks run in order: Host, Origin, bearer, rate limit, path, body size. */
export async function createMcpHttpServer(deps: McpHttpDeps): Promise<McpHttpServer> {
  const confirmations = deps.confirmations ?? new ConfirmationStore()
  const limiter = deps.rateLimiter ?? new RateLimiter(10, 20)
  const pending = new Set<AbortController>()
  let port = deps.port

  const authorized = (header: string | undefined): boolean => {
    const expected = deps.getTokenHash()
    const match = /^Bearer ([A-Za-z0-9._~+/=-]{1,512})$/.exec(header ?? '')
    if (!expected || !match) return false
    return timingSafeEqual(digest(match[1]), expected)
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS rebinding: only literal loopback names with our port are accepted.
    const host = req.headers.host
    if (host !== `${LOOPBACK}:${port}` && host !== `localhost:${port}`) return reply(res, 403, 'forbidden')
    // Browsers always send Origin on cross-site requests; MCP clients here never do.
    if (req.headers.origin !== undefined) return reply(res, 403, 'forbidden')
    let ok = false
    try { ok = authorized(req.headers.authorization) } catch { ok = false }
    if (!ok) return reply(res, 401, 'unauthorized', { 'www-authenticate': 'Bearer' })
    if (!limiter.take()) return reply(res, 429, 'rate_limited', { 'retry-after': '1' })
    const path = (req.url ?? '').split('?')[0]
    if (path !== '/mcp') return reply(res, 404, 'not_found')
    if (req.method !== 'POST') return reply(res, 405, 'method_not_allowed', { allow: 'POST' })
    const raw = await readBody(req)
    if (raw === 'too_large') { reply(res, 413, 'payload_too_large', { connection: 'close' }); if (!req.complete) req.destroy(); return }
    let body: unknown
    try { body = JSON.parse(raw.toString('utf8')) } catch { return reply(res, 400, 'invalid_json') }

    const controller = new AbortController()
    pending.add(controller)
    const server = new McpServer({ name: 'aide', version: deps.version ?? '1.0.0' })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    const cleanup = () => {
      pending.delete(controller)
      controller.abort()
      void transport.close().catch(() => {})
      void server.close().catch(() => {})
    }
    res.on('close', cleanup)
    registerTools(server, { deviceId: deps.deviceId, dispatch: deps.dispatch, confirmations, subscribe: deps.subscribe, signal: controller.signal, audit: deps.audit })
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  }

  const http: Server = createServer((req, res) => {
    handle(req, res).catch(() => { try { reply(res, 500, 'internal') } catch { res.destroy() } })
  })
  http.headersTimeout = 10_000
  http.requestTimeout = 60_000
  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => reject(Error(error.code === 'EADDRINUSE' ? 'port_in_use' : 'start_failed'))
    http.once('error', onError)
    http.listen(deps.port, LOOPBACK, () => { http.off('error', onError); resolve() })
  })
  http.on('error', () => { /* Socket errors after start must not crash the main process. */ })
  const address = http.address()
  port = typeof address === 'object' && address ? address.port : deps.port

  const dropSessions = () => {
    for (const controller of pending) controller.abort()
    pending.clear()
    confirmations.clear()
    http.closeAllConnections()
  }
  return {
    get port() { return port },
    confirmations,
    dropSessions,
    close: () => new Promise<void>((resolve) => {
      http.close(() => resolve())
      dropSessions()
    })
  }
}
