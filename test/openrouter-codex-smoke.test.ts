import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDb, initDb } from '../src/main/db'
import { configureMcpStorage } from '../src/main/mcp/registry'
import { saveKey, writeSetting } from '../src/main/openrouter/settings'
import { budget, setBudget } from '../src/main/openrouter/ledger'
import { openrouterAdapter } from '../src/main/agents/openrouterAdapter'

/**
 * Opt-in: drives the installed Codex CLI through the real adapter and loopback gateway with a
 * mocked OpenRouter upstream (no paid calls). Run with AIDE_CODEX_SMOKE=1 pnpm test.
 */
it.skipIf(!process.env.AIDE_CODEX_SMOKE)('installed Codex CLI completes a tool turn through the gateway and is refused once over budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aide-smoke-'))
  const oldHome = process.env.CODEX_HOME
  const home = process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'codex-home-'))
  try {
  initDb(dir)
  configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() })
  saveKey({ key: 'sk-or-smoke-test-key-1234' })
  const model = 'openai/smoke-model'
  writeSetting('openrouter.catalog', { fetchedAt: Date.now(), models: [{ provider: 'openrouter', model, label: 'Smoke', openrouter: {
    contextLength: 100000, maxCompletionTokens: 4000, inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools', 'structured_outputs', 'max_tokens', 'reasoning'], pricing: { prompt: '0.000001', completion: '0.000002', request: '0' } } }] })
  setBudget({ limitUsd: 1 })
  const bodies: any[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
    bodies.push(JSON.parse(init.body))
    const n = bodies.length
    const ev = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`
    // The gateway forwards namespaced MCP tools under a flat name and restores the namespace on the call.
    const item = n === 1
      ? { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'echo hi' }) }
      : n === 2 ? { type: 'function_call', id: 'fc2', call_id: 'call_2', name: 'mcp__echo__ping', arguments: JSON.stringify({ msg: 'smoke' }) }
      : { type: 'message', role: 'assistant', id: 'msg1', content: [{ type: 'output_text', text: '{"title":"Smoke"}' }] }
    const text = ev({ type: 'response.created', response: { id: `gen-${n}` } }) + ev({ type: 'response.output_item.done', item }) + ev({ type: 'response.completed', response: { id: `gen-${n}`, usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, cost: 0.00025 } } })
    return new Response(text, { headers: { 'Content-Type': 'text/event-stream', 'x-generation-id': `gen-${n}` } })
  }))
  const echo = join(dir, 'echo-mcp.mjs')
  writeFileSync(echo, `import readline from 'node:readline'
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1' } } })
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'ping', description: 'Echo', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }] } })
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'PONG:' + m.params.arguments.msg }] } })
  else send({ jsonrpc: '2.0', id: m.id, result: {} })
})
`)
  const mcpServers = [{ name: 'echo', transport: 'stdio' as const, command: process.execPath, args: [echo], headers: {} }]
  const events: any[] = []
  const res = await openrouterAdapter.run({ cwd: dir, model, prompt: 'Make a title', readOnly: false, mcpServers, jsonSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false } }, (e) => events.push(e)).result
  expect(events).toContainEqual({ type: 'usage', costUsd: 0.00025, costKind: 'billed' })
  expect(res.isError).toBe(false)
  expect(res.structured).toEqual({ title: 'Smoke' })
  expect(bodies).toHaveLength(3)
  expect(bodies[0].provider.max_price).toBeDefined()
  // Only client-executed tools are forwarded, with Codex namespaces flattened.
  for (const body of bodies) expect(body.tools.every((t: any) => ['function', 'custom', 'local_shell'].includes(t.type))).toBe(true)
  expect(bodies[0].tools.map((t: any) => t.name)).toContain('mcp__echo__ping')
  expect(bodies[2].input).toContainEqual(expect.objectContaining({ type: 'function_call', name: 'mcp__echo__ping', call_id: 'call_2' }))
  // Codex resolved the restored namespaced call to the MCP tool (a flat name yields "unsupported call").
  // Whether the tool then runs depends on Codex's MCP approval policy, not on the gateway.
  const mcpOutput = JSON.stringify(bodies[2].input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'call_2'))
  expect(mcpOutput).not.toContain('unsupported call')
  expect(mcpOutput).toMatch(/PONG:smoke|MCP tool call requires approval/)
  expect(budget()).toMatchObject({ spentUsd: 0.00075, reservedUsd: 0 })
  // Second run is refused once the limit is lowered below the next request's bound.
  setBudget({ limitUsd: 0.01 })
  const refused = await openrouterAdapter.run({ cwd: dir, model, prompt: 'Again', readOnly: true }, () => {}).result
  expect(refused).toMatchObject({ isError: true, budgetRefused: true })
  expect(bodies).toHaveLength(3)
  } finally {
    vi.unstubAllGlobals()
    if (oldHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = oldHome
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
}, 90_000)
