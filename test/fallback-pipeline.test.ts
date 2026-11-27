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
import { cancelAll, isRunning, startTask } from '../src/main/orchestration/pipeline'
import { resetSessionUnavailableModels } from '../src/main/agents/fallback'
import { prepareEffectiveContext, resolveLaunchPolicy } from '../src/main/orchestration/runContext'
import { PROJECT_TOOLS_SERVER } from '../src/shared/projectTools'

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
    for (let i = 0; i < 400; i++) {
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
    resetSessionUnavailableModels()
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
    cancelAll()
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('falls back Claude → Codex → Gemini → OpenRouter and never retries Opus', async () => {
    handler = (provider, opts) => {
      if (provider === 'claude') return limitErr('Claude AI usage limit reached')
      if (provider === 'codex') return limitErr("You've hit your usage limit")
      if (provider === 'gemini') return limitErr('RESOURCE_EXHAUSTED: Quota exceeded')
      if (provider === 'cursor') return limitErr('Cursor usage limit reached')
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'looks good', comments: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      return result({ finalText: 'done' })
    }

    const task = repo.createTask({ projectId: project.id, title: 'Test fallback', description: 'Do work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')

    // Orchestrator tried: claude → codex → gemini → cursor → openrouter
    // Worker & reviewer skipped all exhausted subscription providers and went straight to openrouter
    expect(calls.map((c) => `${c.provider}:${c.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'codex:gpt-6.1-sol',
      'gemini:gemini-4-neon-high',
      'cursor:composer-2.5',
      'openrouter:vendor/or-model',
      'openrouter:vendor/or-model',
      'openrouter:vendor/or-model'
    ])
  }, 15_000)

  it('does not retry Opus when Claude ran out on Sonnet and GPT then runs out', async () => {
    let codexCalls = 0
    handler = (provider, opts) => {
      // Orchestrator succeeds on Claude before Claude runs out
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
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
      if (provider === 'cursor') return limitErr('Cursor usage limit reached')
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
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
      'cursor:composer-2.5',
      'openrouter:vendor/or-model',
      'openrouter:vendor/or-model',
      'openrouter:vendor/or-model'
    ])
  }, 15_000)

  it('falls back when the primary CLI is missing', async () => {
    handler = (provider) => provider === 'claude' ? result({ isError: true, exitCode: 127, errorMessage: 'Failed to start claude: spawn claude ENOENT' }) : result()

    const task = repo.createTask({ projectId: project.id, title: 'Missing primary', description: 'Do work' })
    startTask(task.id)
    await settle(task.id)
    expect(calls[0].provider).toBe('claude')
    expect(calls[1].provider).toBe('codex')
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
      if (provider === 'cursor') return limitErr('Cursor usage limit reached')
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'hard', workerIndex: 0, summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'looks good', comments: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      return result({ finalText: 'done' })
    }

    const task = repo.createTask({ projectId: project.id, title: 'Custom tier order', description: 'Hard work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')

    // Orchestrator follows global Hard order: claude → gemini (2nd!) → codex (3rd; OpenRouter only after all subscriptions)
    // Worker & reviewer skip exhausted claude & gemini and start straight on codex
    expect(calls.map((c) => `${c.provider}:${c.model}`)).toEqual([
      'claude:claude-opus-5-5',
      'gemini:gemini-4-neon-xhigh',
      'codex:gpt-6.1-sol',
      'codex:gpt-6.1-sol',
      'codex:gpt-6.1-sol'
    ])
  }, 15_000)

  const setupOrTierProject = () => {
    repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        agents: {
          ...project.settings.agents,
          orchestrator: { provider: 'claude', model: 'claude-opus-5-5' },
          reviewer: { provider: 'claude', model: 'claude-opus-5-5' },
          workers: [
            { provider: 'claude', model: 'claude-opus-5-5', tier: 'hard' },
            { provider: 'openrouter', model: 'vendor/or-model', tier: 'standard' }
          ]
        }
      }
    })
  }
  const planOrWork = (opts: AgentRunOptions) => {
    if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
      return result({ structured: { tier: 'standard', workerIndex: 1, summary: 'plan', instructions: 'do it' } })
    }
    if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
      return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
    }
    writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
    return result({ finalText: 'done' })
  }

  const systemNotes = (taskId: string) => repo.listRuns(taskId).flatMap((r) => repo.listRunEvents(r.id)).map((e) => JSON.stringify(e)).join('\n')

  it('replaces an unpinned OpenRouter worker with a subscription candidate and notes the switch', async () => {
    setupOrTierProject()
    handler = (_provider, opts) => planOrWork(opts)
    const task = repo.createTask({ projectId: project.id, title: 'Unpinned OR', description: 'Do work' })
    startTask(task.id)
    expect((await settle(task.id)).runState).toBe('waiting')
    const worker = calls.find((c) => c.opts.profile === 'worker')!
    expect(worker.provider).toBe('claude')
    expect(systemNotes(task.id)).toContain('Subscription available')
    expect(calls.some((c) => c.provider === 'openrouter')).toBe(false)
  }, 15_000)

  it('notes Subscription available when the first configured subscription is exhausted and the second replaces an unpinned OpenRouter worker', async () => {
    repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        agents: {
          ...project.settings.agents,
          orchestrator: { provider: 'claude', model: 'claude-opus-5-5' },
          reviewer: { provider: 'claude', model: 'claude-opus-5-5' },
          workers: [
            { provider: 'claude', model: 'claude-opus-5-5', tier: 'hard' },
            { provider: 'codex', model: 'gpt-6.1-sol', tier: 'hard' },
            { provider: 'openrouter', model: 'vendor/or-model', tier: 'standard' }
          ]
        }
      }
    })
    handler = (provider, opts) => {
      if (provider === 'claude') return limitErr('Claude AI usage limit reached')
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', workerIndex: 2, summary: 'plan', instructions: 'do it' } })
      }
      return planOrWork(opts)
    }
    const task = repo.createTask({ projectId: project.id, title: 'Partial sub exhaustion', description: 'Do work' })
    startTask(task.id)
    expect((await settle(task.id)).runState).toBe('waiting')
    const worker = calls.find((c) => c.opts.profile === 'worker')!
    expect(worker.provider).toBe('codex')
    expect(calls.some((c) => c.provider === 'openrouter')).toBe(false)
    const notes = systemNotes(task.id)
    expect(notes).toContain('Subscription available: using Terra 6.1 instead of vendor/or-model')
    expect(notes).not.toContain('vendor/or-model is out of usage')
  }, 15_000)

  it('switches a warm-session OpenRouter follow-up to an available subscription and clears resumeSessionId', async () => {
    setupOrTierProject()
    handler = (provider, opts) => {
      if (provider === 'claude') return limitErr('Claude AI usage limit reached')
      const res = planOrWork(opts)
      return provider === 'openrouter' ? { ...res, sessionId: 'or-session-1' } : res
    }
    const task = repo.createTask({ projectId: project.id, title: 'Warm OR follow-up', description: 'Do work' })
    startTask(task.id)
    expect((await settle(task.id)).runState).toBe('waiting')
    expect(calls.some((c) => c.opts.profile === 'worker' && c.provider === 'openrouter')).toBe(true)

    const prevRunIds = new Set(repo.listRuns(task.id).map((r) => r.id))
    calls = []
    handler = (_provider, opts) => {
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'continued\n')
      return result({ finalText: 'continued' })
    }
    startTask(task.id, { feedback: 'continue' })
    expect((await settle(task.id)).runState).toBe('waiting')
    const worker = calls.find((c) => c.opts.profile === 'worker')!
    expect(worker.provider).toBe('claude')
    expect(worker.opts.resumeSessionId).toBeNull()
    expect(calls.some((c) => c.provider === 'openrouter')).toBe(false)
    const followUpNotes = repo.listRuns(task.id)
      .filter((r) => !prevRunIds.has(r.id))
      .flatMap((r) => repo.listRunEvents(r.id))
      .map((e) => JSON.stringify(e))
      .join('\n')
    expect(followUpNotes).toContain('Follow-up sent to warm session')
    expect(followUpNotes).toContain('Subscription available')
  }, 15_000)

  it('preserves resumeSessionId without bogus switch notes across a fix round when subscriptions are exhausted', async () => {
    setupOrTierProject()
    let reviewCount = 0
    handler = (provider, opts) => {
      if (provider === 'claude') return limitErr('Claude AI usage limit reached')
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', workerIndex: 1, summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        reviewCount++
        if (reviewCount === 1) return result({ structured: { verdict: 'changes', summary: 'fix it', comments: ['missing detail'] } })
        return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), `done-${calls.length}\n`)
      return result({ finalText: 'done', sessionId: 'or-session-1' })
    }
    const task = repo.createTask({ projectId: project.id, title: 'Exhausted subs fix round', description: 'Do work' })
    startTask(task.id)
    expect((await settle(task.id)).runState).toBe('waiting')
    const workerCalls = calls.filter((c) => c.opts.profile === 'worker')
    expect(workerCalls.map((c) => `${c.provider}:${c.model}`)).toEqual(['openrouter:vendor/or-model', 'openrouter:vendor/or-model'])
    expect(workerCalls[0].opts.resumeSessionId).toBeNull()
    expect(workerCalls[1].opts.resumeSessionId).toBe('or-session-1')
    const notes = systemNotes(task.id)
    expect(notes).not.toContain('Subscription available')
    expect(notes).not.toContain('is out of usage — using vendor')
  }, 15_000)

  it('skips later OpenRouter candidates after a budget refusal and continues on a subscription', async () => {
    repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        agents: { ...project.settings.agents, orchestrator: { provider: 'openrouter', model: 'vendor/a' }, reviewer: { provider: 'claude', model: 'claude-opus-5-5' }, workers: [{ provider: 'openrouter', model: 'vendor/a', tier: 'hard' }, { provider: 'openrouter', model: 'vendor/b', tier: 'hard' }] }
      }
    })
    handler = (provider, opts) => provider === 'openrouter'
      ? result({ isError: true, exitCode: 1, budgetRefused: true, errorMessage: 'OpenRouter weekly budget exhausted' } as Partial<AgentResult>)
      : planOrWork(opts)
    const task = repo.createTask({ projectId: project.id, title: 'Budget', description: 'Do work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')
    const orCalls = calls.filter((c) => c.provider === 'openrouter')
    expect(orCalls.map((c) => c.model)).toEqual(['vendor/a'])
    expect(calls.some((c) => c.provider === 'claude')).toBe(true)
  }, 15_000)

  describe('limit resets', () => {
    let offset = 0
    const realNow = Date.now.bind(Date)
    const setNow = (iso: string) => { offset = Date.parse(iso) - realNow() }
    const planOrApprove = (opts: AgentRunOptions) => {
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), `done-${calls.length}\n`)
      return result({ finalText: 'done' })
    }
    const freePlan = () => result({ isError: true, exitCode: 1, errorMessage: 'This model is not available on the Free plan. Switch to an included model.' })
    const ids = () => calls.map((c) => `${c.provider}:${c.model}`)

    beforeEach(() => {
      offset = 0
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
      setNow('2026-11-27T09:09:00Z') // 10:09 Europe/Prague
    })
    afterEach(() => { vi.mocked(Date.now).mockRestore() })

    it('switches back to a provider whose limit has reset instead of failing the task', async () => {
      vi.mocked(openRouterFallbacks).mockReturnValue([])
      let claudeCalls = 0
      handler = (provider, opts) => {
        if (provider === 'claude' && ++claudeCalls === 1) return limitErr("You've hit your usage limit · resets 12:20pm (Europe/Prague)")
        if (provider === 'codex') return limitErr('Usage limit reached')
        if (provider === 'gemini') {
          setNow('2026-11-27T12:00:00Z') // Gemini works ~2.8 h, then hits its own limit at 13:00 Prague
          return limitErr('RESOURCE_EXHAUSTED: Quota exceeded')
        }
        if (provider === 'cursor') return freePlan()
        return planOrApprove(opts)
      }
      const task = repo.createTask({ projectId: project.id, title: 'Reset', description: 'Do work' })
      startTask(task.id)
      const done = await settle(task.id)
      expect(done.runState).toBe('waiting')
      expect(ids().slice(0, 5)).toEqual([
        'claude:claude-opus-5-5',
        'codex:gpt-6.1-sol',
        'gemini:gemini-4-neon-high',
        'cursor:composer-2.5',
        'claude:claude-opus-5-5'
      ])
      expect(calls[4].opts.resumeSessionId ?? null).toBeNull()
      // Later roles start on Claude again
      expect(calls.find((c) => c.opts.profile === 'worker')?.provider).toBe('claude')
      const notes = systemNotes(task.id)
      expect(notes).toContain('Opus 5.5 usage limit has reset — switching back from Composer 2.5')
      expect(notes).toContain('Composer 2.5 model is unavailable — Opus 5.5 usage limit has reset, switching back to Opus 5.5')
    }, 15_000)

    it('still fails the task when no limit has reset, without looping', async () => {
      vi.mocked(openRouterFallbacks).mockReturnValue([])
      handler = (provider, opts) => {
        if (provider === 'claude') return limitErr('Usage limit reached · resets in 30m')
        if (provider === 'codex') return limitErr('Usage limit reached')
        if (provider === 'gemini') return limitErr('RESOURCE_EXHAUSTED: Quota exceeded')
        if (provider === 'cursor') return limitErr('Cursor usage limit reached')
        return planOrApprove(opts)
      }
      const task = repo.createTask({ projectId: project.id, title: 'No reset', description: 'Do work' })
      startTask(task.id)
      const done = await settle(task.id)
      expect(done.runState).toBe('failed')
      expect(ids()).toEqual(['claude:claude-opus-5-5', 'codex:gpt-6.1-sol', 'gemini:gemini-4-neon-high', 'cursor:composer-2.5'])
    }, 15_000)

    it('prefers a subscription whose limit has reset over paid OpenRouter, and wraps once per reset', async () => {
      let claudeCalls = 0
      handler = (provider, opts) => {
        // After switching back, Claude hits a new limit that has not reset yet: no second wrap, OpenRouter takes over.
        if (provider === 'claude' && ++claudeCalls <= 2) {
          if (claudeCalls === 2) setNow('2026-11-27T12:30:00Z')
          return limitErr('Usage limit reached · resets in 30m')
        }
        if (provider === 'codex') return limitErr('Usage limit reached')
        if (provider === 'gemini') {
          setNow('2026-11-27T10:00:00Z')
          return limitErr('RESOURCE_EXHAUSTED: Quota exceeded')
        }
        if (provider === 'cursor') return freePlan()
        return planOrApprove(opts)
      }
      const task = repo.createTask({ projectId: project.id, title: 'Prefer sub', description: 'Do work' })
      startTask(task.id)
      const done = await settle(task.id)
      expect(done.runState).toBe('waiting')
      expect(ids().slice(0, 6)).toEqual([
        'claude:claude-opus-5-5',
        'codex:gpt-6.1-sol',
        'gemini:gemini-4-neon-high',
        'cursor:composer-2.5',
        'claude:claude-opus-5-5',
        'openrouter:vendor/or-model'
      ])
      expect(calls.filter((c) => c.provider === 'claude')).toHaveLength(2)
    }, 15_000)

    it('skips a model found unavailable earlier in the app session', async () => {
      handler = (provider, opts) => provider === 'cursor' ? freePlan() : provider === 'openrouter' ? planOrApprove(opts) : limitErr('Usage limit reached')
      const first = repo.createTask({ projectId: project.id, title: 'First', description: 'Do work' })
      startTask(first.id)
      await settle(first.id)
      expect(ids()).toContain('cursor:composer-2.5')
      calls = []
      const second = repo.createTask({ projectId: project.id, title: 'Second', description: 'Do work' })
      startTask(second.id)
      await settle(second.id)
      expect(ids()).not.toContain('cursor:composer-2.5')
      expect(ids()[0]).toBe('claude:claude-opus-5-5')
    }, 15_000)
  })

  it('preserves role-specific prompts on fallback for planner, reviewer, and dispatcher', async () => {
    // 1. Planner fallback: Claude hits limit -> Codex receives planner prompt (not worker bootstrap).
    let planCalls = 0
    handler = (provider) => {
      planCalls++
      if (provider === 'claude') return limitErr('Claude AI usage limit reached')
      return result({ finalText: '# Plan fallback\n\n- Goal / Context\n- Proposed approach\n- Changes per repository / file\n- Data / API contracts\n- Edge cases & risks\n- Testing / verification\n- Open questions\n' })
    }
    const planTask = repo.createTask({ projectId: project.id, title: 'Plan fallback', description: 'Design plan', mode: 'plan' })
    startTask(planTask.id)
    const planDone = await settle(planTask.id)
    expect(planDone.runState).toBe('idle')
    expect(planCalls).toBe(2)
    expect(calls[1].provider).toBe('codex')
    expect(calls[1].opts.prompt).toContain('Role: read-only planner')

    // 2. Reviewer fallback: primary reviewer hits limit -> fallback reviewer gets reviewerPrompt.
    repo.updateProject(project.id, { settings: { ...project.settings, crossFamilyReview: false } })
    calls = []
    handler = (provider, opts) => {
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        if (provider === 'claude') return limitErr('Claude AI usage limit reached')
        return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      return result({ finalText: 'done' })
    }
    const task = repo.createTask({ projectId: project.id, title: 'Reviewer fallback', description: 'Do work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')
    const revCalls = calls.filter((c) => c.opts.jsonSchema && 'verdict' in ((c.opts.jsonSchema as any).properties ?? {}))
    expect(revCalls.map((c) => c.provider)).toEqual(['claude', 'codex'])
    expect(revCalls[1].opts.prompt).toContain('Role: read-only senior code reviewer')
    expect(revCalls[1].opts.prompt).toContain('+done')

    // 3. Dispatcher fallback in multi-repo workspace: Claude hits limit -> Codex receives dispatchPrompt.
    const multiDir = join(dir, 'multi')
    sh(dir, 'init', '-b', 'main', join(multiDir, 'api'))
    sh(join(multiDir, 'api'), 'config', 'user.email', 't@example.com')
    sh(join(multiDir, 'api'), 'config', 'user.name', 'T')
    writeFileSync(join(multiDir, 'api', 'README.md'), 'api\n')
    sh(join(multiDir, 'api'), 'add', '.')
    sh(join(multiDir, 'api'), 'commit', '-m', 'init')
    sh(dir, 'init', '-b', 'main', join(multiDir, 'web'))
    sh(join(multiDir, 'web'), 'config', 'user.email', 't@example.com')
    sh(join(multiDir, 'web'), 'config', 'user.name', 'T')
    writeFileSync(join(multiDir, 'web', 'README.md'), 'web\n')
    sh(join(multiDir, 'web'), 'add', '.')
    sh(join(multiDir, 'web'), 'commit', '-m', 'init')
    const multiProj = repo.createProject('Multi', multiDir)
    calls = []
    handler = (provider, opts) => {
      if (opts.jsonSchema && 'assignments' in ((opts.jsonSchema as any).properties ?? {})) {
        if (provider === 'claude') return limitErr('Claude AI usage limit reached')
        return result({ structured: { summary: 'api only', assignments: [{ repo: 'api', newRepo: false, title: 'api', tier: 'standard', workerIndex: 0, summary: 's', instructions: 'do api', images: [] }], question: '' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      return result({ finalText: 'done' })
    }
    const multiTask = repo.createTask({ projectId: multiProj.id, title: 'Multi fallback', description: 'Change api' })
    startTask(multiTask.id)
    const multiDone = await settle(multiTask.id)
    expect(multiDone.runState).toBe('waiting')
    const dispCalls = calls.filter((c) => c.opts.jsonSchema && 'assignments' in ((c.opts.jsonSchema as any).properties ?? {}))
    expect(dispCalls.map((c) => c.provider)).toEqual(['claude', 'codex'])
    expect(dispCalls[1].opts.prompt).toContain('Role: read-only multi-repo orchestrator')
  }, 15_000)

  it('prepares effective context and launch policy directly without spawning CLIs', async () => {
    const cleaned = vi.fn()
    const failed = await prepareEffectiveContext({
      provider: 'claude',
      wantProjectTools: true,
      getScript: () => '/app/projectTools.js',
      createSnapshot: async () => { throw new Error('boom') },
      resolveMcp: async (pt) => ({ servers: pt ? [{ name: PROJECT_TOOLS_SERVER }] : [], skipped: [] })
    })
    expect(failed.useTools).toBe(false)
    expect(failed.contextMode).toBe('inline')
    expect(failed.snapshotFailed).toBe(true)

    const gem = await prepareEffectiveContext({
      provider: 'gemini',
      wantProjectTools: true,
      getScript: () => '/app/projectTools.js',
      createSnapshot: async () => ({ snapshot: {} as any, file: '/tmp/s.json', cleanup: cleaned }),
      resolveMcp: async () => ({ servers: [{ name: PROJECT_TOOLS_SERVER }], skipped: [] })
    })
    expect(gem.useTools).toBe(false)
    expect(gem.contextMode).toBe('inline')
    expect(cleaned).not.toHaveBeenCalled()

    const okCtx = await prepareEffectiveContext({
      provider: 'codex',
      wantProjectTools: true,
      getScript: () => '/app/projectTools.js',
      createSnapshot: async () => ({ snapshot: {} as any, file: '/tmp/s.json', cleanup: cleaned }),
      resolveMcp: async () => ({ servers: [], skipped: [] })
    })
    expect(okCtx.useTools).toBe(false)
    expect(cleaned).toHaveBeenCalledOnce()

    expect(resolveLaunchPolicy('openrouter', 'worker', { useTools: true, codexApps: true })).toMatchObject({
      codexApps: false,
      skipProjectDocs: true,
      readOnly: false,
      effort: 'medium'
    })
    expect(resolveLaunchPolicy('codex', 'title', { codexApps: true })).toMatchObject({
      profile: 'title',
      readOnly: true,
      webSearch: false,
      skipProjectDocs: true,
      codexApps: false,
      effort: 'low'
    })
  })

  it('assigns per-role effort across fallback, orchestrator tiny-task execution, and worker escalation', async () => {
    // 1. Trivial worker gets low effort and switches to medium when falling back to a standard-tier model,
    //    while read-only orchestrator and reviewer keep high effort regardless of fallback worker tier.
    repo.updateProject(project.id, { settings: { ...project.settings, maxReviewRounds: 3 } })
    handler = (provider, opts) => {
      if (provider === 'claude') return limitErr('Claude AI usage limit reached')
      if (provider === 'gemini') return limitErr('RESOURCE_EXHAUSTED: Quota exceeded')
      if (provider === 'cursor') return limitErr('Cursor usage limit reached')
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'trivial', summary: 'plan', instructions: 'do it' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
      }
      if (provider === 'codex') return limitErr("You've hit your usage limit")
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      return result({ finalText: 'done' })
    }
    const fallbackTask = repo.createTask({ projectId: project.id, title: 'Effort fallback', description: 'Do work' })
    startTask(fallbackTask.id)
    const fallbackDone = await settle(fallbackTask.id)
    expect(fallbackDone.runState).toBe('waiting')
    expect(calls.map((c) => `${c.provider}:${c.model}:${c.opts.profile}:${c.opts.effort}`)).toEqual([
      'claude:claude-opus-5-5:read-only:high',
      'codex:gpt-6.1-sol:read-only:high',
      'codex:gpt-6-luna:worker:low',
      'gemini:gemini-3.8-flash-low:worker:low',
      'cursor:auto:worker:low',
      'openrouter:vendor/or-model:worker:medium',
      'openrouter:vendor/or-model:read-only:high'
    ])

    // 2. Orchestrator executing a tiny task via worker profile uses missing-tier medium default.
    calls = []
    handler = (_provider, opts) => {
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'trivial', executor: 'orchestrator', summary: 'tiny', instructions: 'edit one line' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })
      }
      writeFileSync(join(opts.cwd, 'tiny.txt'), 'ok\n')
      return result({ finalText: 'ok' })
    }
    const tinyTask = repo.createTask({ projectId: project.id, title: 'Tiny task', description: 'One line' })
    startTask(tinyTask.id)
    const tinyDone = await settle(tinyTask.id)
    expect(tinyDone.runState).toBe('waiting')
    expect(calls.map((c) => `${c.opts.profile}:${c.opts.effort}`)).toEqual([
      'read-only:high',
      'worker:medium',
      'read-only:high'
    ])

    // 3. Worker escalation from standard -> hard updates effort from medium -> high on the escalated attempt.
    calls = []
    let reviewCount = 0
    handler = (_provider, opts) => {
      if (opts.jsonSchema && 'tier' in ((opts.jsonSchema as any).properties ?? {})) {
        return result({ structured: { tier: 'standard', summary: 'plan', instructions: 'do work' } })
      }
      if (opts.jsonSchema && 'verdict' in ((opts.jsonSchema as any).properties ?? {})) {
        reviewCount++
        if (reviewCount <= 2) return result({ structured: { verdict: 'changes', summary: 'fix again', comments: ['missing check'] } })
        return result({ structured: { verdict: 'approve', summary: 'approved', comments: [] } })
      }
      writeFileSync(join(opts.cwd, 'esc.txt'), `attempt-${calls.length}\n`)
      return result({ finalText: 'updated' })
    }
    const escTask = repo.createTask({ projectId: project.id, title: 'Escalate effort', description: 'Fix bug' })
    startTask(escTask.id)
    const escDone = await settle(escTask.id)
    expect(escDone.runState).toBe('waiting')
    const workerCalls = calls.filter((c) => c.opts.profile === 'worker')
    expect(workerCalls.map((c) => `${c.model}:${c.opts.effort}`)).toEqual([
      'claude-sonnet-5-5:medium',
      'claude-sonnet-5-5:medium',
      'gpt-6.1-sol:high'
    ])
  }, 15_000)
})
