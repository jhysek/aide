import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Project, Task } from '../src/shared/types'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { repoRoot, taskTargets } from '../src/main/git/repos'
import { projectInstructions } from '../src/main/orchestration/context'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'
import { parseDispatch } from '../src/main/orchestration/prompts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const initRepo = (dir: string) => {
  mkdirSync(dir, { recursive: true })
  sh(dir, 'init', '-q', '-b', 'main')
  sh(dir, 'config', 'user.email', 't@example.com')
  sh(dir, 'config', 'user.name', 'T')
  writeFileSync(join(dir, 'README.md'), `# ${dir}\n`)
  sh(dir, 'add', '-A')
  sh(dir, 'commit', '-q', '-m', 'init')
}
const ok = (structured: unknown, finalText = ''): AgentResult => ({ exitCode: 0, sessionId: 's', finalText, structured, isError: false, cancelled: false })

let dir: string
let root: string
let project: Project
let calls: AgentRunOptions[]
/** Answers of the fake orchestrator for a dispatch (multi-repo) prompt. */
let dispatchAnswer: unknown

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-multi-'))
  initDb(join(dir, 'data'))
  initAttachments(join(dir, 'attachments'))
  root = join(dir, 'workspace')
  mkdirSync(root)
  writeFileSync(join(root, 'AGENTS.md'), 'api = server, web = frontend\n')
  initRepo(join(root, 'api'))
  initRepo(join(root, 'web'))
  project = repo.createProject('ws', root)
  calls = []
  vi.mocked(getAdapter).mockImplementation(() => ({
    provider: 'claude',
    run(opts: AgentRunOptions, _event: (e: AgentEvent) => void) {
      calls.push(opts)
      const props = (opts.jsonSchema as any)?.properties ?? {}
      let result: AgentResult
      if (props.assignments) result = ok(dispatchAnswer)
      else if (props.verdict) result = ok({ verdict: 'approve', summary: 'fine', comments: [] })
      else if (props.tier) result = ok({ tier: 'light', workerIndex: 2, summary: 'plan', instructions: 'do it' })
      else {
        writeFileSync(join(opts.cwd, 'change.txt'), `changed by worker in ${opts.cwd}\n`)
        result = ok(null, 'done')
      }
      return { result: Promise.resolve(result), cancel: vi.fn() }
    }
  }))
})
afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

