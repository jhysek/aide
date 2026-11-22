import { describe, expect, it } from 'vitest'
import { budgetPercent, formatUsd, isExhausted } from '../src/renderer/src/lib/openrouterUsage'
import type { OpenRouterBudget } from '../src/shared/openrouter'

const base: OpenRouterBudget = {
  limitUsd: 10,
  spentUsd: 2,
  reservedUsd: 0.5,
  remainingUsd: 7.5,
  weekStartsAt: 0,
  resetsAt: 1,
  pendingRequests: 0,
  priorReservedUsd: 0
}

describe('openrouter usage helpers', () => {
  it('unlimited has no percent', () => {
    expect(budgetPercent({ ...base, limitUsd: null, remainingUsd: null })).toBeNull()
  })
  it('calculates billed spending without reservations', () => {
    expect(budgetPercent(base)).toBe(20)
    expect(budgetPercent({
      ...base,
      limitUsd: 5,
      spentUsd: 0.0029,
      reservedUsd: 4.8,
      remainingUsd: 0.1971
    })).toBeCloseTo(0.058)
  })
  it('keeps reservation exhaustion separate from spending percent', () => {
    expect(isExhausted({ ...base, remainingUsd: 0 })).toBe(true)
    expect(budgetPercent({ ...base, reservedUsd: 8, remainingUsd: 0 })).toBe(20)
  })
  it('handles zero limits and clamps spending', () => {
    expect(isExhausted({ ...base, limitUsd: 0, remainingUsd: 0 })).toBe(true)
    expect(budgetPercent({ ...base, limitUsd: 0, remainingUsd: 0 })).toBe(100)
    expect(budgetPercent({ ...base, spentUsd: -1 })).toBe(0)
    expect(budgetPercent({ ...base, spentUsd: 11 })).toBe(100)
  })
  it('formats tiny amounts', () => {
    expect(formatUsd(0.00123)).toBe('$0.0012')
    expect(formatUsd(0)).toBe('$0.00')
    expect(formatUsd(1.234)).toBe('$1.23')
  })
})
