import type { AgentEvent } from '@shared/types'
import { counter, type UsageEvent } from '@shared/agentUsage'
import { boundChatRequest } from './bounds'
import { modelMetadata } from './catalog'
import {
  generationOwnedElsewhere,
  OpenRouterRefusal,
  releaseRejected,
  rememberGeneration,
  requestFinished,
  reserve,
  settle
} from './ledger'
import { credential, onOpenRouterChanged, OPENROUTER_API } from './settings'
import { SseDecoder } from './sse'

/** Statuses OpenRouter returns before generating; never billed when no generation identity exists. */
const REJECTED_BEFORE_GENERATION = new Set([400, 401, 402, 403, 404, 413, 422, 429])

export class OpenRouterHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly rateLimited = false
  ) {
    super(message)
  }
}

export interface ChatCompletionToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ChatCompletionUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  reasoningTokens?: number
  costUsd?: number
}

export interface ChatCompletionResult {
  id: string | null
  content: string
  reasoning: string
  reasoningDetails?: Record<string, any>[]
  toolCalls: ChatCompletionToolCall[]
  finishReason: string | null
  usage?: ChatCompletionUsage
}

export interface CompleteParams {
  model: string
  request: Record<string, any>
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
  onDelta?: (delta: { text?: string; reasoning?: string }) => void
}

/** Extract only diagnostic fields, never arbitrary provider metadata or echoed request content. */
function errorReason(value: any, request: any, redact: (text: string) => string): string {
  if (!value?.error || typeof value.error !== 'object') return ''
  let message = typeof value.error.message === 'string' ? value.error.message : ''
  const secrets: string[] = []
  const collect = (v: any, sensitive = false) => {
    if (typeof v === 'string' && v.length && (sensitive || v.length >= 4)) secrets.push(v)
    else if (Array.isArray(v)) v.forEach((item) => collect(item, sensitive))
    else if (v && typeof v === 'object') {
      for (const [key, item] of Object.entries(v)) {
        collect(item, ['text', 'content', 'arguments', 'description', 'url', 'image_url'].includes(key))
      }
    }
  }
  collect(request.messages, true)
  collect(request.tools)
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

function mergeReasoningDetails(target: Record<string, any>[], incoming: unknown): void {
  if (!Array.isArray(incoming)) return
  for (const raw of incoming) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, any>
    const idx = typeof item.index === 'number' ? item.index : undefined
    let existing: Record<string, any> | undefined
    if (idx !== undefined) {
      existing = target.find((entry) => entry.index === idx && (!item.type || entry.type === item.type))
    } else if (target.length > 0) {
      const last = target[target.length - 1]
      if (last.type === item.type && (item.id === undefined || last.id === item.id) && item.type !== 'reasoning.encrypted') {
        existing = last
      }
    }
    if (!existing) {
      target.push(structuredClone(item))
      continue
    }
    if (typeof item.text === 'string') existing.text = (typeof existing.text === 'string' ? existing.text : '') + item.text
    if (typeof item.summary === 'string') existing.summary = (typeof existing.summary === 'string' ? existing.summary : '') + item.summary
    if (typeof item.data === 'string') existing.data = item.data
    if (typeof item.signature === 'string') existing.signature = item.signature
    if (typeof item.id === 'string' && !existing.id) existing.id = item.id
    if (typeof item.format === 'string' && !existing.format) existing.format = item.format
  }
}

function extractUsageCounters(raw: any): Omit<ChatCompletionUsage, 'costUsd'> {
  if (!raw || typeof raw !== 'object') return {}
  const inputTokens = counter(raw.prompt_tokens)
  const outputTokens = counter(raw.completion_tokens)
  const cacheReadTokens = counter(raw.prompt_tokens_details?.cached_tokens)
  const reasoningTokens = counter(raw.completion_tokens_details?.reasoning_tokens)
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {})
  }
}

interface ActiveRequest {
  controller: AbortController
  keyRemoved: boolean
  done: Promise<void>
}

/** Direct HTTPS OpenRouter Chat Completions client with atomic budget reservation and settlement. */
export class OpenRouterClient {
  private active = new Set<ActiveRequest>()
  private off?: () => void

  constructor(private readonly upstream: typeof fetch = (...args) => fetch(...args)) {}

