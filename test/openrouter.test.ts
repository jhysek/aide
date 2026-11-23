import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDb, getDb, schema } from '../src/main/db'
import { configureMcpStorage } from '../src/main/mcp/registry'
import { connection, credential, removeKey, saveKey, testConnection, writeSetting } from '../src/main/openrouter/settings'
import { budget, pendingRequests, reconcile, rememberGeneration, requestFinished, reserve, setBudget, settle, weekStart } from '../src/main/openrouter/ledger'
import { usdUnits, validateLimit } from '../src/main/openrouter/money'
import { canUseOpenRouterModel, cachedModels, enabledModelIds, setEnabledModels, modelTiers, fallbackEnabled, setFallbackEnabled, openRouterFallbacks, modelMetadata, parseCatalog, refreshCatalog, validateCapabilities } from '../src/main/openrouter/catalog'
import { getGlobalWorkers, getMigratedOpenRouterModels, resolveWorkers, setGlobalWorkers } from '../src/main/agents/workers'
import { fallbackChain } from '../src/main/agents/fallback'
import { boundChatRequest, flatToolName, INPUT_TOKEN_MARGIN } from '../src/main/openrouter/bounds'
import { OpenRouterClient, OpenRouterHttpError } from '../src/main/openrouter/client'
import { SseDecoder } from '../src/main/openrouter/sse'
import { createProject, removeProject } from '../src/main/repo'

const KEY = 'sk-or-private-test-key-never-expose'
const model = 'openai/test-exact:version'
export const catalog = { data: [{ id: model, name: 'Test model', context_length: 1000,
  architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
  top_provider: { max_completion_tokens: 100 }, supported_parameters: ['tools', 'structured_outputs', 'max_tokens', 'reasoning'],
  endpoints: ['/api/v1/chat/completions'], pricing: { prompt: '0.000001', completion: '0.000002', request: '0', image: '0', input_cache_read: '0.0000001' }
}] }
const metadata = () => parseCatalog(catalog)[0].openrouter!
const cache = () => { writeSetting('openrouter.catalog', { fetchedAt: Date.now(), models: parseCatalog(catalog) }); writeSetting('openrouter.catalogStatus', 'ready') }
const chatRequest = (patch: Record<string, any> = {}) => ({
  model,
  messages: [{ role: 'user', content: 'hello' }],
  stream: false,
  max_tokens: 100,
  ...patch
})
const fnTool = (name: string, extra: Record<string, any> = {}) => ({
  type: 'function',
  function: { name, parameters: { type: 'object' }, ...extra }
})

let dir: string
let clients: OpenRouterClient[]
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-openrouter-test-'))
  initDb(dir)
  clients = []
  configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(`encrypted:${s}`), decryptString: (b) => b.toString().slice(10) })
  saveKey({ key: KEY })
  cache()
})
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()))
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('OpenRouter local credentials', () => {
  it('encrypts and returns presence/status only; omission preserves, removal is explicit', () => {
    expect(connection()).toMatchObject({ hasKey: true, status: 'untested' })
    expect(credential()?.key).toBe(KEY)
    expect(JSON.stringify(getDb().select().from(schema.appSettings).all())).not.toContain(KEY)
    expect(JSON.stringify(saveKey({}))).not.toContain(KEY)
    expect(credential()?.key).toBe(KEY)
    const id = reserve(model, credential()!.id, 100)
    removeKey()
    expect(credential()).toBeNull()
    expect(connection().hasKey).toBe(false)
    expect(pendingRequests().map((r) => r.id)).toEqual([id])
  })
  it.each(['bad\nkey', 'bad\rkey', 'bad\0key', 'bad key', 'k'.repeat(513), '', '"sk-or-quote-test-key"', undefined])('validates credentials without echoing invalid input (%j)', (key) => {
    if (key === undefined) expect(() => saveKey({ other: KEY })).toThrow(/Invalid OpenRouter key/)
    else expect(() => saveKey({ key })).toThrow(/Invalid OpenRouter key/)
    expect(credential()?.key).toBe(KEY)
  })
  it.each([false, 'basic_text'])('refuses plaintext secure-storage fallbacks (%s)', (backend) => {
    configureMcpStorage({ isEncryptionAvailable: () => backend !== false, getSelectedStorageBackend: () => String(backend), encryptString: () => { throw Error('secret') }, decryptString: () => KEY })
    expect(() => saveKey({ key: KEY })).toThrow(/secure storage is unavailable/)
    expect(connection().secureStorage).toBe(false)
  })
  it('uses GET /key, handles auth/network, and never performs a paid test', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    expect((await testConnection()).status).toBe('ok')
    expect(fetch.mock.calls[0]).toEqual([expect.stringMatching(/\/api\/v1\/key$/), expect.objectContaining({ headers: { Authorization: `Bearer ${KEY}` }, redirect: 'error' })])
    expect(fetch.mock.calls[0][1].method).toBeUndefined()
    fetch.mockResolvedValueOnce(new Response('{}', { status: 401 }))
    expect((await testConnection()).status).toBe('invalid')
    fetch.mockRejectedValueOnce(new Error(KEY))
    const result = await testConnection()
    expect(result.status).toBe('unavailable')
    expect(JSON.stringify(result)).not.toContain(KEY)
    expect(fetch.mock.calls.every(([url]) => url.endsWith('/key'))).toBe(true)
  })
})

