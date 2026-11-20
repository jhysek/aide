import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Project, Tier } from '../src/shared/types'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { isRunning, parsePlan, startTask } from '../src/main/orchestration/pipeline'
import { dispatchSchema, ORCHESTRATOR_SCHEMA, orchestratorPrompt } from '../src/main/orchestration/prompts'
import { pickWorker } from '../src/main/orchestration/routing'
import { resolveWorkers } from '../src/main/agents/workers'
import { followUpRoute } from '../src/main/orchestration/triage'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const ok = (structured: unknown, finalText = ''): AgentResult => ({ exitCode: 0, sessionId: 's', finalText, structured, isError: false, cancelled: false })

let dir: string
let project: Project
let calls: { role: string; prompt: string; resume: string | null | undefined }[]
let plan: Record<string, unknown>
let n: number
let workerText = 'done'
let workerOptions: AgentRunOptions[]

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-fu-'))
  initDb(join(dir, 'data'))
  initAttachments(join(dir, 'attachments'))
  const root = join(dir, 'repo')
  mkdirSync(root)
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.email', 't@example.com')
  sh(root, 'config', 'user.name', 'T')
  writeFileSync(join(root, 'README.md'), '# r\n')
  sh(root, 'add', '-A')
  sh(root, 'commit', '-q', '-m', 'init')
  project = repo.createProject('p', root)
  calls = []
  workerOptions = []
  n = 0
  workerText = 'done'
  plan = { tier: 'light', workerIndex: 0, summary: 'plan', instructions: 'do it', question: '' }
  vi.mocked(getAdapter).mockImplementation(() => ({
    provider: 'claude',
    run(opts: AgentRunOptions, _event: (e: AgentEvent) => void) {
      const props = (opts.jsonSchema as any)?.properties ?? {}
      let result: AgentResult
      if (props.verdict) {
        calls.push({ role: 'reviewer', prompt: opts.prompt, resume: opts.resumeSessionId })
        result = ok({ verdict: 'approve', summary: 'fine', comments: [] })
      } else if (props.assignments) {
        calls.push({ role: 'orchestrator', prompt: opts.prompt, resume: opts.resumeSessionId })
        result = ok({ summary: 'Revised plan', question: '', assignments: [{ ...plan, repo: '.', title: 't' }] })
      } else if (props.tier) {
        calls.push({ role: 'orchestrator', prompt: opts.prompt, resume: opts.resumeSessionId })
        result = ok(plan)
      } else if (opts.prompt.includes('You are the image generator agent')) {
        calls.push({ role: 'imageGenerator', prompt: opts.prompt, resume: opts.resumeSessionId })
        result = ok(null, 'saved')
      } else {
        workerOptions.push(opts)
        calls.push({ role: 'worker', prompt: opts.prompt, resume: opts.resumeSessionId })
        writeFileSync(join(opts.cwd, `change${n}.txt`), 'x\n')
        result = { ...ok(null, workerText), sessionId: `sess-${++n}` }
      }
      return { result: Promise.resolve(result), cancel: vi.fn() }
    }
  }))
})
afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

async function wait(id: string) {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 25))
    if (!isRunning(id)) break
  }
  return repo.getTask(id)
}

async function finishedTask() {
  const task = repo.createTask({ projectId: project.id, title: 't', description: 'd', column: 'in_progress' })
  startTask(task.id)
  await wait(task.id)
  calls.length = 0
  return task
}

const roles = () => calls.map((c) => c.role)
const workerCall = () => calls.find((c) => c.role === 'worker')!
const preplannedTask = (tier: Tier = 'light') => repo.createTask({
  projectId: project.id, title: 'Preplanned edit', description: 'Edit README.md and verify the copy.',
  dispatchPlan: { summary: 'Edit', question: '', assignments: [{ repo: '.', newRepo: false, title: 'Edit', tier, workerIndex: -1, review: false, executor: 'worker', summary: 'Edit', instructions: '', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [] }] }
})

