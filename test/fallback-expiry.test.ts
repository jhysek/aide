import { afterEach, describe, expect, it } from 'vitest'
import type { AgentConfig } from '../src/shared/types'
import {
  classifyFallbackFailure,
  createExhaustionTracker,
  ExhaustionTracker,
  failureExpiry,
  isExhausted,
  nextFallbackIndex,
  nextUsableIndex,
  parseResetTime,
  quotaExhaustedUntil,
  recordFallbackFailure,
  resetSessionUnavailableModels,
  sessionUnavailableModelKeys
} from '../src/main/agents/fallback'

const at = (iso: string) => Date.parse(iso)
const MIN = 60_000
const opus: AgentConfig = { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5' }
const sonnet: AgentConfig = { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }
const sol: AgentConfig = { provider: 'codex', model: 'gpt-6.1-sol' }
const neon: AgentConfig = { provider: 'gemini', model: 'gemini-4-neon-high' }
const grok: AgentConfig = { provider: 'cursor', model: 'grok-4.7-high' }
const or = (model: string): AgentConfig => ({ provider: 'openrouter', model })

afterEach(() => resetSessionUnavailableModels())

describe('ExhaustionTracker', () => {
  it('blocks provider, model and OpenRouter keys until their expiry; null never expires', () => {
    const t = new ExhaustionTracker([], 0)
    t.mark('claude', 1000, 0)
    t.mark('cursor:grok-4.7-high', null, 0)
    t.mark('openrouter', 5000, 0)
    expect(t.isExhausted(opus, 999)).toBe(true)
    expect(t.isExhausted(sonnet, 999)).toBe(true)
    expect(t.isExhausted(opus, 1000)).toBe(false)
    expect(isExhausted(t, opus, 1000)).toBe(false)
    expect(t.isExhausted(grok, 10 ** 12)).toBe(true)
    expect(t.isExhausted({ provider: 'cursor', model: 'composer-2.5' }, 0)).toBe(false)
    expect(t.isExhausted(or('x/a'), 4999)).toBe(true)
    expect(t.isExhausted(or('x/a'), 5000)).toBe(false)
    expect(t.activeKeys(2000).sort()).toEqual(['cursor:grok-4.7-high', 'openrouter'])
    // Plain sets keep working
    expect(isExhausted(new Set(['codex']), sol)).toBe(true)
  })

  it('only extends an active entry and replaces an expired one', () => {
    const t = new ExhaustionTracker([], 0)
    t.mark('claude', 1000, 0)
    t.mark('claude', 500, 100)
    expect(t.expiry('claude')).toBe(1000)
    t.mark('claude', 3000, 200)
    expect(t.expiry('claude')).toBe(3000)
    t.mark('claude', null, 300)
    expect(t.expiry('claude')).toBeNull()
    t.mark('claude', 9000, 400)
    expect(t.expiry('claude')).toBeNull()
    const u = new ExhaustionTracker([], 0)
    u.mark('gemini', 1000, 0)
    u.mark('gemini', 1500, 1200) // expired entry: a later limit with a shorter expiry replaces it
    expect(u.expiry('gemini')).toBe(1500)
    expect(u.isExhausted(neon, 1300)).toBe(true)
  })
})

describe('parseResetTime', () => {
  const prague10_09 = at('2026-11-27T09:09:00Z') // 10:09 CET
  it('parses a wall-clock reset in the named IANA zone, as the next occurrence', () => {
    expect(parseResetTime("You've hit your usage limit · resets 12:20pm (Europe/Prague)", prague10_09)).toBe(at('2026-11-27T11:20:00Z'))
    // After 12:20 Prague time the next occurrence is tomorrow
    expect(parseResetTime('resets 12:20pm (Europe/Prague)', at('2026-11-27T12:00:00Z'))).toBe(at('2026-11-28T11:20:00Z'))
    // Summer time (CEST, UTC+2)
    expect(parseResetTime('resets 12:20pm (Europe/Prague)', at('2026-07-01T08:00:00Z'))).toBe(at('2026-07-01T10:20:00Z'))
    expect(parseResetTime('Your limit will reset at 5pm (America/New_York).', prague10_09)).toBe(at('2026-11-27T22:00:00Z'))
    expect(parseResetTime('resets 14:30 (UTC)', prague10_09)).toBe(at('2026-11-27T14:30:00Z'))
    expect(parseResetTime('resets 12am (Europe/Prague)', prague10_09)).toBe(at('2026-11-27T23:00:00Z'))
    expect(parseResetTime('Weekly limit reached · resets Dec 3, 5pm (Europe/Prague)', prague10_09)).toBe(at('2026-12-03T16:00:00Z'))
  })
  it('uses the given zone, or the local zone, when the message names none', () => {
    expect(parseResetTime('resets 3pm', prague10_09, 'Europe/Prague')).toBe(at('2026-11-27T14:00:00Z'))
    expect(parseResetTime('resets 3pm (Not/AZone)', prague10_09, 'Europe/Prague')).toBe(at('2026-11-27T14:00:00Z'))
    const local = parseResetTime('resets 3pm', prague10_09)!
    expect(local).toBeGreaterThan(prague10_09)
    expect(local - prague10_09).toBeLessThanOrEqual(24 * 60 * MIN)
    expect(new Date(local).getHours()).toBe(15)
  })
  it('parses relative durations', () => {
    const now = 1_000_000
    expect(parseResetTime('Resets in 32m48s', now)).toBe(now + 32 * MIN + 48_000)
    expect(parseResetTime('Rate limited, try again in 1h 5m.', now)).toBe(now + 65 * MIN)
    expect(parseResetTime('Quota exceeded, retry in 45s', now)).toBe(now + 45_000)
    expect(parseResetTime('Your quota will reset after 2 hours and 30 minutes', now)).toBe(now + 150 * MIN)
    expect(parseResetTime('Please retry in 1.5s', now)).toBe(now + 1500)
  })
  it('parses the ISO date of the OpenRouter weekly-budget refusal', () => {
    const msg = "OpenRouter weekly budget exhausted or insufficient for this request's maximum charge ($0.010000). Spent and pending requests share the limit across all projects. Adjust OpenRouter settings or wait until 2026-12-01T00:00:00.000Z."
    expect(parseResetTime(msg, 0)).toBe(at('2026-12-01T00:00:00.000Z'))
  })
  it('returns null when nothing parses', () => {
    expect(parseResetTime('Claude AI usage limit reached', 0)).toBeNull()
    expect(parseResetTime('resets 5 times', 0)).toBeNull()
    expect(parseResetTime('', 0)).toBeNull()
    expect(parseResetTime(undefined, 0)).toBeNull()
  })
})

describe('quotaExhaustedUntil', () => {
  const now = 1000
  const ok = (fiveHour: any, weekly: any = null, quotaGroups?: any) => ({ status: 'ok' as const, fiveHour, weekly, quotaGroups })
  it('reports the latest reset among the full windows that block a pool', () => {
    expect(quotaExhaustedUntil({
      claude: ok({ usedPercent: 100, resetsAt: 2000 }, { usedPercent: 100, resetsAt: 9000 }),
      codex: ok({ usedPercent: 100, resetsAt: 3000 }, { usedPercent: 40, resetsAt: 9000 }),
      cursor: ok({ usedPercent: 100, resetsAt: 3000 }, { usedPercent: 100, resetsAt: null })
    }, now)).toEqual([
      { key: 'claude', resetsAt: 9000 },
      { key: 'codex', resetsAt: 3000 },
      { key: 'cursor', resetsAt: null }
    ])
  })
  it('uses the agy Claude quota group for the gemini/claude pool', () => {
    expect(quotaExhaustedUntil({
      gemini: ok({ usedPercent: 10, resetsAt: 2000 }, null, [{ id: 'claude', label: 'Claude', fiveHour: { usedPercent: 100, resetsAt: 4000 }, weekly: { usedPercent: 100, resetsAt: 500 } }])
    }, now)).toEqual([{ key: 'gemini/claude', resetsAt: 4000 }])
  })
})

describe('failureExpiry and session memory', () => {
  const limit = (errorMessage: string) => ({ isError: true, cancelled: false, errorMessage, finalText: '' })
  it('prefers the cached usage reset, then the error message, else null', () => {
    const res = limit('usage limit · resets in 30m')
    const failure = classifyFallbackFailure(res)!
    expect(failureExpiry(failure, opus, res, [{ key: 'claude', resetsAt: 777 * MIN }], 0)).toBe(777 * MIN)
    expect(failureExpiry(failure, opus, res, [{ key: 'claude', resetsAt: null }, { key: 'codex', resetsAt: 5 }], 0)).toBe(30 * MIN)
    expect(failureExpiry(failure, opus, limit('Usage limit reached'), [], 0)).toBeNull()
    const model = limit('Grok 4.7 is not on your plan. Switch to an included model')
    expect(failureExpiry(classifyFallbackFailure(model)!, grok, model, [], 0)).toBeNull()
  })
  it('remembers model-unavailable failures for later trackers in this app session', () => {
    const res = { isError: true, cancelled: false, errorMessage: 'Switch to an included model', finalText: '' }
    const failure = classifyFallbackFailure(res)!
    expect(failure.scope).toBe('model')
    recordFallbackFailure(new ExhaustionTracker(), failure, grok, res, [], 0)
    expect(sessionUnavailableModelKeys()).toEqual(['cursor:grok-4.7-high'])
    const next = createExhaustionTracker()
    expect(next.isExhausted(grok)).toBe(true)
    expect(next.isExhausted({ provider: 'cursor', model: 'auto' })).toBe(false)
    resetSessionUnavailableModels()
    expect(createExhaustionTracker().isExhausted(grok)).toBe(false)
  })
  it('records refreshed usage alongside the failure', () => {
    const t = new ExhaustionTracker([], 0)
    const res = limit('usage limit reached')
    recordFallbackFailure(t, classifyFallbackFailure(res)!, neon, res, [{ key: 'claude', resetsAt: 500 }], 0)
    expect(t.expiry('gemini')).toBeNull()
    expect(t.expiry('claude')).toBe(500)
  })
})

describe('nextFallbackIndex', () => {
  const chain = [opus, sol, neon, or('x/a')]
  it('moves forward to the next usable subscription', () => {
    const t = new ExhaustionTracker([], 0)
    t.mark('claude', 1000, 0)
    expect(nextUsableIndex(chain, t, 0, 0)).toBe(1)
    expect(nextFallbackIndex(chain, t, 0, 0)).toEqual({ index: 1, wrapped: false })
  })
  it('prefers an earlier subscription whose limit has reset over paid OpenRouter', () => {
    const t = new ExhaustionTracker([], 0)
    t.mark('claude', 1000, 0)
    t.mark('codex', null, 0)
    t.mark('gemini', null, 2000)
    expect(nextFallbackIndex(chain, t, 2, 2000)).toEqual({ index: 0, wrapped: true })
    // That reset is used up: next time OpenRouter is next
    t.mark('claude', null, 2500)
    expect(nextFallbackIndex(chain, t, 0, 2500)).toEqual({ index: 3, wrapped: false })
  })
  it('wraps to the first reset entry when nothing is left ahead, once per reset', () => {
    const subs = [opus, sol, neon]
    const t = new ExhaustionTracker([], 0)
    t.mark('claude', 1000, 0)
    t.mark('codex', null, 0)
    t.mark('gemini', null, 1500)
    expect(nextFallbackIndex(subs, t, 2, 1200)).toEqual({ index: 0, wrapped: true })
    // Claude fails again with the same (already used) reset → no second wrap
    t.mark('claude', 1000, 1300)
    expect(nextFallbackIndex(subs, t, 0, 1300)).toBeNull()
    // A new, later limit that resets again allows one more wrap
    t.mark('claude', 4000, 1300)
    expect(nextFallbackIndex(subs, t, 2, 5000)).toEqual({ index: 0, wrapped: true })
    expect(nextFallbackIndex(subs, t, 2, 5000)).toBeNull()
  })
  it('never wraps for unknown or already-passed reset times', () => {
    const subs = [opus, neon]
    const t = new ExhaustionTracker([], 0)
    t.mark('claude', 100, 200) // expiry already in the past when marked
    t.mark('gemini', null, 200)
    expect(t.isExhausted(opus, 300)).toBe(false)
    expect(nextFallbackIndex(subs, t, 1, 300)).toBeNull()
    const u = new ExhaustionTracker([], 0)
    u.mark('claude', null, 0)
    u.mark('gemini', null, 0)
    expect(nextFallbackIndex(subs, u, 1, 10 ** 12)).toBeNull()
  })
})
