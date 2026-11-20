import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import type { AgentEvent } from '@shared/types'
import { modelMetadata } from './catalog'
import { boundRequest, restoreToolNames } from './bounds'
import { generationOwnedElsewhere, OpenRouterRefusal, releaseRejected, rememberGeneration, requestFinished, reserve, settle } from './ledger'
import { credential, OPENROUTER_API, onOpenRouterChanged } from './settings'
import { SseDecoder, withData } from './sse'

/** Statuses OpenRouter returns before generating; never billed when no generation identity exists. */
const REJECTED_BEFORE_GENERATION = new Set([400, 401, 402, 403, 404, 413, 422, 429])

/** Extract only diagnostic fields, never arbitrary provider metadata or echoed request content. */
function errorReason(value: any, request: any, redact: (text: string) => string): string {
  if (!value?.error || typeof value.error !== 'object') return ''
  let message = typeof value.error.message === 'string' ? value.error.message : ''
  const secrets: string[] = []
  const collect = (v: any, sensitive = false) => {
    if (typeof v === 'string' && v.length && (sensitive || v.length >= 4)) secrets.push(v)
    else if (Array.isArray(v)) v.forEach((item) => collect(item, sensitive))
    else if (v && typeof v === 'object') for (const [key, item] of Object.entries(v)) collect(item, ['text', 'content', 'output', 'arguments', 'description', 'image_url'].includes(key))
  }
  collect(request.input, true); collect(request.instructions, true); collect(request.tools)
  for (const secret of secrets) {
    // A short echoed input is indistinguishable from ordinary prose; omit the reason.
    if (secret.length < 4 && message.includes(secret)) { message = ''; break }
    message = message.split(secret).join('[redacted]')
    const escaped = JSON.stringify(secret).slice(1, -1)
    if (escaped !== secret) message = message.split(escaped).join('[redacted]')
  }
  message = redact(message).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500)
  const rawCode = value.error.code
  let code = typeof rawCode === 'number' && Number.isSafeInteger(rawCode) ? String(rawCode)
    : typeof rawCode === 'string' && /^[\w.-]{1,80}$/.test(rawCode) ? redact(rawCode) : ''
  if (typeof rawCode === 'string' && secrets.some((secret) => rawCode.includes(secret))) code = ''
  return [message, code ? `code: ${code}` : ''].filter(Boolean).join(' (') + (message && code ? ')' : '')
}
interface Session {
  model: string
  onEvent: (event: AgentEvent) => void
  onRefusal: (message: string, code: string) => void
  controllers: Set<AbortController>
}
export interface GatewayLease {
  baseUrl: string
  token: string
  revoke(): void
}

