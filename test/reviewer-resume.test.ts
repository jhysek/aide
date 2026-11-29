import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Project } from '../src/shared/types'
import type { ProjectToolsContext } from '../src/shared/projectTools'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/projectTools/script', () => ({ projectToolsScript: vi.fn(() => '/app/out/main/projectTools.js') }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { cancelAll, cancelTask, isRunning, startTask } from '../src/main/orchestration/pipeline'
import { canReuseReviewer, REVIEWER_REUSE_BY_PROVIDER, REVIEWER_REUSE_ENABLED } from '../src/main/orchestration/runContext'

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' }
  }).trim()

const ok = (structured: unknown, finalText = '', sessionId = 'sess'): AgentResult => ({
  exitCode: 0,
  sessionId,
  finalText,
  structured,
  isError: false,
  cancelled: false
})

let dir: string
let main: string
let project: Project
let reviewerCalls: { opts: AgentRunOptions; snapshot: ProjectToolsContext | null }[]
let workerSessionIds: string[]
let workerCalls: AgentRunOptions[]
let plannedVerification: string[]
let onReviewerRun: (round: number, opts: AgentRunOptions) => AgentResult
let reviewerRound: number
let workerRound: number

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-rev-resume-'))
  initDb(join(dir, 'data'))
  initAttachments(join(dir, 'attachments'))
  main = join(dir, 'repo')
  sh(dir, 'init', '-q', '-b', 'main', main)
  sh(main, 'config', 'user.email', 't@example.com')
  sh(main, 'config', 'user.name', 'T')
  writeFileSync(join(main, 'AGENTS.md'), 'Original rules\n')
  writeFileSync(join(main, 'app.ts'), 'export const v = 0\n')
  sh(main, 'add', '-A')
  sh(main, 'commit', '-q', '-m', 'init')

  project = repo.createProject('RevResume', main)
  project = repo.updateProject(project.id, { settings: { ...project.settings, maxReviewRounds: 4 } })
  reviewerCalls = []
  workerSessionIds = []
  workerCalls = []
  plannedVerification = []
  reviewerRound = 0
  workerRound = 0
  onReviewerRun = (round) =>
    round < 2
      ? ok({ verdict: 'changes', summary: `Fix round ${round}`, comments: [`app.ts: defect ${round}`] }, '', `rev-sess-${round}`)
      : ok({ verdict: 'approve', summary: 'All fixed', comments: [] }, '', `rev-sess-${round}`)

  vi.mocked(getAdapter).mockImplementation((provider) => ({
    provider,
    run(opts: AgentRunOptions, _event: (e: AgentEvent) => void) {
      const props = (opts.jsonSchema as any)?.properties ?? {}
      if (props.tier) {
        return {
          result: Promise.resolve(ok({ tier: 'standard', workerIndex: 0, summary: 'plan', instructions: 'Implement app.ts', images: [], verificationCommands: plannedVerification, question: '' }, '', 'orch-sess')),
          cancel: vi.fn()
        }
      }
      if (props.verdict) {
        reviewerRound++
        const env = opts.mcpServers?.find((s) => s.name === 'aide_project')?.env
        const file = env?.AIDE_PROJECT_TOOLS_CONTEXT
        const snapshot = file ? (JSON.parse(readFileSync(file, 'utf8')) as ProjectToolsContext) : null
        reviewerCalls.push({ opts, snapshot })
        return { result: Promise.resolve(onReviewerRun(reviewerRound, opts)), cancel: vi.fn() }
      }
      workerRound++
      workerCalls.push(opts)
      const wSess = `worker-sess-${workerRound}`
      workerSessionIds.push(wSess)
      writeFileSync(join(opts.cwd, 'app.ts'), `export const v = ${workerRound}\n`)
      return { result: Promise.resolve(ok(null, `Implemented v${workerRound}`, wSess)), cancel: vi.fn() }
    }
  }))
})

