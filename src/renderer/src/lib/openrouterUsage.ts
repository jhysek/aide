import type { OpenRouterBudget } from '../../../shared/openrouter'

export function isExhausted(b: OpenRouterBudget): boolean {
  return b.remainingUsd === 0 || b.limitUsd === 0
}

/** Share of the weekly budget used, or null when unlimited. Reserved money counts against the budget (as in remainingUsd). */
export function budgetPercent(b: OpenRouterBudget): number | null {
  if (isExhausted(b)) return 100
  if (b.limitUsd === null) return null
  const pct = ((b.spentUsd + b.reservedUsd) / b.limitUsd) * 100
  return Math.min(100, Math.max(0, pct))
}

export function formatUsd(v: number): string {
  return v > 0 && v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`
}
