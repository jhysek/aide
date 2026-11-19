import type { AgentConfig, AgentRole, Tier } from '@shared/types'
import type { AgentResult } from './types'

interface Target {
  provider: AgentConfig['provider']
  model: string
  label: string
}

const SOL: Target = { provider: 'codex', model: 'gpt-6.1-sol', label: 'Sol 6.1' }
const TERRA: Target = { provider: 'codex', model: 'gpt-6.1-terra', label: 'Terra 6.1' }
const LUNA: Target = { provider: 'codex', model: 'gpt-6-luna', label: 'Luna 6' }
const OPUS: Target = { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5' }
const SONNET: Target = { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }
const HAIKU: Target = { provider: 'claude', model: 'claude-haiku-5-5', label: 'Haiku 5.5' }

const PAIRS: Record<string, Target> = {
  'claude:claude-opus-5-5': SOL,
  'claude:claude-sonnet-5-5': TERRA,
  'claude:claude-haiku-5-5': LUNA,
  'claude:claude-fable-5-2': SOL,
  'codex:gpt-6.1-sol': OPUS,
  'codex:gpt-6.1-terra': SONNET,
  'codex:gpt-6-luna': HAIKU
}

/** The analogous model on the other provider, or null when there is no pair. */
export function fallbackAgent(agent: AgentConfig): AgentConfig | null {
  const t = PAIRS[`${agent.provider}:${agent.model}`]
  return t ? { provider: t.provider, model: t.model, label: t.label, tier: agent.tier } : null
}

/**
 * Ordered agents to try: the agent itself, its pair on the other provider, then OpenRouter
 * models of the role's tier. OpenRouter agents and the image generator get no OpenRouter fallback.
 */
export function fallbackChain(agent: AgentConfig, role: AgentRole, openRouter: (tier: Tier) => AgentConfig[]): AgentConfig[] {
  if (agent.provider === 'openrouter') return [agent]
  const chain = [agent]
  const pair = fallbackAgent(agent)
  if (pair) chain.push(pair)
  if (role !== 'imageGenerator') {
    const tier: Tier = role === 'orchestrator' ? 'hard' : role === 'reviewer' ? 'standard' : agent.tier ?? 'standard'
    chain.push(...openRouter(tier))
  }
  return chain
}

const LIMIT_RE =
  /usage limit|rate[ _-]?limit|hit your (?:usage )?limit|limit reached|limit will reset|out of (?:credits|tokens)|quota|\b429\b|too many requests/i

/** True when a failed run looks like it hit the provider's usage / rate limit. */
export function isUsageLimitError(
  res: Pick<AgentResult, 'isError' | 'cancelled' | 'errorMessage' | 'finalText'> & { rateLimited?: boolean; budgetRefused?: boolean }
): boolean {
  if (res.cancelled || !res.isError || res.budgetRefused || /aide_budget_exhausted|OpenRouter weekly budget/i.test(res.errorMessage ?? '')) return false
  if (res.rateLimited) return true
  // finalText is the agent's own prose on Codex, so only consult it when there is no error message.
  return LIMIT_RE.test(res.errorMessage || res.finalText || '')
}
