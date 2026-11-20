import { TIERS, type AgentConfig, type Tier } from '@shared/types'
import { pickWorker } from './routing'

const ORDER: Tier[] = TIERS.map((t) => t.id)
const rank = (t: Tier): number => ORDER.indexOf(t)

export function escalatedTier(tier: Tier): Tier | null {
  if (tier === 'trivial' || tier === 'light') return 'standard'
  if (tier === 'standard') return 'hard'
  return null
}

export function pickEscalatedWorker(workers: AgentConfig[], current: AgentConfig): { worker: AgentConfig; from: Tier; to: Tier } | null {
  if (!workers.some((x) => x.provider === current.provider && x.model === current.model)) return null
  const from = current.tier ?? 'standard'
  const target = escalatedTier(from)
  if (!target || !workers.length) return null
  const picked = pickWorker(workers, target).worker
  const to = picked.tier ?? 'standard'
  if (rank(to) <= rank(from)) return null
  if (picked.provider === current.provider && picked.model === current.model && to === from) return null
  return { worker: picked, from, to }
}

export interface LedgerEntry { text: string; status: 'new' | 'repeated'; firstSeenRound?: number }

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
}

function similar(a: string, b: string): boolean {
  const na = normalize(a)
  const nb = normalize(b)
  if (na === nb) return true
  const ta = new Set(na.split(' ').filter(Boolean))
  const tb = new Set(nb.split(' ').filter(Boolean))
  if (!ta.size || !tb.size) return false
  let inter = 0
  for (const t of ta) if (tb.has(t)) inter++
  return inter / (ta.size + tb.size - inter) >= 0.6
}

export function findingsLedger(history: string[][], current: string[]): LedgerEntry[] {
  return current.map((text) => {
    const idx = history.findIndex((round) => round.some((f) => similar(f, text)))
    return idx >= 0 ? { text, status: 'repeated', firstSeenRound: idx + 1 } : { text, status: 'new' }
  })
}

export function resolvedFindings(history: string[][], current: string[]): string[] {
  const prev = history.at(-1) ?? []
  return prev.filter((f) => !current.some((c) => similar(f, c)))
}

export function shouldEscalate(opts: { enabled: boolean; fixesCompleted: number; manualWorker: boolean; orchestratorExecutor: boolean }): boolean {
  return opts.enabled && opts.fixesCompleted >= 1 && !opts.manualWorker && !opts.orchestratorExecutor
}