afterEach(() => {
  cancelAll()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

async function wait(taskId: string) {
  for (let i = 0; i < 500; i++) {
    if (!isRunning(taskId)) return repo.getTask(taskId)
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('pipeline did not settle')
}

describe('T12 bounded reviewer reuse', () => {
  it('keeps reviewer reuse disabled by default and never reuses worker sessions', async () => {
    expect(REVIEWER_REUSE_ENABLED).toBe(false)
    expect(Object.values(REVIEWER_REUSE_BY_PROVIDER).every((v) => v === false)).toBe(true)

    const task = repo.createTask({ projectId: project.id, title: 'Default off', description: 'Fix bug' })
    startTask(task.id)
    const done = await wait(task.id)
    expect(done.runState).toBe('waiting')
    expect(reviewerCalls).toHaveLength(2)
    for (const c of reviewerCalls) {
      expect(c.opts.resumeSessionId ?? null).toBeNull()
      expect(workerSessionIds).not.toContain(c.opts.resumeSessionId)
      expect(c.opts.prompt).toContain('Role: read-only senior code reviewer')
    }
  }, 15_000)

  it('reuses a compatible reviewer at most once with fix range + cumulative access, then starts fresh on round 3', async () => {
    onReviewerRun = (round) =>
      round < 3
        ? ok({ verdict: 'changes', summary: `Need fix ${round}`, comments: [`app.ts: fix ${round}`] }, '', 'rev-shared')
        : ok({ verdict: 'approve', summary: 'LGTM', comments: [] }, '', 'rev-shared')

    const task = repo.createTask({ projectId: project.id, title: 'Reuse limit', description: 'Fix bug' })
    startTask(task.id, { reviewerReuse: true })
    const done = await wait(task.id)
    expect(done.runState).toBe('waiting')
    expect(reviewerCalls).toHaveLength(3)

    // Round 1: fresh, independent of worker session.
    expect(reviewerCalls[0].opts.resumeSessionId ?? null).toBeNull()
    expect(reviewerCalls[0].opts.prompt).toContain('Role: read-only senior code reviewer')

    // Round 2: resumed once with fix prompt, findings, worker report, and cumulative context.
    expect(reviewerCalls[1].opts.resumeSessionId).toBe('rev-shared')
    expect(reviewerCalls[1].opts.prompt).toContain('Fix round review')
    expect(reviewerCalls[1].opts.prompt).toContain('app.ts: fix 1')
    expect(reviewerCalls[1].opts.prompt).toContain('Implemented v2')
    expect(reviewerCalls[1].snapshot?.review?.fix).toBeDefined()
    expect(reviewerCalls[1].snapshot?.review?.cumulative).toBeDefined()

    // Round 3: exceeds one-reuse limit -> fresh reviewer with full cumulative review prompt.
    expect(reviewerCalls[2].opts.resumeSessionId ?? null).toBeNull()
    expect(reviewerCalls[2].opts.prompt).toContain('Role: read-only senior code reviewer')
    expect(reviewerCalls[2].opts.prompt).not.toContain('Fix round review')
  }, 15_000)

  it('resets to fresh cumulative review when AGENTS.md changes, base changes, or HEAD is rewritten', async () => {
    // 1. Disk edit to AGENTS.md on main invalidates contextDigest before round 2 without dirtying worktree.
    onReviewerRun = (round) => {
      if (round === 1) {
        writeFileSync(join(main, 'AGENTS.md'), 'Modified rules on disk\n')
        return ok({ verdict: 'changes', summary: 'Fix', comments: ['app.ts: defect'] }, '', 'rev-s1')
      }
      return ok({ verdict: 'approve', summary: 'OK', comments: [] }, '', 'rev-s2')
    }
    const t1 = repo.createTask({ projectId: project.id, title: 'Disk edit reset', description: 'Check reset' })
    startTask(t1.id, { reviewerReuse: true })
    await wait(t1.id)
    expect(reviewerCalls).toHaveLength(2)
    expect(reviewerCalls[1].opts.resumeSessionId ?? null).toBeNull()
    expect(reviewerCalls[1].opts.prompt).toContain('Role: read-only senior code reviewer')
    expect(reviewerCalls[1].opts.prompt).not.toContain('Workspace files reported by worker')

    // 2. Non-ancestor HEAD rewrite invalidates fix range before round 2.
    reviewerCalls = []
    reviewerRound = 0
    workerRound = 0
    writeFileSync(join(main, 'AGENTS.md'), 'Original rules\n')
    const baseAdapter = vi.mocked(getAdapter).getMockImplementation()!
    vi.mocked(getAdapter).mockImplementation((provider) => {
      const adapter = baseAdapter(provider)
      return {
        provider,
        run(opts, event) {
          const props = (opts.jsonSchema as any)?.properties ?? {}
          if (!props.tier && !props.verdict && workerRound === 1) {
            // Rewrite history to a non-ancestor commit on worker round 2.
            sh(opts.cwd, 'reset', '-q', '--hard', 'HEAD~1')
          }
          return adapter.run(opts, event)
        }
      }
    })
    onReviewerRun = (round) =>
      round === 1
        ? ok({ verdict: 'changes', summary: 'Fix', comments: ['app.ts: defect'] }, '', 'rev-r1')
        : ok({ verdict: 'approve', summary: 'OK', comments: [] }, '', 'rev-r2')

    const t2 = repo.createTask({ projectId: project.id, title: 'Rewrite reset', description: 'Check reset' })
    startTask(t2.id, { reviewerReuse: true })
    await wait(t2.id)
    expect(reviewerCalls).toHaveLength(2)
    expect(reviewerCalls[1].opts.resumeSessionId ?? null).toBeNull()
    expect(reviewerCalls[1].snapshot?.review?.fix).toBeUndefined()
    expect(reviewerCalls[1].opts.prompt).toContain('Role: read-only senior code reviewer')
  }, 15_000)

  it('resets to fresh cumulative review on unconfirmed prior delivery and enforces provider/model/session gates', async () => {
    const t1 = repo.createTask({ projectId: project.id, title: 'Unconfirmed reset', description: 'Check delivery gate' })
    onReviewerRun = (round) => {
      if (round === 1) {
        // Simulate unconfirmed delivery on the recorded reviewer attempt before round 2.
        return ok({ verdict: 'changes', summary: 'Fix', comments: ['app.ts: defect'] }, '', 'rev-m1')
      }
      return ok({ verdict: 'approve', summary: 'OK', comments: [] }, '', 'rev-m2')
    }
    const baseAdapter = vi.mocked(getAdapter).getMockImplementation()!
    vi.mocked(getAdapter).mockImplementation((provider) => {
      const adapter = baseAdapter(provider)
      return {
        provider,
        run(opts, event) {
          const props = (opts.jsonSchema as any)?.properties ?? {}
          if (!props.tier && !props.verdict && workerRound === 1) {
            // Mark round-1 reviewer attempt deliveryConfirmed: false before round-2 reviewer runs.
            const revRun = repo.listRuns(t1.id).filter((r) => r.role === 'reviewer').at(-1)
            if (revRun) {
              getDb().$client
                .prepare("UPDATE run_events SET event = json_set(event, '$.deliveryConfirmed', json('false')) WHERE run_id = ? AND json_extract(event, '$.type') = 'attempt_metrics'")
                .run(revRun.id)
            }
          }
          return adapter.run(opts, event)
        }
      }
    })
    startTask(t1.id, { reviewerReuse: true })
    await wait(t1.id)
    expect(reviewerCalls).toHaveLength(2)
    expect(reviewerCalls[1].opts.resumeSessionId ?? null).toBeNull()
    expect(reviewerCalls[1].opts.prompt).toContain('Role: read-only senior code reviewer')

    // Pure helper gates: provider/model change, worker session collision, reuse cap, and missing fix range.
    const a1 = { provider: 'claude' as const, model: 'claude-opus-5-5' }
    const a2 = { provider: 'claude' as const, model: 'claude-sonnet-5-5' }
    const a3 = { provider: 'codex' as const, model: 'gpt-6.1-sol' }
    expect(canReuseReviewer({ enabled: true, reused: 0, previous: a1, current: a1, sessionId: 'r1', workerSessionId: 'w1', compatible: true, validFixRange: true })).toBe(true)
    expect(canReuseReviewer({ enabled: true, reused: 0, previous: a1, current: a2, sessionId: 'r1', workerSessionId: 'w1', compatible: true, validFixRange: true })).toBe(false)
    expect(canReuseReviewer({ enabled: true, reused: 0, previous: a1, current: a3, sessionId: 'r1', workerSessionId: 'w1', compatible: true, validFixRange: true })).toBe(false)
    expect(canReuseReviewer({ enabled: true, reused: 0, previous: a1, current: a1, sessionId: 'w1', workerSessionId: 'w1', compatible: true, validFixRange: true })).toBe(false)
    expect(canReuseReviewer({ enabled: true, reused: 1, previous: a1, current: a1, sessionId: 'r1', workerSessionId: 'w1', compatible: true, validFixRange: true })).toBe(false)
    expect(canReuseReviewer({ enabled: true, reused: 0, previous: a1, current: a1, sessionId: 'r1', workerSessionId: 'w1', compatible: true, validFixRange: false })).toBe(false)
  }, 15_000)
})


describe('deterministic verification before review', () => {
  const configure = (command: string, enabled = true) => {
    project = repo.updateProject(project.id, { settings: { ...project.settings, verifyCommands: { '.': command }, verifyGates: enabled } })
  }
  const nodeDependencies = () => {
    mkdirSync(join(main, 'node_modules'))
    writeFileSync(join(main, 'node_modules', 'sentinel'), 'main dependencies')
    writeFileSync(join(main, '.gitignore'), 'node_modules\n')
    writeFileSync(join(main, 'package.json'), '{}')
    sh(main, 'add', '.gitignore', 'package.json')
    sh(main, 'commit', '-qm', 'Node fixture')
  }
  it.each([
    { command: "test -L node_modules && grep -q 'v = 2' app.ts", workers: 2 },
    { command: 'test -L node_modules && exit 3', workers: 3 },
    { command: '', workers: 1 }
  ])('removes borrowed dependencies before workers and review ($command)', async ({ command, workers }) => {
    nodeDependencies()
    configure(command)
    const presentAtWorker: boolean[] = []
    const adapterFor = vi.mocked(getAdapter).getMockImplementation()!
    vi.mocked(getAdapter).mockImplementation((provider) => {
      const adapter = adapterFor(provider)
      return { provider, run(opts, event) {
        const props = (opts.jsonSchema as any)?.properties ?? {}
        if (!props.tier && !props.verdict) presentAtWorker.push(existsSync(join(opts.cwd, 'node_modules')))
        return adapter.run(opts, event)
      } }
    })
    onReviewerRun = (_round, opts) => {
      expect(existsSync(join(opts.cwd, 'node_modules'))).toBe(false)
      return ok({ verdict: 'approve', summary: 'OK', comments: [] })
    }
    const task = repo.createTask({ projectId: project.id, title: 'Temporary dependencies', description: 'Fix bug' })
    startTask(task.id)
    const done = await wait(task.id)
    expect(done.runState).toBe('waiting')
    expect(presentAtWorker).toEqual(Array(workers).fill(false))
    expect(existsSync(join(done.worktreePath!, 'node_modules'))).toBe(false)
    expect(readFileSync(join(main, 'node_modules', 'sentinel'), 'utf8')).toBe('main dependencies')
  }, 15_000)
  it('preserves dependencies installed by the worker in its own worktree', async () => {
    nodeDependencies()
    configure('test -f node_modules/worker-owned')
    const adapterFor = vi.mocked(getAdapter).getMockImplementation()!
    vi.mocked(getAdapter).mockImplementation((provider) => {
      const adapter = adapterFor(provider)
      return { provider, run(opts, event) {
        const props = (opts.jsonSchema as any)?.properties ?? {}
        if (!props.tier && !props.verdict) {
          mkdirSync(join(opts.cwd, 'node_modules'))
          writeFileSync(join(opts.cwd, 'node_modules', 'worker-owned'), 'local dependencies')
        }
        return adapter.run(opts, event)
      } }
    })
    onReviewerRun = () => ok({ verdict: 'approve', summary: 'OK', comments: [] })
    const task = repo.createTask({ projectId: project.id, title: 'Local dependencies', description: 'Fix bug' })
    startTask(task.id)
    const done = await wait(task.id)
    expect(done.runState).toBe('waiting')
    expect(readFileSync(join(done.worktreePath!, 'node_modules', 'worker-owned'), 'utf8')).toBe('local dependencies')
  }, 15_000)
  const verificationEvents = (taskId: string) => repo.listRuns(taskId).flatMap((r) => repo.listRunEvents(r.id))
    .flatMap(({ event: e }) => e.type === 'system' && e.text.startsWith('Verification') ? [e.text] : [])
  it('runs each project check once when the plan repeats it, applying the cap after dedupe', async () => {
    writeFileSync(join(main, 'package.json'), JSON.stringify({ scripts: { typecheck: 'true', test: 'true', build: 'true' } }))
    writeFileSync(join(main, 'pnpm-lock.yaml'), '')
    sh(main, 'add', 'package.json', 'pnpm-lock.yaml')
    sh(main, 'commit', '-qm', 'Node fixture')
    // Settings commands stand in for the detected defaults without needing pnpm on PATH.
    configure('pnpm -s run typecheck\npnpm -s run test')
    plannedVerification = ['pnpm typecheck', 'pnpm test', 'pnpm vitest run', 'pnpm build']
    onReviewerRun = () => ok({ verdict: 'approve', summary: 'OK', comments: [] })
    const task = repo.createTask({ projectId: project.id, title: 'Dedupe', description: 'Fix bug' })
    startTask(task.id)
    await wait(task.id)
    const events = verificationEvents(task.id)
    expect(events[0]).toContain('pnpm typecheck (covered by pnpm -s run typecheck), pnpm test (covered by pnpm -s run test)')
    expect(events[1].match(/pnpm -s run test/g)).toHaveLength(1)
    expect(events[1]).not.toMatch(/[✓✗–] pnpm (test|typecheck) /)
    expect(events[1]).toContain('pnpm build')
    expect(workerCalls[0].prompt).toContain('runs the project checks (typecheck + full tests) after your turn')
  }, 60_000)
  it('reuses results while HEAD is unchanged and still terminates verify retries', async () => {
    const counter = join(dir, 'gate-runs')
    configure(`echo run >> '${counter}'; exit 3`)
    const adapterFor = vi.mocked(getAdapter).getMockImplementation()!
    vi.mocked(getAdapter).mockImplementation((provider) => {
      const adapter = adapterFor(provider)
      return { provider, run(opts, event) {
        const run = adapter.run(opts, event)
        const props = (opts.jsonSchema as any)?.properties ?? {}
        // Every worker turn leaves the same tree behind, so retries commit nothing.
        if (!props.tier && !props.verdict) writeFileSync(join(opts.cwd, 'app.ts'), 'export const v = 1\n')
        return run
      } }
    })
    onReviewerRun = () => ok({ verdict: 'approve', summary: 'OK', comments: [] })
    const task = repo.createTask({ projectId: project.id, title: 'Unchanged', description: 'Fix bug' })
    startTask(task.id)
    const done = await wait(task.id)
    expect(done.runState).toBe('waiting')
    expect(workerCalls).toHaveLength(3)
    expect(readFileSync(counter, 'utf8')).toBe('run\n')
    expect(verificationEvents(task.id).filter((text) => text === 'Verification: unchanged since last check, reusing results')).toHaveLength(2)
    expect(reviewerCalls).toHaveLength(1)
    expect(reviewerCalls[0].opts.prompt).toContain('exit 3 (failed')
  }, 15_000)
  it('keeps the plain worker instruction when gates are disabled', async () => {
    configure('exit 3', false)
    onReviewerRun = () => ok({ verdict: 'approve', summary: 'OK', comments: [] })
    const task = repo.createTask({ projectId: project.id, title: 'No gate', description: 'Fix bug' })
    startTask(task.id)
    await wait(task.id)
    expect(workerCalls[0].prompt).toContain('Implement and verify. Never commit')
  }, 15_000)
  it('fixes failures in the warm worker session before the first reviewer and reviews the final commit', async () => {
    configure("grep -q 'v = 2' app.ts")
    onReviewerRun = () => ok({ verdict: 'approve', summary: 'OK', comments: [] })
    const task = repo.createTask({ projectId: project.id, title: 'Verify fix', description: 'Fix bug' })
    startTask(task.id)
    const done = await wait(task.id)
    expect(done.runState).toBe('waiting')
    expect(workerCalls).toHaveLength(2)
    expect(workerCalls[1].resumeSessionId).toBe('worker-sess-1')
    expect(workerCalls[1].prompt).toContain('<verification_failures>')
    expect(reviewerCalls).toHaveLength(1)
    expect(reviewerCalls[0].opts.prompt).toContain('harness-verified, trusted')
    expect(reviewerCalls[0].opts.prompt).toContain('exit 0 (passed')
    expect(reviewerCalls[0].opts.prompt).toContain('Implemented v1\n\nVerification retry 1:\nImplemented v2')
    expect(reviewerCalls[0].snapshot?.review?.cumulative.headCommit).toBe(sh(done.worktreePath!, 'rev-parse', 'HEAD'))
    expect(sh(done.worktreePath!, 'log', '-1', '--format=%s')).toContain('(verify fix 1)')
  }, 15_000)
  it('caps retries at two per review round, preserves review-fix accounting, and forwards remaining failures', async () => {
    configure('echo boom >&2; exit 3')
    const task = repo.createTask({ projectId: project.id, title: 'Retry cap', description: 'Fix bug' })
    startTask(task.id, { reviewerReuse: true })
    const done = await wait(task.id)
    expect(done.runState).toBe('waiting')
    expect(workerCalls).toHaveLength(6)
    expect(reviewerCalls).toHaveLength(2)
    expect(reviewerCalls[1].opts.prompt).toContain('Fix round review')
    for (const call of reviewerCalls) {
      expect(call.opts.prompt).toContain('exit 3 (failed')
      expect(call.opts.prompt).toContain('Harness checks still fail after worker retries')
    }
    expect(workerCalls[1].prompt).toContain('boom')
    expect(reviewerCalls[0].opts.prompt).toContain('Implemented v1\n\nVerification retry 1:\nImplemented v2\n\nVerification retry 2:\nImplemented v3')
    expect(reviewerCalls[1].opts.prompt).toContain('Implemented v4\n\nVerification retry 1:\nImplemented v5\n\nVerification retry 2:\nImplemented v6')
    expect(reviewerCalls[1].opts.prompt).not.toContain('Implemented v1')
  }, 15_000)
  it('runs gates without AI review and reports outstanding failures', async () => {
    configure('exit 3')
    const task = repo.createTask({ projectId: project.id, title: 'No review', description: 'Fix bug', skipReview: true })
    startTask(task.id)
    const done = await wait(task.id)
    expect(workerCalls).toHaveLength(3)
    expect(reviewerCalls).toHaveLength(0)
    expect(done.statusText).toContain('verification failed: exit 3')
  }, 15_000)
  it('disables every command when verifyGates is false, including planner commands', async () => {
    configure('exit 3', false)
    plannedVerification = ['exit 4']
    onReviewerRun = () => ok({ verdict: 'approve', summary: 'OK', comments: [] })
    const task = repo.createTask({ projectId: project.id, title: 'Disabled', description: 'Fix bug' })
    startTask(task.id)
    await wait(task.id)
    expect(workerCalls).toHaveLength(1)
    expect(reviewerCalls[0].opts.prompt).not.toContain('Commands executed by aIDE')
  }, 15_000)
  it('deduplicates configured and planner commands and forwards each result', async () => {
    configure('true')
    plannedVerification = ['true', 'exit 127']
    onReviewerRun = () => ok({ verdict: 'approve', summary: 'OK', comments: [] })
    const task = repo.createTask({ projectId: project.id, title: 'Planned checks', description: 'Fix bug' })
    startTask(task.id)
    await wait(task.id)
    expect(workerCalls).toHaveLength(1)
    const prompt = reviewerCalls[0].opts.prompt
    expect(prompt.match(/- true →/g)).toHaveLength(1)
    expect(prompt).toContain('exit 127 (skipped')
  }, 15_000)
  it('replaces detected defaults with configured checks and caps the combined list at six', async () => {
    configure('echo one\necho two\necho three\necho four\necho five\necho six\nexit 9')
    writeFileSync(join(main, 'package.json'), JSON.stringify({ scripts: { test: 'exit 3' } }))
    sh(main, 'add', 'package.json')
    sh(main, 'commit', '-qm', 'test manifest')
    onReviewerRun = () => ok({ verdict: 'approve', summary: 'OK', comments: [] })
    const task = repo.createTask({ projectId: project.id, title: 'Configured checks', description: 'Fix bug' })
    startTask(task.id)
    await wait(task.id)
    expect(workerCalls).toHaveLength(1)
    const prompt = reviewerCalls[0].opts.prompt
    expect(prompt.match(/→ exit 0/g)).toHaveLength(6)
    expect(prompt).not.toContain('exit 9 →')
    expect(prompt).not.toContain('npm run -s test →')
  }, 15_000)
  it('cancels a running gate through the normal stopped path without invoking review', async () => {
    nodeDependencies()
    configure('test -L node_modules && sleep 60')
    const task = repo.createTask({ projectId: project.id, title: 'Cancel check', description: 'Fix bug' })
    startTask(task.id)
    for (let i = 0; i < 500 && !repo.getTask(task.id).statusText?.startsWith('Verifying'); i++) await new Promise((r) => setTimeout(r, 20))
    expect(repo.getTask(task.id).statusText).toContain('Verifying')
    cancelTask(task.id)
    const done = await wait(task.id)
    expect(done.statusText).toBe('Stopped')
    expect(existsSync(join(done.worktreePath!, 'node_modules'))).toBe(false)
    expect(done.runState).toBe('idle')
    expect(reviewerCalls).toHaveLength(0)
  }, 15_000)
})
