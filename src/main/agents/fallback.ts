import type { AgentConfig, AgentRole, Provider, Tier } from '@shared/types'
import type { AgentResult } from './types'

type SubscriptionProvider = Exclude<Provider, 'openrouter'>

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

/** Priority order across subscription providers: Claude → Codex (GPT) → Gemini. */
const SUBSCRIPTION_ORDER: SubscriptionProvider[] = ['claude', 'codex', 'gemini']

const TIER_TARGETS: Record<SubscriptionProvider, Record<Tier, Target>> = {
  claude: { hard: OPUS, standard: SONNET, light: SONNET, trivial: HAIKU },
  codex: { hard: SOL, standard: TERRA, light: TERRA, trivial: LUNA },
  gemini: { hard: NEON_HIGH, standard: NEON_MEDIUM, light: FLASH_HIGH, trivial: FLASH_LOW }
}

const MODEL_TIER: Record<string, Tier> = {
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
  'gemini:gemini-3.8-flash-low': 'trivial'
}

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

/** The analogous model on the next subscription provider, or null for unknown/OpenRouter models. */
export function fallbackAgent(agent: AgentConfig): AgentConfig | null {
  if (agent.provider === 'openrouter') return null
  const cap = MODEL_TIER[`${agent.provider}:${agent.model}`]
  if (!cap) return null
  const next = SUBSCRIPTION_ORDER.find((p) => p !== agent.provider)!
  return toAgent(TIER_TARGETS[next][cap], agent.tier)
}

export interface FallbackOptions {
  /** Project's configured workers; order within each tier defines fallback priority. */
  workers?: AgentConfig[]
  /** Checks whether an OpenRouter model configured in `workers` is usable for this run. */
  canUseOpenRouter?: (model: string) => boolean
}

/**
 * Ordered agents to try: the agent itself, any additional models configured in the matching tier
 * (in priority order), then any remaining subscription providers (Claude → Codex → Gemini), and
 * finally global OpenRouter models for the role's tier.
 * Image generators never fall back to OpenRouter; standalone OpenRouter agents only fall back
 * within their configured tier list.
 */
export function fallbackChain(
  agent: AgentConfig,
  role: AgentRole,
  openRouter: (tier: Tier) => AgentConfig[],
  opts?: FallbackOptions
): AgentConfig[] {
  const orTier: Tier = role === 'orchestrator' ? 'hard' : role === 'reviewer' ? 'standard' : agent.tier ?? 'standard'
  const cap = MODEL_TIER[`${agent.provider}:${agent.model}`] ?? orTier
  const poolTier: Tier = role === 'orchestrator' ? 'hard' : role === 'reviewer' ? cap : agent.tier ?? 'standard'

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

  if (agent.provider === 'openrouter') return chain

  for (const p of SUBSCRIPTION_ORDER) {
    if (!coveredSub.has(p)) push(toAgent(TIER_TARGETS[p][cap], agent.tier))
  }

  if (role !== 'imageGenerator') {
    for (const candidate of openRouter(orTier)) push(candidate)
  }

  return chain
}

const LIMIT_RE =
  /usage limit|rate[ _-]?limit|hit your (?:usage )?limit|limit reached|limit will reset|out of (?:credits|tokens)|quota|resource[ _-]?exhausted|\b429\b|too many requests/i

/** True when a failed run looks like it hit the provider's usage / rate limit. */
export function isUsageLimitError(
  res: Pick<AgentResult, 'isError' | 'cancelled' | 'errorMessage' | 'finalText'> & { rateLimited?: boolean; budgetRefused?: boolean }
): boolean {
  if (res.cancelled || !res.isError || res.budgetRefused || /aide_budget_exhausted|OpenRouter weekly budget/i.test(res.errorMessage ?? '')) return false
  if (res.rateLimited) return true
  // finalText is the agent's own prose on Codex, so only consult it when there is no error message.
  return LIMIT_RE.test(res.errorMessage || res.finalText || '')
}

const UNAVAILABLE_RE =
  /failed to start .*enoent|\benoent\b|execvp\(\) of '[^']+' failed:\s*no such file or directory|not logged in|not authenticated|authentication required|login required|please log ?in|unauthenticated/i

/** True when a fallback candidate is not installed or not signed in, so fallback can continue to the next provider. */
export function isUnavailableError(
  res: Pick<AgentResult, 'isError' | 'cancelled' | 'errorMessage' | 'finalText'> & { budgetRefused?: boolean }
): boolean {
  if (res.cancelled || !res.isError || res.budgetRefused) return false
  return UNAVAILABLE_RE.test(res.errorMessage || res.finalText || '')
}