describe('orchestrator bypass', () => {
  it.each<Tier>(['trivial', 'light', 'standard', 'hard'])('starts preplanned %s tasks directly on the chosen worker', async (tier) => {
    const task = preplannedTask(tier)
    startTask(task.id)
    expect(await wait(task.id)).toMatchObject({ repo: '.', dispatchPlan: null, column: 'review', runState: 'waiting', skipReview: false })
    expect(roles()).toEqual(['worker'])
    expect(repo.listRuns(task.id).map((r) => r.role)).toEqual(['worker'])
    expect(workerOptions[0].model).toBe(pickWorker(resolveWorkers(project.settings.agents.workers), tier, -1).worker.model)
    expect(workerCall().prompt).toContain(task.description)
  })

  it('clears a preplanned assignment and replans when started with feedback', async () => {
    const task = preplannedTask()
    startTask(task.id, { feedback: 'Use a different approach' })
    expect(await wait(task.id)).toMatchObject({ repo: '.', dispatchPlan: null, runState: 'waiting' })
    expect(roles()).toEqual(['orchestrator', 'worker', 'reviewer'])
    expect(calls[0].prompt).toContain('Use a different approach')
    expect(workerCall().prompt).toContain('do it')
  })

  it('replans a retry after the preplanned worker failed', async () => {
    const task = preplannedTask()
    vi.mocked(getAdapter).mockImplementationOnce(() => ({ provider: 'claude', run: () => ({ result: Promise.resolve({ ...ok(null), isError: true, errorMessage: 'Invalid edit', exitCode: 1 }), cancel: vi.fn() }) }))
    startTask(task.id)
    expect(await wait(task.id)).toMatchObject({ dispatchPlan: null, runState: 'failed' })
    startTask(task.id)
    expect((await wait(task.id)).runState).toBe('waiting')
    expect(repo.listRuns(task.id).map((r) => r.role)).toEqual(['worker', 'orchestrator', 'worker', 'reviewer'])
  })

  it('runs direct tasks on a light-tier worker with review enabled', async () => {
    const task = repo.createTask({ projectId: project.id, title: 'Direct edit', description: 'Fix README copy', direct: true })
    startTask(task.id)
    expect(await wait(task.id)).toMatchObject({ direct: true, column: 'review', runState: 'waiting' })
    expect(roles()).toEqual(['worker', 'reviewer'])
    expect(workerOptions[0].model).toBe(pickWorker(resolveWorkers(project.settings.agents.workers), 'light').worker.model)
    const events = repo.listRuns(task.id).flatMap((r) => repo.listRunEvents(r.id))
    expect(events.some((e) => e.event.type === 'system' && e.event.text.includes('Direct: orchestrator skipped · light'))).toBe(true)
    calls.length = 0
    startTask(task.id, { feedback: 'Redesign the settings UI' })
    await wait(task.id)
    expect(roles()).toEqual(['orchestrator', 'worker', 'reviewer'])
  })

  it('persists direct choices and migrates existing tasks to false', () => {
    const task = repo.createTask({ projectId: project.id, title: 'Direct', description: '', direct: true })
    expect(repo.getTask(task.id).direct).toBe(true)
    getDb().$client.close()
    initDb(join(dir, 'data'))
    expect(repo.getTask(task.id).direct).toBe(true)
    getDb().$client.exec('ALTER TABLE tasks DROP COLUMN direct')
    getDb().$client.close()
    initDb(join(dir, 'data'))
    expect(repo.getTask(task.id).direct).toBe(false)
  })
})