describe('enabled OpenRouter models', () => {
  it('validates and dedupes the selection', () => {
    expect(enabledModelIds()).toEqual([])
    expect(setEnabledModels({ models: [model, model, 'a/b'] })).toEqual({ enabled: [model, 'a/b'] })
    expect(enabledModelIds()).toEqual([model, 'a/b'])
    for (const bad of [null, 'x', { models: 'x' }, { models: ['bad id'] }, { models: [model], extra: 1 }, { models: Array.from({ length: 501 }, (_, i) => `m/${i}`) }])
      expect(() => setEnabledModels(bad)).toThrow(/Invalid/)
    expect(enabledModelIds()).toEqual([model, 'a/b'])
  })
  it('lists only enabled OpenRouter models but keeps metadata for all', async () => {
    const { listModels } = await import('../src/main/agents/registry')
    expect(listModels().filter((m) => m.provider === 'openrouter')).toEqual([])
    expect(listModels().map((m) => m.provider)).toContain('claude')
    expect((await modelMetadata(model)).contextLength).toBe(1000)
    setEnabledModels({ models: ['missing/one', model] })
    expect(listModels().filter((m) => m.provider === 'openrouter').map((m) => m.model)).toEqual([model])
  })
})

describe('OpenRouter model tiers and fallback', () => {
  const mk = (id: string, structured = true, tools = true) => ({ id, name: id, context_length: 1000,
    architecture: { input_modalities: ['text'], output_modalities: ['text'] }, top_provider: {},
    supported_parameters: [...(tools ? ['tools'] : []), ...(structured ? ['structured_outputs'] : [])], endpoints: ['/api/v1/chat/completions'],
    pricing: { prompt: '0.000001', completion: '0.000002' } })
  const seed = (ids: string[], opts: { noStructured?: string[]; noTools?: string[] } = {}) => {
    const noStructured = opts.noStructured ?? []
    const noTools = opts.noTools ?? []
    writeSetting('openrouter.catalog', { fetchedAt: Date.now(), models: parseCatalog({ data: ids.map((id) => mk(id, !noStructured.includes(id), !noTools.includes(id))) }) })
    setEnabledModels({ models: ids })
  }
  it('derives modelTiers from the centralized roster and excludes disabled models', () => {
    seed(['a/one', 'a/two'])
    setGlobalWorkers([
      { provider: 'openrouter', model: 'a/one', tier: 'hard' },
      { provider: 'openrouter', model: 'a/two', tier: 'light' }
    ])
    expect(modelTiers()).toEqual({ 'a/one': 'hard', 'a/two': 'light' })
    setEnabledModels({ models: ['a/two'] })
    expect(modelTiers()).toEqual({ 'a/two': 'light' })
    setEnabledModels({ models: ['a/one', 'a/two'] })
    expect(modelTiers()).toEqual({ 'a/one': 'hard', 'a/two': 'light' })
  })
  it('fallback flag defaults to true and toggles', () => {
    expect(fallbackEnabled()).toBe(true)
    expect(setFallbackEnabled({ enabled: false })).toEqual({ fallback: false })
    expect(fallbackEnabled()).toBe(false)
    expect(() => setFallbackEnabled({ enabled: 'no' })).toThrow(/Invalid/)
  })
  it('derives fallback order from the centralized roster, deduplicates, and filters disabled/incompatible models', () => {
    seed(['m/trivial', 'm/light', 'm/std', 'm/hard', 'm/hard2', 'm/untiered', 'm/notools'], { noStructured: ['m/hard2'], noTools: ['m/notools'] })
    setGlobalWorkers([
      { provider: 'claude', model: 'claude-opus-5-5', tier: 'hard' },
      { provider: 'openrouter', model: 'm/hard', tier: 'hard' },
      { provider: 'openrouter', model: 'm/hard2', tier: 'hard' },
      { provider: 'openrouter', model: 'm/notools', tier: 'hard' },
      { provider: 'openrouter', model: 'm/std', tier: 'standard' },
      { provider: 'openrouter', model: 'm/light', tier: 'light' },
      { provider: 'openrouter', model: 'm/light', tier: 'trivial' },
      { provider: 'openrouter', model: 'm/trivial', tier: 'trivial' }
    ])
    expect(openRouterFallbacks('light', {}).map((a) => a.model)).toEqual(['m/light', 'm/std', 'm/hard', 'm/hard2', 'm/trivial'])
    expect(openRouterFallbacks('light', { structuredOutput: true }).map((a) => a.model)).toEqual(['m/light', 'm/std', 'm/hard', 'm/trivial'])
    expect(openRouterFallbacks('hard', {})[0]).toEqual({ provider: 'openrouter', model: 'm/hard', label: 'm/hard', tier: 'hard' })
    expect(canUseOpenRouterModel('m/hard', {})).toBe(true)
    expect(canUseOpenRouterModel('m/notools', {})).toBe(false)
    expect(canUseOpenRouterModel('m/hard2', { structuredOutput: true })).toBe(false)

    setEnabledModels({ models: ['m/std', 'm/hard'] })
    expect(openRouterFallbacks('light', {}).map((a) => a.model)).toEqual(['m/std', 'm/hard'])
    expect(canUseOpenRouterModel('m/light', {})).toBe(false)

    setFallbackEnabled({ enabled: false })
    expect(openRouterFallbacks('light', {})).toEqual([])
    expect(canUseOpenRouterModel('m/hard', {})).toBe(false)

    setFallbackEnabled({ enabled: true })
    removeKey()
    expect(openRouterFallbacks('light', {})).toEqual([])
    expect(canUseOpenRouterModel('m/hard', {})).toBe(false)
  })
  it('migrates valid enabled legacy OpenRouter tiers once without overriding centralized order or resurrecting removed entries', () => {
    seed(['m/legacy-hard', 'm/legacy-light', 'm/existing', 'm/bad-tools'], { noTools: ['m/bad-tools'] })
    setEnabledModels({ models: ['m/legacy-hard', 'm/legacy-light', 'm/existing', 'm/bad-tools'] })
    writeSetting('openrouter.modelTiers', {
      'm/legacy-hard': 'hard',
      'm/legacy-light': 'light',
      'm/existing': 'trivial',
      'm/disabled': 'standard',
      'm/bad-tools': 'hard',
      'm/invalid-tier': 'huge'
    })
    writeSetting('agents.workers', [
      { provider: 'openrouter', model: 'm/existing', tier: 'hard', label: 'Existing Central' },
      { provider: 'claude', model: 'claude-opus-5-5', tier: 'hard', label: 'Opus 5.5' }
    ])

    const migrated = getGlobalWorkers()
    expect(migrated).toEqual([
      { provider: 'openrouter', model: 'm/existing', tier: 'hard', label: 'Existing Central' },
      { provider: 'claude', model: 'claude-opus-5-5', tier: 'hard', label: 'Opus 5.5' },
      { provider: 'openrouter', model: 'm/legacy-hard', tier: 'hard', label: 'm/legacy-hard' },
      { provider: 'openrouter', model: 'm/legacy-light', tier: 'light', label: 'm/legacy-light' }
    ])
    expect(openRouterFallbacks('hard', {}).map((a) => a.model)).toEqual(['m/existing', 'm/legacy-hard', 'm/legacy-light'])

    setGlobalWorkers([
      { provider: 'claude', model: 'claude-opus-5-5', tier: 'hard', label: 'Opus 5.5' },
      { provider: 'openrouter', model: 'm/legacy-light', tier: 'standard', label: 'm/legacy-light' }
    ])
    expect(getGlobalWorkers().map((w) => w.model)).toEqual(['claude-opus-5-5', 'm/legacy-light'])
    expect(openRouterFallbacks('hard', {}).map((a) => a.model)).toEqual(['m/legacy-light'])
  })
  it('preserves migrated post-subscription fallback order until priority is changed and keeps enabledModels order', () => {
    seed(['m/or-a', 'm/or-b'])
    setEnabledModels({ models: ['m/or-a', 'm/or-b'] })
    writeSetting('openrouter.modelTiers', { 'm/or-b': 'hard', 'm/or-a': 'hard' })

    expect(getMigratedOpenRouterModels()).toEqual(['m/or-a', 'm/or-b'])
    expect(openRouterFallbacks('hard', {}).map((a) => a.model)).toEqual(['m/or-a', 'm/or-b'])

    const defaultChain = fallbackChain(
      { provider: 'codex', model: 'gpt-6.1-sol', tier: 'hard', label: 'Sol 6.1' },
      'worker',
      (t) => openRouterFallbacks(t, {}),
      { workers: resolveWorkers(), canUseOpenRouter: (m) => canUseOpenRouterModel(m, {}) }
    )
    expect(defaultChain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'codex:gpt-6.1-sol', 'claude:claude-opus-5-5', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5', 'openrouter:m/or-a', 'openrouter:m/or-b'
    ])

    setGlobalWorkers([...getGlobalWorkers(), { provider: 'gemini', model: 'gemini-3.8-flash-low', tier: 'trivial', label: 'Flash Low' }])
    expect(getMigratedOpenRouterModels()).toEqual(['m/or-a', 'm/or-b'])

    const current = getGlobalWorkers()
    const solIdx = current.findIndex((w) => w.model === 'gpt-6.1-sol')
    const orA = current.find((w) => w.model === 'm/or-a')!
    const reordered = current.filter((w) => w.model !== 'm/or-a')
    reordered.splice(solIdx, 0, orA)
    setGlobalWorkers(reordered)
    expect(getMigratedOpenRouterModels()).toEqual(['m/or-b'])
    const promotedChain = fallbackChain(orA, 'orchestrator', (t) => openRouterFallbacks(t, {}), { workers: resolveWorkers(), canUseOpenRouter: (m) => canUseOpenRouterModel(m, {}) })
    expect(promotedChain.map((a) => `${a.provider}:${a.model}`)).toEqual(['openrouter:m/or-a', 'codex:gpt-6.1-sol', 'claude:claude-opus-5-5', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5'])
  })
  it('preserves custom project legacy workers when legacy OpenRouter tiers exist and no global roster was saved', () => {
    seed(['m/or-hard'])
    writeSetting('openrouter.modelTiers', { 'm/or-hard': 'hard' })

    const projectWorkers = [{ provider: 'gemini' as const, model: 'gemini-4-neon-xhigh', tier: 'hard' as const, label: 'Gemini 4 Neon (XHigh)' }]
    const resolved = resolveWorkers(projectWorkers)
    expect(resolved).toEqual(projectWorkers)

    const chain = fallbackChain(resolved[0], 'worker', (t) => openRouterFallbacks(t, {}), { workers: resolved, canUseOpenRouter: (m) => canUseOpenRouterModel(m, {}) })
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'gemini:gemini-4-neon-xhigh', 'claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'cursor:composer-2.5', 'gemini:gemini-4-neon-high', 'openrouter:m/or-hard'
    ])
  })
  it('migrates and edits large legacy rosters exceeding 100 combined entries without truncation or save errors', () => {
    const ids = Array.from({ length: 120 }, (_, i) => `vendor/model-${i}`)
    seed(ids)
    writeSetting('openrouter.modelTiers', Object.fromEntries(ids.map((id, i) => [id, i % 2 === 0 ? 'hard' : 'standard'])))

    const initial = getGlobalWorkers()
    expect(initial).toHaveLength(125)
    expect(getMigratedOpenRouterModels()).toEqual(ids)

    const removedFirst = initial.filter((w) => w.model !== 'vendor/model-0')
    expect(setGlobalWorkers(removedFirst)).toHaveLength(124)
    expect(getGlobalWorkers().some((w) => w.model === 'vendor/model-0')).toBe(false)
    expect(getGlobalWorkers().some((w) => w.model === 'vendor/model-119')).toBe(true)
  })
})

