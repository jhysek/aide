import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDb, getDb, schema } from '../src/main/db'
import { configureMcpStorage } from '../src/main/mcp/registry'
import { connection, credential, removeKey, saveKey, setting, testConnection, writeSetting } from '../src/main/openrouter/settings'
import { budget, pendingRequests, reconcile, rememberGeneration, requestFinished, reserve, setBudget, settle, weekStart } from '../src/main/openrouter/ledger'
import { usdUnits, validateLimit } from '../src/main/openrouter/money'
import { canUseOpenRouterModel, cachedModels, enabledModelIds, setEnabledModels, modelTiers, fallbackEnabled, setFallbackEnabled, openRouterFallbacks, modelMetadata, parseCatalog, refreshCatalog, validateCapabilities } from '../src/main/openrouter/catalog'
import { getGlobalWorkers, getMigratedOpenRouterModels, resolveWorkers, setGlobalWorkers } from '../src/main/agents/workers'
import { fallbackChain } from '../src/main/agents/fallback'
import { boundRequest, flatToolName, INPUT_TOKEN_MARGIN } from '../src/main/openrouter/bounds'
import { OpenRouterGateway } from '../src/main/openrouter/gateway'
import { SseDecoder } from '../src/main/openrouter/sse'
import { createProject, removeProject } from '../src/main/repo'

