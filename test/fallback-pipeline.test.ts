import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig, Project, Provider, Task } from '../src/shared/types'
import type { AgentProcess, AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/openrouter/catalog', () => ({ openRouterFallbacks: vi.fn(() => []), canUseOpenRouterModel: vi.fn(() => true) }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { canUseOpenRouterModel, openRouterFallbacks } from '../src/main/openrouter/catalog'
import { initAttachments } from '../src/main/attachments'
import { getGlobalWorkers, setGlobalWorkers } from '../src/main/agents/workers'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const result = (over: Partial<AgentResult> = {}): AgentResult => ({ exitCode: 0, sessionId: 's', finalText: 'done', structured: null, isError: false, cancelled: false, ...over })
const proc = (r: AgentResult): AgentProcess => ({ result: Promise.resolve(r), cancel: vi.fn() })
const limitErr = (msg = 'Usage limit reached') => result({ isError: true, exitCode: 1, errorMessage: msg })

describe('pipeline fallback', () => {
  let dir: string
  let project: Project
  let calls: Array<{ provider: Provider; model: string; opts: AgentRunOptions }>
  let handler: (provider: Provider, opts: AgentRunOptions) => AgentResult

  const settle = async (taskId: string): Promise<Task> => {
    for (let i = 0; i < 120; i++) {
      if (!isRunning(taskId)) return repo.getTask(taskId)
      await new Promise((r) => setTimeout(r, 15))
    }
    throw new Error('task did not settle')
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aide-fallback-pipe-'))
    const dbDir = join(dir, 'db')
    const repoDir = join(dir, 'repo')
    initDb(dbDir)
    initAttachments(dbDir)
    sh(dir, 'init', '-b', 'main', repoDir)
    sh(repoDir, 'config', 'user.email', 'test@example.com')
    sh(repoDir, 'config', 'user.name', 'Test')
    writeFileSync(join(repoDir, 'README.md'), 'hello\n')
    sh(repoDir, 'add', '.')
    sh(repoDir, 'commit', '-m', 'init')

    project = repo.createProject('Fallback Test', repoDir)
    calls = []
    vi.mocked(openRouterFallbacks).mockReturnValue([
      { provider: 'openrouter', model: 'vendor/or-model', label: 'OR Model', tier: 'standard' } as AgentConfig
    ])
    vi.mocked(canUseOpenRouterModel).mockReturnValue(true)

    handler = () => result()
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run(opts) {
        calls.push({ provider, model: opts.model, opts })
        return proc(handler(provider, opts))
      }
    }))
  })

  afterEach(() => {
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('falls back Claude → Codex → Gemini → OpenRouter and never retries Opus', async () => {
    handler = (provider, opts) => {
      if (provider === 'claude') return limitErr('Claude AI usage limit reached')
      if (provider === 'codex') return limitErr("You've hit your usage limit")
      if (provider === 'gemini') return limitErr('RESOURCE_EXHAUSTED: Quota exceeded')
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'looks good', issues: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      return result({ finalText: 'done' })
    }

    const task = repo.createTask({ projectId: project.id, title: 'Test fallback', description: 'Do work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')

    // Orchestrator tried: claude → codex → gemini → openrouter
    // Worker & reviewer skipped all exhausted subscription providers and went straight to openrouter
    expect(calls.map((c) => `${c.provider}:${c.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'gemini:gemini-4-neon-high',
      'openrouter:vendor/or-model',
      'openrouter:vendor/or-model',
      'openrouter:vendor/or-model'
    ])
  })

  it('does not retry Opus when Claude ran out on Sonnet and GPT then runs out', async () => {
    let codexCalls = 0
    handler = (provider, opts) => {
      // Orchestrator succeeds on Claude before Claude runs out
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'ok', issues: [] } })
      }
      if (provider === 'claude') return limitErr('Claude AI usage limit reached')
      if (provider === 'codex') {
        codexCalls++
        if (codexCalls === 1) return limitErr("You've hit your usage limit")
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      return result({ finalText: 'done' })
    }

    const task = repo.createTask({ projectId: project.id, title: 'Sonnet then GPT', description: 'Do work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')

    // Orchestrator (opus ok) → Worker (sonnet limit → terra limit → gemini-4-neon-medium ok)
    // → Reviewer (skips exhausted claude & codex → gemini-4-neon-high ok)
    expect(calls.map((c) => `${c.provider}:${c.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'claude:claude-sonnet-5-5',
      'codex:gpt-6.1-terra',
      'gemini:gemini-4-neon-medium',
      'gemini:gemini-4-neon-high'
    ])
  })

  it('skips an unavailable fallback CLI (missing agy) and reaches OpenRouter', async () => {
    handler = (provider, opts) => {
      if (provider === 'claude') return limitErr()
      if (provider === 'codex') return limitErr()
      if (provider === 'gemini') return result({ isError: true, exitCode: 127, errorMessage: 'Failed to start agy: spawn agy ENOENT' })
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'ok', issues: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      return result({ finalText: 'done' })
    }

    const task = repo.createTask({ projectId: project.id, title: 'Missing agy', description: 'Do work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')

    expect(calls.map((c) => `${c.provider}:${c.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'gemini:gemini-4-neon-high',
      'openrouter:vendor/or-model',
      'openrouter:vendor/or-model',
      'openrouter:vendor/or-model'
    ])
  })

  it('fails loudly without falling back when the primary CLI is missing', async () => {
    handler = () => result({ isError: true, exitCode: 127, errorMessage: 'Failed to start claude: spawn claude ENOENT' })

    const task = repo.createTask({ projectId: project.id, title: 'Missing primary', description: 'Do work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('failed')
    expect(calls).toHaveLength(1)
    expect(calls[0].provider).toBe('claude')
  })

  it('uses global tier priority order across projects for orchestrator, worker and reviewer', async () => {
    const saved = setGlobalWorkers([
      { provider: 'claude', model: 'claude-opus-5-5', tier: 'hard', label: 'Opus 5.5' },
      { provider: 'gemini', model: 'gemini-4-neon-xhigh', tier: 'hard', label: 'Neon XHigh' },
      { provider: 'openrouter', model: 'vendor/tier-hard', tier: 'hard', label: 'Tier Hard OR' },
      { provider: 'codex', model: 'gpt-6.1-sol', tier: 'hard', label: 'Sol 6.1' }
    ])
    expect(getGlobalWorkers()).toEqual(saved)
    expect(() => setGlobalWorkers([])).toThrow(/Invalid worker configuration/)

    handler = (provider, opts) => {
      if (provider === 'claude') return limitErr('Claude AI usage limit reached')
      if (provider === 'gemini') return limitErr('RESOURCE_EXHAUSTED: Quota exceeded')
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'hard', workerIndex: 0, summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'looks good', issues: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      return result({ finalText: 'done' })
    }

    const task = repo.createTask({ projectId: project.id, title: 'Custom tier order', description: 'Hard work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')

    // Orchestrator follows global Hard order: claude → gemini (2nd!) → vendor/tier-hard (3rd!)
    // Worker & reviewer skip exhausted claude & gemini and start straight on vendor/tier-hard
    expect(calls.map((c) => `${c.provider}:${c.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-xhigh',
      'openrouter:vendor/tier-hard',
      'openrouter:vendor/tier-hard',
      'openrouter:vendor/tier-hard'
    ])
  })
})
