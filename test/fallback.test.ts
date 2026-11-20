import { describe, expect, it } from 'vitest'
import { exhaustionKey, fallbackAgent, fallbackChain, isUnavailableError, isUsageLimitError } from '../src/main/agents/fallback'
import { inferredModelTier, roleFallbackOpenRouterTier, roleFallbackPoolTier, selectOpenRouterFallbacks } from '../src/shared/fallback'

const fail = (errorMessage: string, extra = {}) => ({ isError: true, cancelled: false, errorMessage, finalText: '', ...extra })

describe('fallbackAgent', () => {
  it('maps Claude ↔ Codex and Gemini → Claude', () => {
    const pairs = [
      ['claude', 'claude-opus-5-5', 'codex', 'gpt-6.1-sol'],
      ['claude', 'claude-sonnet-5-5', 'codex', 'gpt-6.1-terra'],
      ['claude', 'claude-haiku-5-5', 'codex', 'gpt-6-luna']
    ] as const
    for (const [p1, m1, p2, m2] of pairs) {
      expect(fallbackAgent({ provider: p1, model: m1 })).toMatchObject({ provider: p2, model: m2 })
      expect(fallbackAgent({ provider: p2, model: m2 })).toMatchObject({ provider: p1, model: m1 })
    }
    expect(fallbackAgent({ provider: 'gemini', model: 'gemini-4-neon-high' })).toMatchObject({ provider: 'claude', model: 'claude-opus-5-5' })
    expect(fallbackAgent({ provider: 'gemini', model: 'gemini-4-neon-medium' })).toMatchObject({ provider: 'claude', model: 'claude-sonnet-5-5' })
    expect(fallbackAgent({ provider: 'gemini', model: 'gemini-3.8-flash-low' })).toMatchObject({ provider: 'claude', model: 'claude-haiku-5-5' })
  })
  it('maps Fable to Sol, keeps tier, null for unknown or openrouter', () => {
    expect(fallbackAgent({ provider: 'claude', model: 'claude-fable-5-2', tier: 'hard' as any })).toMatchObject({
      model: 'gpt-6.1-sol',
      label: 'Sol 6.1',
      tier: 'hard'
    })
    expect(fallbackAgent({ provider: 'codex', model: 'custom' })).toBeNull()
    expect(fallbackAgent({ provider: 'openrouter', model: 'openai/gpt-6.1-sol' })).toBeNull()
  })
})

describe('exhaustionKey', () => {
  it('groups subscription providers by provider and OpenRouter by model', () => {
    expect(exhaustionKey({ provider: 'claude', model: 'claude-opus-5-5' })).toBe('claude')
    expect(exhaustionKey({ provider: 'claude', model: 'claude-sonnet-5-5' })).toBe('claude')
    expect(exhaustionKey({ provider: 'codex', model: 'gpt-6.1-sol' })).toBe('codex')
    expect(exhaustionKey({ provider: 'gemini', model: 'gemini-4-neon-high' })).toBe('gemini')
    expect(exhaustionKey({ provider: 'openrouter', model: 'x/a' })).toBe('openrouter:x/a')
    expect(exhaustionKey({ provider: 'openrouter', model: 'x/b' })).toBe('openrouter:x/b')
  })
})