describe('catalog and Chat Completions request capability bounds', () => {
  it('retains exact IDs and metadata through failure and recovery', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    expect(await refreshCatalog(true)).toHaveLength(1)
    expect(connection().catalogStatus).toBe('unavailable')
    expect(cachedModels()[0]).toMatchObject({ model, openrouter: { contextLength: 1000, pricing: { prompt: '0.000001' } } })
    writeSetting('openrouter.catalog', { fetchedAt: 0, models: cachedModels() })
    await expect(modelMetadata(model)).rejects.toThrow(/pricing unavailable/)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(catalog))))
    await refreshCatalog(true)
    expect(connection().catalogStatus).toBe('ready')
    expect((await modelMetadata(model)).contextLength).toBe(1000)
  })
  it('leaves subscription models available on initial catalog failure', async () => {
    writeSetting('openrouter.catalog', { fetchedAt: 0, models: [] })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await refreshCatalog(true)
    const { listModels } = await import('../src/main/agents/registry')
    expect(listModels().map((m) => m.provider)).toContain('claude')
    expect(listModels().map((m) => m.provider)).toContain('codex')
  })
  it('validates capabilities without requiring Codex /responses and allows tools:false for title runs', () => {
    expect(() => validateCapabilities({ ...metadata(), supportedParameters: [] }, {})).toThrow(/tool calling/)
    expect(() => validateCapabilities({ ...metadata(), supportedParameters: [] }, { tools: false })).not.toThrow()
    expect(() => validateCapabilities({ ...metadata(), endpoints: ['/api/v1/chat/completions'] }, {})).not.toThrow()
    expect(() => validateCapabilities({ ...metadata(), endpoints: ['/api/v1/embeddings'] }, {})).toThrow(/Chat Completions/)
    expect(() => validateCapabilities({ ...metadata(), supportedParameters: ['tools'] }, { jsonSchema: {} })).toThrow(/structured output/)
    expect(() => validateCapabilities({ ...metadata(), inputModalities: ['text'] }, { images: ['img'] })).toThrow(/cannot read images/)
    expect(() => validateCapabilities(metadata(), { imageGeneration: true })).toThrow(/reported as missing/)
  })
  it('enforces Chat Completions field allowlist, price ceilings, token limits, cache controls, and tool validation', () => {
    const bounded = boundChatRequest(chatRequest({
      max_tokens: 100000,
      tools: [fnTool('Read', { cache_control: { type: 'ephemeral' } })]
    }), model, metadata())
    expect(bounded.units).toBe(1_200_000)
    expect(bounded.body).toMatchObject({
      max_tokens: 100,
      usage: { include: true },
      prompt_cache_options: { mode: 'explicit' },
      provider: { require_parameters: true, allow_fallbacks: false, max_price: { prompt: 1, completion: 2, request: 0, image: 0 } }
    })
    expect(JSON.stringify(bounded.body)).not.toContain('cache_control')

    // Refuses billed server tools, duplicates, >1024 tools, unknown fields, and remote image URLs.
    expect(() => boundChatRequest(chatRequest({ tools: [{ type: 'web_search' }] }), model, metadata())).toThrow(/Unsupported tool type/)
    expect(() => boundChatRequest(chatRequest({ tools: [fnTool('Read'), fnTool('Read')] }), model, metadata())).toThrow(/Duplicate tool names/)
    expect(() => boundChatRequest(chatRequest({ tools: Array.from({ length: 1025 }, (_, i) => fnTool(`t_${i}`)) }), model, metadata())).toThrow(/1024 tools/)
    expect(() => boundChatRequest(chatRequest({ model: 'other' }), model, metadata())).toThrow(/selected model/)
    for (const extra of [
      { provider: { base_url: 'https://evil' } },
      { plugins: [{ id: 'web' }] },
      { route: 'fallback' },
      { models: ['a/b'] },
      { transforms: ['middle-out'] },
      { extra_body: { a: 1 } },
      { previous_response_id: 'hidden-context' },
      { prompt_cache_options: { mode: 'auto' } }
    ]) {
      expect(() => boundChatRequest(chatRequest(extra), model, metadata())).toThrow(/Unsupported OpenRouter request shape/)
    }
    expect(() => boundChatRequest(chatRequest({
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/x.png' } }] }]
    }), model, metadata())).toThrow(/Remote image URLs/)
    expect(() => boundChatRequest(chatRequest({
      messages: [{ role: 'user', content: [{ type: 'input_audio', data: 'abc' }] }]
    }), model, metadata())).toThrow(/Unsupported input modality/)

    // flatToolName hashes long/special names to <=64 safe chars deterministically.
    const long = flatToolName('mcp__some_rather_long_namespace_name', 'a_rather_long_tool_name_beyond_limits')
    expect(long).toMatch(/^[A-Za-z0-9_-]{64}$/)
    expect(long).toBe(flatToolName('mcp__some_rather_long_namespace_name', 'a_rather_long_tool_name_beyond_limits'))
  })
  it('only forwards parallel_tool_calls when advertised by the model', () => {
    const req = chatRequest({ parallel_tool_calls: false, tools: [fnTool('Read')] })
    expect(boundChatRequest(req, model, metadata()).body).not.toHaveProperty('parallel_tool_calls')
    expect(boundChatRequest(req, model, { ...metadata(), supportedParameters: [...metadata().supportedParameters, 'parallel_tool_calls'] }).body.parallel_tool_calls).toBe(false)
  })
  it('refuses unbounded pricing and premium schemes before forwarding', () => {
    for (const patch of [
      { contextLength: 0 }, { pricing: {} }, { supportedParameters: ['tools'] },
      { pricing: { ...metadata().pricing, internal_reasoning: '1' } },
      { pricing: { ...metadata().pricing, input_cache_read: '1' } }
    ]) expect(() => boundChatRequest(chatRequest(), model, { ...metadata(), ...patch })).toThrow(/pricing unavailable/)
    const other = 'unknown/thinking'
    const unbudgeted = boundChatRequest(chatRequest({ model: other }), other, metadata())
    expect(unbudgeted.body.reasoning?.max_tokens).toBeUndefined()
    expect(unbudgeted.body.max_tokens).toBe(100)
    expect(unbudgeted.units).toBe(usdUnits('0.000001', 1000) + usdUnits('0.000002', 200))
    expect(() => boundChatRequest(chatRequest({ model: other }), other, { ...metadata(), supportedParameters: ['tools', 'max_tokens'], pricing: { ...metadata().pricing, input_cache_write: '1' } })).toThrow(/cache writes/)
    const bounded = boundChatRequest(chatRequest(), model, { ...metadata(), reasoning: { supportsMaxTokens: true, mandatory: true } })
    expect(bounded.body.reasoning.max_tokens).toBe(99)
    expect(bounded.units).toBe(1_398_000)
  })
  it('bounds Gemini thinking models whose output limit includes reasoning and whose caching is implicit', () => {
    const gemini = 'google/gemini-4-neon'
    const meta = {
      ...metadata(),
      supportedParameters: ['tools', 'structured_outputs', 'max_tokens', 'reasoning', 'reasoning_effort'],
      reasoning: { supportsMaxTokens: false, mandatory: true },
      pricing: { prompt: '0.000003', completion: '0.000015', image: '0.000003', internal_reasoning: '0.000015', input_cache_read: '0.00000015', input_cache_write: '0.0000000833333333333333' }
    }
    const { body, units } = boundChatRequest(chatRequest({ model: gemini, reasoning: { effort: 'high', summary: 'auto' } }), gemini, meta)
    expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(body.max_tokens).toBe(100)
    expect(body.provider.max_price).toEqual({ prompt: 3, completion: 15, request: 0, image: 0.000003 })
    expect(units).toBe(usdUnits('0.000003', 1000) + usdUnits('0.000015', 100))
    expect(() => boundChatRequest(chatRequest({ model: gemini }), gemini, { ...meta, pricing: { ...meta.pricing, internal_reasoning: '0.00002' } })).toThrow(/internal-reasoning/)
    expect(() => boundChatRequest(chatRequest(), model, { ...metadata(), supportedParameters: ['tools', 'max_tokens'], pricing: { ...metadata().pricing, internal_reasoning: '0.000001' } })).toThrow(/internal-reasoning/)
  })
  it('reserves input by the forwarded body size, caps at context window, and charges images on top', () => {
    const meta = { ...metadata(), contextLength: 1_000_000 }
    const { body, units } = boundChatRequest(chatRequest({ messages: [{ role: 'system', content: 'Be brief. ✓' }, { role: 'user', content: 'hi' }], tools: [fnTool('Read')] }), model, meta)
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
    expect(units).toBe(usdUnits('0.000001', bytes + INPUT_TOKEN_MARGIN) + usdUnits('0.000002', 100))
    expect(units).toBeLessThan(usdUnits('0.000001', 1_000_000) / 100)

    const cappedMeta = { ...metadata(), contextLength: 2000 }
    const big = chatRequest({ messages: [{ role: 'user', content: 'x'.repeat(10_000) }] })
    expect(boundChatRequest(big, model, cappedMeta).units).toBe(usdUnits('0.000001', 2000) + usdUnits('0.000002', 100))

    const imgMeta = { ...metadata(), contextLength: 1_000_000, pricing: { ...metadata().pricing, image: '0.001' } }
    const img = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
    const imgBounded = boundChatRequest(chatRequest({ messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, img, img] }] }), model, imgMeta)
    const imgBytes = Buffer.byteLength(JSON.stringify(imgBounded.body), 'utf8')
    expect(imgBounded.units).toBe(usdUnits('0.000001', imgBytes + INPUT_TOKEN_MARGIN) + usdUnits('0.000002', 100) + usdUnits('0.001', 2))
  })
})

