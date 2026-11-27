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
  'gemini:claude-opus-5-5-high': 'hard',
  'gemini:claude-opus-5-5-medium': 'hard',
  'gemini:claude-opus-5-5-low': 'hard',
  'gemini:claude-sonnet-5-5-high': 'standard',
  'gemini:claude-sonnet-5-5-medium': 'standard',
  'gemini:claude-sonnet-5-5-low': 'standard',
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

/** Exhaustion key of the Claude models served by agy, whose quota is separate from agy's Gemini models. */
export const AGY_CLAUDE_QUOTA_KEY = 'gemini/claude'

export function isAgyClaudeModel(a: Pick<AgentConfig, 'provider' | 'model'>): boolean {
  return a.provider === 'gemini' && /claude/i.test(a.model)
}

/**
 * Key for tracking exhausted agents within a run.
 * Subscription quotas are shared across all models of a provider (except agy's Claude models, which have
 * their own pool); OpenRouter rate limits are per-model.
 */
export function exhaustionKey(agent: Pick<AgentConfig, 'provider' | 'model'>): string {
  if (agent.provider === 'openrouter') return `${agent.provider}:${agent.model}`
  return isAgyClaudeModel(agent) ? AGY_CLAUDE_QUOTA_KEY : agent.provider
}

/** Key for a single model of a provider, used when only that model (not the whole subscription) is unavailable. */
export function modelExhaustionKey(agent: Pick<AgentConfig, 'provider' | 'model'>): string {
  return `${agent.provider}:${agent.model}`
}

/** Anything that can answer "is this exhaustion key active (at `now`)?": a plain `Set` or an {@link ExhaustionTracker}. */
export interface ExhaustionLookup {
  has(key: string, now?: number): boolean
}

/** Every exhaustion key that blocks the agent: its quota pool, its single model and, for OpenRouter, all of OpenRouter. */
export function agentExhaustionKeys(agent: Pick<AgentConfig, 'provider' | 'model'>): string[] {
  const keys = [exhaustionKey(agent), modelExhaustionKey(agent)]
  if (agent.provider === 'openrouter') keys.push('openrouter')
  return [...new Set(keys)]
}

/** True when the agent's provider or its specific model is marked exhausted (and, for a tracker, not yet expired at `now`). */
export function isExhausted(exhausted: ExhaustionLookup, agent: Pick<AgentConfig, 'provider' | 'model'>, now?: number): boolean {
  return agentExhaustionKeys(agent).some((key) => exhausted.has(key, now))
}

interface ExhaustionEntry {
  /** Epoch ms at which the limit resets; null when unknown (the entry never expires). */
  until: number | null
  /** When the entry was (last) marked. */
  at: number
}

/**
 * Exhaustion keys with an expiry. Entries whose reset time has passed count as not exhausted, so a provider whose
 * usage window reset is usable again. Also remembers which resets were already used to switch back to an earlier
 * fallback candidate, so each reset causes at most one wrap-around.
 */
export class ExhaustionTracker implements ExhaustionLookup {
  private readonly entries = new Map<string, ExhaustionEntry>()
  private readonly wrapped = new Set<string>()

  constructor(permanent: Iterable<string> = [], now = Date.now()) {
    for (const key of permanent) this.mark(key, null, now)
  }

  /** Marks a key exhausted until `until` (null = unknown). An active entry is only ever extended, never shortened. */
  mark(key: string, until: number | null, now = Date.now()): void {
    const prev = this.entries.get(key)
    if (prev && (prev.until === null || prev.until > now)) {
      if (prev.until === null || (until !== null && until <= prev.until)) return
    }
    this.entries.set(key, { until, at: now })
  }

  has(key: string, now = Date.now()): boolean {
    const e = this.entries.get(key)
    return !!e && (e.until === null || e.until > now)
  }

  /** Expiry of a key's entry: undefined when never marked, null when it never expires. */
  expiry(key: string): number | null | undefined {
    return this.entries.get(key)?.until
  }

  isExhausted(agent: Pick<AgentConfig, 'provider' | 'model'>, now = Date.now()): boolean {
    return isExhausted(this, agent, now)
  }

  activeKeys(now = Date.now()): string[] {
    return [...this.entries.keys()].filter((key) => this.has(key, now))
  }

  /**
   * Identifiers of the agent's exhaustion entries that have reset by `now` and were not yet used for a
   * wrap-around. Only entries whose known reset time lay in the future when they were marked qualify.
   */
  resetTokens(agent: Pick<AgentConfig, 'provider' | 'model'>, now = Date.now()): string[] {
    const tokens: string[] = []
    for (const key of agentExhaustionKeys(agent)) {
      const e = this.entries.get(key)
      if (!e || e.until === null || e.until <= e.at || e.until > now) continue
      tokens.push(`${key}@${e.until}`)
    }
    return tokens
  }