describe('isUsageLimitError', () => {
  it('detects limit messages', () => {
    for (const m of [
      'Claude AI usage limit reached|1794794400',
      "You've hit your limit · resets 3pm",
      "You've hit your usage limit. Upgrade to Pro…",
      '429 Too Many Requests',
      'RESOURCE_EXHAUSTED: model capacity exhausted',
      'Quota exceeded for quota metric'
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

describe('isUnavailableError', () => {
  it('detects missing CLI and unauthenticated errors', () => {
    for (const m of [
      'Failed to start agy: spawn agy ENOENT',
      "sandbox-exec: execvp() of 'agy' failed: No such file or directory",
      'Not logged in. Please login first.',
      'Authentication required',
      'UNAUTHENTICATED: missing credentials'
    ])
      expect(isUnavailableError(fail(m))).toBe(true)
  })
  it('ignores normal failures, cancellations and budget refusals', () => {
    expect(isUnavailableError(fail('TypeError: x is undefined'))).toBe(false)
    expect(isUnavailableError(fail('Failed to start agy: spawn agy ENOENT', { cancelled: true }))).toBe(false)
    expect(isUnavailableError(fail('not logged in', { budgetRefused: true }))).toBe(false)
    expect(isUnavailableError({ ...fail('ENOENT'), isError: false })).toBe(false)
  })
})

describe('fallbackChain', () => {
  const or = (model: string) => ({ provider: 'openrouter' as const, model, tier: 'standard' as const })
  const opus = { provider: 'claude' as const, model: 'claude-opus-5-5' }
  it('goes Claude → Codex → Gemini → OpenRouter in tier order', () => {
    const seen: string[] = []
    const chain = fallbackChain({ ...opus, tier: 'light' }, 'worker', (t) => { seen.push(t); return [or('x/a'), or('x/b')] })
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'gemini:gemini-4-neon-high',
      'openrouter:x/a',
      'openrouter:x/b'
    ])
    expect(seen).toEqual(['light'])
  })
  it('maps standard and trivial tiers across Claude, Codex and Gemini', () => {
    expect(
      fallbackChain({ provider: 'claude', model: 'claude-sonnet-5-5', tier: 'standard' }, 'worker', () => [or('x/s')]).map((a) => `${a.provider}:${a.model}`)
    ).toEqual(['claude:claude-sonnet-5-5', 'codex:gpt-6.1-terra', 'gemini:gemini-4-neon-medium', 'openrouter:x/s'])
    expect(
      fallbackChain({ provider: 'claude', model: 'claude-haiku-5-5', tier: 'trivial' }, 'worker', () => [or('x/t')]).map((a) => `${a.provider}:${a.model}`)
    ).toEqual(['claude:claude-haiku-5-5', 'codex:gpt-6-luna', 'gemini:gemini-3.8-flash-low', 'openrouter:x/t'])
  })
  it('goes Codex → Claude → Gemini → OpenRouter', () => {
    const chain = fallbackChain({ provider: 'codex', model: 'gpt-6.1-sol', tier: 'hard' }, 'worker', () => [or('x/a')])
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'codex:gpt-6.1-sol',
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-high',
      'openrouter:x/a'
    ])
  })
  it('goes Gemini → Claude → Codex → OpenRouter', () => {
    const gem = { provider: 'gemini' as const, model: 'gemini-4-neon-high', tier: 'hard' as const }
    const chain = fallbackChain(gem, 'worker', () => [or('x/a')])
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'gemini:gemini-4-neon-high',
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'openrouter:x/a'
    ])
  })
  it('falls back using the role tier for unknown subscription models', () => {
    const chain = fallbackChain({ provider: 'codex', model: 'gpt-7-custom', tier: 'hard' }, 'worker', () => [or('x/a')])
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'codex:gpt-7-custom',
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-high',
      'openrouter:x/a'
    ])
  })
  it('uses hard for orchestrator and standard for reviewer', () => {
    const seen: string[] = []
    fallbackChain(opus, 'orchestrator', (t) => { seen.push(t); return [] })
    fallbackChain(opus, 'reviewer', (t) => { seen.push(t); return [] })
    expect(seen).toEqual(['hard', 'standard'])
  })
  it('has no further chain for openrouter agents', () => {
    expect(fallbackChain(or('x/a'), 'worker', () => [or('x/b')])).toEqual([or('x/a')])
  })
  it('gives the image generator subscription fallbacks but no OpenRouter candidates', () => {
    expect(fallbackChain(opus, 'imageGenerator', () => [or('x/a')]).map((a) => a.provider)).toEqual(['claude', 'codex', 'gemini'])
  })
  it('follows configured tier worker priority order before automatic fallback', () => {
    const workers = [
      { provider: 'claude' as const, model: 'claude-opus-5-5', tier: 'hard' as const },
      { provider: 'gemini' as const, model: 'gemini-4-neon-xhigh', tier: 'hard' as const },
      { provider: 'openrouter' as const, model: 'vendor/hard', tier: 'hard' as const },
      { provider: 'codex' as const, model: 'gpt-6.1-sol', tier: 'hard' as const },
      { provider: 'claude' as const, model: 'claude-sonnet-5-5', tier: 'standard' as const }
    ]
    const chain = fallbackChain(workers[0], 'worker', () => [or('vendor/hard'), or('vendor/extra')], {
      workers,
      canUseOpenRouter: () => true
    })
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-xhigh',
      'openrouter:vendor/hard',
      'codex:gpt-6.1-sol',
      'openrouter:vendor/extra'
    ])
  })
  it('appends unconfigured subscription providers after a partial tier list', () => {
    const workers = [
      { provider: 'claude' as const, model: 'claude-opus-5-5', tier: 'hard' as const },
      { provider: 'gemini' as const, model: 'gemini-4-neon-high', tier: 'hard' as const }
    ]
    const chain = fallbackChain(workers[0], 'orchestrator', () => [or('x/a')], { workers })
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-high',
      'codex:gpt-6.1-sol',
      'openrouter:x/a'
    ])
  })
  it('uses matching tier list for reviewer (hard for Opus, standard for Sonnet)', () => {
    const workers = [
      { provider: 'gemini' as const, model: 'gemini-4-neon-xhigh', tier: 'hard' as const },
      { provider: 'gemini' as const, model: 'gemini-4-neon-medium', tier: 'standard' as const }
    ]
    expect(fallbackChain(opus, 'reviewer', () => [], { workers }).map((a) => `${a.provider}:${a.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-xhigh',
      'codex:gpt-6.1-sol'
    ])
    expect(
      fallbackChain({ provider: 'claude', model: 'claude-sonnet-5-5' }, 'reviewer', () => [], { workers }).map((a) => `${a.provider}:${a.model}`)
    ).toEqual(['claude:claude-sonnet-5-5', 'gemini:gemini-4-neon-medium', 'codex:gpt-6.1-terra'])
  })
  it('skips unusable OpenRouter models in tier list and supports OpenRouter as primary in a tier', () => {
    const workers = [
      { provider: 'openrouter' as const, model: 'vendor/primary', tier: 'standard' as const },
      { provider: 'openrouter' as const, model: 'vendor/unusable', tier: 'standard' as const },
      { provider: 'claude' as const, model: 'claude-sonnet-5-5', tier: 'standard' as const },
      { provider: 'gemini' as const, model: 'gemini-4-neon-medium', tier: 'standard' as const }
    ]
    const chain = fallbackChain(workers[0], 'worker', () => [or('vendor/global')], {
      workers,
      canUseOpenRouter: (m) => m !== 'vendor/unusable'
    })
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'openrouter:vendor/primary',
      'claude:claude-sonnet-5-5',
      'gemini:gemini-4-neon-medium'
    ])
  })
  it('does not pull worker tier lists for imageGenerator', () => {
    const workers = [{ provider: 'gemini' as const, model: 'gemini-4-neon-xhigh', tier: 'hard' as const }]
    expect(fallbackChain(opus, 'imageGenerator', () => [or('x/a')], { workers }).map((a) => `${a.provider}:${a.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'gemini:gemini-4-neon-high'
    ])
  })
})