  private ensureKeyWatcher(): void {
    if (this.off) return
    this.off = onOpenRouterChanged(() => {
      if (credential()) return
      for (const req of this.active) {
        req.keyRemoved = true
        req.controller.abort()
      }
    })
  }

  async close(): Promise<void> {
    this.off?.()
    this.off = undefined
    const pending = [...this.active]
    for (const req of pending) req.controller.abort()
    await Promise.allSettled(pending.map((req) => req.done))
  }

  async complete(params: CompleteParams): Promise<ChatCompletionResult> {
    this.ensureKeyWatcher()
    if (params.signal?.aborted) {
      const err = new Error('OpenRouter request aborted.')
      err.name = 'AbortError'
      throw err
    }

    let meta: Awaited<ReturnType<typeof modelMetadata>>
    try {
      meta = await modelMetadata(params.model)
    } catch (error) {
      throw new OpenRouterRefusal('aide_pricing_unavailable', error instanceof Error ? error.message : 'OpenRouter pricing unavailable.')
    }
    const bounded = boundChatRequest(params.request, params.model, meta)
    if (params.signal?.aborted) {
      const err = new Error('OpenRouter request aborted.')
      err.name = 'AbortError'
      throw err
    }

    const auth = credential()
    if (!auth) {
      throw new OpenRouterRefusal('aide_missing_key', 'OpenRouter key missing or secure storage unavailable. Add a key in OpenRouter settings.')
    }

    const controller = new AbortController()
    const onParentAbort = () => controller.abort()
    params.signal?.addEventListener('abort', onParentAbort, { once: true })

    let resolveDone!: () => void
    const entry: ActiveRequest = {
      controller,
      keyRemoved: false,
      done: new Promise<void>((resolve) => { resolveDone = resolve })
    }
    this.active.add(entry)

    let reservationId: string | undefined
    const redact = (text: string) => text.split(auth.key).join('[redacted]')
    try {
      // No async work between durable reservation and forwarding. Every retry reserves anew.
      reservationId = reserve(params.model, auth.id, bounded.units)
      const id = reservationId
      const response = await this.upstream(`${OPENROUTER_API}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.key}`,
          'Content-Type': 'application/json',
          'X-OpenRouter-Title': 'aide'
        },
        body: JSON.stringify(bounded.body),
        redirect: 'error',
        signal: controller.signal
      })

      let accounted = false
      let settledCost: number | undefined
      let latestUsage: any
      let generationId: string | null = null
      const headerGenId = response.headers.get('x-generation-id')
      if (headerGenId) {
        rememberGeneration(id, headerGenId)
        generationId = headerGenId
      }

      const account = (obj: any, terminal = false) => {
        const headerOwnedElsewhere = generationOwnedElsewhere(id, headerGenId)
        if (!headerOwnedElsewhere && obj?.id && typeof obj.id === 'string') {
          rememberGeneration(id, obj.id)
          if (!generationId) generationId = obj.id
        }
        const duplicate = headerOwnedElsewhere || generationOwnedElsewhere(id, obj?.id)
        const usageObj = obj?.usage
        if (usageObj && typeof usageObj === 'object') latestUsage = usageObj
        if (!duplicate && usageObj && (terminal || usageObj.cost !== undefined)) {
          const cost = settle(id, usageObj.cost)
          if (cost !== null) {
            accounted = true
            settledCost = cost
            const counters = extractUsageCounters(usageObj)
            const event: UsageEvent = { type: 'usage', ...counters, costUsd: cost, costKind: 'billed' }
            try { params.onEvent?.(event) } catch { /* Billing is already durable. */ }
          }
        }
      }

      if (!response.ok) {
        let reason = ''
        try {
          const failure = await response.json()
          account(failure, true)
          reason = errorReason(failure, bounded.body, redact)
        } catch { /* Malformed errors cannot supply usage or a safe reason. */ }
        const released = REJECTED_BEFORE_GENERATION.has(response.status) && releaseRejected(id)
        const accounting = released
          ? 'The reservation was released.'
          : accounted
            ? 'The reported charge was accounted for.'
            : 'Any unknown charge remains reserved.'
        const guidance = [401, 403].includes(response.status)
          ? 'OpenRouter rejected the key. Test or replace it in desktop settings.'
          : response.status === 429
            ? 'OpenRouter rate limited this request. Retry later.'
            : `OpenRouter request failed (HTTP ${response.status}).`
        throw new OpenRouterHttpError(
          response.status,
          response.status === 429 ? 'provider_rate_limited' : 'provider_error',
          `${guidance}${reason ? ` ${reason}.` : ''} ${accounting}`,
          response.status === 429
        )
      }

