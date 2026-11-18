import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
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
    const item = n === 1
      ? { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'echo hi' }) }
      : { type: 'message', role: 'assistant', id: 'msg1', content: [{ type: 'output_text', text: '{"title":"Smoke"}' }] }
    const text = ev({ type: 'response.created', response: { id: `gen-${n}` } }) + ev({ type: 'response.output_item.done', item }) + ev({ type: 'response.completed', response: { id: `gen-${n}`, usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, cost: 0.00025 } } })
    return new Response(text, { headers: { 'Content-Type': 'text/event-stream', 'x-generation-id': `gen-${n}` } })
  }))
  const events: any[] = []
  const res = await openrouterAdapter.run({ cwd: dir, model, prompt: 'Make a title', readOnly: false, jsonSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false } }, (e) => events.push(e)).result
  expect(events).toContainEqual({ type: 'usage', costUsd: 0.00025, costKind: 'billed' })
  expect(res.isError).toBe(false)
  expect(res.structured).toEqual({ title: 'Smoke' })
  expect(bodies).toHaveLength(2)
  expect(bodies[0].provider.max_price).toBeDefined()
  expect(budget()).toMatchObject({ spentUsd: 0.0005, reservedUsd: 0 })
  // Second run is refused once the limit is lowered below the next request's bound.
  setBudget({ limitUsd: 0.01 })
  const refused = await openrouterAdapter.run({ cwd: dir, model, prompt: 'Again', readOnly: true }, () => {}).result
  expect(refused).toMatchObject({ isError: true, budgetRefused: true })
  expect(bodies).toHaveLength(2)
  } finally {
    vi.unstubAllGlobals()
    if (oldHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = oldHome
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
}, 90_000)