describe('shared role fallback policy', () => {
  it('infers reviewer pool tier from built-in models and falls back to standard', () => {
    expect(inferredModelTier({ provider: 'claude', model: 'claude-opus-5-5' })).toBe('hard')
    expect(inferredModelTier({ provider: 'gemini', model: 'gemini-3.8-flash-high' })).toBe('light')
    expect(inferredModelTier({ provider: 'codex', model: 'gpt-6-luna' })).toBe('trivial')
    expect(inferredModelTier({ provider: 'openrouter', model: 'openai/gpt-5' })).toBeNull()

    expect(roleFallbackPoolTier({ provider: 'claude', model: 'claude-sonnet-5-5' }, 'orchestrator')).toBe('hard')
    expect(roleFallbackPoolTier({ provider: 'claude', model: 'claude-opus-5-5' }, 'reviewer')).toBe('hard')
    expect(roleFallbackPoolTier({ provider: 'gemini', model: 'gemini-3.8-flash-high' }, 'reviewer')).toBe('light')
    expect(roleFallbackPoolTier({ provider: 'openrouter', model: 'openai/gpt-5' }, 'reviewer')).toBe('standard')

    expect(roleFallbackOpenRouterTier({ tier: 'light' }, 'orchestrator')).toBe('hard')
    expect(roleFallbackOpenRouterTier({ tier: 'hard' }, 'reviewer')).toBe('standard')
  })

  it('selectOpenRouterFallbacks matches tier proximity, capability filtering, enabled set, and deduplication', () => {
    const workers = [
      { provider: 'openrouter' as const, model: 'm/hard', tier: 'hard' as const },
      { provider: 'openrouter' as const, model: 'm/no-struct', tier: 'hard' as const },
      { provider: 'openrouter' as const, model: 'm/std', tier: 'standard' as const },
      { provider: 'openrouter' as const, model: 'm/std', tier: 'light' as const },
      { provider: 'openrouter' as const, model: 'm/disabled', tier: 'light' as const }
    ]
    const catalog = [
      { provider: 'openrouter' as const, model: 'm/hard', label: 'Hard OR', openrouter: { contextLength: 1000, maxCompletionTokens: null, inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools', 'structured_outputs'], pricing: { prompt: '0', completion: '0' } } },
      { provider: 'openrouter' as const, model: 'm/no-struct', label: 'No Struct', openrouter: { contextLength: 1000, maxCompletionTokens: null, inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools'], pricing: { prompt: '0', completion: '0' } } },
      { provider: 'openrouter' as const, model: 'm/std', label: 'Std OR', openrouter: { contextLength: 1000, maxCompletionTokens: null, inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools', 'structured_outputs'], pricing: { prompt: '0', completion: '0' } } },
      { provider: 'openrouter' as const, model: 'm/disabled', label: 'Disabled OR', openrouter: { contextLength: 1000, maxCompletionTokens: null, inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools', 'structured_outputs'], pricing: { prompt: '0', completion: '0' } } }
    ]
    expect(
      selectOpenRouterFallbacks('light', { structuredOutput: true }, workers, catalog, ['m/hard', 'm/no-struct', 'm/std']).map((a) => a.model)
    ).toEqual(['m/std', 'm/hard'])
  })
})
