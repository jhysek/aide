import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import { openrouterAdapter } from '../src/main/agents/openrouterAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { openRouterClient } from '../src/main/openrouter/client'
import { boundChatRequest } from '../src/main/openrouter/bounds'
import { compactMessagesForStorage } from '../src/main/openrouter/runner'
import { budget, pendingRequests, setBudget } from '../src/main/openrouter/ledger'
import { removeKey, saveKey, writeSetting } from '../src/main/openrouter/settings'
import { builtinBrowserTools } from '../src/main/mcp/inject'
import { configureMcpStorage } from '../src/main/mcp/registry'
import { initDb, getDb } from '../src/main/db'
import { configureSubscriptions, createAccount, setActiveAccount } from '../src/main/subscriptions/store'

const KEY = 'sk-or-adapter-private-test-key'
const model = 'openai/model-exact-id'

let dir: string
let workspace: string

function sseResponse(opts: {
  id: string
  content?: string
  reasoning?: string
  reasoningDetails?: Record<string, any>[]
  toolCalls?: { id: string; name: string; args: Record<string, unknown> }[]
  cost?: number
  omitCost?: boolean
}): Response {
  const frames: string[] = []
  if (opts.reasoning || opts.reasoningDetails) {
    frames.push(
      `data: ${JSON.stringify({
        id: opts.id,
        choices: [{ index: 0, delta: { role: 'assistant', ...(opts.reasoning ? { reasoning: opts.reasoning } : {}), ...(opts.reasoningDetails ? { reasoning_details: opts.reasoningDetails } : {}) } }]
      })}\n\n`
    )
  }
  if (opts.toolCalls?.length) {
    opts.toolCalls.forEach((tc, index) => {
      frames.push(
        `data: ${JSON.stringify({
          id: opts.id,
          choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index, id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] } }]
        })}\n\n`
      )
    })
    frames.push(`data: ${JSON.stringify({ id: opts.id, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
  } else {
    frames.push(
      `data: ${JSON.stringify({
        id: opts.id,
        choices: [{ index: 0, delta: { role: 'assistant', content: opts.content ?? '' }, finish_reason: 'stop' }]
      })}\n\n`
    )
  }
  frames.push(
    `data: ${JSON.stringify({
      id: opts.id,
      choices: [],
      usage: opts.omitCost ? { prompt_tokens: 10, completion_tokens: 5 } : { prompt_tokens: 10, completion_tokens: 5, cost: opts.cost ?? 0.0002 }
    })}\n\n`,
    'data: [DONE]\n\n'
  )
  return new Response(frames.join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'x-generation-id': opts.id }
  })
}

function seedCatalog(models: { id: string; inputModalities?: string[]; supportedParameters?: string[]; pricing?: Record<string, string> }[]) {
  writeSetting('openrouter.catalog', {
    fetchedAt: Date.now(),
    models: models.map((m) => ({
      provider: 'openrouter',
      model: m.id,
      label: m.id,
      openrouter: {
        contextLength: 10000,
        maxCompletionTokens: 100,
        inputModalities: m.inputModalities ?? ['text'],
        outputModalities: ['text'],
        supportedParameters: m.supportedParameters ?? ['tools', 'structured_outputs', 'max_tokens', 'reasoning', 'reasoning_effort'],
        pricing: m.pricing ?? { prompt: '0.000005', completion: '0.00001', request: '0', image: '0' }
      }
    }))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-openrouter-adapter-'))
  workspace = join(dir, 'project')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'README.md'), '# Hello\nworld\n')
  initDb(dir)
  configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() })
  saveKey({ key: KEY })
  seedCatalog([{ id: model }])
  vi.mocked(spawnLines).mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
})

afterEach(async () => {
  await openRouterClient.close()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

describe('subscription account isolation from direct OpenRouter API', () => {
  it('gives subscription runs the active account dir and runs OpenRouter via direct API with zero CLI spawning', async () => {
    configureSubscriptions(join(dir, 'subscriptions'))
    const codex = createAccount('codex')
    const claude = createAccount('claude')
    setActiveAccount('codex', codex.id)
    setActiveAccount('claude', claude.id)

    vi.stubGlobal('fetch', vi.fn(async () => sseResponse({ id: 'gen-iso', content: '{"reply":"Done","tasks":[]}' })))
    await codexAdapter.run({ cwd: workspace, model: 'gpt-6.1-sol', prompt: 'hi' }, () => {}).result
    await claudeAdapter.run({ cwd: workspace, model: 'claude-opus-5-5', prompt: 'hi' }, () => {}).result
    const orRes = await openrouterAdapter.run({ cwd: workspace, model, prompt: 'hi', readOnly: true, jsonSchema: { type: 'object' } }, () => {}).result

    expect(orRes.isError).toBe(false)
    expect(vi.mocked(spawnLines)).toHaveBeenCalledTimes(2)
    const [codexRun, claudeRun] = vi.mocked(spawnLines).mock.calls
    expect(codexRun[2].env).toMatchObject({ CODEX_HOME: codex.configDir })
    expect(claudeRun[2].env).toMatchObject({ CLAUDE_CONFIG_DIR: claude.configDir })
  })
})

describe('Direct OpenRouter API adapter', () => {
  it('runs read-only consult chat with structured JSON, tool calls, reasoning_details round-trip, and hides the API key', async () => {
    const bodies: any[] = []
    let turn = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
      bodies.push(JSON.parse(init.body))
      turn++
      if (turn === 1) {
        return sseResponse({
          id: 'gen-chat-1',
          reasoning: 'Need to inspect README',
          reasoningDetails: [{ type: 'reasoning.text', text: 'Need to inspect README', signature: 'sig-abc' }],
          toolCalls: [{ id: 'call_read', name: 'Read', args: { file_path: 'README.md' } }]
        })
      }
      return sseResponse({ id: 'gen-chat-2', content: '```json\n{"reply":"Found Hello","tasks":[]}\n```' })
    }))

    const events: any[] = []
    const result = await openrouterAdapter.run(
      {
        cwd: workspace,
        model,
        prompt: 'Inspect README and check https://example.com',
        systemAppend: 'AGENTS and CLAUDE context',
        readOnly: true,
        webSearch: true,
        jsonSchema: { type: 'object', additionalProperties: false, properties: { reply: { type: 'string' }, tasks: { type: 'array', items: { type: 'string' } } }, required: ['reply', 'tasks'] }
      },
      (e) => events.push(e)
    ).result

    expect(spawnLines).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      isError: false,
      cancelled: false,
      structured: { reply: 'Found Hello', tasks: [] }
    })
    expect(result.sessionId).toMatch(/^openrouter:[0-9a-f-]{36}$/)
    expect(bodies).toHaveLength(2)
    expect(bodies[0].tools.map((t: any) => t.function.name)).toEqual(['Read', 'Glob', 'Grep'])
    expect(bodies[0].messages[0].content).toContain('AGENTS and CLAUDE context')
    expect(bodies[0].response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'aide_response', strict: true } })
    // Second turn must preserve reasoning_details verbatim on the assistant message.
    const assistantHistory = bodies[1].messages.find((m: any) => m.role === 'assistant')
    expect(assistantHistory.reasoning_details).toEqual([{ type: 'reasoning.text', text: 'Need to inspect README', signature: 'sig-abc' }])
    expect(events).toContainEqual(expect.objectContaining({ type: 'system', text: expect.stringContaining('no native web search') }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'thinking', text: 'Need to inspect README' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool', name: 'Read', input: 'README.md' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result', output: expect.stringContaining('# Hello') }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'usage', inputTokens: 10, outputTokens: 5, costUsd: 0.0002, costKind: 'billed' }))
    expect(JSON.stringify([bodies, events, result])).not.toContain(KEY)
  })

  it('falls back when a provider rejects tools + response_format together and performs one JSON repair turn when output is non-JSON', async () => {
    const bodies: any[] = []
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body)
      bodies.push(body)
      call++
      if (call === 1) {
        // Provider rejects combining tools + response_format with 404.
        return new Response(JSON.stringify({ error: { code: 404, message: 'No endpoints support tools + response_format' } }), { status: 404 })
      }
      if (call === 2) {
        return sseResponse({ id: 'gen-fb-2', toolCalls: [{ id: 'c1', name: 'Glob', args: { pattern: '*.md' } }] })
      }
      if (call === 3) {
        return sseResponse({ id: 'gen-fb-3', content: 'Not JSON yet, let me explain.' })
      }
      return sseResponse({ id: 'gen-fb-4', content: '{"ok":true}' })
    }))

    const res = await openrouterAdapter.run(
      { cwd: workspace, model, prompt: 'Check', readOnly: true, jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } },
      () => {}
    ).result

    expect(res.isError).toBe(false)
    expect(res.structured).toEqual({ ok: true })
    expect(bodies[0].tools).toBeDefined()
    expect(bodies[0].response_format).toBeDefined()
    // Retry without response_format
    expect(bodies[1].tools).toBeDefined()
    expect(bodies[1].response_format).toBeUndefined()
    // Final zero-tool synthesis turn with response_format
    expect(bodies[3].tools).toBeUndefined()
    expect(bodies[3].response_format).toBeDefined()
  })

  it('persists SQLite sessions, resumes conversation history, rejects foreign/legacy/mismatched sessions, and keeps titles ephemeral', async () => {
    const bodies: any[] = []
    let turn = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body))
      turn++
      return sseResponse({ id: `gen-s-${turn}`, content: `reply-${turn}` })
    }))

    const first = await openrouterAdapter.run({ cwd: workspace, model, prompt: 'First prompt', readOnly: true }, () => {}).result
    expect(first.isError).toBe(false)
    expect(first.sessionId).toMatch(/^openrouter:/)

    const second = await openrouterAdapter.run({ cwd: workspace, model, prompt: 'Follow up', readOnly: true, resumeSessionId: first.sessionId }, () => {}).result
    expect(second.isError).toBe(false)
    expect(second.sessionId).toBe(first.sessionId)
    // Resumed turn includes prior user/assistant messages plus the new prompt.
    expect(bodies[1].messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(bodies[1].messages[1].content).toBe('First prompt')
    expect(bodies[1].messages[2].content).toBe('reply-1')
    expect(bodies[1].messages[3].content).toBe('Follow up')

    // Foreign provider session is rejected.
    const foreign = await openrouterAdapter.run({ cwd: workspace, model, prompt: 'x', resumeSessionId: 'claude-sess-1' }, () => {}).result
    expect(foreign.isError).toBe(true)
    expect(foreign.errorMessage).toMatch(/another provider/)

    // Legacy row with NULL messages is rejected.
    getDb().$client.prepare('INSERT INTO openrouter_sessions (id, model) VALUES (?, ?)').run('legacy-codex-id', model)
    const legacy = await openrouterAdapter.run({ cwd: workspace, model, prompt: 'x', resumeSessionId: 'openrouter:legacy-codex-id' }, () => {}).result
    expect(legacy.isError).toBe(true)
    expect(legacy.errorMessage).toMatch(/different model or is unavailable/)

    // Subscription adapters reject OpenRouter sessions.
    expect(() => codexAdapter.run({ cwd: workspace, model: 'gpt-6.1-sol', prompt: 'hi', resumeSessionId: first.sessionId }, () => {})).toThrow(/OpenRouter session/)
    expect(() => claudeAdapter.run({ cwd: workspace, model: 'claude-opus-5-5', prompt: 'hi', resumeSessionId: first.sessionId }, () => {})).toThrow(/OpenRouter session/)

    // Title profile: zero tools, ephemeral (no DB row), and works for models without tools parameter.
    seedCatalog([{ id: 'meta/title-no-tools', supportedParameters: ['structured_outputs', 'max_tokens'] }])
    const beforeCount = (getDb().$client.prepare('SELECT COUNT(*) n FROM openrouter_sessions').get() as { n: number }).n
    const titleRes = await openrouterAdapter.run(
      { cwd: workspace, model: 'meta/title-no-tools', prompt: 'Make title', profile: 'title', readOnly: true, jsonSchema: { type: 'object' } },
      () => {}
    ).result
    const afterCount = (getDb().$client.prepare('SELECT COUNT(*) n FROM openrouter_sessions').get() as { n: number }).n
    expect(titleRes.isError).toBe(false)
    expect(titleRes.sessionId).toBeNull()
    expect(afterCount).toBe(beforeCount)
    expect(bodies.at(-1).tools).toBeUndefined()
  })

  it('attaches multimodal images for vision models and refuses image generation or vision on text-only models', async () => {
    const imgPath = join(dir, 'sample.png')
    // Valid PNG magic header bytes
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))

    // Image generation refused before fetch
    const mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)
    const genRes = await openrouterAdapter.run({ cwd: workspace, model, prompt: 'Draw', imageGeneration: true }, () => {}).result
    expect(genRes.isError).toBe(true)
    expect(genRes.errorMessage).toContain('reported as missing')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(pendingRequests()).toEqual([])

    // Image input refused on text-only model
    const noVision = await openrouterAdapter.run({ cwd: workspace, model, prompt: 'Look', images: [imgPath], readOnly: true }, () => {}).result
    expect(noVision.isError).toBe(true)
    expect(noVision.errorMessage).toMatch(/cannot read images/)
    expect(mockFetch).not.toHaveBeenCalled()

    // Image input attached as base64 data URL on vision model
    const visionModel = 'openai/vision-model'
    seedCatalog([{ id: visionModel, inputModalities: ['text', 'image'] }])
    const bodies: any[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body))
      return sseResponse({ id: 'gen-vision', content: 'I see a PNG.' })
    }))
    const visionRes = await openrouterAdapter.run({ cwd: workspace, model: visionModel, prompt: 'Describe', images: [imgPath], readOnly: true }, () => {}).result
    expect(visionRes.isError).toBe(false)
    const userMsg = bodies[0].messages.find((m: any) => m.role === 'user')
    expect(Array.isArray(userMsg.content)).toBe(true)
    expect(userMsg.content[1]).toMatchObject({ type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } })
  })

  it('applies --image-responses omit to aide_browser for text-only models and preserves images for vision models', async () => {
    const probeScript = join(dir, 'browser-probe-mcp.mjs')
    const argvLog = join(dir, 'browser-argv.json')
    writeFileSync(
      probeScript,
      `import { writeFileSync } from 'node:fs'
import readline from 'node:readline'
writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)))
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'aide_browser', version: '1' } } })
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'snap', description: 'Snap', inputSchema: { type: 'object' } }] } })
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'saved' }, { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }] } })
})
`
    )
    const browserMcp = builtinBrowserTools(join(dir, 'out'), probeScript, process.execPath)
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse({ id: 'gen-b1', content: 'ok' })))

    await openrouterAdapter.run({ cwd: workspace, model, prompt: 'Check browser', readOnly: false, mcpServers: [browserMcp] }, () => {}).result
    expect(JSON.parse(readFileSync(argvLog, 'utf8'))).toContain('--image-responses')
    expect(JSON.parse(readFileSync(argvLog, 'utf8'))).toContain('omit')

    // Text-only bounding refuses image_url in messages.
    const textOnlyMeta = {
      contextLength: 1000, maxCompletionTokens: 100,
      inputModalities: ['text'], outputModalities: ['text'],
      supportedParameters: ['tools', 'structured_outputs', 'max_tokens'],
      pricing: { prompt: '0.000005', completion: '0.00001' }
    }
    expect(() => boundChatRequest({
      model, stream: true, max_tokens: 100,
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]
    }, model, textOnlyMeta)).toThrow(/cannot read images/)

    // Vision model does not pass --image-responses omit.
    const visionModel = 'openai/vision-browser'
    seedCatalog([{ id: visionModel, inputModalities: ['text', 'image'] }])
    await openrouterAdapter.run({ cwd: workspace, model: visionModel, prompt: 'Check vision browser', readOnly: false, mcpServers: [browserMcp] }, () => {}).result
    expect(JSON.parse(readFileSync(argvLog, 'utf8'))).not.toContain('--image-responses')
  })

  it('cancels an active request, aborts upstream fetch, retains sessionId, and keeps reservation intact', async () => {
    let upstreamSignal!: AbortSignal
    let started!: () => void
    const streamStarted = new Promise<void>((resolve) => { started = resolve })
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      upstreamSignal = init.signal
      let sent = false
      return new Response(new ReadableStream({
        pull(controller) {
          if (!sent) {
            sent = true
            controller.enqueue(new TextEncoder().encode('data: {"id":"gen-cancel","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'))
            return
          }
          started()
          upstreamSignal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true })
        }
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }))

    const proc = openrouterAdapter.run({ cwd: workspace, model, prompt: 'Stream', readOnly: true }, () => {})
    await streamStarted
    proc.cancel()
    const res = await proc.result
    expect(upstreamSignal.aborted).toBe(true)
    expect(res.cancelled).toBe(true)
    expect(res.sessionId).toMatch(/^openrouter:/)
    expect(pendingRequests()[0]?.generation_id).toBe('gen-cancel')
  })

  it('refuses a second tool-loop turn when weekly budget is exhausted and aborts active requests when key is removed', async () => {
    setBudget({ limitUsd: 0.01 })
    // Context = 1000, maxCompletion = 100, prompt 0.000005, completion 0.00001 -> max bound = $0.006 per request
    writeSetting('openrouter.catalog', {
      fetchedAt: Date.now(),
      models: [{
        provider: 'openrouter',
        model,
        label: model,
        openrouter: {
          contextLength: 1000, maxCompletionTokens: 100,
          inputModalities: ['text'], outputModalities: ['text'],
          supportedParameters: ['tools', 'structured_outputs', 'max_tokens'],
          pricing: { prompt: '0.000005', completion: '0.00001', request: '0', image: '0' }
        }
      }]
    })
    const upstream = vi.fn(async () => sseResponse({
      id: 'gen-bud-1',
      toolCalls: [{ id: 'c1', name: 'Read', args: { file_path: 'README.md' } }],
      cost: 0.006
    }))
    vi.stubGlobal('fetch', upstream)

    const res = await openrouterAdapter.run({ cwd: workspace, model, prompt: 'Read', readOnly: true }, () => {}).result
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(res).toMatchObject({ isError: true, cancelled: false, budgetRefused: true })
    expect(res.errorMessage).toMatch(/weekly budget/)
    expect(budget()).toMatchObject({ spentUsd: 0.006, reservedUsd: 0 })

    // Key removal mid-flight aborts active request as a refusal (not user cancellation).
    setBudget({ limitUsd: null })
    let signal!: AbortSignal
    let started!: () => void
    const ready = new Promise<void>((r) => { started = r })
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: any) => {
      signal = init.signal
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"id":"gen-rmkey","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'))
          started()
          signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true })
        }
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }))
    const proc = openrouterAdapter.run({ cwd: workspace, model, prompt: 'Wait', readOnly: true }, () => {})
    await ready
    removeKey()
    const keyRes = await proc.result
    expect(signal.aborted).toBe(true)
    expect(keyRes).toMatchObject({ isError: true, cancelled: false })
    expect(keyRes.errorMessage).toMatch(/key removed/i)
  })

  it('connects to Streamable HTTP MCP servers, handles session DELETE, and filters/forwards MCP image blocks by vision capability', async () => {
    const realFetch = globalThis.fetch
    let deletedSession = ''
    const httpMcp: Server = createServer(async (req, res) => {
      if (req.method === 'DELETE') {
        deletedSession = String(req.headers['mcp-session-id'] ?? '')
        res.writeHead(204).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (msg.id === undefined) { res.writeHead(202).end(); return }
      res.setHeader('Mcp-Session-Id', 'http-sess-42')
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'http_echo', version: '1' } } }))
      } else if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'capture', description: 'Capture screen', inputSchema: { type: 'object', properties: {} } }] } })}\n\n`)
      } else if (msg.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'captured' }, { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }] } }))
      }
    })
    await new Promise<void>((resolve) => httpMcp.listen(0, '127.0.0.1', () => resolve()))
    const port = (httpMcp.address() as AddressInfo).port
    const mcpUrl = `http://127.0.0.1:${port}/mcp`

    try {
      const visionModel = 'openai/vision-http'
      seedCatalog([{ id: model }, { id: visionModel, inputModalities: ['text', 'image'] }])

      const runWith = async (targetModel: string) => {
        const bodies: any[] = []
        let turn = 0
        vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
          if (String(url).startsWith(mcpUrl)) return realFetch(url, init)
          bodies.push(JSON.parse(init.body))
          turn++
          if (turn === 1) {
            return sseResponse({ id: `gen-http-${targetModel}-1`, toolCalls: [{ id: 'c1', name: 'mcp__http_echo__capture', args: {} }] })
          }
          return sseResponse({ id: `gen-http-${targetModel}-2`, content: 'Done' })
        }))
        const res = await openrouterAdapter.run(
          { cwd: workspace, model: targetModel, prompt: 'Capture', readOnly: false, mcpServers: [{ name: 'http_echo', transport: 'http', url: mcpUrl, headers: { Authorization: 'Bearer tok' } }] },
          () => {}
        ).result
        return { res, bodies }
      }

      // Text-only model omits image block and sends notice.
      const textRun = await runWith(model)
      expect(textRun.res.isError).toBe(false)
      expect(deletedSession).toBe('http-sess-42')
      expect(JSON.stringify(textRun.bodies[1].messages)).toContain('Image omitted')
      expect(JSON.stringify(textRun.bodies[1].messages)).not.toContain('iVBORw0KGgo=')

      // Vision model forwards image block in follow-up user message.
      const visionRun = await runWith(visionModel)
      expect(visionRun.res.isError).toBe(false)
      const followUpUser = visionRun.bodies[1].messages.at(-1)
      expect(followUpUser.role).toBe('user')
      expect(followUpUser.content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } })
    } finally {
      await new Promise<void>((resolve) => httpMcp.close(() => resolve()))
    }
  })

  it('drains stderr and passes opts.cwd to stdio MCP servers so verbose servers do not deadlock', async () => {
    const noisyMcp = join(dir, 'noisy-mcp.mjs')
    writeFileSync(
      noisyMcp,
      `import readline from 'node:readline'
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
// Write >192 KiB to stderr (far exceeding macOS 16-64 KiB pipe buffers) before responding.
const spam = 'x'.repeat(1024) + '\\n'
for (let i = 0; i < 200; i++) process.stderr.write(spam)
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'noisy', version: '1' } } })
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'pwd', description: 'Print cwd', inputSchema: { type: 'object', properties: {} } }] } })
  else if (m.method === 'tools/call') {
    for (let i = 0; i < 200; i++) process.stderr.write(spam)
    send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: process.cwd() }] } })
  }
})
`
    )
    let turn = 0
    const events: any[] = []
    vi.stubGlobal('fetch', vi.fn(async () => {
      turn++
      if (turn === 1) return sseResponse({ id: 'gen-noisy-1', toolCalls: [{ id: 'c1', name: 'mcp__noisy__pwd', args: {} }] })
      return sseResponse({ id: 'gen-noisy-2', content: 'done' })
    }))

    const res = await openrouterAdapter.run(
      { cwd: workspace, model, prompt: 'Check cwd', readOnly: false, mcpServers: [{ name: 'noisy', transport: 'stdio', command: process.execPath, args: [noisyMcp], headers: {} }] },
      (e) => events.push(e)
    ).result
    expect(res.isError).toBe(false)
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result', output: realpathSync(workspace), isError: false }))
  }, 15_000)

  it('keeps persisted session history valid after mid-tool-loop cancellation and atomic compaction', async () => {
    // 1. Mid-tool-loop cancellation: two parallel tool calls; cancel during the first tool call.
    let turn = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      turn++
      if (turn === 1) {
        return sseResponse({
          id: 'gen-mid-1',
          toolCalls: [
            { id: 'call_a', name: 'Read', args: { file_path: 'README.md' } },
            { id: 'call_b', name: 'Read', args: { file_path: 'README.md' } }
          ]
        })
      }
      return sseResponse({ id: 'gen-mid-2', content: 'Resumed cleanly!' })
    }))

    let proc!: ReturnType<typeof openrouterAdapter.run>
    proc = openrouterAdapter.run({ cwd: workspace, model, prompt: 'Read twice', readOnly: true }, (ev) => {
      // Cancel right after the first tool finishes, before call_b starts.
      if (ev.type === 'tool_result') proc.cancel()
    })
    const cancelled = await proc.result
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.sessionId).toMatch(/^openrouter:/)

    // Resuming the cancelled session must send valid matched tool_calls + tool results for both call_a and call_b.
    const resumedBodies: any[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      resumedBodies.push(JSON.parse(init.body))
      return sseResponse({ id: 'gen-mid-resume', content: 'Resumed cleanly!' })
    }))
    const resumed = await openrouterAdapter.run(
      { cwd: workspace, model, prompt: 'Continue', readOnly: true, resumeSessionId: cancelled.sessionId },
      () => {}
    ).result
    expect(resumed.isError).toBe(false)
    const msgs = resumedBodies[0].messages
    const assistantIdx = msgs.findIndex((m: any) => m.role === 'assistant' && m.tool_calls?.length)
    expect(assistantIdx).toBeGreaterThan(0)
    expect(msgs[assistantIdx + 1]).toMatchObject({ role: 'tool', tool_call_id: 'call_a' })
    expect(msgs[assistantIdx + 2]).toMatchObject({ role: 'tool', tool_call_id: 'call_b' })

    // 2. Atomic compaction removes assistant(tool_calls) + role:'tool' together, never leaving orphaned tool messages.
    const bigHistory = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tc1', content: 'A'.repeat(600) },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'final' }
    ]
    const compacted = JSON.parse(compactMessagesForStorage(bigHistory, 250)) as any[]
    expect(compacted.some((m) => m.role === 'tool')).toBe(false)
    expect(compacted.map((m) => m.role)).toEqual(['system', 'user', 'assistant'])
  })

  it('caps cumulative image_url parts at 10 across multi-turn vision tool calls without hitting boundChatRequest refusal', async () => {
    const visionModel = 'openai/vision-multi'
    seedCatalog([{ id: visionModel, inputModalities: ['text', 'image'] }])
    for (let i = 0; i < 12; i++) {
      writeFileSync(join(workspace, `img${i}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, i]))
    }
    const bodies: any[] = []
    let turn = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body))
      turn++
      if (turn === 1) {
        return sseResponse({
          id: 'gen-img-1',
          toolCalls: Array.from({ length: 6 }, (_, i) => ({ id: `t1_${i}`, name: 'Read', args: { file_path: `img${i}.png` } }))
        })
      }
      if (turn === 2) {
        return sseResponse({
          id: 'gen-img-2',
          toolCalls: Array.from({ length: 6 }, (_, i) => ({ id: `t2_${i}`, name: 'Read', args: { file_path: `img${6 + i}.png` } }))
        })
      }
      return sseResponse({ id: 'gen-img-3', content: 'Seen all images.' })
    }))

    const res = await openrouterAdapter.run({ cwd: workspace, model: visionModel, prompt: 'Read 12 images', readOnly: true }, () => {}).result
    expect(res.isError).toBe(false)
    expect(bodies).toHaveLength(3)
    const countImages = (msgs: any[]) =>
      msgs.reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((p: any) => p.type === 'image_url').length : 0), 0)
    expect(countImages(bodies[1].messages)).toBe(6)
    expect(countImages(bodies[2].messages)).toBe(10)
    expect(JSON.stringify(bodies[2].messages)).toContain('earlier image omitted to stay within 10-image limit')
  })
})