/** Fixed-destination, authenticated loopback Responses gateway. Real credentials stay in main. */
export class OpenRouterGateway {
  private server?: Server
  private starting?: Promise<void>
  private port = 0
  private sessions = new Map<string, Session>()
  private off?: () => void
  constructor(private readonly upstream: typeof fetch = (...args) => fetch(...args)) {}
  private async start(): Promise<void> {
    if (this.starting) return this.starting
    this.starting = (async () => {
      const server = createServer((req, res) => { void this.handle(req, res) })
      this.server = server
      server.requestTimeout = 30_000
      server.headersTimeout = 10_000
      server.maxHeadersCount = 32
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      this.port = (server.address() as { port: number }).port
      server.unref()
      this.off = onOpenRouterChanged(() => {
        if (credential()) return
        for (const [token, session] of this.sessions) {
          session.onRefusal('OpenRouter key removed or secure storage unavailable. Add a key in desktop settings.', 'aide_missing_key')
          this.revoke(token)
        }
      })
    })().catch((error) => { this.starting = undefined; throw error })
    return this.starting
  }
  async lease(model: string, onEvent: Session['onEvent'], onRefusal: Session['onRefusal']): Promise<GatewayLease> {
    await this.start()
    const token = randomBytes(32).toString('hex')
    this.sessions.set(token, { model, onEvent, onRefusal, controllers: new Set() })
    return { baseUrl: `http://127.0.0.1:${this.port}/api/v1`, token, revoke: () => this.revoke(token) }
  }
  private revoke(token: string): void {
    const session = this.sessions.get(token)
    this.sessions.delete(token)
    for (const controller of session?.controllers ?? []) controller.abort()
  }
  async close(): Promise<void> {
    for (const token of this.sessions.keys()) this.revoke(token)
    this.off?.()
    if (this.server?.listening) {
      this.server.closeAllConnections()
      await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    }
    this.starting = undefined
    this.server = undefined
  }
  private error(res: ServerResponse, status: number, code: string, message: string): void {
    if (res.destroyed || res.writableEnded) return
    if (res.headersSent) { res.end(); return }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ error: { code, message } }))
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const authorization = req.headers.authorization
    const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    const session = this.sessions.get(token)
    if (req.headers.host !== `127.0.0.1:${this.port}` || req.headers.origin || !session) { this.error(res, 401, 'unauthorized', 'Gateway credential unavailable or revoked.'); return }
    if (req.method !== 'POST' || req.url !== '/api/v1/responses') { this.error(res, 404, 'unsupported_route', 'Only POST /api/v1/responses is supported.'); return }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json' || req.headers['content-encoding']) { this.error(res, 400, 'invalid_request', 'Expected an uncompressed JSON Responses request.'); return }
    const controller = new AbortController()
    session.controllers.add(controller)
    const abort = () => { if (!res.writableEnded) controller.abort() }
    res.on('close', abort)
    let reservation: string | undefined
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 16 * 1024 * 1024) throw new OpenRouterRefusal('aide_unsupported_request', 'OpenRouter request exceeds 16 MiB. Reduce the context or image size.')
        chunks.push(Buffer.from(chunk))
      }
      let parsed: unknown
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new OpenRouterRefusal('aide_unsupported_request', 'Invalid Responses JSON.') }
      let meta: Awaited<ReturnType<typeof modelMetadata>>
      try { meta = await modelMetadata(session.model) }
      catch (error) { throw new OpenRouterRefusal('aide_pricing_unavailable', error instanceof Error ? error.message : 'OpenRouter pricing unavailable.') }
      const bounded = boundRequest(parsed, session.model, meta)
      if (controller.signal.aborted || this.sessions.get(token) !== session) return
      const auth = credential()
      if (!auth) { this.error(res, 401, 'missing_key', 'Add an OpenRouter key in desktop settings.'); return }
      const id = reservation = reserve(session.model, auth.id, bounded.units)
      // No async work between the durable reservation and forwarding. Every retry reserves anew.
      const upstream = await this.upstream(`${OPENROUTER_API}/responses`, {
        method: 'POST', headers: { Authorization: `Bearer ${auth.key}`, 'Content-Type': 'application/json', 'X-OpenRouter-Title': 'aide' },
        body: JSON.stringify(bounded.body), redirect: 'error', signal: controller.signal
      })
      const redact = (text: string) => text.split(auth.key).join('[redacted]').split(token).join('[redacted]')
      let accounted = false
      const account = (obj: any, terminal = false) => {
        const response = obj?.response ?? obj
        // Header and body identities may differ; keep the first. A generation already settled
        // by another reservation is a replayed event and is never billed twice.
        if (response?.id) rememberGeneration(id, response.id)
        const duplicate = generationOwnedElsewhere(id, response?.id)
        if (!duplicate && (terminal || ['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled'].includes(obj?.type))) {
          const cost = settle(id, response?.usage?.cost ?? obj?.usage?.cost)
          if (cost !== null) {
            accounted = true
            try { session.onEvent({ type: 'usage', costUsd: cost, costKind: 'billed' }) } catch { /* Billing is already durable. */ }
          }
        }
      }
      rememberGeneration(id, upstream.headers.get('x-generation-id'))
      if (!upstream.ok) {
        // Some failed generations are charged. Account for supplied usage, otherwise retain the bound.
        let reason = ''
        try {
          const failure = await upstream.json()
          account(failure, true)
          reason = errorReason(failure, parsed, redact)
        } catch { /* Malformed errors cannot supply usage or a safe reason. */ }
        const released = REJECTED_BEFORE_GENERATION.has(upstream.status) && releaseRejected(id)
        const accounting = released ? 'The reservation was released.' : accounted ? 'The reported charge was accounted for.' : 'Any unknown charge remains reserved.'
        const guidance = [401, 403].includes(upstream.status) ? 'OpenRouter rejected the key. Test or replace it in desktop settings.'
          : upstream.status === 429 ? 'OpenRouter rate limited this request. Retry later.' : `OpenRouter request failed (HTTP ${upstream.status}).`
        this.error(res, upstream.status, upstream.status === 429 ? 'provider_rate_limited' : 'provider_error',
          `${guidance}${reason ? ` ${reason}.` : ''} ${accounting}`)
        return
      }
      if (upstream.headers.get('content-type')?.includes('text/event-stream')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
        const decoder = new TextDecoder()
        const sse = new SseDecoder((data, frame) => {
          let event: unknown
          if (data && data !== '[DONE]') { try { event = JSON.parse(data) } catch { /* Malformed events are forwarded as is. */ } }
          try { if (event !== undefined) account(event) } catch { /* Malformed usage never releases a reservation. */ }
          // Codex only dispatches namespaced MCP calls that carry their namespace again.
          if (restoreToolNames(event, bounded.toolNames)) frame = withData(frame, JSON.stringify(event))
          if (!res.destroyed) res.write(redact(frame))
        })
        if (!upstream.body) throw Error('Missing response stream')
        for await (const chunk of upstream.body) {
          sse.push(decoder.decode(chunk, { stream: true }))
          if (res.writableNeedDrain && !res.destroyed) await new Promise<void>((resolve) => {
            const done = () => { res.off('drain', done); res.off('close', done); resolve() }
            res.once('drain', done); res.once('close', done)
          })
        }
        sse.push(decoder.decode(), true)
        res.end()
      } else {
        let body = await upstream.text()
        let parsedBody: unknown
        try { parsedBody = JSON.parse(body); account(parsedBody, true) } catch { /* Keep the reservation on missing usage. */ }
        if (restoreToolNames(parsedBody, bounded.toolNames)) body = JSON.stringify(parsedBody)
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(redact(body))
      }
    } catch (error) {
      if (error instanceof OpenRouterRefusal) {
        this.error(res, error.code === 'aide_budget_exhausted' ? 402 : 400, error.code, error.message)
        // The adapter stops CLI retries and classifies this separately from user cancellation.
        try { session.onRefusal(error.message, error.code) } catch { /* Closed run. */ }
      } else if (controller.signal.aborted) {
        res.destroy()
      } else {
        this.error(res, 503, 'openrouter_unavailable', 'OpenRouter is unavailable or pricing could not be loaded. Retry or refresh models in OpenRouter settings. Unknown charges remain reserved.')
      }
    } finally {
      if (reservation) requestFinished(reservation)
      res.off('close', abort)
      session.controllers.delete(controller)
    }
  }
}
export const openRouterGateway = new OpenRouterGateway()