describe('durable weekly spending', () => {
  it('uses precise decimal money and validates finite cents/range', () => {
    expect(usdUnits('0.00000000001', 100)).toBe(1)
    expect(usdUnits('1e-10', 10)).toBe(1)
    expect(usdUnits(0.1)).toBe(100_000_000)
    expect(validateLimit(0.29)).toBe(290_000_000)
    for (const value of [NaN, Infinity, -1, 0.001, 1000000.01, '1', undefined]) expect(() => setBudget({ limitUsd: value })).toThrow()
    expect(() => setBudget({ limitUsd: 1, apiKey: KEY })).toThrow()
  })
  it('admits the exact boundary, refuses zero including free requests, and allows unlimited', () => {
    setBudget({ limitUsd: 1 })
    const id = reserve(model, credential()!.id, usdUnits('1'))
    expect(budget()).toMatchObject({ reservedUsd: 1, remainingUsd: 0 })
    expect(() => reserve(model, credential()!.id, 1)).toThrow(/weekly budget/)
    settle(id, 1)
    expect(budget()).toMatchObject({ spentUsd: 1, reservedUsd: 0 })
    setBudget({ limitUsd: 0 })
    expect(() => reserve(model, credential()!.id, 0)).toThrow(/weekly budget/)
    setBudget({ limitUsd: null })
    expect(() => reserve(model, credential()!.id, usdUnits('100'))).not.toThrow()
    expect(budget().remainingUsd).toBeNull()
  })
  it('competes across projects atomically; deletion, replacement, and cap reduction keep history', async () => {
    const projects = [createProject('a', '/a'), createProject('b', '/b')]
    setBudget({ limitUsd: 1 })
    const results = await Promise.allSettled(projects.map(async () => reserve(model, credential()!.id, usdUnits('0.6'))))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const first = pendingRequests()[0]
    saveKey({ key: 'sk-or-replacement-private-key' })
    expect(credential(first.credential_id)?.key).toBe(KEY)
    projects.forEach((p) => removeProject(p.id))
    expect(budget().reservedUsd).toBe(0.6)
    settle(first.id, '0.4')
    setBudget({ limitUsd: 0.3 })
    expect(budget().spentUsd).toBe(0.4)
    expect(() => reserve(model, credential()!.id, 0)).toThrow(/weekly budget/)
  })
  it('settles repeated terminal events once and accounts for retries as separate requests', () => {
    const auth = credential()!
    const first = reserve(model, auth.id, 10000)
    rememberGeneration(first, 'gen-first')
    expect(settle(first, '0.000005')).toBe(0.000005)
    expect(settle(first, '0.000005')).toBeNull()
    const retry = reserve(model, auth.id, 10000)
    rememberGeneration(retry, 'gen-retry')
    settle(retry, '0.000006')
    expect(budget().spentUsd).toBe(0.000011)
  })
  it('retains missing usage through crash/restart and reconciles with the original credential', async () => {
    const id = reserve(model, credential()!.id, usdUnits('0.2'))
    rememberGeneration(id, 'gen-lost')
    expect(settle(id, undefined)).toBeNull()
    expect(settle(id, null)).toBeNull()
    saveKey({ key: 'sk-or-next-test-private-key' })
    getDb().$client.close()
    initDb(dir)
    expect(budget().reservedUsd).toBe(0.2)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { id: 'gen-lost', total_cost: 0.07, finish_reason: 'stop' } }))))
    await reconcile()
    expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringMatching(/\/generation\?id=gen-lost/), expect.objectContaining({ headers: { Authorization: `Bearer ${KEY}` } }))
    expect(budget()).toMatchObject({ spentUsd: 0.07, reservedUsd: 0 })
  })
  it('never reconciles in-flight or non-final lookup costs as a final bill', async () => {
    const id = reserve(model, credential()!.id, usdUnits('0.2'))
    rememberGeneration(id, 'gen-inflight')
    const fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ data: { id: 'gen-inflight', total_cost: 0, finish_reason: null } })))
    vi.stubGlobal('fetch', fetch)
    await reconcile()
    expect(fetch).not.toHaveBeenCalled()
    requestFinished(id)
    await reconcile()
    expect(budget().reservedUsd).toBe(0.2)
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: 'gen-inflight', total_cost: 0.1, finish_reason: 'error' } })))
    await reconcile()
    expect(budget()).toMatchObject({ spentUsd: 0.1, reservedUsd: 0 })
  })
  it('does not assign a repeated generation to another request', () => {
    const first = reserve(model, credential()!.id, 100)
    const second = reserve(model, credential()!.id, 100)
    expect(rememberGeneration(first, 'gen-unique')).toBe(true)
    expect(rememberGeneration(second, 'gen-unique')).toBe(false)
    expect(rememberGeneration(second, KEY)).toBe(false)
  })
  it('retains unknown charges on failed lookup/key removal and attributes rollover to Monday UTC', async () => {
    const sunday = Date.parse('2026-11-22T23:59:59.999Z'), monday = sunday + 1
    expect(weekStart(sunday)).toBe(Date.parse('2026-11-16T00:00:00Z'))
    expect(weekStart(monday)).toBe(Date.parse('2026-11-23T00:00:00Z'))
    const id = reserve(model, credential()!.id, usdUnits('0.5'), sunday)
    rememberGeneration(id, 'gen-sunday')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await reconcile()
    expect(budget(sunday).reservedUsd).toBe(0.5)
    expect(budget(monday)).toMatchObject({ spentUsd: 0, reservedUsd: 0, priorReservedUsd: 0.5, resetsAt: monday + 7 * 86400_000 })
    settle(id, '0.1')
    expect(budget(sunday).spentUsd).toBe(0.1)
    expect(budget(monday).spentUsd).toBe(0)
  })
})