async function settle(): Promise<Task[]> {
  for (let i = 0; i < 200; i++) {
    const tasks = repo.listTasks(project.id)
    if (tasks.length && tasks.every((t) => !isRunning(t.id))) return tasks
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('pipeline did not finish')
}

const assignment = (repoPath: string, extra: Record<string, unknown> = {}) => ({
  repo: repoPath, title: `Change ${repoPath}`, tier: 'standard', workerIndex: 1, summary: `edit ${repoPath}`,
  instructions: `Edit ${repoPath}; the endpoint is GET /hello`, ...extra
})

describe('task targets', () => {
  it('uses the project folder when it is a git repo', async () => {
    initRepo(join(dir, 'single'))
    expect(await taskTargets(join(dir, 'single'))).toEqual({ kind: 'single', repo: '.' })
  })
  it('lists repos of a plain folder, uses a lone repo directly, and reports none', async () => {
    expect(await taskTargets(root)).toEqual({ kind: 'multi', repos: ['api', 'web'] })
    mkdirSync(join(dir, 'one'))
    initRepo(join(dir, 'one', 'svc'))
    expect(await taskTargets(join(dir, 'one'))).toEqual({ kind: 'single', repo: 'svc' })
    mkdirSync(join(dir, 'empty'))
    expect(await taskTargets(join(dir, 'empty'))).toEqual({ kind: 'none' })
  })
  it('ignores repos nested inside other repos as task targets', async () => {
    mkdirSync(join(dir, 'nested'))
    initRepo(join(dir, 'nested', 'api'))
    initRepo(join(dir, 'nested', 'api', 'sub'))
    expect(await taskTargets(join(dir, 'nested'))).toEqual({ kind: 'single', repo: 'api' })
  })
  it('resolves repo roots', () => {
    expect(repoRoot('/p', null)).toBe('/p')
    expect(repoRoot('/p', '.')).toBe('/p')
    expect(repoRoot('/p', 'apps/web')).toBe('/p/apps/web')
  })
})

describe('parseDispatch', () => {
  it('keeps one assignment per known repo and normalizes paths and tiers', () => {
    const plan = parseDispatch({
      structured: {
        summary: 's',
        assignments: [
          assignment('./api/', { tier: 'bogus' }),
          assignment('api'),
          assignment('unknown'),
          assignment('web', { instructions: '  ' })
        ]
      },
      finalText: ''
    }, ['api', 'web'])
    expect(plan.assignments.map((a) => [a.repo, a.tier])).toEqual([['api', 'standard']])
  })
  it('reads JSON from the text when there is no structured output', () => {
    const plan = parseDispatch({ structured: null, finalText: `Here: ${JSON.stringify({ summary: 'x', assignments: [assignment('web')] })}` }, ['api', 'web'])
    expect(plan.assignments.map((a) => a.repo)).toEqual(['web'])
  })
})

describe('workspace instructions', () => {
  const ws = { claudeMd: 'ws claude', agentsMd: 'ws agents', isGitRepo: false }
  const none = { claudeMd: null, agentsMd: null, isGitRepo: true }
  it('passes the project folder files a CLI would not load itself', () => {
    const claude = projectInstructions('claude', none, dir, ws)
    expect(claude).toContain('ws agents')
    expect(claude).not.toContain('ws claude')
    const codex = projectInstructions('codex', none, dir, ws)
    expect(codex).toContain('ws agents')
    expect(codex).toContain('ws claude')
  })
})

describe('multi-repo pipeline', () => {
  it('splits a task into one task per repo, each worked on and reviewed in its own repo worktree', async () => {
    dispatchAnswer = { summary: 'API and client', assignments: [assignment('api'), assignment('web', { tier: 'trivial', workerIndex: 3 })] }
    const parent = repo.createTask({ projectId: project.id, title: 'Add hello', description: 'Add a hello endpoint and show it' })
    startTask(parent.id)
    const tasks = await settle()

    const dispatch = calls[0]
    expect(dispatch.cwd).toBe(root)
    expect(dispatch.readOnly).toBe(true)
    expect(dispatch.prompt).toContain('  - api\n  - web')

    const done = repo.getTask(parent.id)
    expect(done.column).toBe('done')
    expect(done.repo).toBeNull()
    expect(done.statusText).toContain('api, web')

    const children = tasks.filter((t) => t.parentId === parent.id).sort((a, b) => a.repo!.localeCompare(b.repo!))
    expect(children.map((c) => [c.repo, c.column, c.runState])).toEqual([['api', 'review', 'waiting'], ['web', 'review', 'waiting']])
    for (const c of children) {
      expect(c.worktreePath).toBe(join(root, c.repo!, '.aide', 'worktrees', c.id))
      expect(c.description).toContain(`Edit ${c.repo}; the endpoint is GET /hello`)
      expect(c.description).toContain('Add a hello endpoint and show it')
      expect(sh(c.worktreePath!, 'log', '-1', '--format=%s')).toBe(`aide: Change ${c.repo}`)
      expect(existsSync(join(c.worktreePath!, 'change.txt'))).toBe(true)
      // The main checkout is untouched until the user applies.
      expect(sh(join(root, c.repo!), 'status', '--porcelain')).toBe('')
    }
    // Workers went straight to the chosen worker (no second orchestrator) and saw the project folder's AGENTS.md.
    const workerCalls = calls.filter((c) => !c.readOnly)
    expect(workerCalls).toHaveLength(2)
    const models = repo.listRuns(children[1].id).map((r) => [r.role, r.model])
    expect(models).toEqual([['worker', project.settings.agents.workers[3].model], ['reviewer', project.settings.agents.reviewer.model]])
    expect(workerCalls.every((c) => c.systemAppend?.includes('api = server, web = frontend'))).toBe(true)
  })

  it('keeps the task when the orchestrator picks a single repo', async () => {
    dispatchAnswer = { summary: 'only web', assignments: [assignment('web')] }
    const task = repo.createTask({ projectId: project.id, title: 'Fix header', description: '' })
    startTask(task.id)
    const tasks = await settle()
    expect(tasks).toHaveLength(1)
    const t = repo.getTask(task.id)
    expect([t.repo, t.column]).toEqual(['web', 'review'])
    expect(readFileSync(join(t.worktreePath!, 'change.txt'), 'utf8')).toContain(join('web', '.aide'))
    const worker = calls.find((c) => !c.readOnly)!
    expect(worker.prompt).toContain('Edit web; the endpoint is GET /hello')
  })

  it('fails clearly when the orchestrator picks no repo', async () => {
    dispatchAnswer = { summary: 'nothing to do', assignments: [] }
    const task = repo.createTask({ projectId: project.id, title: 'Nothing', description: '' })
    startTask(task.id)
    await settle()
    const t = repo.getTask(task.id)
    expect(t.runState).toBe('failed')
    expect(t.statusText).toContain('did not pick any repository')
    expect(t.repo).toBeNull()
  })

  it('fails clearly in a folder without any repo', async () => {
    const empty = join(dir, 'empty')
    mkdirSync(empty)
    const p = repo.createProject('empty', empty)
    const task = repo.createTask({ projectId: p.id, title: 'x', description: '' })
    startTask(task.id)
    for (let i = 0; i < 100 && (isRunning(task.id) || repo.getTask(task.id).runState === 'running'); i++) await new Promise((r) => setTimeout(r, 20))
    expect(repo.getTask(task.id).statusText).toContain('No git repository found')
  })
})
