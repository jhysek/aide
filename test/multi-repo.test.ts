import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Project, RepoAssignment, Task } from '../src/shared/types'
import { WORKSPACE_TARGET } from '../src/shared/types'
import { IPC } from '../src/shared/api'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { describeRepos, repoRoot, taskTargets } from '../src/main/git/repos'
import { projectInstructions } from '../src/main/orchestration/context'
import { resolveWorkers } from '../src/main/agents/workers'
import { pickWorker } from '../src/main/orchestration/routing'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'
import { dispatchPrompt, parseDispatch, parseDispatchOutcome } from '../src/main/orchestration/prompts'
import { tasks as taskService } from '../src/main/services/tasks'
import { repos as repoService } from '../src/main/services/repos'
import { createWorktree, validateWorktree } from '../src/main/git/worktrees'
import { projects as projectService } from '../src/main/services/projects'
import { WORKSPACE_GIT_WARNING, WORKSPACE_RULE } from '../src/main/orchestration/workspace'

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
let workerAction: ((opts: AgentRunOptions) => AgentResult) | undefined
let dispatchAction: (() => void) | undefined
let reviewAnswer: unknown
let imageAction: ((opts: AgentRunOptions) => void) | undefined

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
  workerAction = undefined
  dispatchAction = undefined
  imageAction = undefined
  reviewAnswer = { verdict: 'approve', summary: 'fine', comments: [] }
  vi.mocked(getAdapter).mockImplementation(() => ({
    provider: 'claude',
    run(opts: AgentRunOptions, _event: (e: AgentEvent) => void) {
      calls.push(opts)
      const props = (opts.jsonSchema as any)?.properties ?? {}
      let result: AgentResult
      if (opts.imageGeneration) { imageAction?.(opts); result = ok(null, 'Saved requested images') }
      else if (props.assignments) { dispatchAction?.(); result = ok(dispatchAnswer) }
      else if (props.verdict) result = ok(reviewAnswer)
      else if (props.tier) result = ok({ tier: 'light', workerIndex: 2, summary: 'plan', instructions: 'do it' })
      else {
        if (workerAction) result = workerAction(opts)
        else if (opts.cwd === root) {
          mkdirSync(join(root, 'docs'), { recursive: true })
          writeFileSync(join(root, 'docs', 'x.md'), 'Workspace documentation\n')
          result = ok(null, 'Updated docs/x.md\n<changed_files>["docs/x.md"]</changed_files>')
        } else {
          writeFileSync(join(opts.cwd, 'change.txt'), `changed by worker in ${opts.cwd} (run ${calls.length})\n`)
          result = ok(null, 'done')
        }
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

const assignment = (repoPath: string, extra: Partial<RepoAssignment> = {}): RepoAssignment => ({
  repo: repoPath, newRepo: false, title: `Change ${repoPath}`, tier: 'standard', workerIndex: 1, summary: `edit ${repoPath}`,
  instructions: `Edit ${repoPath}; the endpoint is GET /hello`, images: [], review: true, executor: 'worker', ...extra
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
    expect(() => repoRoot(root, null)).toThrow(`Resolve task repository failed in ${root}`)
    expect(() => repoRoot(root, '.')).toThrow('not a git repository')
    expect(repoRoot(join(root, 'api'), null)).toBe(join(root, 'api'))
    expect(repoRoot(join(root, 'api'), '.')).toBe(join(root, 'api'))
    expect(repoRoot(root, 'apps/web')).toBe(join(root, 'apps/web'))
  })
})

describe('parseDispatch', () => {
  it('defaults old assignments to reviewed workers and parses cost choices strictly', () => {
    const parse = (extra: Record<string, unknown>) => parseDispatch({
      structured: { assignments: [{ repo: 'api', instructions: 'Edit copy', ...extra }] }, finalText: ''
    }, ['api']).assignments[0]
    expect(parse({})).toMatchObject({ review: true, executor: 'worker' })
    expect(parse({ review: false, executor: 'orchestrator' })).toMatchObject({ review: false, executor: 'orchestrator' })
    expect(parse({ review: 0, executor: 'invalid' })).toMatchObject({ review: true, executor: 'worker' })
  })
  it('accepts workspace files only for a plain project folder and never as a new repo', () => {
    const parse = (path: string | undefined, newRepo = false, repos = ['api', 'web']) => parseDispatch({
      structured: { assignments: [assignment(WORKSPACE_TARGET, { newRepo })] }, finalText: ''
    }, repos, { projectPath: path }).assignments
    expect(parse(root)).toMatchObject([{ repo: WORKSPACE_TARGET, newRepo: false }])
    expect(parse(root, true)).toEqual([])
    expect(parse(join(root, 'api'))).toEqual([])
    expect(parse(root, false, ['.'])).toEqual([])
    expect(parse(undefined)).toEqual([])
    expect(parse(root, false, [])).toHaveLength(1)
  })
  it('keeps one assignment per known repo and normalizes paths and tiers', () => {
    const plan = parseDispatch({
      structured: {
        summary: 's',
        assignments: [
          assignment('./api/', { tier: 'bogus' as any }),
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
  it('distinguishes explicit empty-assignments answers from invalid output or rejected targets', () => {
    expect(parseDispatchOutcome({ structured: { summary: 'No changes needed.', assignments: [], question: '' }, finalText: '' }, ['api', 'web'])).toMatchObject({
      kind: 'answered',
      answer: 'No changes needed.'
    })
    expect(parseDispatchOutcome({ structured: { summary: 'Partial answer', assignments: [], question: 'Which env?' }, finalText: '' }, ['api', 'web'])).toMatchObject({
      kind: 'needs_input',
      question: 'Which env?'
    })
    expect(parseDispatchOutcome({ structured: { summary: '   ', assignments: [], question: '' }, finalText: '' }, ['api', 'web'])).toMatchObject({
      kind: 'invalid',
      reason: 'empty_summary'
    })
    expect(parseDispatchOutcome({ structured: { summary: 'Looks fine' }, finalText: '' }, ['api', 'web'])).toMatchObject({
      kind: 'invalid',
      reason: 'invalid_output'
    })
    expect(parseDispatchOutcome({ structured: null, finalText: 'Not JSON at all' }, ['api', 'web'])).toMatchObject({
      kind: 'invalid',
      reason: 'invalid_output'
    })
    expect(parseDispatchOutcome({ structured: { summary: 'Target unknown', assignments: [assignment('unknown')], question: '' }, finalText: '' }, ['api', 'web'])).toMatchObject({
      kind: 'invalid',
      reason: 'rejected_assignments'
    })
    expect(parseDispatchOutcome({ structured: { summary: 'Target hidden', assignments: [assignment('web')], question: '' }, finalText: '' }, ['api'], { hidden: ['web'] })).toMatchObject({
      kind: 'invalid',
      reason: 'rejected_assignments'
    })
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
    writeFileSync(join(root, 'file'), 'x')
    expect(parse('file')).toEqual([])
  })
  it('accepts a repository left behind by interrupted preparation', () => {
    mkdirSync(join(root, 'mobile'))
    sh(join(root, 'mobile'), 'init', '-q', '-b', 'main')
    expect(parse('mobile')).toHaveLength(1)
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
    expect(codex).toContain(WORKSPACE_RULE)
    expect(projectInstructions('claude', ws, root)).toContain(WORKSPACE_RULE)
    expect(projectInstructions('codex', none, dir)).not.toContain(WORKSPACE_RULE)
  })
})

describe('workspace tasks', () => {
  it.each([true, false])('finishes workspace edits without a reviewer (user skip: %s)', async (skipReview) => {
    repo.updateProject(project.id, { settings: { ...project.settings, verifyCommands: { [WORKSPACE_TARGET]: 'touch configured-gate; exit 3' } } })
    dispatchAnswer = { summary: 'Docs', assignments: [assignment(WORKSPACE_TARGET, { review: skipReview, verificationCommands: ['touch planned-gate; exit 3'] })] }
    const task = repo.createTask({ projectId: project.id, title: 'Docs', description: '', skipReview })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ column: 'done', runState: 'idle', statusText: 'Workspace changes are in place (no AI review).' })
    expect(repo.listRuns(task.id).map((r) => r.role)).toEqual(['orchestrator', 'worker'])
    expect(existsSync(join(root, 'configured-gate'))).toBe(false)
    expect(existsSync(join(root, 'planned-gate'))).toBe(false)
    expect(existsSync(join(root, '.git'))).toBe(false)
  })
  it('does not expose project-root git initialization', () => {
    expect(projectService).not.toHaveProperty('initGit')
    expect(IPC).not.toHaveProperty('projectsInitGit')
    expect(Object.values(IPC)).not.toContain('projects:initGit')
  })

  it.each([0, 2])('dispatches, reviews and finishes workspace docs with %i repositories without creating root metadata', async (count) => {
    if (!count) for (const path of ['api', 'web']) rmSync(join(root, path), { recursive: true })
    else repo.updateProject(project.id, { settings: { ...project.settings, hiddenRepos: ['web'] } })
    dispatchAnswer = { summary: 'Write docs', assignments: [assignment(WORKSPACE_TARGET)] }
    const task = repo.createTask({ projectId: project.id, title: 'Write docs', description: 'Write docs/x.md outside any repo' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: WORKSPACE_TARGET, column: 'done', runState: 'idle', worktreePath: null, branch: null, appliedCommit: null })
    expect(existsSync(join(root, '.git'))).toBe(false)
    expect(readFileSync(join(root, 'docs', 'x.md'), 'utf8')).toBe('Workspace documentation\n')
    expect(calls[0].prompt).toContain('"repo": "@workspace"')
    expect(calls.every((c) => c.cwd === root && c.systemAppend?.includes(WORKSPACE_RULE))).toBe(true)
    const worker = calls.find((c) => !c.readOnly)!
    expect(worker.prompt).toContain('no git worktree, commit or merge')
    if (count) expect(worker.prompt).toContain('api, web')
    const review = calls.find((c) => (c.jsonSchema as any)?.properties?.verdict)!
    expect(review.prompt).toContain('Inspect the workspace files directly')
    expect(await taskService.diff(task.id)).toBe('')
    expect(await taskService.diffSummary(task.id)).toMatchObject({ hasChanges: false })
    expect(await taskService.conflicts(task.id)).toEqual({ withMain: [], inWorktree: [] })
    expect(await taskService.resolveConflicts(task.id, 'agent')).toEqual({ conflicts: [] })
    expect(await taskService.apply(task.id)).toMatchObject({ ok: true })
    expect(await taskService.copyToMain(task.id)).toMatchObject({ ok: true, conflicts: [] })
    await taskService.requestChanges(task.id, 'Update the docs')
    await settle()
    expect(repo.getTask(task.id).column).toBe('done')
    expect(calls.filter((c) => !c.readOnly).at(-1)?.prompt).toContain('Update the docs')
    await taskService.discard(task.id)
    await taskService.remove(task.id)
    expect(readFileSync(join(root, 'docs', 'x.md'), 'utf8')).toBe('Workspace documentation\n')
    expect(existsSync(join(root, '.git'))).toBe(false)
  })

  it('splits repository and workspace work, keeping repository changes isolated', async () => {
    dispatchAnswer = { summary: 'Code and docs', assignments: [assignment('api'), assignment(WORKSPACE_TARGET)] }
    const parent = repo.createTask({ projectId: project.id, title: 'Code and docs', description: '' })
    startTask(parent.id)
    const children = (await settle()).filter((t) => t.parentId === parent.id)
    expect(children).toHaveLength(2)
    expect(children.find((t) => t.repo === WORKSPACE_TARGET)).toMatchObject({ column: 'done', runState: 'idle', worktreePath: null })
    expect(children.find((t) => t.repo === 'api')).toMatchObject({ column: 'review', runState: 'waiting' })
    expect(existsSync(join(root, 'api', 'change.txt'))).toBe(false)
    expect(existsSync(join(root, 'docs', 'x.md'))).toBe(true)
    expect(existsSync(join(root, '.git'))).toBe(false)
  })

  it('reviews workspace files again after requested fixes', async () => {
    dispatchAnswer = { summary: 'docs', assignments: [assignment(WORKSPACE_TARGET)] }
    reviewAnswer = { verdict: 'changes', summary: 'Add details', comments: ['Expand docs/x.md'] }
    let workers = 0
    workerAction = () => {
      mkdirSync(join(root, 'docs'), { recursive: true })
      writeFileSync(join(root, 'docs', 'x.md'), `Version ${++workers}`)
      if (workers === 2) reviewAnswer = { verdict: 'approve', summary: 'fixed', comments: [] }
      return ok(null, 'Updated docs/x.md\n<changed_files>["docs/x.md"]</changed_files>')
    }
    const task = repo.createTask({ projectId: project.id, title: 'Docs', description: '' })
    startTask(task.id)
    await settle()
    expect(workers).toBe(2)
    expect(repo.getTask(task.id)).toMatchObject({ column: 'done', runState: 'idle' })
    expect(readFileSync(join(root, 'docs', 'x.md'), 'utf8')).toBe('Version 2')
    expect(existsSync(join(root, '.git'))).toBe(false)
  })

  it.each(['dispatch', 'worker'] as const)('warns when the %s agent creates root .git and preserves it', async (role) => {
    dispatchAnswer = { summary: 'docs', assignments: [assignment(WORKSPACE_TARGET)] }
    const createGit = () => sh(root, 'init', '-q', '-b', 'main')
    if (role === 'dispatch') dispatchAction = createGit
    else workerAction = () => { createGit(); return ok(null, 'done') }
    const task = repo.createTask({ projectId: project.id, title: 'Docs', description: '' })
    startTask(task.id)
    await settle()
    const events = repo.listRuns(task.id).flatMap((run) => repo.listRunEvents(run.id).map((entry) => entry.event))
    expect(events).toContainEqual(expect.objectContaining({ type: 'system', text: WORKSPACE_GIT_WARNING }))
    expect(existsSync(join(root, '.git', 'HEAD'))).toBe(true)
  })
})

describe('multi-repo pipeline', () => {
  it.each(['worker', 'orchestrator'] as const)('uses a light worker for Direct tasks after repository dispatch selects %s', async (executor) => {
    dispatchAnswer = { summary: 'API copy edit', assignments: [assignment('api', { tier: 'hard', workerIndex: 0, executor, review: false })] }
    const task = repo.createTask({ projectId: project.id, title: 'Copy edit', description: 'Fix API copy', direct: true })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: 'api', direct: true, column: 'review', runState: 'waiting' })
    const runs = repo.listRuns(task.id)
    expect(runs.map((r) => r.role)).toEqual(['orchestrator', 'worker'])
    expect(runs[1].model).toBe(pickWorker(resolveWorkers(project.settings.agents.workers), 'light').worker.model)
    expect(calls.filter((c) => (c.jsonSchema as any)?.properties?.assignments)).toHaveLength(1)
    expect(calls.some((c) => (c.jsonSchema as any)?.properties?.tier)).toBe(false)
    const worker = calls.find((c) => !c.jsonSchema)!
    expect(worker.prompt).toContain('the endpoint is GET /hello')
    const notes = runs.flatMap((r) => repo.listRunEvents(r.id)).map((e) => e.event)
    expect(notes).toContainEqual(expect.objectContaining({ type: 'system', text: expect.stringContaining('Direct: repository selection still uses the dispatcher') }))
    expect(existsSync(join(root, '.git'))).toBe(false)
  })

  it('keeps Direct split children on light workers with review enabled', async () => {
    dispatchAnswer = { summary: 'Both', assignments: [assignment('api', { tier: 'hard', executor: 'orchestrator' }), assignment('web', { tier: 'standard' })] }
    const task = repo.createTask({ projectId: project.id, title: 'Small edits', description: 'Fix API and web copy', direct: true })
    startTask(task.id)
    const children = (await settle()).filter((t) => t.parentId === task.id)
    expect(children).toHaveLength(2)
    expect(repo.listRuns(task.id).map((r) => r.role)).toEqual(['orchestrator'])
    const light = pickWorker(resolveWorkers(project.settings.agents.workers), 'light').worker
    for (const child of children) {
      expect(child).toMatchObject({ direct: true, column: 'review', runState: 'waiting' })
      const runs = repo.listRuns(child.id)
      expect(runs.map((r) => r.role)).toEqual(['worker', 'reviewer'])
      expect(runs[0].model).toBe(light.model)
    }
  })

  it('keeps a Direct task on a light worker after answering the repository dispatcher', async () => {
    dispatchAnswer = { summary: '', question: 'Which repository?', assignments: [] }
    const task = repo.createTask({ projectId: project.id, title: 'Copy edit', description: 'Fix copy', direct: true })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id).runState).toBe('needs_input')
    dispatchAnswer = { summary: 'API', assignments: [assignment('api', { tier: 'hard', executor: 'orchestrator', review: false })] }
    await taskService.requestChanges(task.id, 'api')
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: 'api', direct: true, runState: 'waiting' })
    const runs = repo.listRuns(task.id)
    expect(runs.map((r) => r.role)).toEqual(['orchestrator', 'orchestrator', 'worker'])
    expect(runs[2].model).toBe(pickWorker(resolveWorkers(project.settings.agents.workers), 'light').worker.model)
  })

  it('persists the parent review opt-out on split children and their follow-ups', async () => {
    dispatchAnswer = { summary: 'Both', assignments: [assignment('api'), assignment('web')] }
    const parent = repo.createTask({ projectId: project.id, title: 'Simple edits', description: '', skipReview: true })
    startTask(parent.id)
    const children = (await settle()).filter((t) => t.parentId === parent.id)
    expect(children).toHaveLength(2)
    for (const child of children) {
      expect(child).toMatchObject({ skipReview: true, column: 'review', runState: 'waiting' })
      expect(repo.listRuns(child.id).map((r) => r.role)).toEqual(['worker'])
    }
    startTask(children[0].id, { feedback: 'Another simple edit' })
    await settle()
    expect(repo.getTask(children[0].id)).toMatchObject({ skipReview: true, column: 'review', runState: 'waiting' })
    expect(repo.listRuns(children[0].id).some((r) => r.role === 'reviewer')).toBe(false)
  })

  it.each([undefined, 'Redesign the API'])('honors split assignment choices for one run and replans review on retry/follow-up (%s)', async (feedback) => {
    dispatchAnswer = { summary: 'Both', assignments: [assignment('api', { review: false, executor: 'orchestrator' }), assignment('web')] }
    const parent = repo.createTask({ projectId: project.id, title: 'Simple API, larger web change', description: '' })
    startTask(parent.id)
    const children = (await settle()).filter((t) => t.parentId === parent.id)
    const api = children.find((t) => t.repo === 'api')!
    const web = children.find((t) => t.repo === 'web')!
    expect(api).toMatchObject({ skipReview: false, column: 'review', runState: 'waiting' })
    expect(repo.listRuns(api.id).map((r) => [r.role, r.model])).toEqual([['worker', project.settings.agents.orchestrator.model]])
    expect(web.skipReview).toBe(false)
    expect(repo.listRuns(web.id).map((r) => r.role)).toEqual(['worker', 'reviewer'])
    // The next plan can request review; only the user's opt-out survives across runs.
    startTask(api.id, { feedback })
    await settle()
    expect(repo.listRuns(api.id).map((r) => r.role)).toEqual(['worker', 'orchestrator', 'worker', 'reviewer'])
    const replanning = calls.find((c) => (c.jsonSchema as any)?.properties?.tier)!
    expect(replanning.prompt).not.toContain('AI review is disabled by the user')
    expect(repo.getTask(api.id)).toMatchObject({ skipReview: false, column: 'review', runState: 'waiting' })
  })
  it('creates, reviews, applies and follows up a new app using only its own history', async () => {
    const heads = ['api', 'web'].map((name) => sh(join(root, name), 'rev-parse', 'HEAD'))
    dispatchAnswer = { summary: 'New app', assignments: [assignment('mobile', { newRepo: true })] }
    const task = repo.createTask({ projectId: project.id, title: 'Build mobile', description: 'Create an application' })
    startTask(task.id)
    await settle()
    const ready = repo.getTask(task.id)
    expect([ready.repo, ready.runState, ready.column]).toEqual(['mobile', 'waiting', 'review'])
    const mobile = join(root, 'mobile')
    expect(await validateWorktree(mobile, ready.worktreePath!, ready.branch)).toMatchObject({ ok: true })
    expect(ready.branch).toMatch(/^aide\//)
    expect((await taskService.diffSummary(task.id)).files.map((f) => f.path)).toEqual(['change.txt'])
    expect(await taskService.diff(task.id)).toContain('+changed by worker')
    const review = calls.find((c) => (c.jsonSchema as any)?.properties?.verdict)!
    expect(review.cwd).toBe(ready.worktreePath)
    expect(review.prompt).toContain('+changed by worker')
    expect((await repoService.list(project.id)).find((r) => r.path === 'mobile')).toMatchObject({ branch: 'main', hasOrigin: false, hasCommits: true })
    expect(await taskService.apply(task.id)).toMatchObject({ ok: true })
    expect(sh(mobile, 'branch', '--show-current')).toBe('main')
    expect(sh(mobile, 'log', '--format=%s')).toBe('Build mobile\nInitial commit')
    expect(readFileSync(join(mobile, 'change.txt'), 'utf8')).toContain(ready.worktreePath)
    expect(await taskService.diff(task.id)).toContain('+changed by worker')
    await taskService.requestChanges(task.id, 'Add the next feature')
    await settle()
    const followup = repo.getTask(task.id)
    expect([followup.repo, followup.worktreePath, followup.branch, followup.runState]).toEqual(['mobile', ready.worktreePath, ready.branch, 'waiting'])
    expect((await taskService.diffSummary(task.id)).files.map((f) => f.path)).toEqual(['change.txt'])
    expect(sh(followup.worktreePath!, 'merge-base', 'HEAD', 'main')).toBe(sh(mobile, 'rev-parse', 'HEAD'))
    expect(['api', 'web'].map((name) => sh(join(root, name), 'rev-parse', 'HEAD'))).toEqual(heads)
    for (const name of ['api', 'web']) expect(existsSync(join(root, name, 'change.txt'))).toBe(false)
    expect(existsSync(join(root, '.git'))).toBe(false)
  }, 15_000)

  it.each([0, 1])('creates a new repository in a project with %i existing repositories', async (count) => {
    rmSync(join(root, 'web'), { recursive: true })
    if (!count) rmSync(join(root, 'api'), { recursive: true })
    dispatchAnswer = { summary: 'New app', assignments: [assignment('mobile', { newRepo: true })] }
    const task = repo.createTask({ projectId: project.id, title: 'Build mobile', description: '' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: 'mobile', runState: 'waiting' })
    expect(sh(join(root, 'mobile'), 'rev-list', '--count', 'main')).toBe('1')
    expect(calls[0].cwd).toBe(root)
    expect(calls.find((c) => !c.readOnly)!.prompt).toContain('just created')
    expect(existsSync(join(root, '.git'))).toBe(false)
  })

  it.each(['init', 'commit', 'worktree'] as const)('resumes the saved plan after restart following %s', async (phase) => {
    const task = repo.createTask({ projectId: project.id, title: 'Build mobile', description: '' })
    const mobile = join(root, 'mobile')
    mkdirSync(mobile)
    sh(mobile, 'init', '-q', '-b', 'main')
    if (phase !== 'init') sh(mobile, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'Initial commit')
    const wt = phase === 'worktree' ? await createWorktree(mobile, task.id, task.title) : null
    if (wt) writeFileSync(join(wt.path, 'saved.txt'), 'kept across restart\n')
    repo.updateTask(task.id, { dispatchPlan: { summary: 'Saved plan', assignments: [assignment('mobile', { newRepo: true })], question: '' }, runState: 'running' })
    getDb().$client.close()
    initDb(join(dir, 'data'))
    repo.recoverStaleRuns()
    // A new dispatch would create another name: the durable intent must win.
    dispatchAnswer = { assignments: [assignment('duplicate', { newRepo: true })] }
    startTask(task.id)
    await settle()
    const ready = repo.getTask(task.id)
    expect(ready).toMatchObject({ repo: 'mobile', runState: 'waiting', dispatchPlan: null })
    expect(sh(mobile, 'rev-list', '--count', 'main')).toBe('1')
    expect(calls.some((c) => (c.jsonSchema as any)?.properties?.assignments)).toBe(false)
    expect(existsSync(join(root, 'duplicate'))).toBe(false)
    expect(repo.listTasks(project.id)).toHaveLength(1)
    if (wt) expect(readFileSync(join(ready.worktreePath!, 'saved.txt'), 'utf8')).toBe('kept across restart\n')
  })

  it.each([
    { target: 'mobile-app', feedback: 'Use mobile-app as the new name' },
    { target: 'api', feedback: 'Use the existing api repository' },
    { target: 'api', feedback: null }
  ])('replans a collision on retry with target $target and feedback $feedback', async ({ target, feedback }) => {
    mkdirSync(join(root, 'mobile'))
    writeFileSync(join(root, 'mobile', 'mine.txt'), 'keep me')
    const task = repo.createTask({ projectId: project.id, title: 'Build mobile', description: '' })
    // A saved plan can predate a collision or come from an earlier application version.
    repo.updateTask(task.id, { dispatchPlan: { summary: 'Saved plan', assignments: [assignment('mobile', { newRepo: true })], question: '' } })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ runState: 'needs_input', dispatchPlan: null })
    expect(repo.getTask(task.id).statusText).toContain(`Prepare repository failed in ${join(root, 'mobile')}`)
    expect(repo.getTask(task.id).statusText).toContain('Send your choice in a follow-up')
    expect(repo.getTask(task.id).statusText).not.toContain('explicitly attach')
    expect(readFileSync(join(root, 'mobile', 'mine.txt'), 'utf8')).toBe('keep me')
    expect(calls).toHaveLength(0)
    dispatchAnswer = { assignments: [assignment(target, { newRepo: target !== 'api' })] }
    if (feedback) await taskService.requestChanges(task.id, feedback)
    else startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: target, runState: 'waiting', dispatchPlan: null })
    const dispatch = calls.filter((c) => (c.jsonSchema as any)?.properties?.assignments)
    expect(dispatch).toHaveLength(1)
    expect(dispatch[0].prompt).toContain('Target folder contains files')
    if (feedback) expect(dispatch[0].prompt).toContain(feedback)
    expect(readFileSync(join(root, 'mobile', 'mine.txt'), 'utf8')).toBe('keep me')
    expect(existsSync(join(root, 'mobile', '.git'))).toBe(false)
  })

  it('reconsiders interrupted preparation when the user supplies a new repository choice', async () => {
    const mobile = join(root, 'mobile')
    mkdirSync(mobile)
    sh(mobile, 'init', '-q', '-b', 'main')
    sh(mobile, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'Initial commit')
    const head = sh(mobile, 'rev-parse', 'HEAD')
    const task = repo.createTask({ projectId: project.id, title: 'Build mobile', description: '' })
    repo.updateTask(task.id, { dispatchPlan: { summary: 'Saved plan', assignments: [assignment('mobile', { newRepo: true })], question: '' }, runState: 'failed', statusText: 'Interrupted during preparation' })
    dispatchAnswer = { assignments: [assignment('api')] }
    await taskService.requestChanges(task.id, 'Use the existing api repository instead')
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: 'api', runState: 'waiting', dispatchPlan: null })
    expect(calls[0].prompt).toContain('Use the existing api repository instead')
    expect(calls[0].prompt).toContain('Interrupted during preparation')
    expect(sh(mobile, 'rev-parse', 'HEAD')).toBe(head)
    expect(sh(mobile, 'branch', '--format=%(refname:short)')).toBe('main')
  })

  it('continues after a deleted worktree using the saved branch and its history', async () => {
    dispatchAnswer = { assignments: [assignment('mobile', { newRepo: true })] }
    const task = repo.createTask({ projectId: project.id, title: 'Build mobile', description: '' })
    startTask(task.id)
    await settle()
    const first = repo.getTask(task.id)
    const head = sh(first.worktreePath!, 'rev-parse', 'HEAD')
    rmSync(first.worktreePath!, { recursive: true })
    repo.updateTask(task.id, { title: 'Renamed task' })
    startTask(task.id, { feedback: 'Continue after restart' })
    await settle()
    const ready = repo.getTask(task.id)
    expect(ready).toMatchObject({ repo: 'mobile', worktreePath: first.worktreePath, branch: first.branch, runState: 'waiting' })
    expect(sh(ready.worktreePath!, 'rev-parse', 'HEAD^')).toBe(head)
    expect(sh(join(root, 'mobile'), 'rev-list', '--count', 'main')).toBe('1')
  })

  it('does not split a completed parent into duplicate children on retry', async () => {
    dispatchAnswer = { assignments: [assignment('api'), assignment('mobile', { newRepo: true }), assignment('mobile', { newRepo: true })] }
    const task = repo.createTask({ projectId: project.id, title: 'Build app', description: '' })
    startTask(task.id)
    await settle()
    const ids = repo.listTasks(project.id).map((t) => t.id).sort()
    startTask(task.id)
    await settle()
    expect(repo.listTasks(project.id).map((t) => t.id).sort()).toEqual(ids)
    expect(ids).toHaveLength(3)
    expect(sh(join(root, 'mobile'), 'rev-list', '--count', 'main')).toBe('1')
  })

  it.each(['foreign', 'plain', 'root', 'unbound', 'branch'] as const)('preserves an old task with a %s binding and blocks workers, diff and apply', async (kind) => {
    const wt = await createWorktree(join(root, 'api'), 'old-task', 'Old task')
    const plain = join(root, 'plain')
    mkdirSync(plain)
    writeFileSync(join(plain, 'mine.txt'), 'preserve me')
    writeFileSync(join(wt.path, 'uncommitted.txt'), 'preserve me too')
    const task = repo.createTask({ projectId: project.id, title: 'Old task', description: '', repo: kind === 'root' ? '.' : kind === 'unbound' ? null : 'web' })
    repo.updateTask(task.id, { worktreePath: kind === 'plain' ? plain : wt.path, branch: ['branch', 'root', 'unbound'].includes(kind) ? 'wrong-branch' : wt.branch, ...(kind === 'branch' ? { repo: 'api' } : {}) })
    startTask(task.id, { feedback: 'Continue' })
    await settle()
    const failed = repo.getTask(task.id)
    expect(failed.runState).toBe('failed')
    expect(failed.statusText).toContain(kind === 'root' || kind === 'unbound' ? 'Resolve task repository failed' : 'Validate worktree')
    expect(failed.statusText).toContain(root)
    expect(calls).toHaveLength(0)
    await expect(taskService.diff(task.id)).rejects.toThrow(/failed/)
    await expect(taskService.apply(task.id)).rejects.toThrow(/failed/)
    expect(readFileSync(join(plain, 'mine.txt'), 'utf8')).toBe('preserve me')
    expect(readFileSync(join(wt.path, 'uncommitted.txt'), 'utf8')).toBe('preserve me too')
    expect(sh(join(root, 'api'), 'branch', '--list', wt.branch)).toContain(wt.branch)
    expect(existsSync(join(root, '.git'))).toBe(false)
  })

  it.each([null, '.'])('recovers a legacy %s binding only when Git identifies its repository and saved branch', async (binding) => {
    const wt = await createWorktree(join(root, 'api'), 'old-task', 'Old task')
    writeFileSync(join(wt.path, 'saved.txt'), 'preserved\n')
    const task = repo.createTask({ projectId: project.id, title: 'Old task', description: '', repo: binding })
    repo.updateTask(task.id, { worktreePath: wt.path, branch: wt.branch })
    startTask(task.id, { workerIndex: 0 })
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: 'api', branch: wt.branch, worktreePath: wt.path, runState: 'waiting' })
    expect(readFileSync(join(wt.path, 'saved.txt'), 'utf8')).toBe('preserved\n')
    expect(existsSync(join(root, '.git'))).toBe(false)
  })

  it('splits a task into one task per repo, each worked on and reviewed in its own repo worktree', async () => {
    dispatchAnswer = { summary: 'API and client', assignments: [assignment('api'), assignment('web', { tier: 'trivial', workerIndex: 3 })] }
    repo.updateProject(project.id, { settings: { ...project.settings, crossFamilyReview: false } })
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
    for (const child of children) {
      const prompt = workerCalls.find((c) => c.cwd === child.worktreePath)!.prompt
      expect(prompt.split(assignment(child.repo!).instructions)).toHaveLength(2)
      expect(prompt).not.toContain('<plan from="orchestrator">')
    }
    const models = repo.listRuns(children[1].id).map((r) => [r.role, r.model])
    expect(models).toEqual([['worker', project.settings.agents.workers[3].model], ['reviewer', project.settings.agents.reviewer.model]])
    expect(workerCalls.every((c) => c.systemAppend?.includes('api = server, web = frontend'))).toBe(true)
  })

  it('includes split instructions once when a fix round starts a fresh worker session', async () => {
    const apiAssignment = assignment('api')
    dispatchAnswer = { summary: 'Both repos', assignments: [apiAssignment, assignment('web', { review: false })] }
    reviewAnswer = { verdict: 'changes', summary: 'Adjust the result', comments: ['Add the missing check'] }
    let apiAttempts = 0
    workerAction = (opts) => {
      writeFileSync(join(opts.cwd, 'change.txt'), `worker run ${calls.length}\n`)
      if (opts.cwd.startsWith(join(root, 'api')) && ++apiAttempts === 2) {
        reviewAnswer = { verdict: 'approve', summary: 'fine', comments: [] }
      }
      return { ...ok(null, 'done'), sessionId: null }
    }
    const parent = repo.createTask({ projectId: project.id, title: 'Update both repos', description: '' })
    startTask(parent.id)
    const api = (await settle()).find((t) => t.parentId === parent.id && t.repo === 'api')!
    expect(api).toMatchObject({ column: 'review', runState: 'waiting' })
    const workers = calls.filter((c) => c.cwd === api.worktreePath && !c.readOnly)
    expect(workers).toHaveLength(2)
    for (const worker of workers) {
      expect(worker.resumeSessionId).toBeFalsy()
      expect(worker.prompt.split(apiAssignment.instructions)).toHaveLength(2)
      expect(worker.prompt).not.toContain('<plan from="orchestrator">')
    }
    expect(workers[1].prompt).toContain('Add the missing check')
  })

  it('generates requested images in each split child before starting its worker', async () => {
    const images = [{ path: 'assets/logo.png', prompt: 'A blue circle, flat style, square, transparent background' }]
    dispatchAnswer = { summary: 'Both repos need assets', assignments: [assignment('api', { images }), assignment('web', { images })] }
    imageAction = (opts) => {
      expect(opts.prompt).toContain('assets/logo.png')
      mkdirSync(join(opts.cwd, 'assets'))
      writeFileSync(join(opts.cwd, images[0].path), Buffer.from([137, 80, 78, 71, 0]))
    }
    workerAction = (opts) => {
      expect(existsSync(join(opts.cwd, images[0].path))).toBe(true)
      expect(opts.prompt).toContain('<generated_images>')
      expect(sh(opts.cwd, 'log', '-1', '--format=%s')).toContain('aide: generate images for')
      return ok(null, 'Used the generated logo')
    }
    const parent = repo.createTask({ projectId: project.id, title: 'Add logos', description: 'Add an image to each repo' })
    startTask(parent.id)
    const children = (await settle()).filter((t) => t.parentId === parent.id)
    expect(children).toHaveLength(2)
    for (const child of children) {
      expect(child.runState).toBe('waiting')
      expect(child.description).toContain('Images to generate:')
      expect(repo.listRuns(child.id).map((r) => r.role)).toEqual(['imageGenerator', 'worker', 'reviewer'])
    }
    expect(calls.filter((c) => c.imageGeneration)).toHaveLength(2)
  })

  it('generates images for a single dispatched assignment', async () => {
    dispatchAnswer = { summary: 'Web logo', assignments: [assignment('web', { images: [{ path: 'logo.png', prompt: 'Blue circle, square, white background' }] })] }
    imageAction = (opts) => { writeFileSync(join(opts.cwd, 'logo.png'), Buffer.from([137, 80, 78, 71, 0])) }
    const task = repo.createTask({ projectId: project.id, title: 'Logo', description: '' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id).runState).toBe('waiting')
    expect(repo.listRuns(task.id).map((r) => r.role)).toEqual(['orchestrator', 'imageGenerator', 'worker', 'reviewer'])
    expect(calls.find((c) => !c.jsonSchema && !c.imageGeneration)!.prompt).toContain('<generated_images>')
  })

  it('keeps workspace images outside repositories, including symlinked repositories, without committing', async () => {
    symlinkSync(join(root, 'api'), join(root, 'alias'))
    dispatchAnswer = { summary: 'Workspace images', assignments: [assignment(WORKSPACE_TARGET, { images: [
      { path: 'docs/cover.png', prompt: 'Square watercolor landscape on white' },
      { path: 'api/forbidden.png', prompt: 'Do not write inside a repository' },
      { path: 'alias/forbidden.png', prompt: 'Do not follow this link into a repository' }
    ] })] }
    imageAction = (opts) => {
      expect(opts.cwd).toBe(root)
      expect(opts.prompt).toContain('docs/cover.png')
      expect(opts.prompt).not.toContain('forbidden.png')
      mkdirSync(join(root, 'docs'))
      writeFileSync(join(root, 'docs/cover.png'), Buffer.from([137, 80, 78, 71, 0]))
    }
    const task = repo.createTask({ projectId: project.id, title: 'Workspace cover', description: '' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: WORKSPACE_TARGET, column: 'done', worktreePath: null })
    expect(existsSync(join(root, 'docs/cover.png'))).toBe(true)
    expect(existsSync(join(root, '.git'))).toBe(false)
    expect(existsSync(join(root, 'api/forbidden.png'))).toBe(false)
    expect(sh(join(root, 'api'), 'status', '--porcelain')).toBe('')
    expect(sh(join(root, 'web'), 'status', '--porcelain')).toBe('')
    expect(calls.find((c) => !c.jsonSchema && !c.imageGeneration)!.prompt).toContain('api/forbidden.png')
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

  it('finishes in review as waiting when the orchestrator answers directly with empty assignments', async () => {
    dispatchAnswer = { summary: 'nothing to do', assignments: [], question: '' }
    const task = repo.createTask({ projectId: project.id, title: 'Nothing', description: '' })
    startTask(task.id)
    const tasks = await settle()
    expect(tasks).toHaveLength(1)
    const t = repo.getTask(task.id)
    expect(t).toMatchObject({ column: 'review', runState: 'waiting', needsInputKind: null, dispatchPlan: null, repo: null, worktreePath: null, statusText: 'nothing to do' })
    expect(t.statusText).not.toContain('Dispatch repository failed')
    expect(calls).toHaveLength(1)
    expect(calls[0].readOnly).toBe(true)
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

  it('finishes in review as waiting in a folder without any repo when answering directly', async () => {
    dispatchAnswer = { summary: 'no repo', assignments: [], question: '' }
    const empty = join(dir, 'empty')
    mkdirSync(empty)
    const p = repo.createProject('empty', empty)
    const task = repo.createTask({ projectId: p.id, title: 'x', description: '' })
    startTask(task.id)
    for (let i = 0; i < 100 && (isRunning(task.id) || repo.getTask(task.id).runState === 'running'); i++) await new Promise((r) => setTimeout(r, 20))
    expect(repo.getTask(task.id)).toMatchObject({ column: 'review', runState: 'waiting', needsInputKind: null, dispatchPlan: null, repo: null, statusText: 'no repo' })
    expect(calls).toHaveLength(1)
  })

  it('preserves long direct answers with paths and bullets in run history and clears prior needsInputKind', async () => {
    const longAnswer = [
      'Ano. Bauhaus API ingest při úplném běhu porovná aktuální katalog s nabídkami v DB.',
      '• Běhy s `--limit`, `--sku` nebo `--query` nic nemažou; stejně tak `--dry-run`.',
      `• Detaily jsou v \`test/bauhaus_api_ingest_test.rb:69\` a \`app/services/feed_ingest/publisher.rb:282\`. ${'Ověřeno čtením kódu. '.repeat(25).trim()}`
    ].join('\n')
    dispatchAnswer = { summary: longAnswer, assignments: [], question: '' }
    const task = repo.createTask({ projectId: project.id, title: 'Check ingest', description: 'Does ingest delete missing items?' })
    repo.updateTask(task.id, { column: 'in_progress', runState: 'needs_input', needsInputKind: 'question', statusText: 'Old question?' })
    startTask(task.id)
    const tasks = await settle()
    expect(tasks).toHaveLength(1)
    const t = repo.getTask(task.id)
    expect(t).toMatchObject({ column: 'review', runState: 'waiting', needsInputKind: null, dispatchPlan: null, repo: null, worktreePath: null })
    expect(t.statusText).toContain('Ano. Bauhaus API ingest')
    expect(t.statusText).not.toContain('Dispatch repository failed')
    expect(calls).toHaveLength(1)
    const runs = repo.listRuns(task.id)
    expect(runs).toHaveLength(1)
    const events = repo.listRunEvents(runs[0].id)
    expect(events).toContainEqual(expect.objectContaining({ event: { type: 'system', text: longAnswer } }))
  })

  it('prefers non-empty question over summary when assignments are empty', async () => {
    dispatchAnswer = { summary: 'Partial findings', assignments: [], question: 'Which environment should I check?' }
    const task = repo.createTask({ projectId: project.id, title: 'Check env', description: '' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({
      column: 'in_progress',
      runState: 'needs_input',
      needsInputKind: 'question',
      statusText: 'Which environment should I check?'
    })
  })

  it.each([
    ['missing assignments', { summary: 'Looks fine' }],
    ['non-JSON output', null],
    ['blank summary', { summary: '   ', assignments: [], question: '' }],
    ['all invalid targets', { summary: 'Checked unknown', assignments: [assignment('unknown')], question: '' }]
  ])('fails when dispatch returns %s', async (_label, answer) => {
    dispatchAnswer = answer
    const task = repo.createTask({ projectId: project.id, title: 'Invalid dispatch', description: '' })
    startTask(task.id)
    await settle()
    const t = repo.getTask(task.id)
    expect(t.runState).toBe('failed')
    expect(t.statusText).toContain('did not pick any repository')
  })
})
