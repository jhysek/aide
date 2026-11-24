import { describe, expect, it } from 'vitest'
import { claudeTokenState, normalizeAgyUsage, normalizeClaudeUsage, normalizeCodexApiUsage, normalizeCodexRateLimits } from '../src/main/usage'

describe('normalizeClaudeUsage', () => {
  it('maps windows, handles missing resets_at and clamps', () => {
    const w = normalizeClaudeUsage({
      five_hour: { utilization: 42.5, resets_at: '2026-01-01T10:00:00Z' },
      seven_day: { utilization: '130', resets_at: null }
    })
    expect(w.fiveHour).toEqual({ usedPercent: 42.5, resetsAt: Date.parse('2026-01-01T10:00:00Z') })
    expect(w.weekly).toEqual({ usedPercent: 100, resetsAt: null })
  })
})

describe('normalizeCodexApiUsage', () => {
  it('assigns windows by limit_window_seconds', () => {
    const w = normalizeCodexApiUsage(
      {
        plan_type: 'plus',
        rate_limit: {
          primary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: 2000 },
          secondary_window: { used_percent: 55, limit_window_seconds: 18000, reset_after_seconds: 60 }
        }
      },
      1_000_000
    )
    expect(w.plan).toBe('plus')
    expect(w.weekly?.usedPercent).toBe(10)
    expect(w.weekly?.resetsAt).toBe(2_000_000)
    expect(w.fiveHour?.usedPercent).toBe(55)
    expect(w.fiveHour?.resetsAt).toBe(1_060_000)
  })
})

describe('normalizeCodexRateLimits', () => {
  const ts = Date.parse('2026-01-01T00:00:00Z')
  it('anchors resets_in_seconds to the event timestamp', () => {
    const w = normalizeCodexRateLimits(
      { primary: { used_percent: 20, window_minutes: 300, resets_in_seconds: 3600 }, secondary: { used_percent: 5, window_minutes: 10080, resets_in_seconds: 86400 } },
      ts,
      ts + 1000
    )
    expect(w.fiveHour?.resetsAt).toBe(ts + 3_600_000)
    expect(w.weekly?.resetsAt).toBe(ts + 86_400_000)
  })
  it('shows rolled-over windows as 0%', () => {
    const w = normalizeCodexRateLimits({ primary: { used_percent: 80, window_minutes: 300, resets_in_seconds: 60 } }, ts, ts + 3_600_000)
    expect(w.fiveHour).toMatchObject({ usedPercent: 0, resetsAt: null })
    expect(w.weekly).toBeNull()
  })
})

describe('normalizeAgyUsage', () => {
  it('converts Gemini Models remaining_fraction buckets into usedPercent windows', () => {
    const w = normalizeAgyUsage({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.96, reset_time: '2026-11-27T08:54:14Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: '2026-11-20T13:54:14Z' }
              ]
            }
          ]
        }
      }
    })
    expect(w.fiveHour?.usedPercent).toBeCloseTo(15)
    expect(w.fiveHour?.resetsAt).toBe(Date.parse('2026-11-20T13:54:14Z'))
    expect(w.weekly?.usedPercent).toBeCloseTo(4)
    expect(w.weekly?.resetsAt).toBe(Date.parse('2026-11-27T08:54:14Z'))
  })
})

describe('garbage input', () => {
  it('returns nulls', () => {
    for (const g of [null, undefined, 'x', 5, [], {}]) {
      expect(normalizeClaudeUsage(g)).toEqual({ fiveHour: null, weekly: null })
      expect(normalizeCodexApiUsage(g)).toEqual({ fiveHour: null, weekly: null })
      expect(normalizeCodexRateLimits(g, 0)).toEqual({ fiveHour: null, weekly: null })
      expect(normalizeAgyUsage(g)).toEqual({ fiveHour: null, weekly: null })
    }
  })
})

describe('claudeTokenState', () => {
  const now = 1_000_000
  it('classifies credentials', () => {
    expect(claudeTokenState(null, now)).toBe('missing')
    expect(claudeTokenState({}, now)).toBe('missing')
    expect(claudeTokenState({ accessToken: 't' }, now)).toBe('valid')
    expect(claudeTokenState({ accessToken: 't', expiresAt: now + 1 }, now)).toBe('valid')
    expect(claudeTokenState({ accessToken: 't', expiresAt: now - 1, refreshToken: 'r' }, now)).toBe('stale')
    expect(claudeTokenState({ accessToken: 't', expiresAt: now - 1 }, now)).toBe('expired')
    expect(claudeTokenState({ accessToken: 't', expiresAt: now - 1, refreshToken: '' }, now)).toBe('expired')
  })
})
