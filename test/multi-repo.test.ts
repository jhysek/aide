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
import { describeRepos, repoRoot, taskTargets } from '../src/main/git/repos'
import { projectInstructions } from '../src/main/orchestration/context'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'
import { dispatchPrompt, parseDispatch } from '../src/main/orchestration/prompts'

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
  it('lists repos of a plain folder, also a lone repo or none, for the orchestrator to decide', async () => {
    expect(await taskTargets(root)).toEqual({ kind: 'multi', repos: ['api', 'web'] })
    mkdirSync(join(dir, 'one'))
    initRepo(join(dir, 'one', 'svc'))
    expect(await taskTargets(join(dir, 'one'))).toEqual({ kind: 'multi', repos: ['svc'] })
    mkdirSync(join(dir, 'empty'))
    expect(await taskTargets(join(dir, 'empty'))).toEqual({ kind: 'multi', repos: [] })
  })
  it('excludes hidden repos', async () => {
    expect(await taskTargets(root, { hidden: ['web'] })).toEqual({ kind: 'multi', repos: ['api'] })
  })
  it('ignores repos nested inside other repos as task targets', async () => {
    mkdirSync(join(dir, 'nested'))
    initRepo(join(dir, 'nested', 'api'))
    initRepo(join(dir, 'nested', 'api', 'sub'))
    expect(await taskTargets(join(dir, 'nested'))).toEqual({ kind: 'multi', repos: ['api'] })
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

describe('parseDispatch new repositories', () => {
  const parse = (repoPath: string, extra: Record<string, unknown> = {}, opts: { projectPath?: string; hidden?: string[] } = { projectPath: root, hidden: ['secret'] }) =>
    parseDispatch({ structured: { summary: '', assignments: [assignment(repoPath, { newRepo: true, ...extra })] }, finalText: '' }, ['api', 'web'], opts).assignments
  it('accepts a new kebab-case folder', () => {
    expect(parse('mobile').map((a) => [a.repo, a.newRepo])).toEqual([['mobile', true]])
    expect(parse('./mobile-app/').map((a) => a.repo)).toEqual(['mobile-app'])
  })
  it('rejects unsafe or conflicting paths', () => {
    for (const bad of ['../x', '/abs', '.dot', 'a/../b', 'api/sub', 'secret', 'with space', '']) expect(parse(bad), bad).toEqual([])
    mkdirSync(join(root, 'full'))
    writeFileSync(join(root, 'full', 'f.txt'), 'x')
    expect(parse('full')).toEqual([])
    mkdirSync(join(root, 'emptydir'))
    expect(parse('emptydir')).toHaveLength(1)
  })
  it('requires newRepo for unknown paths and normalizes it for existing repos', () => {
    expect(parse('mobile', { newRepo: false })).toEqual([])
    expect(parse('api').map((a) => [a.repo, a.newRepo])).toEqual([['api', false]])
  })
})

describe('repo overview', () => {
  it('describes repos and lands in the dispatch prompt without hidden repos', async () => {
    writeFileSync(join(root, 'api', 'package.json'), JSON.stringify({ name: 'api', description: 'The API server' }))
    sh(join(root, 'web'), 'remote', 'add', 'origin', 'git@example.com:x/web.git')
    const overview = await describeRepos(root, ['api', 'web', 'missing'])
    expect(overview[0]).toMatchObject({ path: 'api', branch: 'main', origin: null, hasCommits: true, manifests: ['package.json'], description: 'The API server' })
    expect(overview[1]).toMatchObject({ origin: 'git@example.com:x/web.git' })
    expect(overview[2]).toMatchObject({ branch: null, hasCommits: false, description: null })
    const task = { title: 'T', description: 'd', attachments: [] } as unknown as Task
    const prompt = dispatchPrompt(task, overview.slice(0, 2), [])
    expect(prompt).toContain('- api — branch main, no origin, manifests: package.json — "The API server"')
    expect(prompt).toContain('origin git@example.com:x/web.git')
    expect(prompt).not.toContain('secret')
    expect(dispatchPrompt(task, [], [])).toContain('(none')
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
    expect(dispatch.prompt).toContain('- api — branch main')
    expect(dispatch.prompt).toContain('- web — branch main')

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

  it('creates a new repository next to an existing one and runs a worker in each', async () => {
    dispatchAnswer = { summary: 'API and mobile', assignments: [assignment('api'), assignment('mobile', { newRepo: true })] }
    const parent = repo.createTask({ projectId: project.id, title: 'Add mobile', description: 'Add a mobile client' })
    startTask(parent.id)
    const tasks = await settle()

    expect(sh(join(root, 'mobile'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(sh(join(root, 'mobile'), 'rev-list', '--count', 'HEAD')).toBe('1')
    expect(sh(join(root, 'mobile'), 'remote')).toBe('')
    expect(repo.getProject(project.id).settings.repos).toContain('mobile')
    expect(repo.getTask(parent.id).statusText).toContain('mobile (new)')

    const children = tasks.filter((t) => t.parentId === parent.id).sort((a, b) => a.repo!.localeCompare(b.repo!))
    expect(children.map((c) => [c.repo, c.runState])).toEqual([['api', 'waiting'], ['mobile', 'waiting']])
    expect(children[1].description).toContain('(repository: mobile, new)')
    for (const c of children) expect(c.worktreePath).toBe(join(root, c.repo!, '.aide', 'worktrees', c.id))
    const workers = calls.filter((c) => !c.readOnly)
    const mobile = workers.find((c) => c.cwd === children[1].worktreePath)!
    expect(mobile.prompt).toContain('<repository>')
    expect(mobile.prompt).toContain('only in repository `mobile`')
    expect(mobile.prompt).toContain('just created')
    expect(mobile.prompt).toContain('(api)')
    const api = workers.find((c) => c.cwd === children[0].worktreePath)!
    expect(api.prompt).toContain('only in repository `api`')
    expect(api.prompt).not.toContain('just created')
  })

  it('does not offer or accept hidden repos', async () => {
    repo.updateProject(project.id, { settings: { ...project.settings, hiddenRepos: ['web'] } })
    dispatchAnswer = { summary: 's', assignments: [assignment('web')] }
    const task = repo.createTask({ projectId: project.id, title: 'x', description: '' })
    startTask(task.id)
    await settle()
    expect(calls[0].prompt).not.toContain('- web')
    expect(repo.getTask(task.id).statusText).toContain('did not pick any repository')
  })

  it('continues in a lone repo after one orchestrator run', async () => {
    const solo = join(dir, 'solo')
    mkdirSync(solo)
    initRepo(join(solo, 'svc'))
    const p = repo.createProject('solo', solo)
    repo.updateProject(p.id, { settings: { ...p.settings, repos: ['svc'] } })
    dispatchAnswer = { summary: 's', assignments: [assignment('svc')] }
    const task = repo.createTask({ projectId: p.id, title: 'x', description: '' })
    startTask(task.id)
    for (let i = 0; i < 200 && (isRunning(task.id) || repo.getTask(task.id).runState !== 'waiting'); i++) await new Promise((r) => setTimeout(r, 25))
    const t = repo.getTask(task.id)
    expect([t.repo, t.runState]).toEqual(['svc', 'waiting'])
    expect(calls.filter((c) => c.readOnly && (c.jsonSchema as any)?.properties?.assignments)).toHaveLength(1)
    expect(calls.filter((c) => (c.jsonSchema as any)?.properties?.instructions && !(c.jsonSchema as any)?.properties?.assignments)).toHaveLength(0)
  })

  it('fails clearly in a folder without any repo when nothing is picked or created', async () => {
    dispatchAnswer = { summary: 'no repo', assignments: [] }
    const empty = join(dir, 'empty')
    mkdirSync(empty)
    const p = repo.createProject('empty', empty)
    const task = repo.createTask({ projectId: p.id, title: 'x', description: '' })
    startTask(task.id)
    for (let i = 0; i < 100 && (isRunning(task.id) || repo.getTask(task.id).runState === 'running'); i++) await new Promise((r) => setTimeout(r, 20))
    expect(repo.getTask(task.id).statusText).toContain('did not pick any repository')
  })
})
