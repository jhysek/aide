import { describe, expect, it } from 'vitest'
import { fallbackAgent, isUsageLimitError } from '../src/main/agents/fallback'

const fail = (errorMessage: string, extra = {}) => ({ isError: true, cancelled: false, errorMessage, finalText: '', ...extra })

describe('fallbackAgent', () => {
  it('maps both directions', () => {
    const pairs = [
      ['claude', 'claude-opus-5-5', 'codex', 'gpt-6.1-sol'],
      ['claude', 'claude-sonnet-5-5', 'codex', 'gpt-6.1-terra'],
      ['claude', 'claude-haiku-5-5', 'codex', 'gpt-6-luna']
    ] as const
    for (const [p1, m1, p2, m2] of pairs) {
      expect(fallbackAgent({ provider: p1, model: m1 })).toMatchObject({ provider: p2, model: m2 })
      expect(fallbackAgent({ provider: p2, model: m2 })).toMatchObject({ provider: p1, model: m1 })
    }
  })
  it('maps Fable to Sol, keeps tier, null for unknown', () => {
    expect(fallbackAgent({ provider: 'claude', model: 'claude-fable-5-2', tier: 'hard' as any })).toMatchObject({
      model: 'gpt-6.1-sol',
      label: 'Sol 6.1',
      tier: 'hard'
    })
    expect(fallbackAgent({ provider: 'codex', model: 'custom' })).toBeNull()
    expect(fallbackAgent({ provider: 'openrouter', model: 'openai/gpt-6.1-sol' })).toBeNull()
  })
})

describe('isUsageLimitError', () => {
  it('detects limit messages', () => {
    for (const m of [
      'Claude AI usage limit reached|1794794400',
      "You've hit your limit · resets 3pm",
      "You've hit your usage limit. Upgrade to Pro…",
      '429 Too Many Requests'
    ])
      expect(isUsageLimitError(fail(m))).toBe(true)
    expect(isUsageLimitError(fail('x', { rateLimited: true }))).toBe(true)
    expect(isUsageLimitError({ isError: true, cancelled: false, finalText: 'usage limit reached' })).toBe(true)
  })
  it('ignores other failures', () => {
    expect(isUsageLimitError(fail('OpenRouter weekly budget exhausted, limit reached'))).toBe(false)
    expect(isUsageLimitError(fail('limit reached', { budgetRefused: true }))).toBe(false)
    expect(isUsageLimitError(fail('TypeError: x is undefined'))).toBe(false)
    expect(isUsageLimitError(fail('claude exited with 1'))).toBe(false)
    expect(isUsageLimitError(fail('usage limit', { cancelled: true }))).toBe(false)
    expect(isUsageLimitError({ ...fail('usage limit'), isError: false })).toBe(false)
  })
})