const realFetch = globalThis.fetch
const KEY = 'sk-or-private-test-key-never-expose'
const model = 'openai/test-exact:version'
export const catalog = { data: [{ id: model, name: 'Test model', context_length: 1000,
  architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
  top_provider: { max_completion_tokens: 100 }, supported_parameters: ['tools', 'structured_outputs', 'max_tokens', 'reasoning'],
  endpoints: ['/api/v1/responses'], pricing: { prompt: '0.000001', completion: '0.000002', request: '0', image: '0', input_cache_read: '0.0000001' }
}] }
const metadata = () => parseCatalog(catalog)[0].openrouter!
const cache = () => { writeSetting('openrouter.catalog', { fetchedAt: Date.now(), models: parseCatalog(catalog) }); writeSetting('openrouter.catalogStatus', 'ready') }
const request = (patch = {}) => ({ model, input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }], stream: false, max_output_tokens: 100, ...patch })
let dir: string
let gateways: OpenRouterGateway[]
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-openrouter-test-'))
  initDb(dir)
  gateways = []
  configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(`encrypted:${s}`), decryptString: (b) => b.toString().slice(10) })
  saveKey({ key: KEY })
  cache()
})
afterEach(async () => {
  await Promise.all(gateways.map((g) => g.close()))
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
    supported_parameters: [...(tools ? ['tools'] : []), ...(structured ? ['structured_outputs'] : [])], endpoints: ['/api/v1/responses'],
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
    // Re-enabling keeps its centralized tier placement.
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
      // Duplicate model in a lower tier should not appear twice.
      { provider: 'openrouter', model: 'm/light', tier: 'trivial' },
      { provider: 'openrouter', model: 'm/trivial', tier: 'trivial' }
    ])
    expect(openRouterFallbacks('light', {}).map((a) => a.model)).toEqual(['m/light', 'm/std', 'm/hard', 'm/hard2', 'm/trivial'])
    expect(openRouterFallbacks('light', { structuredOutput: true }).map((a) => a.model)).toEqual(['m/light', 'm/std', 'm/hard', 'm/trivial'])
    expect(openRouterFallbacks('hard', {})[0]).toEqual({ provider: 'openrouter', model: 'm/hard', label: 'm/hard', tier: 'hard' })
    expect(canUseOpenRouterModel('m/hard', {})).toBe(true)
    expect(canUseOpenRouterModel('m/notools', {})).toBe(false)
    expect(canUseOpenRouterModel('m/hard2', { structuredOutput: true })).toBe(false)

    // Disabled OpenRouter models must not become fallback candidates.
    setEnabledModels({ models: ['m/std', 'm/hard'] })
    expect(openRouterFallbacks('light', {}).map((a) => a.model)).toEqual(['m/std', 'm/hard'])
    expect(canUseOpenRouterModel('m/light', {})).toBe(false)

    // Paid fallback opt-out blocks automatic OpenRouter fallback and fallback eligibility checks.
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
    // Legacy settings: m/disabled is not enabled, m/bad-tools lacks tool calling, m/existing is already placed centrally.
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

    // Removing or reordering must not resurrect legacy entries.
    setGlobalWorkers([
      { provider: 'claude', model: 'claude-opus-5-5', tier: 'hard', label: 'Opus 5.5' },
      { provider: 'openrouter', model: 'm/legacy-light', tier: 'standard', label: 'm/legacy-light' }
    ])
    expect(getGlobalWorkers().map((w) => w.model)).toEqual(['claude-opus-5-5', 'm/legacy-light'])
    expect(openRouterFallbacks('hard', {}).map((a) => a.model)).toEqual(['m/legacy-light'])
  })
  it('preserves migrated post-subscription fallback order until priority is changed and keeps enabledModels order', () => {
    // Enable A then B, but insert tiers in reverse order (B then A).
    seed(['m/or-a', 'm/or-b'])
    setEnabledModels({ models: ['m/or-a', 'm/or-b'] })
    writeSetting('openrouter.modelTiers', {
      'm/or-b': 'hard',
      'm/or-a': 'hard'
    })

    // Migration preserves enabledModels order (A before B) and does not populate agents.workers when unset.
    expect(getMigratedOpenRouterModels()).toEqual(['m/or-a', 'm/or-b'])
    expect(openRouterFallbacks('hard', {}).map((a) => a.model)).toEqual(['m/or-a', 'm/or-b'])

    // Default Hard roster: Codex -> Claude -> Gemini -> OpenRouter (A -> B), not Codex -> OpenRouter -> Claude -> Gemini.
    const defaultChain = fallbackChain(
      { provider: 'codex', model: 'gpt-6.1-sol', tier: 'hard', label: 'Sol 6.1' },
      'worker',
      (t) => openRouterFallbacks(t, {}),
      { workers: resolveWorkers(), canUseOpenRouter: (m) => canUseOpenRouterModel(m, {}) }
    )
    expect(defaultChain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'codex:gpt-6.1-sol',
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-high',
      'cursor:composer-2.5',
      'openrouter:m/or-a',
      'openrouter:m/or-b'
    ])

    // Editing another tier keeps m/or-a and m/or-b post-subscription.
    setGlobalWorkers([
      ...getGlobalWorkers(),
      { provider: 'gemini', model: 'gemini-3.8-flash-low', tier: 'trivial', label: 'Flash Low' }
    ])
    expect(getMigratedOpenRouterModels()).toEqual(['m/or-a', 'm/or-b'])

    // Explicitly moving m/or-a above Codex Sol promotes m/or-a before unconfigured subscription providers while keeping m/or-b post-subscription.
    const current = getGlobalWorkers()
    const solIdx = current.findIndex((w) => w.model === 'gpt-6.1-sol')
    const orA = current.find((w) => w.model === 'm/or-a')!
    const reordered = current.filter((w) => w.model !== 'm/or-a')
    reordered.splice(solIdx, 0, orA)
    setGlobalWorkers(reordered)
    expect(getMigratedOpenRouterModels()).toEqual(['m/or-b'])
    const promotedChain = fallbackChain(
      orA,
      'orchestrator',
      (t) => openRouterFallbacks(t, {}),
      { workers: resolveWorkers(), canUseOpenRouter: (m) => canUseOpenRouterModel(m, {}) }
    )
    expect(promotedChain.map((a) => `${a.provider}:${a.model}`)).toEqual(['openrouter:m/or-a', 'codex:gpt-6.1-sol', 'claude:claude-opus-5-5', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5'])
    const orchChain = fallbackChain(
      { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5' },
      'orchestrator',
      (t) => openRouterFallbacks(t, {}),
      { workers: resolveWorkers(), canUseOpenRouter: (m) => canUseOpenRouterModel(m, {}) }
    )
    expect(orchChain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'openrouter:m/or-a',
      'codex:gpt-6.1-sol',
      'gemini:gemini-4-neon-high',
      'cursor:composer-2.5',
      'openrouter:m/or-b'
    ])
  })
  it('preserves custom project legacy workers when legacy OpenRouter tiers exist and no global roster was saved', () => {
    seed(['m/or-hard'])
    writeSetting('openrouter.modelTiers', { 'm/or-hard': 'hard' })

    const projectWorkers = [
      { provider: 'gemini' as const, model: 'gemini-4-neon-xhigh', tier: 'hard' as const, label: 'Gemini 4 Neon (XHigh)' }
    ]
    const resolved = resolveWorkers(projectWorkers)
    expect(resolved).toEqual(projectWorkers)

    const chain = fallbackChain(
      resolved[0],
      'worker',
      (t) => openRouterFallbacks(t, {}),
      { workers: resolved, canUseOpenRouter: (m) => canUseOpenRouterModel(m, {}) }
    )
    expect(chain.map((a) => `${a.provider}:${a.model}`)).toEqual([
      'gemini:gemini-4-neon-xhigh',
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'cursor:composer-2.5',
      'gemini:gemini-4-neon-high',
      'openrouter:m/or-hard'
    ])
  })
  it('migrates and edits large legacy rosters exceeding 100 combined entries without truncation or save errors', () => {
    const ids = Array.from({ length: 120 }, (_, i) => `vendor/model-${i}`)
    seed(ids)
    writeSetting('openrouter.modelTiers', Object.fromEntries(ids.map((id, i) => [id, i % 2 === 0 ? 'hard' : 'standard'])))

    const initial = getGlobalWorkers()
    expect(initial).toHaveLength(125)
    expect(getMigratedOpenRouterModels()).toEqual(ids)

    // Saving the full >100-entry list and removing or reordering entries must succeed.
    const removedFirst = initial.filter((w) => w.model !== 'vendor/model-0')
    expect(setGlobalWorkers(removedFirst)).toHaveLength(124)
    expect(getGlobalWorkers().some((w) => w.model === 'vendor/model-0')).toBe(false)
    expect(getGlobalWorkers().some((w) => w.model === 'vendor/model-119')).toBe(true)
  })
})