describe('execution plan contract', () => {
  it.each([
    { structured: { instructions: 'Edit copy' }, finalText: '' },
    { structured: { question: 'Which file?', review: false, executor: 'orchestrator' }, finalText: '' },
    { structured: null, finalText: 'Unstructured plan' },
    { structured: { instructions: 'Edit copy', review: 0, executor: 'invalid' }, finalText: '' }
  ])('defaults old, question and fallback plans to reviewed workers: %j', (res) => {
    expect(parsePlan(res)).toMatchObject({ review: true, executor: 'worker' })
  })

  it('parses explicit choices from structured output and JSON text', () => {
    const data = { instructions: 'Edit copy', tier: 'trivial', review: false, executor: 'orchestrator' }
    for (const res of [{ structured: data, finalText: '' }, { structured: null, finalText: JSON.stringify(data) }]) {
      expect(parsePlan(res)).toMatchObject(data)
    }
  })

  it('requires all properties in strict orchestrator and dispatch schemas', () => {
    for (const schema of [ORCHESTRATOR_SCHEMA, dispatchSchema().properties.assignments.items]) {
      expect(schema.required.slice().sort()).toEqual(Object.keys(schema.properties).sort())
      expect(schema.additionalProperties).toBe(false)
      expect(schema.properties.review).toEqual({ type: 'boolean' })
      expect(schema.properties.executor.enum).toEqual(['worker', 'orchestrator'])
    }
  })
})

describe('task review choices', () => {
  it('persists false by default and opt-outs through bulk creation and database reopen', () => {
    const tasks = repo.createTasks([
      { projectId: project.id, title: 'Reviewed', description: '' },
      { projectId: project.id, title: 'Simple', description: '', skipReview: true }
    ])
    expect(tasks.map((t) => t.skipReview)).toEqual([false, true])
    getDb().$client.close()
    initDb(join(dir, 'data'))
    expect(tasks.map((t) => repo.getTask(t.id).skipReview)).toEqual([false, true])
  })

  it('migrates older rows with review enabled', () => {
    const task = repo.createTask({ projectId: project.id, title: 'Existing', description: '' })
    getDb().$client.exec('ALTER TABLE tasks DROP COLUMN skip_review')
    getDb().$client.close()
    initDb(join(dir, 'data'))
    expect(repo.getTask(task.id).skipReview).toBe(false)
  })

  it.each([undefined, 0])('skips review when requested, including direct worker starts (%s)', async (workerIndex) => {
    const task = repo.createTask({ projectId: project.id, title: 'Simple', description: '', skipReview: true })
    startTask(task.id, { workerIndex })
    const saved = await wait(task.id)
    expect(saved).toMatchObject({ column: 'review', runState: 'waiting', skipReview: true, statusText: 'Finished without AI review: done' })
    expect(roles()).toEqual(workerIndex === undefined ? ['orchestrator', 'worker'] : ['worker'])
    if (workerIndex === undefined) expect(calls[0].prompt).toContain('AI review is disabled by the user')
    calls.length = 0
    startTask(task.id, { feedback: 'One more simple edit' })
    expect(await wait(task.id)).toMatchObject({ column: 'review', runState: 'waiting' })
    expect(roles()).toEqual(['worker'])
  })

  it('skips review when the orchestrator judges it unnecessary', async () => {
    plan = { ...plan, review: false }
    const task = repo.createTask({ projectId: project.id, title: 'Copy edit', description: '' })
    startTask(task.id)
    expect(await wait(task.id)).toMatchObject({ column: 'review', runState: 'waiting', skipReview: false })
    expect(roles()).toEqual(['orchestrator', 'worker'])
    const events = repo.listRuns(task.id).flatMap((r) => repo.listRunEvents(r.id))
    expect(events.some((e) => e.event.type === 'system' && e.event.text.includes('· no AI review'))).toBe(true)
  })

  it.each([true, false])('executes tiny tasks with the orchestrator model in a fresh writable run (review: %s)', async (review) => {
    plan = { ...plan, executor: 'orchestrator', review }
    const task = repo.createTask({ projectId: project.id, title: 'Tiny edit', description: '' })
    startTask(task.id)
    expect(await wait(task.id)).toMatchObject({ column: 'review', runState: 'waiting' })
    expect(workerOptions).toHaveLength(1)
    expect(workerOptions[0]).toMatchObject({ model: project.settings.agents.orchestrator.model })
    expect(workerOptions[0].readOnly).toBeFalsy()
    expect(workerOptions[0].resumeSessionId).toBeFalsy()
    expect(workerOptions[0].prompt).toContain('do it')
    expect(roles()).toEqual(review ? ['orchestrator', 'worker', 'reviewer'] : ['orchestrator', 'worker'])
    const events = repo.listRuns(task.id).flatMap((r) => repo.listRunEvents(r.id))
    expect(events.some((e) => e.event.type === 'system' && e.event.text.includes('Executor: orchestrator'))).toBe(true)
  })

  it('still uses the selected trivial worker when delegation is cheaper', async () => {
    const workerIndex = project.settings.agents.workers.findIndex((w) => w.tier === 'trivial')
    plan = { ...plan, tier: 'trivial', workerIndex, executor: 'worker', review: false }
    const task = repo.createTask({ projectId: project.id, title: 'Trivial', description: '' })
    startTask(task.id)
    expect(await wait(task.id)).toMatchObject({ column: 'review', runState: 'waiting' })
    expect(workerOptions[0].model).toBe(project.settings.agents.workers[workerIndex].model)
  })
})

