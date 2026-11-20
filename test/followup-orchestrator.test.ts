import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Project } from '../src/shared/types'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'
import { orchestratorPrompt } from '../src/main/orchestration/prompts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const ok = (structured: unknown, finalText = ''): AgentResult => ({ exitCode: 0, sessionId: 's', finalText, structured, isError: false, cancelled: false })

let dir: string
let project: Project
let calls: { role: string; prompt: string; resume: string | null | undefined }[]
let plan: Record<string, unknown>
let n: number
let workerText = 'done'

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
      } else if (props.tier) {
        calls.push({ role: 'orchestrator', prompt: opts.prompt, resume: opts.resumeSessionId })
        result = ok(plan)
      } else if (opts.prompt.includes('You are the image generator agent')) {
        calls.push({ role: 'imageGenerator', prompt: opts.prompt, resume: opts.resumeSessionId })
        result = ok(null, 'saved')
      } else {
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

describe('follow-up prompts go to the orchestrator', () => {
  it('plans the follow-up before the worker runs', async () => {
    const task = await finishedTask()
    startTask(task.id, { feedback: 'also add dark mode' })
    await wait(task.id)
    expect(roles()).toEqual(['orchestrator', 'worker', 'reviewer'])
    expect(calls[0].prompt).toContain('also add dark mode')
    expect(calls[0].prompt).toMatch(/follow-up/i)
    expect(workerCall().prompt).toContain('also add dark mode')
    expect(workerCall().prompt).toContain('<plan from="orchestrator">')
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
    startTask(task.id, { feedback: 'more' })
    await wait(task.id)
    expect(workerCall().resume ?? null).toBeNull()
  })

  it('stops with needs_input when the orchestrator asks, without running a worker', async () => {
    const task = await finishedTask()
    plan = { ...plan, question: 'Which theme?' }
    startTask(task.id, { feedback: 'more' })
    const t = await wait(task.id)
    expect(t).toMatchObject({ runState: 'needs_input' })
    expect(t.statusText).toContain('Which theme?')
    expect(roles()).toEqual(['orchestrator'])
  })

  it('keeps the original follow-up when the orchestrator asks and the user answers', async () => {
    const task = await finishedTask()
    plan = { ...plan, question: 'Which theme?' }
    startTask(task.id, { feedback: 'add dark mode' })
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
    startTask(task.id, { feedback: 'add an app icon' })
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