describe('catalog and request capability bounds', () => {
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
  it('rejects missing tools, structured output, and image capabilities', () => {
    expect(() => validateCapabilities({ ...metadata(), supportedParameters: [] }, {})).toThrow(/tool calling/)
    expect(() => validateCapabilities({ ...metadata(), supportedParameters: ['tools'] }, { jsonSchema: {} })).toThrow(/structured output/)
    expect(() => validateCapabilities({ ...metadata(), inputModalities: ['text'] }, { images: ['img'] })).toThrow(/cannot read images/)
    expect(() => validateCapabilities(metadata(), { imageGeneration: true })).toThrow(/reported as missing/)
  })
  it('drops Codex-only input items, merges discovered tools, strips metadata, and refuses unknown types', () => {
    const msg = { type: 'message', role: 'user', content: 'hi', internal_chat_message_metadata_passthrough: { a: 1 } }
    const dropped = ['web_search_call', 'image_generation_call', 'compaction', 'compaction_summary', 'context_compaction', 'compaction_trigger', 'configuration_update', 'other', 'agent_message', 'tool_search_call'].map((type) => ({ type, encrypted_content: 'x' }))
    const bounded = boundRequest(request({
      input: [
        ...dropped, msg,
        { type: 'function_call', call_id: 'c', name: 'read', arguments: '{}', encrypted_function_args: 'zz' },
        { type: 'reasoning', encrypted_content: 'keep', summary: [] },
        { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'extra', parameters: { type: 'object' } }, { type: 'web_search' }] },
        { type: 'tool_search_output', tools: [{ type: 'function', name: 'found', parameters: { type: 'object' } }] }
      ],
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }, { type: 'tool_search' }]
    }), model, metadata())
    expect(bounded.body.input.map((i: any) => i.type)).toEqual(['message', 'function_call', 'reasoning'])
    expect(bounded.body.input[0]).not.toHaveProperty('internal_chat_message_metadata_passthrough')
    expect(bounded.body.input[1]).not.toHaveProperty('encrypted_function_args')
    expect(bounded.body.input[2].encrypted_content).toBe('keep')
    expect(bounded.body.tools.map((x: any) => x.name)).toEqual(['read', 'extra', 'found'])
    expect(() => boundRequest(request({ input: [{ type: 'additional_tools', tools: [{ type: 'function', name: 'read', parameters: {} }] }], tools: [{ type: 'function', name: 'read', parameters: {} }] }), model, metadata())).toThrow(/Duplicate tool names/)
    expect(() => boundRequest(request({ input: [{ type: 'xyz', content: 'secret' }] }), model, metadata())).toThrow(/Unsupported Codex input item type 'xyz'/)
    expect(() => boundRequest(request({ input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://x/y.png' }] }] }), model, metadata())).toThrow(/Remote image URLs/)
  })
  it('enforces matching price ceilings, token limits, cache controls, and local tools', () => {
    const bounded = boundRequest(request({ max_output_tokens: 100000, tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }], service_tier: 'priority' }), model, metadata())
    expect(bounded.units).toBe(1_200_000)
    expect(bounded.body).toMatchObject({ max_output_tokens: 100, store: false, prompt_cache_options: { mode: 'explicit' }, provider: { require_parameters: true, allow_fallbacks: false, max_price: { prompt: 1, completion: 2, request: 0, image: 0 } } })
    expect(bounded.body.service_tier).toBeUndefined()
    expect(boundRequest(request({ tools: [{ type: 'web_search' }], tool_choice: { type: 'web_search' } }), model, metadata()).body).not.toHaveProperty('tools')
    expect(() => boundRequest(request({ tools: [{ type: 'mystery_tool' }] }), model, metadata())).toThrow(/Unsupported tool type\(s\): mystery_tool\..*billed server tools/)
    expect(() => boundRequest(request({ model: 'other' }), model, metadata())).toThrow(/selected model/)
    expect(() => boundRequest(request({ provider: { base_url: 'https://evil' } }), model, metadata())).toThrow(/routing options/)
    expect(() => boundRequest(request({ plugins: [{ id: 'web' }] }), model, metadata())).toThrow()
    expect(() => boundRequest(request({ previous_response_id: 'hidden-context' }), model, metadata())).toThrow()
  })
  it('only forwards parallel tool call preferences when advertised by the model', () => {
    const req = request({ parallel_tool_calls: false, tools: [{ type: 'function', name: 'read' }] })
    expect(boundRequest(req, model, metadata()).body).not.toHaveProperty('parallel_tool_calls')
    expect(boundRequest(req, model, { ...metadata(), supportedParameters: [...metadata().supportedParameters, 'parallel_tool_calls'] }).body.parallel_tool_calls).toBe(false)
  })
  it('refuses unbounded pricing and premium schemes before forwarding', () => {
    for (const patch of [
      { contextLength: 0 }, { pricing: {} }, { supportedParameters: ['tools'] },
      { pricing: { ...metadata().pricing, internal_reasoning: '1' } },
      { pricing: { ...metadata().pricing, input_cache_read: '1' } }
    ]) expect(() => boundRequest(request(), model, { ...metadata(), ...patch })).toThrow(/pricing unavailable/)
    const other = 'unknown/thinking'
    const unbudgeted = boundRequest(request({ model: other }), other, metadata())
    expect(unbudgeted.body.reasoning?.max_tokens).toBeUndefined()
    expect(unbudgeted.body.max_output_tokens).toBe(100)
    expect(unbudgeted.units).toBe(usdUnits('0.000001', 1000) + usdUnits('0.000002', 200))
    expect(() => boundRequest(request({ model: other }), other, { ...metadata(), supportedParameters: ['tools', 'max_tokens'], pricing: { ...metadata().pricing, input_cache_write: '1' } })).toThrow(/cache writes/)
    const bounded = boundRequest(request(), model, { ...metadata(), reasoning: { supportsMaxTokens: true, mandatory: true } })
    expect(bounded.body.reasoning.max_tokens).toBe(99)
    expect(bounded.units).toBe(1_398_000)
  })
  it('bounds Gemini thinking models whose output limit includes reasoning and whose caching is implicit', () => {
    // Pricing/parameter shape of google/gemini-4-neon in the live OpenRouter catalog.
    const gemini = 'google/gemini-4-neon'
    const meta = { ...metadata(), supportedParameters: ['tools', 'structured_outputs', 'max_tokens', 'reasoning', 'reasoning_effort'], reasoning: { supportsMaxTokens: false, mandatory: true },
      pricing: { prompt: '0.000003', completion: '0.000015', image: '0.000003', internal_reasoning: '0.000015', input_cache_read: '0.00000015', input_cache_write: '0.0000000833333333333333' } }
    const { body, units } = boundRequest(request({ model: gemini, reasoning: { effort: 'high', summary: 'auto' } }), gemini, meta)
    expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(body.max_output_tokens).toBe(100)
    // OpenRouter omits zero prices; a missing request price is forwarded as a 0 ceiling.
    expect(body.provider.max_price).toEqual({ prompt: 3, completion: 15, request: 0, image: 0.000003 })
    expect(units).toBe(usdUnits('0.000003', 1000) + usdUnits('0.000015', 100))
    // Reasoning billed above the completion ceiling, or by a model whose reasoning is unbounded, stays refused.
    expect(() => boundRequest(request({ model: gemini }), gemini, { ...meta, pricing: { ...meta.pricing, internal_reasoning: '0.00002' } })).toThrow(/internal-reasoning/)
    expect(() => boundRequest(request(), model, { ...metadata(), supportedParameters: ['tools', 'max_tokens'], pricing: { ...metadata().pricing, internal_reasoning: '0.000001' } })).toThrow(/internal-reasoning/)
  })
  it('reserves input by the forwarded body size, not the full context window', () => {
    const meta = { ...metadata(), contextLength: 1_000_000 }
    const { body, units } = boundRequest(request({ instructions: 'Be brief. ✓', tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] }), model, meta)
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
    expect(units).toBe(usdUnits('0.000001', bytes + INPUT_TOKEN_MARGIN) + usdUnits('0.000002', 100))
    expect(units).toBeLessThan(usdUnits('0.000001', 1_000_000) / 100)
  })
  it('caps the input bound at the context window for oversized requests', () => {
    const meta = { ...metadata(), contextLength: 2000 }
    const big = request({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(10_000) }] }] })
    expect(boundRequest(big, model, meta).units).toBe(usdUnits('0.000001', 2000) + usdUnits('0.000002', 100))
  })
  it('still charges images by the image price on top of the byte-length input bound', () => {
    const meta = { ...metadata(), contextLength: 1_000_000, pricing: { ...metadata().pricing, image: '0.001' } }
    const image = { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' }
    const { body, units } = boundRequest(request({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'look' }, image, image] }] }), model, meta)
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
    expect(units).toBe(usdUnits('0.000001', bytes + INPUT_TOKEN_MARGIN) + usdUnits('0.000002', 100) + usdUnits('0.001', 2))
  })
  it('accepts reasoning models without a reasoning token budget from other providers', () => {
    const muse = 'meta/muse-wonder'
    const meta = { ...metadata(), supportedParameters: ['tools', 'max_tokens', 'reasoning', 'reasoning_effort'], reasoning: { supportsMaxTokens: false, mandatory: true } }
    const { body } = boundRequest(request({ model: muse, reasoning: { effort: 'high', summary: 'auto' } }), muse, meta)
    expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(() => boundRequest(request({ model: muse }), muse, { ...meta, pricing: { ...meta.pricing, internal_reasoning: '1' } })).toThrow(/internal-reasoning/)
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

async function gateway(upstream: typeof fetch, events: any[] = [], refusal = vi.fn()) {
  const g = new OpenRouterGateway(upstream)
  gateways.push(g)
  const lease = await g.lease(model, (e) => events.push(e), refusal)
  const post = (body = request(), extra: RequestInit = {}) => realFetch(`${lease.baseUrl}/responses`, { method: 'POST', headers: { Authorization: `Bearer ${lease.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...extra })
  return { g, lease, post, refusal }
}

describe('authenticated forwarding boundary', () => {
  it('reserves before forwarding, refuses a second request, and enforces changed caps immediately', async () => {
    setBudget({ limitUsd: 0.01 })
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ id: 'gen-1', usage: {} })))
    const { post, refusal } = await gateway(upstream)
    const concurrent = await Promise.all([post(), ...Array.from({ length: 8 }, () => post())])
    expect(concurrent.every((r) => r.status === 200 || r.status === 402)).toBe(true)
    expect(upstream).toHaveBeenCalledTimes(8)
    expect(pendingRequests()).toHaveLength(8)
    expect(refusal).toHaveBeenCalledWith(expect.stringContaining('weekly budget'), 'aide_budget_exhausted')
    setBudget({ limitUsd: 0 })
    expect((await post()).status).toBe(402)
    expect(upstream).toHaveBeenCalledTimes(8)
    const [url, init] = upstream.mock.calls[0]
    expect(url).toBe('https://openrouter.ai/api/v1/responses')
    expect(init!.headers).toMatchObject({ Authorization: `Bearer ${KEY}` })
    expect(JSON.stringify(init!.body)).not.toContain(KEY)
    expect(JSON.parse(init!.body as string).provider.max_price).toEqual({ prompt: 1, completion: 2, request: 0, image: 0 })
  })
  it('blocks arbitrary routes/destinations, unauthenticated requests, and revoked leases', async () => {
    const upstream = vi.fn<typeof fetch>()
    const { lease, post } = await gateway(upstream)
    expect((await realFetch(`${lease.baseUrl}/responses`)).status).toBe(401)
    expect((await post(request({ base_url: 'https://evil' }))).status).toBe(400)
    expect((await realFetch(`${lease.baseUrl}/chat/completions`, { headers: { Authorization: `Bearer ${lease.token}` } })).status).toBe(404)
    lease.revoke()
    expect((await post()).status).toBe(401)
    expect(upstream).not.toHaveBeenCalled()
  })
  it.each(['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled'])('accounts fragmented repeated terminal SSE events (%s)', async (type) => {
    const terminal = { type, response: { id: 'gen-fragmented', usage: { cost: 0.0004 } } }
    const text = `: heartbeat\r\n\r\nevent: response.created\r\ndata: {"type":"response.created","response":{"id":"gen-fragmented"}}\r\n\r\nevent: ${type}\r\ndata: ${JSON.stringify(terminal)}\r\n\r\ndata: ${JSON.stringify(terminal)}\n\ndata: [DONE]\n\n`
    const events: any[] = []
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new ReadableStream({ start(controller) {
      const bytes = new TextEncoder().encode(text)
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3))
      controller.close()
    } }), { headers: { 'Content-Type': 'text/event-stream' } }))
    const { post } = await gateway(upstream, events)
    const response = await post(request({ stream: true }))
    expect(await response.text()).toContain('[DONE]')
    expect(events).toEqual([{ type: 'usage', costUsd: 0.0004, costKind: 'billed' }])
    expect(budget()).toMatchObject({ spentUsd: 0.0004, reservedUsd: 0 })
    expect(getDb().$client.prepare('SELECT generation_id FROM openrouter_requests').get()).toEqual({ generation_id: 'gen-fragmented' })
  })
  it('records charged HTTP failures and keeps missing/cancelled costs reserved', async () => {
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'gen-failed', usage: { cost: 0.0002 }, error: { message: KEY } }), { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'gen-unknown' })))
    const { post } = await gateway(upstream)
    const failed = await post()
    expect(failed.status).toBe(500)
    expect(await failed.text()).not.toContain(KEY)
    await (await post()).text()
    expect(budget()).toMatchObject({ spentUsd: 0.0002, reservedUsd: 0.0012, pendingRequests: 1 })
  })
  it('reports sanitized provider reasons and distinguishes rejected, pending and settled 404s', async () => {
    let token = ''
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({
      error: { code: 'no_endpoints', message: `No endpoints for hello ${KEY} ${token}`, metadata: { secret: 'do not forward' } }
    }), { status: 404 }))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ error: { code: 'no_endpoints', message: `No endpoints for hello ${KEY} ${token}`, metadata: { secret: 'do not forward' } } }), { status: 404 }))
      .mockResolvedValueOnce(new Response('not json', { status: 404, headers: { 'x-generation-id': 'gen-pending' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'gen-charged', usage: { cost: 0.0003 }, error: { message: 'Generation failed' } }), { status: 404 }))
    const { post, lease } = await gateway(upstream)
    token = lease.token
    const first = JSON.stringify(await (await post()).json())
    expect(first).toContain('No endpoints')
    expect(first).toContain('no_endpoints')
    expect(first).toContain('reservation was released')
    for (const secret of [KEY, token, 'hello', 'do not forward']) expect(first).not.toContain(secret)
    expect(budget()).toMatchObject({ reservedUsd: 0, spentUsd: 0 })
    const second = JSON.stringify(await (await post()).json())
    expect(second).toContain('unknown charge remains reserved')
    expect(second).not.toContain('not json')
    const third = JSON.stringify(await (await post()).json())
    expect(third).toContain('reported charge was accounted for')
    expect(budget()).toMatchObject({ reservedUsd: 0.0012, spentUsd: 0.0003, pendingRequests: 1 })
  })
  it('releases unbilled pre-generation rejections (rate limit, auth) but keeps identified ones reserved', async () => {
    writeSetting('openrouter.limitUnits', 2_400_000) // Room for exactly two bounded requests.
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Rate limited' } }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'No key' } }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: {} }), { status: 429, headers: { 'x-generation-id': 'gen-limited' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'gen-ok', usage: { cost: 0.001 } })))
    const { post, refusal } = await gateway(upstream)
    const limited = await post()
    expect(limited.status).toBe(429)
    expect(await limited.json()).toMatchObject({ error: { code: 'provider_rate_limited' } })
    expect((await post()).status).toBe(401)
    expect(budget()).toMatchObject({ spentUsd: 0, reservedUsd: 0, pendingRequests: 0 })
    expect((await post()).status).toBe(429)
    expect(budget()).toMatchObject({ reservedUsd: 0.0012, pendingRequests: 1 })
    expect((await post()).status).toBe(200)
    expect(budget()).toMatchObject({ spentUsd: 0.001, reservedUsd: 0.0012 })
    // Rate limiting is never a budget refusal.
    expect(refusal).not.toHaveBeenCalled()
  })
  it('classifies stale pricing and missing capabilities as actionable refusals before reserving', async () => {
    const upstream = vi.fn<typeof fetch>()
    const { post, refusal } = await gateway(upstream)
    const image = { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }
    writeSetting('openrouter.catalog', { fetchedAt: Date.now(), models: parseCatalog({ data: [{ ...catalog.data[0], architecture: { input_modalities: ['text'], output_modalities: ['text'] } }] }) })
    const noImages = await post(request({ input: [image] }))
    expect(noImages.status).toBe(400)
    expect(await noImages.json()).toMatchObject({ error: { code: 'aide_unsupported_request', message: expect.stringMatching(/cannot read images/) } })
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')))
    writeSetting('openrouter.catalog', { fetchedAt: 1, models: parseCatalog(catalog) })
    const stale = await post()
    expect(stale.status).toBe(400)
    expect(await stale.json()).toMatchObject({ error: { code: 'aide_pricing_unavailable' } })
    expect(refusal).toHaveBeenCalledWith(expect.stringMatching(/pricing unavailable/), 'aide_pricing_unavailable')
    expect(upstream).not.toHaveBeenCalled()
    expect(pendingRequests()).toHaveLength(0)
  })
  it('propagates disconnect cancellation to the upstream without releasing the reservation', async () => {
    let signal: AbortSignal
    const upstream = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      signal = init!.signal!
      return new Response(new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode('data: {"type":"response.created","response":{"id":"gen-disconnect"}}\n\n'))
        signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true })
      } }), { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const { post, lease } = await gateway(upstream)
    const response = await post(request({ stream: true }))
    const reader = response.body!.getReader()
    await reader.read()
    lease.revoke()
    await reader.cancel()
    expect(signal!.aborted).toBe(true)
    expect(budget()).toMatchObject({ reservedUsd: 0.0012, spentUsd: 0 })
    expect(pendingRequests()[0].generation_id).toBe('gen-disconnect')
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

describe('Codex 0.169 request compatibility', () => {
  // Shape captured from a real `codex exec` against a local mock provider (no paid call).
  const codexRequest = (patch = {}) => ({
    model, stream: true,
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'permissions' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'prompt' }, { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0K' }] },
      { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'README' },
      { type: 'function_call_output', call_id: 'call_2', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }
    ],
    tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }, { type: 'local_shell' }],
    tool_choice: 'auto', parallel_tool_calls: false, reasoning: { summary: 'auto' }, store: false,
    include: ['reasoning.encrypted_content'], prompt_cache_key: 'thread', text: { format: { type: 'json_schema', strict: true, schema: { type: 'object' }, name: 'codex_output_schema' } },
    client_metadata: { 'x-codex-installation-id': 'local-install-id', session_id: 'thread' },
    ...patch
  })
  it('accepts the Codex shape and strips local telemetry before forwarding', () => {
    const { body } = boundRequest(codexRequest(), model, metadata())
    expect(body.client_metadata).toBeUndefined()
    expect(body.prompt_cache_key).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('local-install-id')
    expect(body.input).toHaveLength(5)
  })
  // Tool grouping captured from a real `codex exec` (0.169) with MCP servers configured.
  const namespaced = (patch = {}) => codexRequest({
    tools: [
      { type: 'function', name: 'exec_command', strict: false, parameters: { type: 'object' } },
      { type: 'custom', name: 'apply_patch', format: { type: 'grammar' } },
      { type: 'local_shell' },
      { type: 'namespace', name: 'mcp__eshop_cz', description: 'Shop catalog guidance.', tools: [
        { type: 'function', name: 'get_product', description: 'Get a product.', strict: false, parameters: { type: 'object' }, cache_control: { type: 'ephemeral', ttl: '1h' } },
        { type: 'function', name: 'search_catalog', description: 'Search.', strict: false, parameters: { type: 'object' } }
      ] },
      { type: 'namespace', name: 'mcp__sentinelboard', description: '', tools: [{ type: 'function', name: 'sentinelboard_remove_metric_from_dashboard', strict: false, parameters: { type: 'object' } }] },
      { type: 'web_search', external_web_access: false }, { type: 'image_generation', output_format: 'png' }
    ],
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'prompt' }] },
      { type: 'function_call', call_id: 'call_1', name: 'get_product', namespace: 'mcp__eshop_cz', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'Wall time: 0.0023 seconds' }] }
    ],
    ...patch
  })
  it('flattens Codex namespaced MCP tools, drops billed server tools, and refuses unknown types by name', () => {
    const { body, toolNames } = boundRequest(namespaced(), model, metadata())
    expect(body.tools.map((t: any) => `${t.type}:${t.name}`)).toEqual([
      'function:exec_command', 'custom:apply_patch', 'local_shell:undefined', 'function:mcp__eshop_cz__get_product', 'function:mcp__eshop_cz__search_catalog',
      `function:${flatToolName('mcp__sentinelboard', 'sentinelboard_remove_metric_from_dashboard')}`
    ])
    expect(body.tools.every((t: any) => t.name === undefined || /^[A-Za-z0-9_-]{1,64}$/.test(t.name))).toBe(true)
    const long = flatToolName('mcp__codex_apps__a_rather_long_namespace', 'a_rather_long_tool_name_beyond_limits')
    expect(long).toMatch(/^[A-Za-z0-9_-]{64}$/)
    expect(long).toBe(flatToolName('mcp__codex_apps__a_rather_long_namespace', 'a_rather_long_tool_name_beyond_limits'))
    expect(JSON.stringify(body.tools)).not.toMatch(/web_search|image_generation|namespace|cache_control/)
    expect(body.tools[3].description).toBe('Shop catalog guidance.\n\nGet a product.')
    expect(body.tools[4].description).toBe('Search.')
    expect(body.input[1]).toEqual({ type: 'function_call', call_id: 'call_1', name: 'mcp__eshop_cz__get_product', arguments: '{}' })
    expect(toolNames.get('mcp__eshop_cz__get_product')).toEqual({ namespace: 'mcp__eshop_cz', name: 'get_product' })
    expect(toolNames.get(flatToolName('mcp__sentinelboard', 'sentinelboard_remove_metric_from_dashboard'))).toEqual({ namespace: 'mcp__sentinelboard', name: 'sentinelboard_remove_metric_from_dashboard' })
    // tool_choice on a dropped server tool falls back to auto; a namespaced choice is flattened.
    expect(boundRequest(namespaced({ tool_choice: { type: 'image_generation' } }), model, metadata()).body.tool_choice).toBe('auto')
    expect(boundRequest(namespaced({ tool_choice: { type: 'function', namespace: 'mcp__eshop_cz', name: 'get_product' } }), model, metadata()).body.tool_choice).toEqual({ type: 'function', name: 'mcp__eshop_cz__get_product' })
    for (const tools of [[{ type: 'mystery_tool' }, { type: 'web_search' }], [{ type: 'namespace', name: 'mcp__x', tools: [{ type: 'computer_use_preview' }, { type: 'mcp', server_label: 'remote' }, { type: 'file_search' }, { type: 'mystery_tool' }] }]]) {
      let message = ''
      try { boundRequest(codexRequest({ tools }), model, metadata()) } catch (error) { message = (error as Error).message }
      expect(message).toMatch(/^Unsupported tool type\(s\): (namespace\/)?mystery_tool\. /)
    }
    expect(() => boundRequest(codexRequest({ tools: [{ type: 'function', name: 'mcp__x__a' }, { type: 'namespace', name: 'mcp__x', tools: [{ type: 'function', name: 'a' }] }] }), model, metadata())).toThrow(/Duplicate tool names/)
    expect(() => boundRequest(codexRequest({ tools: Array.from({ length: 3 }, (_, i) => ({ type: 'namespace', name: `mcp__s${i}`, tools: Array.from({ length: 400 }, (_, j) => ({ type: 'function', name: `t${j}` })) })) }), model, metadata())).toThrow(/1024 tools/)
  })
  it('restores namespaces on streamed tool calls so Codex can dispatch them', async () => {
    const call = { type: 'function_call', id: 'fc1', call_id: 'call_2', name: 'mcp__eshop_cz__search_catalog', arguments: '{"q":"coffee"}' }
    const frames = [
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: call })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'gen-ns', output: [call], usage: { cost: 0.0001 } } })}\n\n`
    ]
    const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(frames.join(''), { headers: { 'Content-Type': 'text/event-stream' } }))
    const { post } = await gateway(upstream)
    const res = await post(namespaced())
    expect(res.status).toBe(200)
    const forwarded = JSON.parse(upstream.mock.calls[0][1]!.body as string)
    expect(forwarded.tools.every((t: any) => ['function', 'custom', 'local_shell'].includes(t.type))).toBe(true)
    const events: any[] = []
    new SseDecoder((data) => { if (data) events.push(JSON.parse(data)) }).push(await res.text(), true)
    const restored = { ...call, name: 'search_catalog', namespace: 'mcp__eshop_cz' }
    expect(events[0]).toEqual({ type: 'response.output_item.done', output_index: 0, item: restored })
    expect(events[1].response.output).toEqual([restored])
    expect(budget().spentUsd).toBe(0.0001)
  })
  it('validates images in tool outputs and refuses remote URLs there too', () => {
    const bad = codexRequest({ input: [{ type: 'function_call_output', call_id: 'c', output: [{ type: 'input_image', image_url: 'https://example.com/x.png' }] }] })
    expect(() => boundRequest(bad, model, metadata())).toThrow(/Remote image URLs/)
  })
  it('settles once when the header and body generation identities differ, and ignores replays from other requests', async () => {
    const terminal = (id: string) => `data: ${JSON.stringify({ type: 'response.completed', response: { id, usage: { cost: 0.0001 } } })}\n\n`
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(terminal('resp_body1'), { headers: { 'Content-Type': 'text/event-stream', 'x-generation-id': 'gen-header1' } }))
      .mockResolvedValueOnce(new Response(terminal('gen-header1'), { headers: { 'Content-Type': 'text/event-stream' } }))
    const { post } = await gateway(upstream)
    await (await post(request({ stream: true }))).text()
    expect(budget()).toMatchObject({ spentUsd: 0.0001, reservedUsd: 0 })
    await (await post(request({ stream: true }))).text()
    // The replayed generation belongs to the first request; the second stays conservatively reserved.
    expect(budget()).toMatchObject({ spentUsd: 0.0001, reservedUsd: 0.0012, pendingRequests: 1 })
  })
})