describe('follow-up routing', () => {
  it('resumes the warm worker for targeted follow-ups without an orchestrator', async () => {
    const task = await finishedTask()
    const runCount = repo.listRuns(task.id).length
    startTask(task.id, { feedback: 'also add dark mode' })
    await wait(task.id)
    expect(roles()).toEqual(['worker', 'reviewer'])
    expect(repo.listRuns(task.id).slice(runCount).map((r) => r.role)).toEqual(['worker', 'reviewer'])
    expect(workerCall().resume).toBe('sess-1')
    expect(workerCall().prompt).toContain('also add dark mode')
    expect(workerCall().prompt).not.toContain('<plan from="orchestrator">')
    const notes = repo.listRuns(task.id).slice(runCount).flatMap((r) => repo.listRunEvents(r.id)).filter((e) => e.event.type === 'system').map((e) => (e.event as { text: string }).text).join('\n')
    expect(notes).toContain('Follow-up sent to warm session')
    expect(notes.match(/You: also add dark mode/g)).toHaveLength(1)
  })

  it.each([['long', 'x'.repeat(1201)], ['pivot', 'Redesign the UI'], ['explicit /plan', '/plan a new feature']])('plans %s follow-ups', async (_name, feedback) => {
    const task = await finishedTask()
    startTask(task.id, { feedback })
    await wait(task.id)
    expect(roles()).toEqual(['orchestrator', 'worker', 'reviewer'])
    expect(workerCall().prompt).toContain('<plan from="orchestrator">')
  })

  it('plans follow-ups without a saved worker session', async () => {
    const task = await finishedTask()
    const worker = repo.listRuns(task.id).find((r) => r.role === 'worker')!
    repo.updateRun(worker.id, { cliSessionId: null })
    startTask(task.id, { feedback: 'Fix the typo' })
    await wait(task.id)
    expect(roles()).toEqual(['orchestrator', 'worker', 'reviewer'])
  })

  it('plans follow-ups after applying the previous work', async () => {
    const task = await finishedTask()
    const saved = repo.getTask(task.id)
    sh(project.path, 'merge', '--ff-only', saved.branch!)
    const commit = sh(project.path, 'rev-parse', 'HEAD')
    sh(project.path, 'worktree', 'remove', saved.worktreePath!)
    sh(project.path, 'branch', '-D', saved.branch!)
    repo.updateTask(task.id, { worktreePath: null, branch: null, appliedCommit: commit })
    startTask(task.id, { feedback: 'Fix the typo' })
    expect((await wait(task.id)).runState).toBe('waiting')
    expect(roles()).toEqual(['orchestrator', 'worker', 'reviewer'])
    expect(calls[0].prompt).toContain('already merged into main')
  })

  it('resumes the previous session when the same worker is picked', async () => {
    const task = await finishedTask()
    startTask(task.id, { feedback: 'more' })
    await wait(task.id)
    expect(workerCall().resume).toBe('sess-1')
  })

  it('starts fresh when the orchestrator picks a different worker', async () => {
    const task = await finishedTask()
    plan = { ...plan, tier: 'standard' }
    startTask(task.id, { feedback: 'Use a different approach' })
    await wait(task.id)
    expect(workerCall().resume ?? null).toBeNull()
  })

  it('stops with needs_input when the orchestrator asks, without running a worker', async () => {
    const task = await finishedTask()
    plan = { ...plan, question: 'Which theme?' }
    startTask(task.id, { feedback: 'Redesign the theme' })
    const t = await wait(task.id)
    expect(t).toMatchObject({ runState: 'needs_input' })
    expect(t.statusText).toContain('Which theme?')
    expect(roles()).toEqual(['orchestrator'])
  })

  it('keeps the original follow-up when the orchestrator asks and the user answers', async () => {
    const task = await finishedTask()
    plan = { ...plan, question: 'Which theme?' }
    startTask(task.id, { feedback: 'Redesign the theme and add dark mode' })
    const asked = await wait(task.id)
    expect(asked.statusText).toContain('add dark mode')
    plan = { ...plan, question: '' }
    calls.length = 0
    startTask(task.id, { feedback: `You asked:\n${asked.statusText}\n\nThe user answered:\nSolarized` })
    await wait(task.id)
    expect(calls[0].prompt).toContain('add dark mode')
    expect(workerCall().prompt).toContain('add dark mode')
    expect(workerCall().prompt).toContain('Solarized')
  })

  it.each([
    ['long request', 'Adjust the spacing. '.repeat(70)],
    ['truncated pivot', `${'Adjust copy. '.repeat(75)}Redesign the layout`]
  ])('returns answers to the orchestrator after a %s was shortened in the saved question', async (_name, feedback) => {
    const task = await finishedTask()
    plan = { ...plan, question: 'Which theme?' }
    startTask(task.id, { feedback })
    const asked = await wait(task.id)
    expect(asked.runState).toBe('needs_input')
    expect(roles()).toEqual(['orchestrator'])
    const answer = `You asked:\n${asked.statusText}\n\nThe user answered:\nSolarized`
    expect(followUpRoute(answer, 0)).toBe('resume')
    plan = { ...plan, question: '', instructions: 'Use Solarized in the theme settings' }
    calls.length = 0
    startTask(task.id, { feedback: answer })
    expect((await wait(task.id)).runState).toBe('waiting')
    expect(roles()).toEqual(['orchestrator', 'worker', 'reviewer'])
    expect(calls[0].prompt).toContain('Which theme?')
    expect(calls[0].prompt).toContain('Solarized')
    expect(workerCall().prompt).toContain('Use Solarized in the theme settings')
  })

  it('does not frame the first-planning answer as a follow-up', async () => {
    plan = { ...plan, question: 'Which db?' }
    const task = repo.createTask({ projectId: project.id, title: 't', description: 'd', column: 'in_progress' })
    startTask(task.id)
    await wait(task.id)
    plan = { ...plan, question: '' }
    calls.length = 0
    startTask(task.id, { feedback: 'use B' })
    await wait(task.id)
    expect(calls[0].role).toBe('orchestrator')
    expect(calls[0].prompt).not.toContain('follow-up on an existing task')
  })

  it("answers to a worker's question resume that worker directly", async () => {
    workerText = '<needs_input>Which color?</needs_input>'
    const task = await finishedTask()
    workerText = 'done'
    expect(repo.getTask(task.id).runState).toBe('needs_input')
    startTask(task.id, { feedback: 'You asked:\nWhich color?\n\nThe user answered:\nB' })
    await wait(task.id)
    expect(roles()[0]).toBe('worker')
    expect(roles()).not.toContain('orchestrator')
    expect(workerCall().resume).toBe('sess-1')
  })

  it('generates images requested by a follow-up plan before the worker runs', async () => {
    const task = await finishedTask()
    plan = { ...plan, images: [{ path: 'a.png', prompt: 'x' }] }
    startTask(task.id, { feedback: '/plan add an app icon' })
    await wait(task.id)
    expect(roles().slice(0, 3)).toEqual(['orchestrator', 'imageGenerator', 'worker'])
    expect(workerCall().prompt).toContain('<generated_images>')
  }, 15_000)

  it('conflict resolution does not run the orchestrator', async () => {
    const task = await finishedTask()
    startTask(task.id, { resolveConflicts: true })
    await wait(task.id)
    expect(roles()).not.toContain('orchestrator')
  })

  it('sends compact continuation deltas after DB restart and re-bootstraps on disk instruction edits, legacy runs, or unconfirmed attempts', async () => {
    const task = await finishedTask()
    const rootDir = project.path

    // 1. Compatible follow-up after DB close/reopen omits unchanged <task> and role bootstrap.
    getDb().$client.close()
    initDb(join(dir, 'data'))
    startTask(task.id, { feedback: 'tighten edge case' })
    await wait(task.id)
    const fu1 = workerCall()
    expect(fu1.resume).toBe('sess-1')
    expect(fu1.prompt).toContain('User follow-up:')
    expect(fu1.prompt).toContain('tighten edge case')
    expect(fu1.prompt).not.toContain('<task>')
    expect(fu1.prompt).not.toContain('Role: coding agent')

    // 2. Editing AGENTS.md on disk invalidates contextDigest -> full bootstrap even with same session.
    calls.length = 0
    writeFileSync(join(rootDir, 'AGENTS.md'), 'NEW PROJECT RULE\n')
    startTask(task.id, { feedback: 'second follow-up' })
    await wait(task.id)
    const fu2 = workerCall()
    expect(fu2.prompt).toContain('<task>')
    expect(fu2.prompt).toContain('second follow-up')
    expect(fu2.prompt).toContain('Starting fresh without earlier conversation')

    // 3. Legacy session (no attempt_metrics event) -> full bootstrap.
    calls.length = 0
    getDb().$client.prepare("DELETE FROM run_events WHERE json_extract(event, '$.type') = 'attempt_metrics'").run()
    startTask(task.id, { feedback: 'legacy follow-up' })
    await wait(task.id)
    const fu3 = workerCall()
    expect(fu3.prompt).toContain('<task>')
    expect(fu3.prompt).toContain('legacy follow-up')

    // 4. Unconfirmed latest attempt (deliveryConfirmed: false) -> conservative full bootstrap.
    calls.length = 0
    const latestWorker = repo.listRuns(task.id).filter((r) => r.role === 'worker').at(-1)!
    repo.addRunEvent(latestWorker.id, task.id, {
      type: 'attempt_metrics',
      version: 1,
      promptVersion: 'context-2',
      promptKind: 'worker',
      contextMode: 'project-tools',
      toolProfile: 'worker',
      resumed: true,
      promptChars: 10,
      systemAppendChars: 0,
      outputSchemaChars: 0,
      imageCount: 0,
      toolEventCount: 0,
      outcome: 'cancelled',
      deliveryConfirmed: false
    })
    startTask(task.id, { feedback: 'after crash' })
    await wait(task.id)
    const fu4 = workerCall()
    expect(fu4.prompt).toContain('<task>')
    expect(fu4.prompt).toContain('after crash')
  }, 15_000)
})

describe('orchestratorPrompt follow-up', () => {
  const task = { title: 't', description: 'd' } as any
  it('mentions the follow-up only when asked', () => {
    const base = orchestratorPrompt(task, [], 'more')
    const fu = orchestratorPrompt(task, [], 'more', undefined, undefined, { applied: false })
    expect(fu).toMatch(/follow-up on an existing task/i)
    expect(fu).toContain('git diff main...HEAD')
    expect(base).not.toMatch(/follow-up on an existing task/i)
    expect(orchestratorPrompt(task, [], 'more', undefined, undefined, { applied: true })).toContain('already merged into main')
  })
})
