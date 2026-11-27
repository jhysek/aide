import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig, Project, Provider, Task } from '../src/shared/types'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/openrouter/catalog', () => ({ openRouterFallbacks: vi.fn(() => []), canUseOpenRouterModel: vi.fn(() => true) }))
vi.mock('../src/main/projectTools/script', () => ({ projectToolsScript: vi.fn(() => '/app/out/main/projectTools.js') }))
vi.mock('../src/main/projectTools/snapshot', async (orig) => {
  const actual = await orig<typeof import('../src/main/projectTools/snapshot')>()
  return { ...actual, writeProjectToolsContext: vi.fn(actual.writeProjectToolsContext) }
})
vi.mock('../src/main/agents/quota', () => ({ cachedQuotaExhausted: vi.fn(async () => []), cachedQuotaResetAt: vi.fn(async () => null) }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { cachedQuotaResetAt } from '../src/main/agents/quota'
import { writeProjectToolsContext } from '../src/main/projectTools/snapshot'
import { initAttachments } from '../src/main/attachments'
import { cancelAll, isRunning, startTask } from '../src/main/orchestration/pipeline'
import { canDeliverReview, NATIVE_REVIEW_VERIFIED } from '../src/main/orchestration/reviewContext'
import { quotaResetAt } from '../src/shared/fallback'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const result = (over: Partial<AgentResult> = {}): AgentResult => ({ exitCode: 0, sessionId: null, finalText: 'done', structured: null, isError: false, cancelled: false, ...over })
const limitErr = (msg: string) => result({ isError: true, exitCode: 1, errorMessage: msg })
const has = (opts: AgentRunOptions, prop: string) => prop in ((opts.jsonSchema as any)?.properties ?? {})

describe('canDeliverReview', () => {
  it('accepts inline reviews, enabled project tools or verified native access', () => {
    expect(canDeliverReview('cursor', { wantProjectTools: false, inlineFits: true })).toBe(true)
    expect(canDeliverReview('claude', { wantProjectTools: true, inlineFits: false })).toBe(true)
    expect(canDeliverReview('claude', { wantProjectTools: false, inlineFits: false })).toBe(false)
    expect(canDeliverReview('gemini', { wantProjectTools: false, inlineFits: false })).toBe(true)
    expect(canDeliverReview('cursor', { wantProjectTools: true, inlineFits: false })).toBe(false)
    expect(NATIVE_REVIEW_VERIFIED).toEqual({ claude: false, codex: false, gemini: true, cursor: false, openrouter: false })
  })
})

describe('quotaResetAt', () => {
  const usage = (fiveHour: number | null, weekly: number | null) => ({
    status: 'ok' as const,
    fiveHour: { usedPercent: 100, resetsAt: fiveHour },
    weekly: weekly === null ? null : { usedPercent: 100, resetsAt: weekly }
  })

  it('returns the earliest pool to recover, after all of its full windows reset', () => {
    expect(quotaResetAt({ claude: usage(10, 50), codex: usage(30, null) }, ['claude', 'codex'], 1)).toBe(30)
    expect(quotaResetAt({ claude: usage(10, 50) }, ['claude', 'cursor'], 1)).toBe(50)
    expect(quotaResetAt({ claude: usage(null, 50) }, ['claude'], 1)).toBeNull()
    expect(quotaResetAt(null, ['claude'], 1)).toBeNull()
  })
})

describe('reviewer delivery fallback', () => {
  let dir: string
  let project: Project
  let calls: Array<{ role: string; provider: Provider }>
  let review: (provider: Provider) => AgentResult
  let work: (provider: Provider) => AgentResult | null
  let large: boolean

  const agent = (provider: Provider, model: string): AgentConfig => ({ provider, model })
  const configure = (reviewer: AgentConfig, projectTools: boolean, worker = agent('gemini', 'gemini-4-neon-medium')) => {
    project = repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        projectTools,
        crossFamilyReview: false,
        agents: { ...project.settings.agents, orchestrator: worker, reviewer, workers: [{ ...worker, tier: 'standard' }] }
      }
    })
  }
  const run = async (): Promise<Task> => {
    const task = repo.createTask({ projectId: project.id, title: 'Review', description: 'Do work' })
    startTask(task.id, { workerIndex: 0 })
    for (let i = 0; i < 600 && isRunning(task.id); i++) await new Promise((r) => setTimeout(r, 15))
    expect(isRunning(task.id)).toBe(false)
    return repo.getTask(task.id)
  }
  const reviewers = () => calls.filter((c) => c.role === 'reviewer').map((c) => c.provider)
  const events = (taskId: string) => repo.listRuns(taskId).flatMap((r) => repo.listRunEvents(r.id)).map((e) => JSON.stringify(e)).join('\n')
  const approve = () => result({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aide-review-delivery-'))
    initDb(join(dir, 'db'))
    initAttachments(join(dir, 'att'))
    const repoDir = join(dir, 'repo')
    sh(dir, 'init', '-b', 'main', repoDir)
    sh(repoDir, 'config', 'user.email', 'test@example.com')
    sh(repoDir, 'config', 'user.name', 'Test')
    writeFileSync(join(repoDir, 'README.md'), 'hello\n')
    sh(repoDir, 'add', '.')
    sh(repoDir, 'commit', '-m', 'init')
    project = repo.createProject('Delivery', repoDir)
    calls = []
    large = true
    review = approve
    work = () => null
    vi.mocked(writeProjectToolsContext).mockReset()
    vi.mocked(cachedQuotaResetAt).mockClear().mockResolvedValue(null)
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run(opts) {
        const role = has(opts, 'verdict') ? 'reviewer' : 'worker'
        calls.push({ role, provider })
        let res: AgentResult
        if (role === 'reviewer') res = review(provider)
        else {
          const failed = work(provider)
          if (!failed) writeFileSync(join(opts.cwd, 'work.txt'), large ? 'filler line\n'.repeat(2000) : 'done\n')
          res = failed ?? result()
        }
        return { result: Promise.resolve(res), cancel: vi.fn() }
      }
    }))
  })

  afterEach(() => {
    cancelAll()
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('skips cursor and reports exhausted reviewers when every capable one is out of usage', async () => {
    configure(agent('claude', 'claude-opus-5-5'), true)
    review = (provider) => limitErr(provider === 'gemini' ? 'RESOURCE_EXHAUSTED: Quota exceeded (429)' : 'Usage limit reached')
    const resetsAt = Date.now() + 3_600_000
    vi.mocked(cachedQuotaResetAt).mockResolvedValue(resetsAt)

    const task = await run()
    expect(task.runState).toBe('failed')
    expect(reviewers()).toEqual(['claude', 'codex', 'gemini'])
    expect(task.statusText).toContain(`Reviewers are out of usage (resets ${new Date(resetsAt).toLocaleString()}); worker changes were kept.`)
    expect(task.statusText).not.toMatch(/cursor|composer|runtime-verified/i)
    expect(vi.mocked(cachedQuotaResetAt).mock.calls[0][0]).not.toContain('cursor')
  }, 15_000)

  it('omits the reset time when unknown, with Claude already exhausted by the worker', async () => {
    configure(agent('claude', 'claude-opus-5-5'), false, agent('claude', 'claude-sonnet-5-5'))
    work = (provider) => (provider === 'claude' || provider === 'codex' ? limitErr('Usage limit reached') : null)
    review = () => limitErr('RESOURCE_EXHAUSTED: Quota exceeded (429)')

    const task = await run()
    expect(task.runState).toBe('failed')
    expect(reviewers()).toEqual(['gemini'])
    expect(task.statusText).toContain('Reviewers are out of usage; worker changes were kept.')
    expect(task.statusText).not.toMatch(/cursor|runtime-verified/i)
  }, 15_000)

  it('skips cursor and continues to a reviewer with project tools', async () => {
    // Priority order gemini → cursor → claude comes from the configured same-tier workers.
    configure(agent('gemini', 'gemini-4-neon-high'), true)
    project = repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        agents: {
          ...project.settings.agents,
          workers: [
            { ...agent('gemini', 'gemini-4-neon-medium'), tier: 'standard' },
            { ...agent('cursor', 'composer-2.5'), tier: 'hard' },
            { ...agent('claude', 'claude-opus-5-5'), tier: 'hard' }
          ]
        }
      }
    })
    review = (provider) => (provider === 'gemini' ? limitErr('RESOURCE_EXHAUSTED: Quota exceeded (429)') : approve())

    const task = await run()
    expect(task.runState).toBe('waiting')
    expect(reviewers()).toEqual(['gemini', 'claude'])
  }, 15_000)

  it('notes why an incapable configured reviewer was replaced', async () => {
    configure(agent('cursor', 'composer-2.5'), true)
    const task = await run()
    expect(task.runState).toBe('waiting')
    expect(reviewers()).toEqual(['claude'])
    expect(events(task.id)).toContain("can't read the full review — using")
    expect(events(task.id)).not.toContain('is out of usage')
  }, 15_000)

  it('allows cursor to review an inline-sized change', async () => {
    large = false
    configure(agent('cursor', 'composer-2.5'), true)
    const task = await run()
    expect(task.runState).toBe('waiting')
    expect(reviewers()).toEqual(['cursor'])
  }, 15_000)

  it('skips candidates whose project tools fail at run time without marking them exhausted', async () => {
    configure(agent('claude', 'claude-opus-5-5'), true, agent('claude', 'claude-sonnet-5-5'))
    const real = await vi.importActual<typeof import('../src/main/projectTools/snapshot')>('../src/main/projectTools/snapshot')
    vi.mocked(writeProjectToolsContext).mockImplementation((snapshot) => {
      if (snapshot.role === 'reviewer') throw new Error('disk full')
      return real.writeProjectToolsContext(snapshot)
    })
    let reviews = 0
    review = () => (++reviews === 1 ? result({ structured: { verdict: 'changes', summary: 'fix', comments: ['detail'] } }) : approve())

    const task = await run()
    expect(task.runState).toBe('waiting')
    // claude and codex are rejected before launch and verified gemini reviews; the fix round still runs on claude.
    expect(calls.map((c) => `${c.role}:${c.provider}`)).toEqual(['worker:claude', 'reviewer:gemini', 'worker:claude', 'reviewer:gemini'])
    expect(events(task.id)).toContain("can't read the full review — skipping to")
    expect(repo.listRuns(task.id).filter((r) => r.status === 'running')).toEqual([])
  }, 15_000)

  it('does not filter cursor out of worker fallback', async () => {
    large = false
    configure(agent('gemini', 'gemini-4-neon-high'), false, agent('claude', 'claude-sonnet-5-5'))
    work = (provider) => (provider === 'cursor' ? null : limitErr('Usage limit reached'))

    const task = await run()
    expect(task.runState).toBe('waiting')
    expect(calls.filter((c) => c.role === 'worker').map((c) => c.provider)).toEqual(['claude', 'codex', 'gemini', 'cursor'])
  }, 15_000)
})
