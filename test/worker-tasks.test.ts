import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRunOptions, AgentResult } from '../src/main/agents/types'
import type { Project, Task } from '../src/shared/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))

import { getDb, initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { createChildTasks, isRunning, startTask } from '../src/main/orchestration/pipeline'
import { humanFeedbackPrompt, orchestratorPrompt, planPrompt, workerPrompt } from '../src/main/orchestration/prompts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const block = (tasks: unknown) => `<create_tasks>${typeof tasks === 'string' ? tasks : JSON.stringify(tasks)}</create_tasks>`
const result = (finalText: string, structured: unknown = null): AgentResult => ({ finalText, structured, isError: false, cancelled: false, sessionId: 's', exitCode: 0 })

let dir: string
let project: Project
/** Replies of consecutive worker turns; the last one repeats. */
let replies: string[]
let reviews: string[]
let reviewerPrompts: string[]
let workerTurns: number
let changeFiles: boolean

function init(path: string): void {
  mkdirSync(path, { recursive: true })
  sh(path, 'init', '-q', '-b', 'main')
  sh(path, 'config', 'user.email', 't@example.com')
  sh(path, 'config', 'user.name', 'T')
  writeFileSync(join(path, 'README.md'), '# r\n')
  sh(path, 'add', '-A')
  sh(path, 'commit', '-q', '-m', 'init')
}

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-wt-'))
  initDb(join(dir, 'data'))
  initAttachments(join(dir, 'attachments'))
  init(join(dir, 'repo'))
  project = repo.createProject('p', join(dir, 'repo'))
  project.settings.verifyGates = false
  repo.updateProject(project.id, { settings: project.settings })
  replies = ['done']
  reviews = ['approve']
  reviewerPrompts = []
  workerTurns = 0
  changeFiles = true
  vi.mocked(getAdapter).mockImplementation(() => ({
    provider: 'claude',
    run(opts: AgentRunOptions) {
      const props = (opts.jsonSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
      let res: AgentResult
      if (props.verdict) {
        reviewerPrompts.push(opts.prompt)
        const verdict = reviews.shift() ?? 'approve'
        res = result('', { verdict, summary: 'review', comments: verdict === 'changes' ? ['fix it'] : [] })
      } else if (props.tier) {
        res = result('', { tier: 'light', workerIndex: 0, summary: 'plan', instructions: 'do it', question: '' })
      } else {
        if (changeFiles) writeFileSync(join(opts.cwd, `work-${workerTurns}.txt`), 'done\n')
        res = result(replies[Math.min(workerTurns++, replies.length - 1)])
      }
      return { result: Promise.resolve(res), cancel: vi.fn() }
    }
  }))
})
afterEach(() => { getDb().$client.close(); rmSync(dir, { recursive: true, force: true }) })

async function run(): Promise<{ task: Task; children: Task[]; events: string[] }> {
  const parent = repo.createTask({ projectId: project.id, title: 'Parent', description: 'Do work' })
  startTask(parent.id)
  await vi.waitFor(() => expect(isRunning(parent.id)).toBe(false), { timeout: 10_000, interval: 10 })
  return {
    task: repo.getTask(parent.id),
    children: repo.listTasks(project.id).filter((t) => t.parentId === parent.id),
    events: repo.listRuns(parent.id).flatMap((r) => repo.listRunEvents(r.id)).flatMap((e) => e.event.type === 'system' ? [e.event.text] : [])
  }
}

describe('worker prompts', () => {
  const task = { title: 'T', description: 'd', attachments: [] } as unknown as Task

  it('offer the create_tasks block to workers only', () => {
    const followUp = (continuation: boolean) => humanFeedbackPrompt(task, 'more', { applied: false, resumed: continuation }, [], null, null, null, { continuation })
    for (const prompt of [workerPrompt(task, null), followUp(true), followUp(false)]) {
      expect(prompt).toContain('<create_tasks>')
      expect(prompt).toContain('only when the task explicitly asks')
      expect(prompt).toContain('never claim they already exist')
    }
    expect(orchestratorPrompt(task, [])).not.toContain('create_tasks')
    expect(planPrompt(task, { repos: [] })).not.toContain('You may create new aIDE tasks')
  })
})