  /** True when a reset token was already used to switch back to an earlier candidate. */
  wrappedFor(token: string): boolean {
    return this.wrapped.has(token)
  }

  /** Records that the resets behind these tokens were used for a wrap-around. */
  useResets(tokens: readonly string[]): void {
    for (const t of tokens) this.wrapped.add(t)
  }
}

/** First chain index at or after `from` whose agent is not exhausted at `now`; `chain.length` when none. */
export function nextUsableIndex(
  chain: readonly Pick<AgentConfig, 'provider' | 'model'>[],
  exhausted: ExhaustionLookup,
  from: number,
  now?: number
): number {
  let i = Math.max(0, from)
  while (i < chain.length && isExhausted(exhausted, chain[i], now)) i++
  return i
}

/**
 * Picks the chain entry to continue on after `current` failed (its exhaustion must already be marked).
 * - The next usable entry after `current`, as long as it is a subscription.
 * - Otherwise (no forward entry left, or only paid OpenRouter ahead) the first earlier entry whose limit has
 *   reset since it was marked. With OpenRouter still ahead, only an earlier subscription replaces it.
 *   Each reset is used for at most one wrap-around; entries with an unknown reset time never wrap.
 * - Otherwise the forward OpenRouter entry, or null when nothing in the chain is usable.
 * Entries matching `skip` (e.g. unable to receive this run's input) are never picked.
 */
export function nextFallbackIndex<A extends Pick<AgentConfig, 'provider' | 'model'>>(
  chain: readonly A[],
  tracker: ExhaustionTracker,
  current: number,
  now = Date.now(),
  skip?: (agent: A) => boolean
): { index: number; wrapped: boolean } | null {
  let n = current + 1
  while (n < chain.length && (tracker.isExhausted(chain[n], now) || skip?.(chain[n]))) n++
  const forward = n < chain.length ? n : -1
  if (forward >= 0 && chain[forward].provider !== 'openrouter') return { index: forward, wrapped: false }
  for (let i = 0; i < Math.min(current, chain.length); i++) {
    const a = chain[i]
    if (skip?.(a)) continue
    if (forward >= 0 && a.provider === 'openrouter') continue
    if (tracker.isExhausted(a, now)) continue
    const tokens = tracker.resetTokens(a, now)
    if (!tokens.length || tokens.some((t) => tracker.wrappedFor(t))) continue
    tracker.useResets(tokens)
    return { index: i, wrapped: true }
  }
  return forward >= 0 ? { index: forward, wrapped: false } : null
}

/** Exhaustion key for a classified failure: all of OpenRouter, a single model, or the whole provider. */
export function failureExhaustionKey(
  failure: { scope: 'provider' | 'model' | 'openrouter' },
  agent: Pick<AgentConfig, 'provider' | 'model'>
): string {
  if (failure.scope === 'openrouter') return 'openrouter'
  return failure.scope === 'model' ? modelExhaustionKey(agent) : exhaustionKey(agent)
}

/**
 * Exhaustion keys of subscription quota pools whose cached 5-hour or weekly window is fully used and has not
 * reset yet. Only providers with a successfully read usage status are considered.
 */
export function quotaExhaustedProviders(usage: UsageMap, now: number): string[] {
  return quotaExhaustedUntil(usage, now).map((q) => q.key)
}

type UsageMap = Partial<Record<SubscriptionProvider, Pick<ProviderUsage, 'status' | 'fiveHour' | 'weekly' | 'quotaGroups'>>> | null | undefined

/** A subscription quota pool that is fully used, with the time it becomes usable again (null = unknown). */
export interface QuotaExhaustion {
  key: string
  resetsAt: number | null
}

/**
 * Like {@link quotaExhaustedProviders}, with the time each pool becomes usable again: the latest reset among the
 * full windows that block it (5-hour and/or weekly), or null when any blocking window has no known reset time.
 */
export function quotaExhaustedUntil(usage: UsageMap, now: number): QuotaExhaustion[] {
  if (!usage) return []
  const full = (w: UsageWindow | null | undefined): w is UsageWindow => !!w && w.usedPercent >= 100 && (w.resetsAt === null || w.resetsAt > now)
  const until = (windows: Array<UsageWindow | null | undefined>): QuotaExhaustion['resetsAt'] | undefined => {
    const blocking = windows.filter(full)
    if (!blocking.length) return undefined
    if (blocking.some((w) => w.resetsAt === null)) return null
    return Math.max(...blocking.map((w) => w.resetsAt!))
  }
  return SUBSCRIPTION_ORDER.flatMap((p) => {
    const u = usage[p]
    if (!u || u.status !== 'ok') return []
    const out: QuotaExhaustion[] = []
    const own = until([u.fiveHour, u.weekly])
    if (own !== undefined) out.push({ key: p, resetsAt: own })
    if (p === 'gemini') {
      const group = u.quotaGroups?.find((g) => g.id === 'claude' && (full(g.fiveHour) || full(g.weekly)))
      const agyClaude = group ? until([group.fiveHour, group.weekly]) : undefined
      if (agyClaude !== undefined) out.push({ key: AGY_CLAUDE_QUOTA_KEY, resetsAt: agyClaude })
    }
    return out
  })
}

