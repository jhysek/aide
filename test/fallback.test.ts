import { describe, expect, it } from 'vitest'
import { classifyFallbackFailure, exhaustionKey, failureExhaustionKey, isExhausted, fallbackAgent, fallbackChain, isModelUnavailableError, isUnavailableError, isUsageLimitError } from '../src/main/agents/fallback'
import { inferredModelTier, modelExhaustionKey, quotaExhaustedProviders, roleFallbackOpenRouterTier, roleFallbackPoolTier, selectOpenRouterFallbacks } from '../src/shared/fallback'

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
    expect(exhaustionKey({ provider: 'gemini', model: 'claude-opus-5-5-high' })).toBe('gemini/claude')
    expect(modelExhaustionKey({ provider: 'gemini', model: 'claude-opus-5-5-high' })).toBe('gemini:claude-opus-5-5-high')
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
  it('goes Claude → Codex → Gemini → Cursor → OpenRouter in tier order', () => {
    const seen: string[] = []
    const chain = fallbackChain({ ...opus, tier: 'light' }, 'worker', (t) => { seen.push(t); return [or('x/a'), or('x/b')] })
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'gemini:gemini-4-neon-high',
      'cursor:composer-2.5',
      'openrouter:x/a',
      'openrouter:x/b'
    ])
    expect(seen).toEqual(['light'])
  })
  it('maps standard and trivial tiers across Claude, Codex, Gemini and Cursor', () => {
    expect(
      fallbackChain({ provider: 'claude', model: 'claude-sonnet-5-5', tier: 'standard' }, 'worker', () => [or('x/s')]).map((a) => `${a.provider}:${a.model}`)
    ).toEqual(['claude:claude-sonnet-5-5', 'codex:gpt-6.1-terra', 'gemini:gemini-4-neon-medium', 'cursor:grok-4.7-high', 'claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5', 'openrouter:x/s'])
    expect(
      fallbackChain({ provider: 'claude', model: 'claude-haiku-5-5', tier: 'trivial' }, 'worker', () => [or('x/t')]).map((a) => `${a.provider}:${a.model}`)
    ).toEqual(['claude:claude-haiku-5-5', 'codex:gpt-6-luna', 'gemini:gemini-3.8-flash-low', 'cursor:auto', 'claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5', 'openrouter:x/t'])
  })
  it('goes Codex → Claude → Gemini → Cursor → OpenRouter', () => {
    const chain = fallbackChain({ provider: 'codex', model: 'gpt-6.1-sol', tier: 'hard' }, 'worker', () => [or('x/a')])
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'codex:gpt-6.1-sol',
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-high',
      'cursor:composer-2.5',
      'openrouter:x/a'
    ])
  })
  it('goes Gemini → Claude → Codex → Cursor → OpenRouter', () => {
    const gem = { provider: 'gemini' as const, model: 'gemini-4-neon-high', tier: 'hard' as const }
    const chain = fallbackChain(gem, 'worker', () => [or('x/a')])
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'gemini:gemini-4-neon-high',
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'cursor:composer-2.5',
      'openrouter:x/a'
    ])
  })
  it('falls back using the role tier for unknown subscription models', () => {
    const chain = fallbackChain({ provider: 'codex', model: 'gpt-7-custom', tier: 'hard' }, 'worker', () => [or('x/a')])
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'codex:gpt-7-custom',
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-high',
      'cursor:composer-2.5',
      'codex:gpt-6.1-sol',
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
    expect(fallbackChain(or('x/a'), 'worker', () => [or('x/b')])).toEqual([
      or('x/a'),
      expect.objectContaining({ model: 'claude-opus-5-5' }),
      expect.objectContaining({ model: 'gpt-6.1-sol' }),
      expect.objectContaining({ model: 'gemini-4-neon-high' }),
      expect.objectContaining({ model: 'composer-2.5' })
    ])
  })
  it('gives the image generator subscription fallbacks but no OpenRouter candidates', () => {
    expect(fallbackChain(opus, 'imageGenerator', () => [or('x/a')]).map((a) => a.provider)).toEqual(['claude', 'codex', 'gemini', 'cursor'])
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
      'codex:gpt-6.1-sol',
      'cursor:composer-2.5',
      'gemini:gemini-4-neon-high',
      'openrouter:vendor/hard',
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
      'cursor:composer-2.5',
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
      'codex:gpt-6.1-sol',
      'cursor:composer-2.5',
      'gemini:gemini-4-neon-high'
    ])
    expect(
      fallbackChain({ provider: 'claude', model: 'claude-sonnet-5-5' }, 'reviewer', () => [], { workers }).map((a) => `${a.provider}:${a.model}`)
    ).toEqual(['claude:claude-sonnet-5-5', 'gemini:gemini-4-neon-medium', 'codex:gpt-6.1-terra', 'cursor:grok-4.7-high', 'claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5'])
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
      pinned: true,
      canUseOpenRouter: (m) => m !== 'vendor/unusable'
    })
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'openrouter:vendor/primary',
      'claude:claude-sonnet-5-5',
      'gemini:gemini-4-neon-medium',
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'gemini:gemini-4-neon-high',
      'cursor:composer-2.5'
    ])
  })
  it('puts every subscription candidate before OpenRouter for a subscription primary', () => {
    const workers = [
      { provider: 'openrouter' as const, model: 'vendor/s', tier: 'standard' as const },
      { provider: 'claude' as const, model: 'claude-sonnet-5-5', tier: 'standard' as const }
    ]
    const chain = fallbackChain(workers[1], 'worker', () => [or('vendor/g')], { workers, canUseOpenRouter: () => true })
    const ids = chain.map((a) => `${a.provider}:${a.model}`)
    const firstOr = ids.findIndex((i) => i.startsWith('openrouter'))
    expect(ids.slice(firstOr).every((i) => i.startsWith('openrouter'))).toBe(true)
    expect(ids.slice(firstOr)).toEqual(['openrouter:vendor/s', 'openrouter:vendor/g'])
  })
  it('starts an unpinned OpenRouter primary with subscription candidates', () => {
    const workers = [
      { provider: 'openrouter' as const, model: 'vendor/p', tier: 'standard' as const },
      { provider: 'claude' as const, model: 'claude-sonnet-5-5', tier: 'standard' as const },
      { provider: 'codex' as const, model: 'gpt-6.1-terra', tier: 'standard' as const }
    ]
    const ids = (pinned: boolean) =>
      fallbackChain(workers[0], 'worker', () => [or('vendor/g')], { workers, pinned, canUseOpenRouter: () => true }).map((a) => `${a.provider}:${a.model}`)
    expect(ids(false)).toEqual(['claude:claude-sonnet-5-5', 'codex:gpt-6.1-terra', 'claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'openrouter:vendor/p'])
    expect(ids(true)[0]).toBe('openrouter:vendor/p')
  })
  it('keeps an OpenRouter primary first when the roster has no subscription worker', () => {
    const workers = [{ provider: 'openrouter' as const, model: 'vendor/p', tier: 'trivial' as const }]
    expect(fallbackChain(workers[0], 'worker', () => [], { workers, canUseOpenRouter: () => true })[0].model).toBe('vendor/p')
  })
  it('does not classify cancelled or non-error budget results as a fallback failure', () => {
    expect(classifyFallbackFailure({ ...fail('OpenRouter weekly budget exhausted'), cancelled: true, budgetRefused: true })).toBeNull()
    expect(classifyFallbackFailure({ ...fail('OpenRouter weekly budget exhausted'), isError: false, budgetRefused: true })).toBeNull()
  })
  it('classifies a budget refusal as OpenRouter scope and exhausts all OpenRouter agents', () => {
    expect(classifyFallbackFailure({ ...fail('x'), budgetRefused: true })?.scope).toBe('openrouter')
    expect(classifyFallbackFailure(fail('OpenRouter weekly budget exhausted'))?.scope).toBe('openrouter')
    const set = new Set(['openrouter'])
    expect(isExhausted(set, or('x/a'))).toBe(true)
    expect(isExhausted(set, opus)).toBe(false)
    expect(failureExhaustionKey({ scope: 'openrouter' }, or('x/a'))).toBe('openrouter')
  })
  it('does not pull worker tier lists for imageGenerator', () => {
    const workers = [{ provider: 'gemini' as const, model: 'gemini-4-neon-xhigh', tier: 'hard' as const }]
    expect(fallbackChain(opus, 'imageGenerator', () => [or('x/a')], { workers }).map((a) => `${a.provider}:${a.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'gemini:gemini-4-neon-high',
      'cursor:composer-2.5'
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

describe('hard-tier subscription tail', () => {
  const keys = (c: Array<{ provider: string; model: string }>) => c.map((a) => `${a.provider}:${a.model}`)
  it('appends top-tier models of every subscription before OpenRouter', () => {
    const or = { provider: 'openrouter', model: 'v/m' } as any
    const chain = fallbackChain({ provider: 'claude', model: 'claude-sonnet-5-5' }, 'worker', () => [or])
    expect(keys(chain)).toEqual([
      'claude:claude-sonnet-5-5', 'codex:gpt-6.1-terra', 'gemini:gemini-4-neon-medium', 'cursor:grok-4.7-high',
      'claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5', 'openrouter:v/m'
    ])
  })
  it('dedupes when the agent is already a hard model', () => {
    const chain = fallbackChain({ provider: 'claude', model: 'claude-opus-5-5' }, 'orchestrator', () => [])
    expect(keys(chain)).toEqual(['claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5'])
  })
  it('openrouter primary gets hard subscription targets but no OpenRouter extras', () => {
    const chain = fallbackChain({ provider: 'openrouter', model: 'v/a' }, 'worker', () => [{ provider: 'openrouter', model: 'v/b' } as any])
    expect(keys(chain)).toEqual(['openrouter:v/a', 'claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5'])
  })
  it('image generators never get OpenRouter', () => {
    const chain = fallbackChain({ provider: 'codex', model: 'gpt-6.1-terra' }, 'imageGenerator', () => [{ provider: 'openrouter', model: 'v/b' } as any])
    expect(chain.some((a) => a.provider === 'openrouter')).toBe(false)
    expect(keys(chain)).toContain('codex:gpt-6.1-sol')
  })
})

describe('isModelUnavailableError', () => {
  it('matches model-level errors only', () => {
    for (const m of ['model not found: foo', 'The model gpt-x does not exist', 'unknown model foo', 'Invalid model', 'This model is not available', 'You do not have access to the model x', 'model is not supported', 'Model unavailable on Free', 'Switch to an included model to continue']) {
      expect(isModelUnavailableError(fail(m)), m).toBe(true)
    }
    expect(isModelUnavailableError(fail('Tests failed: 3 errors'))).toBe(false)
    expect(isModelUnavailableError(fail('model not found', { cancelled: true }))).toBe(false)
    expect(isModelUnavailableError(fail('model not found', { budgetRefused: true }))).toBe(false)
    expect(isModelUnavailableError({ ...fail('x'), isError: false, finalText: 'unknown model' })).toBe(false)
  })
  it('isUnavailableError stays provider-level', () => {
    expect(isUnavailableError(fail('not logged in'))).toBe(true)
    expect(isUnavailableError(fail('unknown model'))).toBe(false)
    expect(modelExhaustionKey({ provider: 'claude', model: 'm' })).toBe('claude:m')
  })
})

describe('agy Claude fallback chain', () => {
  it('keeps the Gemini tier target despite sharing the provider', () => {
    const chain = fallbackChain({ provider: 'gemini', model: 'claude-sonnet-5-5-medium' }, 'worker', () => [])
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'gemini:claude-sonnet-5-5-medium',
      'claude:claude-sonnet-5-5', 'codex:gpt-6.1-terra', 'gemini:gemini-4-neon-medium', 'cursor:grok-4.7-high',
      'claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5'
    ])
  })
})

describe('quotaExhaustedProviders', () => {
  const now = 1000
  const u = (status: any, fiveHour: any, weekly: any = null) => ({ status, fiveHour, weekly })
  it('flags full, unreset windows of ok providers', () => {
    const usage = {
      claude: u('ok', { usedPercent: 100, resetsAt: 2000 }),
      codex: u('ok', { usedPercent: 50, resetsAt: 2000 }, { usedPercent: 100, resetsAt: null }),
      gemini: u('error', { usedPercent: 100, resetsAt: 2000 })
    }
    expect(quotaExhaustedProviders(usage, now)).toEqual(['claude', 'codex'])
  })
  it('reports the agy Gemini and Claude pools independently', () => {
    const full = { usedPercent: 100, resetsAt: 2000 }
    const free = { usedPercent: 10, resetsAt: 2000 }
    const gemini = (main: typeof full, claude: typeof full, status = 'ok') => ({
      gemini: { ...u(status, main), quotaGroups: [{ id: 'claude', label: 'Claude (agy)', fiveHour: null, weekly: claude }] }
    })
    expect(quotaExhaustedProviders(gemini(free, full), now)).toEqual(['gemini/claude'])
    expect(quotaExhaustedProviders(gemini(full, free), now)).toEqual(['gemini'])
    expect(quotaExhaustedProviders(gemini(full, full), now)).toEqual(['gemini', 'gemini/claude'])
    expect(quotaExhaustedProviders(gemini(full, full, 'error'), now)).toEqual([])
    expect(quotaExhaustedProviders(gemini(free, { usedPercent: 100, resetsAt: 500 }), now)).toEqual([])
  })
  it('ignores reset windows and missing usage', () => {
    expect(quotaExhaustedProviders({ claude: u('ok', { usedPercent: 100, resetsAt: 500 }) }, now)).toEqual([])
    expect(quotaExhaustedProviders(null, now)).toEqual([])
  })
})
