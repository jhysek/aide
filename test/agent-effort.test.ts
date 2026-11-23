import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { openrouterAdapter } from '../src/main/agents/openrouterAdapter'
import type { AgentRunOptions } from '../src/main/agents/types'
import { getDb, initDb } from '../src/main/db'
import { configureMcpStorage } from '../src/main/mcp/registry'
import { openRouterClient } from '../src/main/openrouter/client'
import { saveKey, writeSetting } from '../src/main/openrouter/settings'
import { resolveLaunchPolicy } from '../src/main/orchestration/runContext'
import { configureSubscriptions, createAccount, setActiveAccount } from '../src/main/subscriptions/store'

const EFFORTS = ['low', 'medium', 'high', 'max'] as const
const baseOpts: AgentRunOptions = { cwd: '/project', model: 'test-model', prompt: 'hello' }

let dir: string
let prevClaudeEffort: string | undefined

beforeEach(() => {
  prevClaudeEffort = process.env.CLAUDE_CODE_EFFORT_LEVEL
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
  dir = mkdtempSync(join(tmpdir(), 'aide-effort-'))
  initDb(dir)
  configureSubscriptions(join(dir, 'subscriptions'))
})

afterEach(async () => {
  if (prevClaudeEffort === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL
  else process.env.CLAUDE_CODE_EFFORT_LEVEL = prevClaudeEffort
  await openRouterClient.close()
  vi.unstubAllGlobals()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('resolveLaunchPolicy effort matrix', () => {
  it('maps title, chat, read-only, worker tiers, missing tier, and image profiles', () => {
    expect(resolveLaunchPolicy('claude', 'title').effort).toBe('low')
    expect(resolveLaunchPolicy('codex', 'title').effort).toBe('low')
    expect(resolveLaunchPolicy('openrouter', 'title').effort).toBe('low')

    expect(resolveLaunchPolicy('claude', 'chat').effort).toBe('medium')
    expect(resolveLaunchPolicy('codex', 'chat').effort).toBe('medium')

    expect(resolveLaunchPolicy('claude', 'read-only').effort).toBe('high')
    expect(resolveLaunchPolicy('codex', 'read-only', { tier: 'trivial' }).effort).toBe('high')
    expect(resolveLaunchPolicy('openrouter', 'read-only', { tier: 'standard' }).effort).toBe('high')

    expect(resolveLaunchPolicy('claude', 'worker', { tier: 'trivial' }).effort).toBe('low')
    expect(resolveLaunchPolicy('codex', 'worker', { tier: 'light' }).effort).toBe('medium')
    expect(resolveLaunchPolicy('codex', 'worker', { tier: 'standard' }).effort).toBe('medium')
    expect(resolveLaunchPolicy('claude', 'worker', { tier: 'hard' }).effort).toBe('high')
    expect(resolveLaunchPolicy('claude', 'worker').effort).toBe('medium')

    expect(resolveLaunchPolicy('codex', 'image').effort).toBeUndefined()
    expect(resolveLaunchPolicy('codex', 'image', { effort: 'high' }).effort).toBe('high')
  })
})

describe('claudeAdapter reasoning effort', () => {
  it.each(EFFORTS)('passes CLAUDE_CODE_EFFORT_LEVEL=%s on fresh and resumed launches', async (effort) => {
    await claudeAdapter.run({ ...baseOpts, effort }, () => {}).result
    await claudeAdapter.run({ ...baseOpts, effort, resumeSessionId: 'claude-sess-1' }, () => {}).result

    expect(vi.mocked(spawnLines)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(spawnLines).mock.calls[0][2].env?.CLAUDE_CODE_EFFORT_LEVEL).toBe(effort)
    expect(vi.mocked(spawnLines).mock.calls[1][2].env?.CLAUDE_CODE_EFFORT_LEVEL).toBe(effort)
    expect(vi.mocked(spawnLines).mock.calls[1][1]).toContain('--resume')
  })

  it('omits CLAUDE_CODE_EFFORT_LEVEL when effort is not specified', async () => {
    await claudeAdapter.run(baseOpts, () => {}).result
    const spawnOpts = vi.mocked(spawnLines).mock.calls[0][2]
    expect(spawnOpts.env?.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined()
  })

  it('wins over MCP/inherited env while preserving account selection and keeping concurrent runs isolated without mutating process.env', async () => {
    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'low'
    const account = createAccount('claude')
    setActiveAccount('claude', account.id)
    const mcp = { name: 'docs', transport: 'http' as const, url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer tok' } }

    const p1 = claudeAdapter.run({ ...baseOpts, effort: 'high', mcpServers: [mcp] }, () => {})
    const p2 = claudeAdapter.run({ ...baseOpts, effort: 'low' }, () => {})
    await Promise.all([p1.result, p2.result])

    const [call1, call2] = vi.mocked(spawnLines).mock.calls
    expect(call1[2].env).toMatchObject({
      CLAUDE_CONFIG_DIR: account.configDir,
      CLAUDE_CODE_EFFORT_LEVEL: 'high',
      AIDE_MCP_DOCS_0_0: 'Bearer tok'
    })
    expect(call2[2].env).toMatchObject({
      CLAUDE_CONFIG_DIR: account.configDir,
      CLAUDE_CODE_EFFORT_LEVEL: 'low'
    })
    expect(process.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('low')
  })
})

describe('codexAdapter and openrouterAdapter reasoning effort', () => {
  it.each(EFFORTS)('passes -c model_reasoning_effort="%s" on fresh exec and exec resume before trailing stdin arg', async (effort) => {
    await codexAdapter.run({ ...baseOpts, effort, readOnly: false, webSearch: true }, () => {}).result
    await codexAdapter.run({ ...baseOpts, effort, readOnly: true, webSearch: false, resumeSessionId: 'codex-sess-1' }, () => {}).result

    const freshArgs = vi.mocked(spawnLines).mock.calls[0][1]
    const resumeArgs = vi.mocked(spawnLines).mock.calls[1][1]
    for (const args of [freshArgs, resumeArgs]) {
      const idx = args.indexOf(`model_reasoning_effort="${effort}"`)
      expect(idx).toBeGreaterThan(args.indexOf('exec'))
      expect(args[idx - 1]).toBe('-c')
      expect(args.at(-1)).toBe('-')
    }
    expect(freshArgs).toContain('workspace-write')
    expect(freshArgs).toContain('web_search="live"')
    expect(resumeArgs).toContain('resume')
    expect(resumeArgs).toContain('sandbox_mode="read-only"')
    expect(resumeArgs).toContain('web_search="disabled"')
  })

  it('omits model_reasoning_effort when effort is not specified', async () => {
    await codexAdapter.run(baseOpts, () => {}).result
    const args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args.some((a) => a.includes('model_reasoning_effort'))).toBe(false)
    expect(args.at(-1)).toBe('-')
  })

  it('preserves account env, MCP injection, and concurrent launches independently', async () => {
    const account = createAccount('codex')
    setActiveAccount('codex', account.id)
    const mcp = { name: 'docs', transport: 'http' as const, url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer secret' } }

    const p1 = codexAdapter.run({ ...baseOpts, effort: 'low', mcpServers: [mcp] }, () => {})
    const p2 = codexAdapter.run({ ...baseOpts, effort: 'max' }, () => {})
    await Promise.all([p1.result, p2.result])

    const [call1, call2] = vi.mocked(spawnLines).mock.calls
    expect(call1[1]).toContain('model_reasoning_effort="low"')
    expect(call1[1].join(' ')).toContain('mcp_servers.docs=')
    expect(call1[1].at(-1)).toBe('-')
    expect(call1[2].env).toMatchObject({ CODEX_HOME: account.configDir, AIDE_MCP_DOCS_0_0: 'Bearer secret' })

    expect(call2[1]).toContain('model_reasoning_effort="max"')
    expect(call2[1].at(-1)).toBe('-')
    expect(call2[2].env).toMatchObject({ CODEX_HOME: account.configDir })
  })

  it('propagates effort through direct OpenRouter API requests without spawning Codex', async () => {
    configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() })
    saveKey({ key: 'sk-or-effort-test' })
    const model = 'openai/model-exact-id'
    writeSetting('openrouter.catalog', {
      fetchedAt: Date.now(),
      models: [{
        provider: 'openrouter',
        model,
        label: 'Test',
        openrouter: {
          contextLength: 1000,
          maxCompletionTokens: 100,
          inputModalities: ['text'],
          outputModalities: ['text'],
          supportedParameters: ['tools', 'structured_outputs', 'max_tokens', 'reasoning', 'reasoning_effort'],
          pricing: { prompt: '0.000005', completion: '0.00001', request: '0', image: '0' }
        }
      }]
    })
    const bodies: any[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body))
      return new Response(
        JSON.stringify({ id: 'gen-effort-1', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, cost: 0.0001 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }))

    const res = await openrouterAdapter.run({ ...baseOpts, cwd: dir, model, readOnly: true, webSearch: true, codexApps: true, effort: 'high' }, () => {}).result
    expect(res.isError).toBe(false)
    expect(vi.mocked(spawnLines)).not.toHaveBeenCalled()
    expect(bodies).toHaveLength(1)
    expect(bodies[0].reasoning).toEqual({ effort: 'high' })
  })
})