/**
 * Earliest time one of the given quota pools (exhaustion keys) becomes usable again, from fully used cached
 * windows. A pool is usable once all its full windows have reset. Null when no reset time is known.
 */
export function quotaResetAt(
  usage: Partial<Record<SubscriptionProvider, Pick<ProviderUsage, 'status' | 'fiveHour' | 'weekly' | 'quotaGroups'>>> | null | undefined,
  keys: readonly string[],
  now: number
): number | null {
  if (!usage) return null
  const resets = keys.flatMap((key) => {
    const isAgyClaude = key === AGY_CLAUDE_QUOTA_KEY
    const u = usage[(isAgyClaude ? 'gemini' : key) as SubscriptionProvider]
    if (!u || u.status !== 'ok') return []
    const group = isAgyClaude ? u.quotaGroups?.find((g) => g.id === 'claude') : u
    const full = [group?.fiveHour, group?.weekly].filter((w): w is UsageWindow => !!w && w.usedPercent >= 100)
    const times = full.map((w) => w.resetsAt).filter((t): t is number => t !== null && t > now)
    return times.length && times.length === full.length ? [Math.max(...times)] : []
  })
  return resets.length ? Math.min(...resets) : null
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
  /** The user explicitly chose this exact (OpenRouter) agent; keep it first even when subscriptions are available. */
  pinned?: boolean
}

/**
 * Ordered agents to try. OpenRouter is a paid last resort: every subscription candidate comes before any
 * OpenRouter candidate.
 * - Subscription primary: the agent, configured same-tier subscription workers (priority order), the same-tier
 *   model of the remaining subscription providers (Claude → Codex → Gemini → Cursor), a top-tier model of each
 *   subscription, then same-tier OpenRouter workers and global OpenRouter models for the role's tier
 *   (never for image generators).
 * - OpenRouter primary, pinned or without any configured subscription provider: the agent first, its configured
 *   tier workers, then top-tier subscription models; never other global OpenRouter models.
 * - OpenRouter primary, unpinned, with configured subscription providers: subscription candidates first
 *   (so chain[0] is not the passed agent), then the OpenRouter agent and other OpenRouter workers of its tier.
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
  const isOr = agent.provider === 'openrouter'
  const roster = role !== 'imageGenerator' ? (opts?.workers ?? []) : []

  const configured = new Set<SubscriptionProvider>()
  for (const w of opts?.workers ?? []) if (w.provider !== 'openrouter') configured.add(w.provider)
  const subFirst = isOr && !opts?.pinned && configured.size > 0

  const chain: AgentConfig[] = []
  const seen = new Set<string>()
  const coveredSub = new Set<SubscriptionProvider>()

  const push = (candidate: AgentConfig) => {
    const key = `${candidate.provider}:${candidate.model}`
    if (seen.has(key)) return
    seen.add(key)
    // agy's Claude models have their own quota, so they don't stand in for the Gemini tier target.
    if (candidate.provider !== 'openrouter' && !isAgyClaudeModel(candidate)) coveredSub.add(candidate.provider)
    chain.push(candidate)
  }
  const rosterTier = (w: AgentConfig) => (w.tier ?? 'standard') === poolTier
  const pushRoster = (orOnly: boolean) => {
    for (const w of roster) {
      if (!rosterTier(w) || (w.provider === 'openrouter') !== orOnly) continue
      if (orOnly && opts?.canUseOpenRouter && !opts.canUseOpenRouter(w.model)) continue
      push(w)
    }
  }

  if (!subFirst) push(agent)

  if (!isOr || subFirst) {
    pushRoster(false)
    for (const p of SUBSCRIPTION_ORDER) {
      if ((!isOr || configured.has(p)) && !coveredSub.has(p)) push(toAgent(TIER_TARGETS[p][cap], agent.tier))
    }
    for (const p of SUBSCRIPTION_ORDER) if (!isOr || configured.has(p)) push(toAgent(TIER_TARGETS[p].hard, agent.tier))
    if (subFirst) {
      push(agent)
      pushRoster(true)
    } else {
      pushRoster(true)
      if (role !== 'imageGenerator') for (const c of openRouter(orTier)) push(c)
    }
    return chain
  }

  // Pinned OpenRouter primary, or no subscription configured: the agent first, then tier workers, then top tiers.
  pushRoster(false)
  pushRoster(true)
  for (const p of SUBSCRIPTION_ORDER) push(toAgent(TIER_TARGETS[p].hard, agent.tier))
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
