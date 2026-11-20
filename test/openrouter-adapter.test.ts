import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import { openrouterAdapter } from '../src/main/agents/openrouterAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { openRouterGateway } from '../src/main/openrouter/gateway'
import { budget, pendingRequests, setBudget } from '../src/main/openrouter/ledger'
import { saveKey, writeSetting } from '../src/main/openrouter/settings'
import { boundRequest } from '../src/main/openrouter/bounds'
import { builtinBrowserTools } from '../src/main/mcp/inject'
import { configureMcpStorage } from '../src/main/mcp/registry'
import { initDb, getDb } from '../src/main/db'
import { configureSubscriptions, createAccount, setActiveAccount } from '../src/main/subscriptions/store'

const realFetch = globalThis.fetch
const KEY = 'sk-or-adapter-private-test-key'
const model = 'openai/model-exact-id'
const opts = { cwd: '/project', model, prompt: 'Read the project', systemAppend: 'AGENTS and CLAUDE context', readOnly: true, webSearch: true, jsonSchema: { type: 'object' } }
let dir: string
beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-openrouter-adapter-'))
  initDb(dir)
  configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() })
  saveKey({ key: KEY })
  writeSetting('openrouter.catalog', { fetchedAt: Date.now(), models: [{ provider: 'openrouter', model, label: 'Test', openrouter: {
    contextLength: 1000, maxCompletionTokens: 100, inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools', 'structured_outputs', 'max_tokens'], pricing: { prompt: '0.000005', completion: '0.00001', request: '0', image: '0' }
  } }] })
  vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, onLine) => {
    onLine(JSON.stringify({ type: 'thread.started', thread_id: 'cli-session-1' }))
    onLine(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'ls' } }))
    onLine(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'README', exit_code: 0 } }))
    onLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"reply":"Done","tasks":[]}' } }))
    onLine(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 20 } }))
    return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
  })
})
afterEach(async () => {
  await openRouterGateway.close()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

describe('subscription account env', () => {
  it('gives subscription runs the active account dir and never gives it to OpenRouter runs', async () => {
    configureSubscriptions(join(dir, 'subscriptions'))
    const codex = createAccount('codex')
    const claude = createAccount('claude')
    setActiveAccount('codex', codex.id)
    setActiveAccount('claude', claude.id)
    await codexAdapter.run({ ...opts, model: 'gpt-6.1-sol' }, () => {}).result
    await claudeAdapter.run({ ...opts, model: 'claude-opus-5-5' }, () => {}).result
    await openrouterAdapter.run(opts, () => {}).result
    const [codexRun, claudeRun, openrouterRun] = vi.mocked(spawnLines).mock.calls
    expect(codexRun[2].env).toMatchObject({ CODEX_HOME: codex.configDir })
    expect(claudeRun[2].env).toMatchObject({ CLAUDE_CONFIG_DIR: claude.configDir })
    expect(openrouterRun[0]).toBe('codex')
    expect(openrouterRun[2].env).not.toHaveProperty('CODEX_HOME')
    expect(openrouterRun[2].env).not.toHaveProperty('CLAUDE_CONFIG_DIR')
  })
})

describe('Codex-backed OpenRouter adapter', () => {
  it('uses per-process routing, preserves restrictions/context/structured tool events, and hides the real key', async () => {
    const events: any[] = []
    const mcp = { name: 'read-tools', transport: 'http' as const, url: 'https://mcp.example', headers: { Authorization: 'Bearer mcp-secret' } }
    const result = await openrouterAdapter.run({ ...opts, mcpServers: [mcp], skipProjectDocs: true }, (e) => events.push(e)).result
    const [cmd, args, spawn] = vi.mocked(spawnLines).mock.calls[0]
    expect(cmd).toBe('codex')
    // Chat's run option survives the OpenRouter launch args, so Codex does not inline AGENTS.md.
    expect(args[args.indexOf('project_doc_max_bytes=0') - 1]).toBe('-c')
    expect(args).toContain('read-only')
    expect(args).toContain('model_provider="aide_openrouter"')
    expect(args.join(' ')).toMatch(/base_url="http:\/\/127\.0\.0\.1:\d+\/api\/v1"/)
    expect(args.join(' ')).toContain('wire_api="responses"')
    expect(args).toContain('web_search="disabled"')
    expect(args).not.toContain('web_search="live"')
    expect(args).toContain('--disable')
    expect(args[args.indexOf('apps') - 1]).toBe('--disable')
    expect(args).not.toContain('--enable')
    expect(args.join(' ')).toContain('mcp_servers.read-tools=')
    expect(args.join(' ')).not.toContain('mcp-secret')
    expect(spawn.stdin).toContain('<instructions>\nAGENTS and CLAUDE context')
    expect(spawn.env!.AIDE_OPENROUTER_GATEWAY_TOKEN).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify([args, spawn, events, result])).not.toContain(KEY)
    expect(result).toMatchObject({ isError: false, cancelled: false, sessionId: 'openrouter:cli-session-1', structured: { reply: 'Done', tasks: [] } })
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool', name: 'shell' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result', output: 'README' }))
    const file = args[args.indexOf('--output-schema') + 1]
    expect(existsSync(file)).toBe(false)
    const base = args.join(' ').match(/base_url="([^"]+)"/)![1]
    const response = await realFetch(`${base}/responses`, { headers: { Authorization: `Bearer ${spawn.env!.AIDE_OPENROUTER_GATEWAY_TOKEN}` } })
    expect(response.status).toBe(401)
  })
  it.each([true, false])('preserves exec/resume sandbox and isolates provider sessions (readOnly=%s)', async (readOnly) => {
    const first = await openrouterAdapter.run({ ...opts, readOnly }, () => {}).result
    const second = await openrouterAdapter.run({ ...opts, readOnly, resumeSessionId: first.sessionId }, () => {}).result
    expect(second.isError).toBe(false)
    const args = vi.mocked(spawnLines).mock.calls[1][1]
    expect(args).toContain('resume')
    expect(args).toContain('cli-session-1')
    expect(args).toContain(`sandbox_mode="${readOnly ? 'read-only' : 'workspace-write'}"`)
    expect(args.includes('sandbox_workspace_write.network_access=true')).toBe(!readOnly)
    const invalid = await openrouterAdapter.run({ ...opts, resumeSessionId: 'subscription-session' }, () => {}).result
    expect(invalid.errorMessage).toMatch(/another provider/)
    expect(() => codexAdapter.run({ ...opts, resumeSessionId: first.sessionId }, () => {})).toThrow(/OpenRouter session/)
    expect(vi.mocked(spawnLines)).toHaveBeenCalledTimes(2)
  })
  it('leaves subscription launches free of gateway configuration and environment', async () => {
    await openrouterAdapter.run(opts, () => {}).result
    await codexAdapter.run(opts, () => {}).result
    await claudeAdapter.run(opts, () => {}).result
    for (const call of vi.mocked(spawnLines).mock.calls.slice(1)) {
      expect(JSON.stringify(call.slice(0, 3))).not.toMatch(/aide_openrouter|AIDE_OPENROUTER|127\.0\.0\.1|sk-or-/)
    }
  })
  it('refuses unsupported image generation before launching or spending', async () => {
    const result = await openrouterAdapter.run({ ...opts, imageGeneration: true }, () => {}).result
    expect(result.errorMessage).toContain('reported as missing')
    expect(spawnLines).not.toHaveBeenCalled()
    expect(pendingRequests()).toEqual([])
  })
  it('cancels a live CLI, revokes its gateway and retains the provider-scoped session for resume', async () => {
    let finish!: (code: number) => void
    let killed = false
    const kill = vi.fn(() => { killed = true; finish(143) })
    vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, line) => {
      line('{"type":"thread.started","thread_id":"cancel-session"}')
      return { exit: new Promise((resolve) => { finish = resolve }), wasKilled: () => killed, kill }
    })
    const proc = openrouterAdapter.run(opts, () => {})
    await vi.waitFor(() => expect(spawnLines).toHaveBeenCalled())
    proc.cancel()
    const result = await proc.result
    expect(kill).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ cancelled: true, sessionId: 'openrouter:cancel-session' })
  })
  it.each([undefined, 0.006])('mocked CLI/gateway refuses a second model request when the first is held or charged (%s)', async (cost) => {
    setBudget({ limitUsd: 0.01 })
    const upstream = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ id: 'gen-first', usage: cost === undefined ? {} : { cost } })))
    vi.stubGlobal('fetch', upstream)
    let secondStatus = 0
    vi.mocked(spawnLines).mockImplementation((_cmd, args, spawn, line) => {
      let killed = false
      const baseUrl = args.join(' ').match(/base_url="([^"]+)"/)![1]
      let finish!: (code: number) => void
      const exit = new Promise<number>((r) => { finish = r })
      void (async () => {
        const send = () => realFetch(`${baseUrl}/responses`, { method: 'POST', headers: { Authorization: `Bearer ${spawn.env!.AIDE_OPENROUTER_GATEWAY_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model, input: 'Hello', stream: false, max_output_tokens: 100 }) })
        line('{"type":"thread.started","thread_id":"budget-session"}')
        await (await send()).text()
        const second = await send()
        secondStatus = second.status
        await second.text()
        finish(1)
      })().catch(() => finish(1))
      return { exit, wasKilled: () => killed, kill: () => { killed = true; /* Mock CLI exits after consuming the gateway error. */ } }
    })
    const result = await openrouterAdapter.run(opts, () => {}).result
    expect(secondStatus).toBe(402)
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ isError: true, cancelled: false, budgetRefused: true })
    expect(result.errorMessage).toMatch(/weekly budget/)
    expect(budget()).toMatchObject(cost === undefined ? { reservedUsd: 0.006, spentUsd: 0 } : { reservedUsd: 0, spentUsd: 0.006 })
  })

  it('enforces --disable apps, web_search="disabled", and --disable image_generation even when codexApps is true', async () => {
    await openrouterAdapter.run({ ...opts, codexApps: true }, () => {}).result
    const args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args[args.indexOf('apps') - 1]).toBe('--disable')
    expect(args).toContain('web_search="disabled"')
    expect(args[args.indexOf('image_generation') - 1]).toBe('--disable')
    expect(args.some((a) => a.includes('model_reasoning_effort'))).toBe(false)
  })

  it('forwards defined effort to runCodex without bypassing OpenRouter restrictions', async () => {
    await openrouterAdapter.run({ ...opts, effort: 'medium', codexApps: true }, () => {}).result
    const args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args[args.indexOf('model_reasoning_effort="medium"') - 1]).toBe('-c')
    expect(args).toContain('web_search="disabled"')
    expect(args[args.indexOf('apps') - 1]).toBe('--disable')
    expect(args.at(-1)).toBe('-')
  })

  it('adds --image-responses omit to aide_browser for text-only OpenRouter models and keeps images for vision models', async () => {
    const browserMcp = builtinBrowserTools('/tmp/aide-browser-or/output', '/app/out/main/browserTools.js', '/app/Electron')
    await openrouterAdapter.run({ ...opts, readOnly: false, mcpServers: [browserMcp] }, () => {}).result
    const textArgs = vi.mocked(spawnLines).mock.calls[0][1]
    expect(textArgs.join(' ')).toContain('args=["/app/out/main/browserTools.js","--image-responses","omit"]')

    // Confirm gateway accepts text-only tool output from --image-responses omit, while rejecting inline images.
    const textOnlyMeta = {
      contextLength: 1000, maxCompletionTokens: 100,
      inputModalities: ['text'], outputModalities: ['text'],
      supportedParameters: ['tools', 'structured_outputs', 'max_tokens'], pricing: { prompt: '0.000005', completion: '0.00001' }
    }
    expect(() => boundRequest({
      model, stream: true, max_output_tokens: 100,
      input: [{ type: 'function_call_output', call_id: 'c1', output: 'Screenshot saved to /tmp/out/page.png' }]
    }, model, textOnlyMeta)).not.toThrow()
    expect(() => boundRequest({
      model, stream: true, max_output_tokens: 100,
      input: [{ type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }]
    }, model, textOnlyMeta)).toThrow(/cannot read images/)

    const visionModel = 'openai/vision-model'
    writeSetting('openrouter.catalog', {
      fetchedAt: Date.now(),
      models: [{
        provider: 'openrouter', model: visionModel, label: 'Vision',
        openrouter: { ...textOnlyMeta, inputModalities: ['text', 'image'] }
      }]
    })
    vi.mocked(spawnLines).mockClear()
    await openrouterAdapter.run({ ...opts, model: visionModel, readOnly: false, mcpServers: [browserMcp] }, () => {}).result
    const visionArgs = vi.mocked(spawnLines).mock.calls[0][1]
    expect(visionArgs.join(' ')).toContain('args=["/app/out/main/browserTools.js"]')
    expect(visionArgs.join(' ')).not.toContain('--image-responses')
  })
})
