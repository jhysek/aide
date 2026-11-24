import { TIERS, type AgentConfig, type Tier } from '@shared/types'

/** Picks a worker for `tier`, falling back to the next more capable tier, then less capable. */
export function pickWorker(workers: AgentConfig[], tier: Tier, suggested?: number): { worker: AgentConfig; index: number } {
  if (!workers.length) throw new Error('No workers configured for this project')
  const order = TIERS.map((t) => t.id)
  const start = order.indexOf(tier)
  const candidates = [...order.slice(start), ...order.slice(0, start).reverse()]
  for (const t of candidates) {
    const matches = workers.map((w, i) => ({ w, i })).filter(({ w }) => (w.tier ?? 'standard') === t)
    if (!matches.length) continue
    // OpenRouter is a paid fallback: prefer a subscription worker within the tier.
    const subs = matches.filter(({ w }) => w.provider !== 'openrouter')
    const pool = subs.length ? subs : matches
    const chosen = pool.find(({ i }) => i === suggested) ?? pool[0]
    return { worker: chosen.w, index: chosen.i }
  }
  return { worker: workers[0], index: 0 }
}

const NATIVE_FAMILIES: readonly string[] = ['claude', 'codex', 'gemini', 'cursor']

/**
 * Prefers a reviewer from a different native model family than the worker to reduce shared blind spots.
 * Candidates come from the configured workers (hard tier first, then standard); light/trivial are never used.
 */
export function reviewerFor(reviewer: AgentConfig, worker: AgentConfig, workers: AgentConfig[], enabled: boolean): AgentConfig {
  if (!enabled) return reviewer
  if (!NATIVE_FAMILIES.includes(worker.provider) || !NATIVE_FAMILIES.includes(reviewer.provider)) return reviewer
  if (reviewer.provider !== worker.provider) return reviewer
  const others = workers.filter((w) => NATIVE_FAMILIES.includes(w.provider) && w.provider !== worker.provider)
  return others.find((w) => w.tier === 'hard') ?? others.find((w) => (w.tier ?? 'standard') === 'standard') ?? reviewer
}
