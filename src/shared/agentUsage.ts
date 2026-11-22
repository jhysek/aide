import type { AgentEvent } from './types'

export type UsageEvent = Extract<AgentEvent, { type: 'usage' }>

export const counter = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

/**
 * Normalize verified provider terminal usage. Only invoke with terminal usage payloads
 * (never intermediate assistant/step progress or duplicate modelUsage maps).
 * Missing or invalid counters remain undefined; zero is preserved distinctly from missing.
 */
export function normalizeUsage(provider: 'claude' | 'codex' | 'gemini' | 'cursor', raw: any, cost?: unknown): UsageEvent {
  const u = raw && typeof raw === 'object' ? raw : {}
  const inputTokens = counter(provider === 'cursor' ? u.inputTokens ?? u.input_tokens : u.input_tokens)
  const outputTokens = counter(provider === 'cursor' ? u.outputTokens ?? u.output_tokens : u.output_tokens)
  const cacheReadTokens = counter(
    provider === 'codex'
      ? u.cached_input_tokens
      : provider === 'claude'
        ? u.cache_read_input_tokens
        : provider === 'cursor'
          ? u.cacheReadTokens ?? u.cache_read_tokens
          : u.cache_read_tokens
  )
  const cacheWriteTokens = counter(
    provider === 'claude'
      ? u.cache_creation_input_tokens
      : provider === 'codex'
        ? u.cache_write_input_tokens
        : provider === 'cursor'
          ? u.cacheWriteTokens ?? u.cache_write_tokens
          : u.cache_write_tokens
  )
  const reasoningTokens = counter(
    provider === 'claude'
      ? u.output_tokens_details?.thinking_tokens
      : provider === 'codex'
        ? u.reasoning_output_tokens
        : provider === 'cursor'
          ? u.reasoningTokens ?? u.thinking_tokens
          : u.thinking_tokens
  )
  const totalInputTokens =
    provider === 'claude'
      ? inputTokens != null && cacheReadTokens != null && cacheWriteTokens != null
        ? counter(inputTokens + cacheReadTokens + cacheWriteTokens)
        : undefined
      : provider === 'codex'
        ? inputTokens
        : undefined
  const uncachedInputTokens =
    provider === 'claude'
      ? inputTokens
      : provider === 'codex' && inputTokens != null && cacheReadTokens != null
        ? counter(inputTokens - cacheReadTokens)
        : undefined

  const costUsd = counter(cost)
  const out: UsageEvent = { type: 'usage' }
  if (inputTokens !== undefined) out.inputTokens = inputTokens
  if (totalInputTokens !== undefined) out.totalInputTokens = totalInputTokens
  if (uncachedInputTokens !== undefined) out.uncachedInputTokens = uncachedInputTokens
  if (cacheReadTokens !== undefined) out.cacheReadTokens = cacheReadTokens
  if (cacheWriteTokens !== undefined) out.cacheWriteTokens = cacheWriteTokens
  if (outputTokens !== undefined) out.outputTokens = outputTokens
  if (reasoningTokens !== undefined) out.reasoningTokens = reasoningTokens
  if (costUsd !== undefined) out.costUsd = costUsd
  return out
}

const TOKEN_KEYS = [
  'inputTokens',
  'outputTokens',
  'totalInputTokens',
  'uncachedInputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens'
] as const

export type TokenKey = (typeof TOKEN_KEYS)[number]

export interface CounterCoverage {
  value?: number
  known: number
  total: number
  complete: boolean
}

export type UsageAggregation = Record<TokenKey, CounterCoverage> & {
  billedUsd?: number
  estimatedUsd?: number
  tokenEvents: number
  costOnlyEvents: number
  billedCostEvents: number
  estimatedCostEvents: number
}

/**
 * Aggregate usage events without fabricating normalized totals for historical events.
 * Cost-only gateway events (e.g. OpenRouter billed USD) stay separate from CLI token coverage,
 * and billed USD stays separate from API-equivalent estimates.
 */
export function aggregateUsage(events: AgentEvent[]): UsageAggregation {
  const usage = events.filter((e): e is UsageEvent => e.type === 'usage')
  const tokenEvents = usage.filter((e) => TOKEN_KEYS.some((k) => counter(e[k]) != null))
  const costOnlyEvents = usage.filter(
    (e) => !TOKEN_KEYS.some((k) => counter(e[k]) != null) && counter(e.costUsd) != null
  )

  const fields = Object.fromEntries(
    TOKEN_KEYS.map((key) => {
      const known = tokenEvents.map((e) => counter(e[key])).filter((n): n is number => n != null)
      return [
        key,
        {
          value: known.length ? known.reduce((a, b) => a + b, 0) : undefined,
          known: known.length,
          total: tokenEvents.length,
          complete: tokenEvents.length > 0 && known.length === tokenEvents.length
        }
      ]
    })
  ) as Record<TokenKey, CounterCoverage>

  const billed = usage
    .filter((e) => e.costKind === 'billed')
    .map((e) => counter(e.costUsd))
    .filter((n): n is number => n != null)
  const estimated = usage
    .filter((e) => e.costKind !== 'billed')
    .map((e) => counter(e.costUsd))
    .filter((n): n is number => n != null)

  return {
    ...fields,
    billedUsd: billed.length ? billed.reduce((a, b) => a + b, 0) : undefined,
    estimatedUsd: estimated.length ? estimated.reduce((a, b) => a + b, 0) : undefined,
    tokenEvents: tokenEvents.length,
    costOnlyEvents: costOnlyEvents.length,
    billedCostEvents: billed.length,
    estimatedCostEvents: estimated.length
  }
}

export function usageText(event: UsageEvent): string {
  const parts: string[] = []
  const add = (n: number | undefined, label: string) => {
    const v = counter(n)
    if (v != null) parts.push(`${v.toLocaleString()} ${label}`)
  }
  const hasNormalizedInput = counter(event.totalInputTokens) != null
  add(hasNormalizedInput ? event.totalInputTokens : event.inputTokens, hasNormalizedInput ? 'total in' : 'in (native)')
  add(event.uncachedInputTokens, 'uncached')
  add(event.cacheReadTokens, 'cache read')
  add(event.cacheWriteTokens, 'cache write')
  add(event.outputTokens, 'out')
  add(event.reasoningTokens, 'reasoning detail')
  const cost = counter(event.costUsd)
  if (cost != null) {
    parts.push(
      event.costKind === 'billed'
        ? `$${cost.toFixed(6)} billed USD`
        : `≈ $${cost.toFixed(3)} API-equivalent`
    )
  }
  return parts.join(' · ')
}
