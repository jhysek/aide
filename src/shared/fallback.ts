import { openRouterIssues, type OpenRouterRequirements } from './openrouter'
import { TIERS, type AgentConfig, type AgentRole, type ModelOption, type Provider, type ProviderUsage, type Tier, type UsageWindow } from './types'

export type SubscriptionProvider = Exclude<Provider, 'openrouter'>

interface Target {
  provider: SubscriptionProvider
  model: string
  label: string
}

const OPUS: Target = { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5' }
const SONNET: Target = { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }
const HAIKU: Target = { provider: 'claude', model: 'claude-haiku-5-5', label: 'Haiku 5.5' }

const SOL: Target = { provider: 'codex', model: 'gpt-6.1-sol', label: 'Sol 6.1' }
const TERRA: Target = { provider: 'codex', model: 'gpt-6.1-terra', label: 'Terra 6.1' }
const LUNA: Target = { provider: 'codex', model: 'gpt-6-luna', label: 'Luna 6' }

const NEON_HIGH: Target = { provider: 'gemini', model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }
const NEON_MEDIUM: Target = { provider: 'gemini', model: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }
const FLASH_HIGH: Target = { provider: 'gemini', model: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' }
const FLASH_LOW: Target = { provider: 'gemini', model: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' }

const COMPOSER: Target = { provider: 'cursor', model: 'composer-2.5', label: 'Composer 2.5' }
const COMPOSER_FAST: Target = { provider: 'cursor', model: 'composer-2.5-fast', label: 'Composer 2.5 Fast' }
const GROK_HIGH: Target = { provider: 'cursor', model: 'grok-4.7-high', label: 'Grok 4.7 (High)' }
const AUTO: Target = { provider: 'cursor', model: 'auto', label: 'Auto' }

/** Priority order across subscription providers: Claude → Codex (GPT) → Gemini → Cursor. */
export const SUBSCRIPTION_ORDER: SubscriptionProvider[] = ['claude', 'codex', 'gemini', 'cursor']

export const TIER_TARGETS: Record<SubscriptionProvider, Record<Tier, Target>> = {
  claude: { hard: OPUS, standard: SONNET, light: SONNET, trivial: HAIKU },
  codex: { hard: SOL, standard: TERRA, light: TERRA, trivial: LUNA },
  gemini: { hard: NEON_HIGH, standard: NEON_MEDIUM, light: FLASH_HIGH, trivial: FLASH_LOW },
  cursor: { hard: COMPOSER, standard: GROK_HIGH, light: COMPOSER_FAST, trivial: AUTO }
}

export const MODEL_TIER: Record<string, Tier> = {
  'claude:claude-fable-5-2': 'hard',
  'claude:claude-opus-5-5': 'hard',
  'claude:claude-sonnet-5-5': 'standard',
  'claude:claude-haiku-5-5': 'trivial',
  'codex:gpt-6.1-sol': 'hard',
  'codex:gpt-6.1-terra': 'standard',
  'codex:gpt-6-luna': 'trivial',
  'gemini:gemini-4-neon-xhigh': 'hard',
  'gemini:gemini-4-neon-high': 'hard',
  'gemini:gemini-4-neon-medium': 'standard',
  'gemini:gemini-4-hydrogen-high': 'hard',
  'gemini:gemini-3.8-flash-high': 'light',
  'gemini:gemini-3.8-flash-low': 'trivial',
  'cursor:composer-2.5': 'hard',
  'cursor:composer-2.5-fast': 'light',
  'cursor:grok-4.7-high': 'standard',
  'cursor:grok-4.7-medium': 'standard',
  'cursor:grok-4.7-low': 'trivial',
  'cursor:auto': 'trivial'
}

const TIER_IDS = TIERS.map((t) => t.id) as Tier[]

const toAgent = (t: Target, tier?: Tier): AgentConfig => ({
  provider: t.provider,
  model: t.model,
  label: t.label,
  tier
})

/**
 * Key for tracking exhausted agents within a run.
 * Subscription quotas are shared across all models of a provider; OpenRouter rate limits are per-model.
 */
export function exhaustionKey(agent: Pick<AgentConfig, 'provider' | 'model'>): string {
  return agent.provider === 'openrouter' ? `${agent.provider}:${agent.model}` : agent.provider
}

/** Key for a single model of a provider, used when only that model (not the whole subscription) is unavailable. */
export function modelExhaustionKey(agent: Pick<AgentConfig, 'provider' | 'model'>): string {
  return `${agent.provider}:${agent.model}`
}

/** True when the agent's provider or its specific model is marked exhausted. */
export function isExhausted(exhausted: ReadonlySet<string>, agent: Pick<AgentConfig, 'provider' | 'model'>): boolean {
  return exhausted.has(exhaustionKey(agent)) || exhausted.has(modelExhaustionKey(agent))
}

/**
 * Subscription providers whose cached 5-hour or weekly window is fully used and has not reset yet.
 * Only providers with a successfully read usage status are considered.
 */
export function quotaExhaustedProviders(
  usage: Partial<Record<SubscriptionProvider, Pick<ProviderUsage, 'status' | 'fiveHour' | 'weekly'>>> | null | undefined,
  now: number
): SubscriptionProvider[] {
  if (!usage) return []
  const full = (w: UsageWindow | null | undefined) => !!w && w.usedPercent >= 100 && (w.resetsAt === null || w.resetsAt > now)
  return SUBSCRIPTION_ORDER.filter((p) => {
    const u = usage[p]
    return !!u && u.status === 'ok' && (full(u.fiveHour) || full(u.weekly))
  })
}

/** The analogous model on the next subscription provider, or null for unknown/OpenRouter models. */
export function fallbackAgent(agent: AgentConfig): AgentConfig | null {
  if (agent.provider === 'openrouter') return null
  const cap = MODEL_TIER[`${agent.provider}:${agent.model}`]
  if (!cap) return null
  const next = SUBSCRIPTION_ORDER.find((p) => p !== agent.provider)!
  return toAgent(TIER_TARGETS[next][cap], agent.tier)
}

/** Known tier capability for a built-in model, or null for custom/OpenRouter models. */
export function inferredModelTier(agent: Pick<AgentConfig, 'provider' | 'model'>): Tier | null {
  return MODEL_TIER[`${agent.provider}:${agent.model}`] ?? null
}

/** Tier list used when pulling configured fallback workers for a role/agent. */
export function roleFallbackPoolTier(agent: Pick<AgentConfig, 'provider' | 'model' | 'tier'>, role: AgentRole): Tier {
  if (role === 'orchestrator') return 'hard'
  if (role === 'reviewer') return inferredModelTier(agent) ?? 'standard'
  return agent.tier ?? 'standard'
}

/** Base tier used for automatic OpenRouter fallback when subscription providers are exhausted. */
export function roleFallbackOpenRouterTier(agent: Pick<AgentConfig, 'tier'>, role: AgentRole): Tier {
  if (role === 'orchestrator') return 'hard'
  if (role === 'reviewer') return 'standard'
  return agent.tier ?? 'standard'
}

export interface FallbackOptions {
  /** Configured workers; order within each tier defines fallback priority. */
  workers?: AgentConfig[]
  /** Checks whether an OpenRouter model configured in `workers` is usable for this run. */
  canUseOpenRouter?: (model: string) => boolean
}

/**
 * Ordered agents to try: the agent itself, any additional models configured in the matching tier
 * (in priority order), then the same-tier model of any remaining subscription providers
 * (Claude → Codex → Gemini → Cursor), then a top-tier model of each subscription, and finally global
 * OpenRouter models for the role's tier.
 * Image generators never fall back to OpenRouter; standalone OpenRouter agents fall back within
 * their configured tier list, then to top-tier subscription models, never to other OpenRouter models.
 */
export function fallbackChain(
  agent: AgentConfig,
  role: AgentRole,
  openRouter: (tier: Tier) => AgentConfig[],
  opts?: FallbackOptions
): AgentConfig[] {
  const orTier = roleFallbackOpenRouterTier(agent, role)
  const cap = MODEL_TIER[`${agent.provider}:${agent.model}`] ?? orTier
  const poolTier = roleFallbackPoolTier(agent, role)

  const chain: AgentConfig[] = [agent]
  const seen = new Set<string>([`${agent.provider}:${agent.model}`])
  const coveredSub = new Set<SubscriptionProvider>(agent.provider === 'openrouter' ? [] : [agent.provider])

  const push = (candidate: AgentConfig) => {
    const key = `${candidate.provider}:${candidate.model}`
    if (seen.has(key)) return
    seen.add(key)
    if (candidate.provider !== 'openrouter') coveredSub.add(candidate.provider)
    chain.push(candidate)
  }

  if (role !== 'imageGenerator' && opts?.workers?.length) {
    for (const w of opts.workers) {
      if ((w.tier ?? 'standard') !== poolTier) continue
      if (w.provider === 'openrouter' && opts.canUseOpenRouter && !opts.canUseOpenRouter(w.model)) continue
      push(w)
    }
  }

  if (agent.provider !== 'openrouter') {
    for (const p of SUBSCRIPTION_ORDER) {
      if (!coveredSub.has(p)) push(toAgent(TIER_TARGETS[p][cap], agent.tier))
    }
  }

  // Last subscription resort: a top-tier model from every subscription, in priority order.
  for (const p of SUBSCRIPTION_ORDER) push(toAgent(TIER_TARGETS[p].hard, agent.tier))

  if (agent.provider === 'openrouter') return chain

  if (role !== 'imageGenerator') {
    for (const candidate of openRouter(orTier)) push(candidate)
  }

  return chain
}

/**
 * Selects enabled, capability-compatible OpenRouter fallback candidates from the centralized roster,
 * ordered by requested tier, then more capable tiers, then less capable tiers, deduplicated by model ID.
 */
export function selectOpenRouterFallbacks(
  tier: Tier,
  req: OpenRouterRequirements,
  workers: readonly AgentConfig[],
  catalogModels: readonly ModelOption[],
  enabledIds: readonly string[]
): AgentConfig[] {
  const enabled = new Set(enabledIds)
  if (!enabled.size) return []
  const byId = new Map(catalogModels.map((m) => [m.model, m]))
  const start = TIER_IDS.indexOf(tier)
  const order = [...TIER_IDS.slice(start), ...TIER_IDS.slice(0, start).reverse()]
  const seen = new Set<string>()
  const result: AgentConfig[] = []
  for (const t of order) {
    for (const w of workers) {
      if (w.provider !== 'openrouter' || (w.tier ?? 'standard') !== t) continue
      if (seen.has(w.model) || !enabled.has(w.model)) continue
      const meta = byId.get(w.model)
      if (!meta || openRouterIssues(meta.openrouter, req).length) continue
      seen.add(w.model)
      result.push({ provider: 'openrouter', model: w.model, label: meta.label ?? w.label ?? w.model, tier: t })
    }
  }
  return result
}
