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
    const chosen = matches.find(({ i }) => i === suggested) ?? matches[0]
    return { worker: chosen.w, index: chosen.i }
  }
  return { worker: workers[0], index: 0 }
}