      let content = ''
      let reasoning = ''
      const reasoningDetails: Record<string, any>[] = []
      const toolSlots: { orderIndex: number; seq: number; call: ChatCompletionToolCall }[] = []
      const slotByIndex = new Map<number, number>()
      const slotById = new Map<string, number>()
      let lastToolSlot = -1
      let finishReason: string | null = null

      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        if (!response.body) throw Error('Missing OpenRouter response stream.')
        let streamError: OpenRouterHttpError | undefined
        const decoder = new TextDecoder()
        const sse = new SseDecoder((data) => {
          if (!data || data === '[DONE]' || streamError) return
          let chunk: any
          try { chunk = JSON.parse(data) } catch { return }
          if (chunk?.error) {
            account(chunk, true)
            const reason = errorReason(chunk, bounded.body, redact)
            const rawCode = typeof chunk.error.code === 'number' ? chunk.error.code : 502
            const rateLimited = rawCode === 429
            const accounting = accounted ? 'The reported charge was accounted for.' : 'Any unknown charge remains reserved.'
            const guidance = rateLimited
              ? 'OpenRouter rate limited this request. Retry later.'
              : `OpenRouter stream error${typeof chunk.error.code === 'number' ? ` (HTTP ${chunk.error.code})` : ''}.`
            streamError = new OpenRouterHttpError(
              rawCode,
              rateLimited ? 'provider_rate_limited' : 'provider_error',
              `${guidance}${reason ? ` ${reason}.` : ''} ${accounting}`,
              rateLimited
            )
            return
          }
          account(chunk, false)
          const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
          if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason
          const delta = choice?.delta ?? choice?.message
          if (delta && typeof delta === 'object') {
            if (typeof delta.content === 'string' && delta.content) {
              content += delta.content
              params.onDelta?.({ text: delta.content })
            }
            const rDelta = typeof delta.reasoning === 'string'
              ? delta.reasoning
              : typeof delta.reasoning_content === 'string'
                ? delta.reasoning_content
                : ''
            if (rDelta) {
              reasoning += rDelta
              params.onDelta?.({ reasoning: rDelta })
            }
            if (Array.isArray(delta.reasoning_details)) {
              mergeReasoningDetails(reasoningDetails, delta.reasoning_details)
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                if (!tc || typeof tc !== 'object') continue
                const hasIndex = typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0
                const tcId = typeof tc.id === 'string' && tc.id ? tc.id : ''
                let slot: number

                if (tcId && slotById.has(tcId)) {
                  slot = slotById.get(tcId)!
                } else if (hasIndex && slotByIndex.has(tc.index)) {
                  const existingSlot = slotByIndex.get(tc.index)!
                  const existing = toolSlots[existingSlot].call
                  if (tcId && existing.id && tcId !== existing.id) {
                    // Provider reused the same index for a parallel tool call with a distinct id.
                    slot = toolSlots.length
                    toolSlots.push({
                      orderIndex: tc.index,
                      seq: slot,
                      call: { id: tcId, type: 'function', function: { name: '', arguments: '' } }
                    })
                    slotById.set(tcId, slot)
                    slotByIndex.set(tc.index, slot)
                  } else {
                    slot = existingSlot
                    if (tcId && !existing.id) {
                      existing.id = tcId
                      slotById.set(tcId, slot)
                    }
                  }
                } else if (!hasIndex && !tcId && lastToolSlot >= 0) {
                  // Continuation chunk without index or id appends to the most recent tool call.
                  slot = lastToolSlot
                } else {
                  slot = toolSlots.length
                  toolSlots.push({
                    orderIndex: hasIndex ? tc.index : Number.MAX_SAFE_INTEGER,
                    seq: slot,
                    call: { id: tcId, type: 'function', function: { name: '', arguments: '' } }
                  })
                  if (tcId) slotById.set(tcId, slot)
                  if (hasIndex) slotByIndex.set(tc.index, slot)
                }

                lastToolSlot = slot
                const call = toolSlots[slot].call
                const repeatedId = !!tcId && call.id === tcId
                if (typeof tc.function?.name === 'string' && tc.function.name) {
                  if (!(repeatedId && call.function.name === tc.function.name)) {
                    call.function.name += tc.function.name
                  }
                }
                if (typeof tc.function?.arguments === 'string') {
                  call.function.arguments += tc.function.arguments
                }
              }
            }
          }
        })

        for await (const chunk of response.body) {
          sse.push(decoder.decode(chunk, { stream: true }))
          if (streamError) break
        }
        if (!streamError) sse.push(decoder.decode(), true)
        if (streamError) {
          await response.body.cancel().catch(() => {})
          throw streamError
        }
        if (latestUsage && !accounted) account({ id: generationId, usage: latestUsage }, true)
      } else {
        const text = await response.text()
        let parsed: any
        try { parsed = JSON.parse(text) } catch {
          throw new OpenRouterHttpError(502, 'provider_error', 'OpenRouter returned a malformed response. Any unknown charge remains reserved.')
        }
        if (parsed?.error) {
          account(parsed, true)
          const reason = errorReason(parsed, bounded.body, redact)
          const rawCode = typeof parsed.error.code === 'number' ? parsed.error.code : 502
          const rateLimited = rawCode === 429
          const accounting = accounted ? 'The reported charge was accounted for.' : 'Any unknown charge remains reserved.'
          throw new OpenRouterHttpError(
            rawCode,
            rateLimited ? 'provider_rate_limited' : 'provider_error',
            `OpenRouter request failed${reason ? `: ${reason}.` : '.'} ${accounting}`,
            rateLimited
          )
        }
        account(parsed, true)
        const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : undefined
        if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason
        const msg = choice?.message
        if (msg && typeof msg === 'object') {
          if (typeof msg.content === 'string') content = msg.content
          if (typeof msg.reasoning === 'string') reasoning = msg.reasoning
          else if (typeof msg.reasoning_content === 'string') reasoning = msg.reasoning_content
          if (Array.isArray(msg.reasoning_details)) mergeReasoningDetails(reasoningDetails, msg.reasoning_details)
          if (Array.isArray(msg.tool_calls)) {
            msg.tool_calls.forEach((tc: any, idx: number) => {
              if (!tc || typeof tc !== 'object') return
              toolSlots.push({
                orderIndex: idx,
                seq: idx,
                call: {
                  id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${idx}`,
                  type: 'function',
                  function: {
                    name: typeof tc.function?.name === 'string' ? tc.function.name : '',
                    arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : ''
                  }
                }
              })
            })
          }
        }
      }

      const toolCalls = toolSlots
        .sort((a, b) => a.orderIndex - b.orderIndex || a.seq - b.seq)
        .map((entry, idx) => ({
          ...entry.call,
          id: entry.call.id || `call_${idx}`
        }))
        .filter((tc) => tc.function.name.length > 0)

      const usageCounters = extractUsageCounters(latestUsage)
      const usage: ChatCompletionUsage | undefined =
        Object.keys(usageCounters).length || settledCost !== undefined
          ? { ...usageCounters, ...(settledCost !== undefined ? { costUsd: settledCost } : {}) }
          : undefined

      return {
        id: generationId,
        content,
        reasoning,
        ...(reasoningDetails.length ? { reasoningDetails } : {}),
        toolCalls,
        finishReason,
        ...(usage ? { usage } : {})
      }
    } catch (error) {
      if (entry.keyRemoved) {
        throw new OpenRouterRefusal('aide_missing_key', 'OpenRouter key removed or secure storage unavailable. Add a key in desktop settings.')
      }
      if (error instanceof OpenRouterRefusal || error instanceof OpenRouterHttpError) throw error
      if (controller.signal.aborted) {
        const abortErr = new Error('OpenRouter request aborted.')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      throw new OpenRouterHttpError(
        503,
        'openrouter_unavailable',
        'OpenRouter is unavailable or could not be reached. Retry or check your network connection. Unknown charges remain reserved.'
      )
    } finally {
      if (reservationId) requestFinished(reservationId)
      params.signal?.removeEventListener('abort', onParentAbort)
      this.active.delete(entry)
      resolveDone()
    }
  }
}

export const openRouterClient = new OpenRouterClient()
