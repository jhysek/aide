import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { AGENT_TOOL_NAMES, type AgentBridgeResponse, type AgentToolName } from '@shared/agentTools'
import { operationContext } from '../services/operationContext'
import { AgentToolError, type AgentBridgeLease, type AgentToolHandler, type BridgeSession } from './types'

export const BRIDGE_BODY_LIMIT = 256 * 1024
export const BRIDGE_TIMEOUT_MS = 60_000
const codes = new Set(['unauthorized', 'revoked', 'invalid_request', 'not_found', 'forbidden', 'busy', 'limit', 'conflict', 'internal'])

export function bridgeFailure(error: unknown): AgentBridgeResponse {
  const value = error as { code?: string; message?: string }
  return { ok: false, error: {
    code: codes.has(value?.code ?? '') ? value.code as AgentToolError['code'] : 'internal',
    message: codes.has(value?.code ?? '') ? value.message ?? 'Tool failed' : 'Tool failed. Its outcome may be uncertain; inspect state before taking further action.'
  } }
}

interface LeaseState { session: BridgeSession; tools: readonly AgentToolName[] }

/** Main-process bridge. The caller supplies authorization and dispatch, never chat service. */
export class AgentToolsBridge {
  private server?: Server
  private starting?: Promise<void>
  private port = 0
  private sessions = new Map<string, LeaseState>()
  private pending = new Set<Promise<void>>()

  constructor(private readonly dispatch: AgentToolHandler) {}

  private start(): Promise<void> {
    return this.starting ??= (async () => {
      const server = createServer((req, res) => {
        const work = this.handle(req, res).catch(() => { res.destroy() })
        this.pending.add(work)
        void work.finally(() => this.pending.delete(work))
      })
      this.server = server
      server.requestTimeout = BRIDGE_TIMEOUT_MS
      server.headersTimeout = 10_000
      server.maxHeadersCount = 32
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      this.port = (server.address() as { port: number }).port
      server.unref()
    })().catch((error) => { this.starting = undefined; throw error })
  }

  async lease(session: BridgeSession, tools: readonly AgentToolName[] = AGENT_TOOL_NAMES): Promise<AgentBridgeLease> {
    session.authorize()
    if (session.mode !== 'agent') throw new AgentToolError('forbidden', 'Agent mode is required')
    await this.start()
    session.authorize()
    const token = randomBytes(32).toString('hex')
    this.sessions.set(token, { session, tools: [...tools] })
    return { url: `http://127.0.0.1:${this.port}`, token, revoke: () => { this.sessions.delete(token) } }
  }

  /** Revoke first, then await this before releasing the project's write reservation. */
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending])
  }

  async close(): Promise<void> {
    this.sessions.clear()
    this.server?.closeIdleConnections()
    await this.drain()
    if (this.server?.listening) {
      this.server.closeAllConnections()
      await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    }
    this.server = undefined
    this.starting = undefined
  }

  private send(res: ServerResponse, status: number, body: AgentBridgeResponse): void {
    if (res.destroyed || res.writableEnded) return
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const fail = (status: number, code: AgentToolError['code'], message: string) => {
      req.resume()
      this.send(res, status, { ok: false, error: { code, message } })
    }
    const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    const state = token ? this.sessions.get(token) : undefined
    const headerNames = req.rawHeaders.filter((_, i) => i % 2 === 0).map((s) => s.toLowerCase())
    if (req.headers.host !== `127.0.0.1:${this.port}` || req.headers.origin !== undefined ||
        ['host', 'authorization', 'content-type'].some((h) => headerNames.filter((name) => name === h).length > 1) || !state) {
      fail(401, 'unauthorized', 'Bridge credential unavailable or revoked'); return
    }
    const name = req.url?.match(/^\/v1\/tools\/([a-z_]+)$/)?.[1] as AgentToolName | undefined
    if (req.method !== 'POST' || !name || !AGENT_TOOL_NAMES.includes(name)) {
      fail(404, 'not_found', 'Only POST /v1/tools/{name} is supported'); return
    }
    if (!state.tools.includes(name)) { fail(403, 'forbidden', 'Tool is not allowed in this turn'); return }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' || req.headers['content-encoding'] !== undefined) {
      fail(400, 'invalid_request', 'Expected uncompressed application/json'); return
    }
    if (Number(req.headers['content-length']) > BRIDGE_BODY_LIMIT) { fail(413, 'invalid_request', 'Request exceeds 256 KiB'); return }
    let expired = false
    let disconnected = false
    res.on('close', () => { if (!res.writableEnded) disconnected = true })
    const authorize = () => {
      if (expired || disconnected || this.sessions.get(token!) !== state) throw new AgentToolError('revoked', 'Request or lease is no longer active')
      state.session.authorize()
    }
    const timer = setTimeout(() => {
      expired = true
      res.once('finish', () => req.destroy())
      fail(200, 'revoked', 'Tool request timed out. Inspect state; do not automatically retry mutations.')
    }, BRIDGE_TIMEOUT_MS)
    timer.unref()
    try {
      authorize()
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += Buffer.byteLength(chunk)
        if (size > BRIDGE_BODY_LIMIT) { fail(413, 'invalid_request', 'Request exceeds 256 KiB'); return }
        chunks.push(Buffer.from(chunk))
      }
      let args: unknown
      try { args = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { fail(400, 'invalid_request', 'Malformed JSON'); return }
      authorize()
      const session: BridgeSession = { ...state.session, authorize }
      // Include reads as well, so scope checks after an async lock use the same lease.
      const result = await operationContext.run({ authorize: session.authorize }, () => this.dispatch(session, name, args))
      // Do not re-authorize here: a completed side effect must retain its result after revoke.
      this.send(res, 200, { ok: true, result })
    } catch (error) {
      this.send(res, 200, bridgeFailure(error))
    } finally { clearTimeout(timer) }
  }
}