function makeClient(upstream: typeof fetch) {
  const c = new OpenRouterClient(upstream)
  clients.push(c)
  return c
}

describe('direct OpenRouterClient forwarding & billing', () => {
  it('reserves atomically before forwarding to /chat/completions and enforces changed caps immediately', async () => {
    setBudget({ limitUsd: 0.01 })
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({
      id: 'gen-1', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {}
    }), { headers: { 'Content-Type': 'application/json' } }))
    const client = makeClient(upstream)
    const concurrent = await Promise.allSettled(Array.from({ length: 9 }, () => client.complete({ model, request: chatRequest() })))
    expect(concurrent.filter((r) => r.status === 'fulfilled')).toHaveLength(8)
    expect(concurrent.filter((r) => r.status === 'rejected')).toHaveLength(1)
    expect(upstream).toHaveBeenCalledTimes(8)
    expect(pendingRequests()).toHaveLength(8)

    setBudget({ limitUsd: 0 })
    await expect(client.complete({ model, request: chatRequest() })).rejects.toThrow(/weekly budget/)
    expect(upstream).toHaveBeenCalledTimes(8)

    const [url, init] = upstream.mock.calls[0]
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(init!.headers).toMatchObject({ Authorization: `Bearer ${KEY}`, 'X-OpenRouter-Title': 'aide' })
    expect(init!.redirect).toBe('error')
    expect(JSON.stringify(init!.body)).not.toContain(KEY)
    expect(JSON.parse(init!.body as string).provider.max_price).toEqual({ prompt: 1, completion: 2, request: 0, image: 0 })
  })

  it('reassembles fragmented SSE chunks, reasoning_details, tool calls, and settles usage once', async () => {
    const chunks = [
      ': heartbeat\r\n\r\n',
      `data: ${JSON.stringify({ id: 'gen-frag', choices: [{ index: 0, delta: { role: 'assistant', reasoning: 'think ', reasoning_details: [{ index: 0, type: 'reasoning.text', text: 'think ' }] } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ id: 'gen-frag', choices: [{ index: 0, delta: { reasoning: 'more', reasoning_details: [{ index: 0, type: 'reasoning.text', text: 'more', signature: 'sig-1' }], content: 'Hel' } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ id: 'gen-frag', choices: [{ index: 0, delta: { content: 'lo', tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: 'Re', arguments: '{"file_' } }] } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ id: 'gen-frag', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'ad', arguments: 'path":"a.txt"}' } }] }, finish_reason: 'tool_calls' }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ id: 'gen-frag', choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 3 }, cost: 0.0004 } })}\r\n\r\n`,
      // Duplicate terminal usage chunk must never double-settle.
      `data: ${JSON.stringify({ id: 'gen-frag', choices: [], usage: { cost: 0.0004 } })}\n\ndata: [DONE]\n\n`
    ].join('')

    const events: any[] = []
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode(chunks)
        for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5))
        controller.close()
      }
    }), { headers: { 'Content-Type': 'text/event-stream' } }))
    const client = makeClient(upstream)
    const res = await client.complete({ model, request: chatRequest({ stream: true }), onEvent: (e) => events.push(e) })

    expect(res).toMatchObject({
      id: 'gen-frag',
      content: 'Hello',
      reasoning: 'think more',
      reasoningDetails: [{ index: 0, type: 'reasoning.text', text: 'think more', signature: 'sig-1' }],
      toolCalls: [{ id: 'tc1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.txt"}' } }],
      finishReason: 'tool_calls'
    })
    expect(events).toEqual([{ type: 'usage', inputTokens: 12, outputTokens: 8, cacheReadTokens: 4, reasoningTokens: 3, costUsd: 0.0004, costKind: 'billed' }])
    expect(budget()).toMatchObject({ spentUsd: 0.0004, reservedUsd: 0 })
  })

  it('sanitizes provider errors, settles charged failures, releases pre-generation rejections, and classifies 429', async () => {
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { code: 'no_endpoints', message: `No endpoints for hello ${KEY}`, metadata: { secret: 'do not forward' } }
      }), { status: 404 }))
      .mockResolvedValueOnce(new Response('not json', { status: 404, headers: { 'x-generation-id': 'gen-pending' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'gen-charged', usage: { cost: 0.0003 }, error: { message: 'Generation failed' } }), { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Rate limited' } }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: {} }), { status: 429, headers: { 'x-generation-id': 'gen-limited' } }))
    const client = makeClient(upstream)

    // 1. Pre-generation 404 released + redacted
    let err1: any
    try { await client.complete({ model, request: chatRequest() }) } catch (e) { err1 = e }
    expect(err1).toBeInstanceOf(OpenRouterHttpError)
    expect(err1.message).toContain('No endpoints')
    expect(err1.message).toContain('no_endpoints')
    expect(err1.message).toContain('reservation was released')
    for (const secret of [KEY, 'hello', 'do not forward']) expect(err1.message).not.toContain(secret)
    expect(budget()).toMatchObject({ reservedUsd: 0, spentUsd: 0 })

    // 2. Identified 404 stays reserved
    await expect(client.complete({ model, request: chatRequest() })).rejects.toThrow(/unknown charge remains reserved/)
    expect(budget()).toMatchObject({ reservedUsd: 0.0012, pendingRequests: 1 })

    // 3. Charged 500 settles reported cost
    await expect(client.complete({ model, request: chatRequest() })).rejects.toThrow(/reported charge was accounted for/)
    expect(budget()).toMatchObject({ spentUsd: 0.0003, reservedUsd: 0.0012, pendingRequests: 1 })

    // 4. Pre-generation 429 released and classified rateLimited: true
    let err4: any
    try { await client.complete({ model, request: chatRequest() }) } catch (e) { err4 = e }
    expect(err4).toBeInstanceOf(OpenRouterHttpError)
    expect(err4.rateLimited).toBe(true)
    expect(budget()).toMatchObject({ spentUsd: 0.0003, reservedUsd: 0.0012, pendingRequests: 1 })

    // 5. Identified 429 stays reserved
    await expect(client.complete({ model, request: chatRequest() })).rejects.toThrow(/rate limited/)
    expect(budget()).toMatchObject({ reservedUsd: 0.0024, pendingRequests: 2 })
  })

  it('reassembles SSE tool calls when providers reuse index:0 with distinct ids or omit index on continuation chunks', async () => {
    const reusedIndexChunks = [
      `data: ${JSON.stringify({ id: 'gen-tc-reuse', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.txt"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'gen-tc-reuse', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_b', type: 'function', function: { name: 'Glob', arguments: '{"pattern":' } }] } }] })}\n\n`,
      // Continuation chunk omitting both index and id appends to the most recent slot (call_b).
      `data: ${JSON.stringify({ id: 'gen-tc-reuse', choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '"*.ts"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'gen-tc-reuse', choices: [], usage: { cost: 0.0001 } })}\n\ndata: [DONE]\n\n`
    ].join('')

    const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(reusedIndexChunks, { headers: { 'Content-Type': 'text/event-stream' } }))
    const client = makeClient(upstream)
    const res = await client.complete({ model, request: chatRequest({ stream: true }) })
    expect(res.toolCalls).toEqual([
      { id: 'call_a', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.txt"}' } },
      { id: 'call_b', type: 'function', function: { name: 'Glob', arguments: '{"pattern":"*.ts"}' } }
    ])
  })

  it('handles mid-stream SSE error payloads and prevents replayed body or header generation IDs from settling another request', async () => {
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ id: 'gen-err-stream', error: { code: 429, message: `Too fast ${KEY}` } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }))
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ id: 'gen-first', choices: [{ index: 0, delta: { content: 'a' }, finish_reason: 'stop' }], usage: { cost: 0.0001 } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream', 'x-generation-id': 'gen-hdr-1' } }))
      // Replay 1: body id matches already-owned gen-hdr-1
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ id: 'gen-hdr-1', choices: [{ index: 0, delta: { content: 'b' }, finish_reason: 'stop' }], usage: { cost: 0.0001 } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }))
      // Replay 2: header x-generation-id matches gen-hdr-1 while usage chunk omits obj.id
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'c' }, finish_reason: 'stop' }], usage: { cost: 0.0001 } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream', 'x-generation-id': 'gen-hdr-1' } }))
      // Replay 3: header x-generation-id matches gen-hdr-1 while usage chunk uses a different obj.id
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ id: 'gen-spoofed', choices: [{ index: 0, delta: { content: 'd' }, finish_reason: 'stop' }], usage: { cost: 0.0001 } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream', 'x-generation-id': 'gen-hdr-1' } }))
    const client = makeClient(upstream)

    let streamErr: any
    try { await client.complete({ model, request: chatRequest({ stream: true }) }) } catch (e) { streamErr = e }
    expect(streamErr).toBeInstanceOf(OpenRouterHttpError)
    expect(streamErr.rateLimited).toBe(true)
    expect(streamErr.message).not.toContain(KEY)

    await client.complete({ model, request: chatRequest({ stream: true }) })
    await client.complete({ model, request: chatRequest({ stream: true }) })
    await client.complete({ model, request: chatRequest({ stream: true }) })
    await client.complete({ model, request: chatRequest({ stream: true }) })
    // All 3 replayed requests stay conservatively reserved; only the first request settled ($0.0001).
    expect(budget()).toMatchObject({ spentUsd: 0.0001, reservedUsd: 0.0048, pendingRequests: 4 })
  })
})

it('parses multiline SSE and CR/LF boundaries without dropping data', () => {
  const frames: string[] = []
  const parser = new SseDecoder((data) => frames.push(data))
  for (const char of 'data: {\r\ndata: "cost": 1}\r\n\r\n') parser.push(char)
  parser.push('', true)
  expect(frames).toEqual(['{\n"cost": 1}'])
})

it('rejects credential-bearing project settings while accepting the wire provider extension', async () => {
  const { validateProjectSettings } = await import('../src/main/services/projectSettings')
  const project = createProject('p', '/project')
  expect(() => validateProjectSettings({ ...project.settings, openrouter: { apiKey: KEY } })).toThrow(/global OpenRouter settings/)
  expect(() => validateProjectSettings({ ...project.settings, chatAgent: { provider: 'openrouter', model, apiKey: KEY } })).toThrow(/global OpenRouter settings/)
  expect(validateProjectSettings({ ...project.settings, chatAgent: { provider: 'openrouter', model } }).chatAgent).toEqual({ provider: 'openrouter', model })
})