describe('createChildTasks', () => {
  it('falls back to the default repo and preplans only requests with a tier', async () => {
    const root = join(dir, 'workspace')
    for (const name of ['app', 'api', 'hidden']) init(join(root, name))
    const multi = repo.createProject('multi', root)
    multi.settings.hiddenRepos = ['hidden']
    const parent = repo.createTask({ projectId: multi.id, title: 'Parent', description: '', repo: 'app' })
    const requests = [
      { title: 'Explicit', description: '', repo: 'api', tier: 'hard' as const, review: false },
      { title: 'Omitted', description: '', tier: 'light' as const },
      { title: 'Hidden', description: '', repo: 'hidden', tier: 'light' as const },
      { title: 'No tier', description: '', repo: 'api' }
    ]
    const opts = { repos: ['app', 'api'], isGitRepo: false }
    const created = await createChildTasks(parent, multi, requests, { ...opts, defaultRepo: 'app' })
    expect(created.map((t) => [t.dispatchPlan?.assignments[0].repo, t.dispatchPlan?.assignments[0].review])).toEqual([['api', false], ['app', true], ['app', true], [undefined, undefined]])
    for (const t of created) expect(t).toMatchObject({ parentId: parent.id, column: 'backlog', runState: 'idle', mode: 'implement' })
    const [none] = await createChildTasks(parent, multi, [requests[1]], { ...opts, defaultRepo: null })
    expect(none.dispatchPlan).toBeNull()
    // Planner tasks stay unbound; repository selection happens when they start.
    expect([...created, none].map((t) => repo.getTask(t.id).repo)).toEqual([null, null, null, null, null])
  })

  it('stores the resolved repo on bound tasks without a tier', async () => {
    const root = join(dir, 'workspace')
    for (const name of ['app', 'api']) init(join(root, name))
    const multi = repo.createProject('multi', root)
    const parent = repo.createTask({ projectId: multi.id, title: 'Parent', description: '', repo: 'app' })
    const requests = [
      { title: 'Explicit', description: '', repo: 'api' },
      { title: 'Omitted', description: '' },
      { title: 'Invalid', description: '', repo: 'nope' }
    ]
    const created = await createChildTasks(parent, multi, requests, { repos: ['app', 'api'], isGitRepo: false, defaultRepo: 'app', bindRepo: true })
    expect(created.map((t) => repo.getTask(t.id).repo)).toEqual(['api', 'app', 'app'])
    expect(created.map((t) => repo.getTask(t.id).dispatchPlan)).toEqual([null, null, null])
  })
})

describe('worker-created tasks', () => {
  it('creates idle Backlog children, logs them and keeps the block away from the reviewer', async () => {
    replies = [`Implemented.\n${block([{ title: 'Follow-up', description: 'SECRET-DESCRIPTION', tier: 'light' }, { title: 'Later', description: 'x', repo: 'nope' }])}`]
    const { task, children, events } = await run()
    expect(task.statusText).toContain('Reviewer approved')
    expect(children).toHaveLength(2)
    for (const c of children) {
      expect(c).toMatchObject({ column: 'backlog', runState: 'idle' })
      expect(isRunning(c.id)).toBe(false)
    }
    expect(children.find((c) => c.title === 'Follow-up')!.dispatchPlan?.assignments[0]).toMatchObject({ repo: '.', tier: 'light' })
    expect(children.find((c) => c.title === 'Later')!.dispatchPlan).toBeNull()
    expect(children.map((c) => c.repo)).toEqual(['.', '.'])
    expect(events).toContain('Worker created 2 tasks:\n- Follow-up (. · light, preplanned)\n- Later')
    expect(reviewerPrompts[0]).toContain('Implemented.')
    expect(reviewerPrompts[0]).not.toContain('SECRET-DESCRIPTION')
    expect(reviewerPrompts[0]).not.toContain('<create_tasks>')
  })

  it('does not duplicate repeated blocks and caps the run at 20 tasks', async () => {
    const many = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ title: `Task ${from + i}`, description: '' }))
    replies = [block(many(0, 15)), block(many(0, 20)), block(many(10, 15))]
    reviews = ['changes', 'changes', 'approve']
    const { children, events } = await run()
    expect(workerTurns).toBe(3)
    expect(children.map((c) => c.title).sort()).toEqual(many(0, 20).map((t) => t.title).sort())
    expect(events.some((e) => e.startsWith('Task request ignored: a run can create at most 20 tasks') && e.includes('- Task 24'))).toBe(true)
  })

  it('logs an invalid block and creates nothing', async () => {
    replies = [`ok\n${block('{nope')}`]
    const { children, events } = await run()
    expect(children).toEqual([])
    expect(events).toContain('Task request ignored: the task list is not valid JSON. No tasks were created.')
  })

  it('reports created tasks when no files changed', async () => {
    changeFiles = false
    replies = [block([{ title: 'Only task', description: 'x' }])]
    const { task, children } = await run()
    expect(children).toHaveLength(1)
    expect(task.statusText).toBe('Worker finished without changing any files · Created 1 task')
  })
})
