import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'
import type { Project } from '../src/shared/types'
import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { createAgentToolActions } from '../src/main/agentTools/actions'
import type { BridgeSession } from '../src/main/agentTools/types'
import { AgentToolError } from '../src/main/agentTools/types'
import { executeGuardedTask } from '../src/main/services/tasks'
import { operationContext } from '../src/main/services/operationContext'
import { withTaskLock } from '../src/main/services/taskLock'
import { cancelTask, isRunning, startTask } from '../src/main/orchestration/pipeline'
import { getAdapter } from '../src/main/agents/registry'
import * as compatibility from '../src/main/agentGuard/compatibility'
import * as guardScript from '../src/main/agentGuard/script'
import { configureCheckpoints } from '../src/main/chat/checkpoint'
import * as checkpoints from '../src/main/chat/checkpoint'
import { subscribe } from '../src/main/events'
import { canonicalPath } from '../src/main/git/paths'
import { checkGuardPath } from '../src/main/agentGuard/paths'

// Only the model/process boundary is fake. Task service, locks, pipeline,
// worktrees, guard preparation, scope checks and action dispatch are real.
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/chat/service', () => ({ chatHistory: () => ({ activeMessageId: null, messages: [] }) }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/sleepGuard', () => ({ setKeepAwake: vi.fn() }))

let dir: string, project: Project, session: BridgeSession, valid: boolean
let launches: { opts: AgentRunOptions; finish: (result?: Partial<AgentResult>) => void }[]
const dispatch = createAgentToolActions({ notify: () => false })
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const result = (overrides: Partial<AgentResult> = {}): AgentResult => ({ exitCode: 0, sessionId: 'fake-session', finalText: 'Done', structured: null, isError: false, cancelled: false, ...overrides })
const task = () => repo.createTask({ projectId: project.id, title: 'Change', description: 'Do the work', repo: '.', direct: true, skipReview: true })
function gate() { let release!: () => void; const promise = new Promise<void>((r) => { release = r }); return { promise, release } }
async function stopped(id: string) { await vi.waitFor(() => expect(isRunning(id)).toBe(false), { timeout: 5000 }) }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-task-guard-'))
  const root = join(dir, 'project')
  mkdirSync(root)
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'Test')
  git(root, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(root, 'README.md'), '# Base\n')
  git(root, 'add', 'README.md')
  git(root, 'commit', '-qm', 'Initial')
  initDb(join(dir, 'db'))
  configureCheckpoints(join(dir, 'checkpoints'))
  project = repo.createProject('Guarded tasks', root)
  const agent = { provider: 'claude' as const, model: 'test', tier: 'light' as const }
  project = repo.updateProject(project.id, { settings: { ...project.settings, repos: ['.'], chatMode: 'agent', projectTools: false, verifyGates: false,
    agents: { ...project.settings.agents, orchestrator: agent, workers: [agent], reviewer: agent } } })
  const messageId = repo.recordChatTurn(project.id, 'Work', agent, { source: 'user', mode: 'agent' }).at(-1)!.id
  valid = true
  session = { projectId: project.id, messageId, mode: 'agent', depth: 0, counters: {}, authorize() {
    if (!valid) throw new AgentToolError('revoked', 'Turn revoked')
  } }
  mkdirSync(join(dir, 'artifacts'))
  const artifact = join(dir, 'artifacts', 'guard.js')
  writeFileSync(artifact, '// fake process boundary, actual guard context preparation\n')
  vi.spyOn(guardScript, 'agentGuardScript').mockReturnValue(artifact)
  // Admit the fake adapter only in this test. Production's evidence matrix stays empty.
  vi.spyOn(compatibility, 'checkRuntimeGuardCompatibility').mockImplementation((provider, profile) => provider === 'claude' ? { provider, profile, cliVersion: 'test', evidence: 'fake adapter unit fixture' } : null)
  vi.spyOn(compatibility, 'requireGuardCompatibility').mockImplementation(() => {})
  launches = []
  vi.mocked(getAdapter).mockImplementation((provider) => ({ provider, run(opts) {
    if (opts.readOnly) return { result: Promise.resolve(result({ structured: { tier: 'light', workerIndex: 0, review: false, executor: 'worker', summary: 'Continue', instructions: '', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [], question: '' } })), cancel() {} }
    let finish!: (r?: Partial<AgentResult>) => void
    const pending = new Promise<AgentResult>((resolve) => { finish = (r = {}) => resolve(result(r)) })
    launches.push({ opts, finish })
    return { result: pending, cancel: () => finish({ exitCode: null, cancelled: true }) }
  } }))
})

afterEach(async () => {
  for (const t of repo.listTasks(project.id)) cancelTask(t.id)
  for (const t of repo.listTasks(project.id)) await stopped(t.id)
  configureCheckpoints(null)
  vi.restoreAllMocks()
  vi.mocked(getAdapter).mockReset()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('production guarded task executor and pipeline', () => {
  it('enables guard and registers start under the same task lock, then steers with a fresh guard', async () => {
    const t = task()
    const changed: { guard: boolean; running: boolean; lockHeld: boolean }[] = []
    let probeFinished = false
    let probe: Promise<void> | undefined
    const off = subscribe((event) => {
      if (event.type !== 'taskChanged' || event.payload.id !== t.id) return
      if (!probe) probe = withTaskLock(t.id, () => { probeFinished = true })
      changed.push({ guard: event.payload.agentGuard, running: isRunning(t.id), lockHeld: !probeFinished })
    })
    try {
      const start = await dispatch(session, 'start_task', { taskId: t.id, followUp: false }) as any
      expect(start).toMatchObject({ taskId: t.id, runState: 'running' })
    } finally { off() }
    await probe
    expect(changed).toContainEqual({ guard: true, running: false, lockHeld: true })
    expect(changed).toContainEqual({ guard: true, running: true, lockHeld: true })
    await vi.waitFor(() => expect(launches, JSON.stringify(repo.getTask(t.id))).toHaveLength(1), { timeout: 2000 })
    const first = launches[0].opts
    const context = JSON.parse(readFileSync(first.guard!.contextFile, 'utf8'))
    expect(context).toMatchObject({ roots: [canonicalPath(first.cwd)], repos: [canonicalPath(first.cwd)], allowGitCommit: true, looseSnapshot: false })
    expect(first.cwd).not.toBe(project.path)
    expect(first.codexApps).toBe(false)
    expect(checkGuardPath(join(project.path, 'README.md'), context, first.cwd).allow).toBe(false)
    expect(checkGuardPath(join(first.cwd, 'README.md'), context, first.cwd).allow).toBe(true)
    expect(repo.getTask(t.id).agentGuard).toBe(true)
    const steering = await dispatch(session, 'steer_task', { taskId: t.id, comment: 'Use the existing approach' }) as any
    expect(steering).toMatchObject({ taskId: t.id, runState: 'running' })
    await vi.waitFor(() => expect(launches, JSON.stringify(repo.getTask(t.id))).toHaveLength(2), { timeout: 2000 })
    expect(existsSync(first.guard!.contextFile)).toBe(false)
    expect(existsSync(launches[1].opts.guard!.contextFile)).toBe(true)
    expect(launches[1].opts.prompt).toContain('Use the existing approach')
    launches[1].finish()
    await stopped(t.id)
    expect(existsSync(launches[1].opts.guard!.contextFile)).toBe(false)
  })

  it.each(['start_task', 'steer_task'] as const)('re-authorizes after acquiring the real task lock (%s)', async (name) => {
    const t = task(), hold = gate(), locked = gate()
    const lock = withTaskLock(t.id, async () => { locked.release(); await hold.promise })
    await locked.promise
    const pending = dispatch(session, name, { taskId: t.id, comment: 'Continue', ...(name === 'start_task' ? { followUp: false } : {}) }).catch((e) => e)
    valid = false
    hold.release()
    await lock
    expect(await pending).toMatchObject({ code: 'revoked' })
    expect(repo.getTask(t.id).agentGuard).toBe(false)
    expect(isRunning(t.id)).toBe(false)
    expect(getAdapter).not.toHaveBeenCalled()
  })

  it('rechecks project scope under the real task lock', async () => {
    const t = task(), hold = gate(), locked = gate()
    const other = repo.createProject('Other', dir)
    const lock = withTaskLock(t.id, async () => { locked.release(); await hold.promise })
    await locked.promise
    const pending = dispatch(session, 'start_task', { taskId: t.id, followUp: false }).catch((e) => e)
    getDb().$client.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run(other.id, t.id)
    hold.release()
    await lock
    expect(await pending).toMatchObject({ code: 'forbidden' })
    expect(repo.getTask(t.id).agentGuard).toBe(false)
    expect(isRunning(t.id)).toBe(false)
  })

  it.each(['start_task', 'steer_task'] as const)('preserves the needs_input question through the real requestChanges path (%s)', async (name) => {
    const t = task()
    repo.updateTask(t.id, { runState: 'needs_input', statusText: 'Which option should I use?' })
    await dispatch(session, name, { taskId: t.id, comment: 'Use option A', ...(name === 'start_task' ? { followUp: false } : {}) })
    await vi.waitFor(() => expect(launches).toHaveLength(1), { timeout: 2000 })
    expect(launches[0].opts.prompt).toContain('You asked:')
    expect(launches[0].opts.prompt).toContain('Which option should I use?')
    expect(launches[0].opts.prompt).toContain('The user answered:')
    expect(launches[0].opts.prompt).toContain('Use option A')
    expect(launches[0].opts.guard).toBeDefined()
    launches[0].finish()
    await stopped(t.id)
  })

  it('re-authorizes between publishing the guard update and registering the pipeline', async () => {
    const t = task()
    const off = subscribe((event) => {
      if (event.type === 'taskChanged' && event.payload.id === t.id && event.payload.agentGuard) valid = false
    })
    try {
      await expect(dispatch(session, 'start_task', { taskId: t.id, followUp: false })).rejects.toMatchObject({ code: 'revoked' })
    } finally { off() }
    expect(isRunning(t.id)).toBe(false)
    expect(getAdapter).not.toHaveBeenCalled()
  })

  it('excludes unverified providers from the guarded fallback chain', async () => {
    const safe = project.settings.agents.workers[0]
    project = repo.updateProject(project.id, { settings: { ...project.settings,
      agents: { ...project.settings.agents, workers: [{ provider: 'gemini', model: 'gemini-3.8-flash-high', tier: 'light' }, safe] } } })
    const t = task()
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await vi.waitFor(() => expect(launches).toHaveLength(1), { timeout: 2000 })
    expect(vi.mocked(getAdapter).mock.calls.every(([provider]) => provider === 'claude')).toBe(true)
    expect(launches[0].opts.guard).toBeDefined()
    launches[0].finish()
    await stopped(t.id)
  })

  it('refuses an active unguarded task in the production internal service', async () => {
    const t = task()
    startTask(t.id)
    await expect(operationContext.run({ authorize: session.authorize }, () => executeGuardedTask({ projectId: project.id, taskId: t.id, operation: 'steer', comment: 'Continue' }, () => {})))
      .rejects.toMatchObject({ code: 'busy' })
    expect(repo.getTask(t.id).agentGuard).toBe(false)
    cancelTask(t.id)
    await stopped(t.id)
  })

  it('fails closed at the production compatibility gate without invoking an adapter', async () => {
    vi.mocked(compatibility.checkRuntimeGuardCompatibility).mockRestore()
    const t = task()
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await stopped(t.id)
    expect(repo.getTask(t.id)).toMatchObject({ agentGuard: true, runState: 'failed', statusText: expect.stringContaining('Agent guard unavailable') })
    expect(getAdapter).not.toHaveBeenCalled()
  })

  it('inherits protection atomically through both task creation paths', () => {
    const parent = repo.createTask({ projectId: project.id, title: 'Parent', description: '', agentGuard: true })
    const [planned] = repo.createTasks([{ projectId: project.id, parentId: parent.id, title: 'Planned', description: '', agentGuard: false }])
    const [split] = repo.splitTask(parent.id, [{ projectId: project.id, title: 'Split', description: '' }], 'Split')
    expect(planned.agentGuard).toBe(true)
    expect(split.agentGuard).toBe(true)
  })

  it('requires an authorization context even for direct internal callers', async () => {
    const t = task()
    await expect(executeGuardedTask({ projectId: project.id, taskId: t.id, operation: 'start' }, () => {})).rejects.toMatchObject({ code: 'forbidden' })
    expect(repo.getTask(t.id).agentGuard).toBe(false)
    expect(isRunning(t.id)).toBe(false)
  })

  it('promotes idle legacy children under their lock when restarting a protected parent', async () => {
    const parent = repo.createTask({ projectId: project.id, title: 'Parent', description: '', agentGuard: true })
    const child = repo.createTask({ projectId: project.id, parentId: parent.id, title: 'Child', description: '', repo: '.', direct: true, column: 'in_progress' })
    repo.updateTask(child.id, { agentGuard: false })
    await dispatch(session, 'start_task', { taskId: parent.id, followUp: false })
    await vi.waitFor(() => expect(launches).toHaveLength(1), { timeout: 2000 })
    expect(repo.getTask(child.id).agentGuard).toBe(true)
    expect(launches[0].opts.guard).toBeDefined()
    launches[0].finish()
    await stopped(parent.id)
    await stopped(child.id)
  })

  it('runs planning read-only and checkpoints before saving the plan document', async () => {
    const capture = vi.spyOn(checkpoints, 'createCheckpoints')
    const t = repo.createTask({ projectId: project.id, title: 'Plan', description: 'Write a plan', mode: 'plan' })
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await stopped(t.id)
    expect(repo.getTask(t.id)).toMatchObject({ agentGuard: true, column: 'done', runState: 'idle', documentPath: expect.any(String) })
    expect(readFileSync(join(project.path, repo.getTask(t.id).documentPath!), 'utf8')).toBe('Done\n')
    const manifest = await capture.mock.results[0].value
    expect(existsSync(manifest.manifestPath)).toBe(true)
    expect(manifest.coverage.roots).toContain(canonicalPath(project.path))
    expect(launches).toHaveLength(0)
  })

  it('does not save an uncovered plan document or create its directory', async () => {
    writeFileSync(join(project.path, '.gitignore'), 'docs/\n')
    const t = repo.createTask({ projectId: project.id, title: 'Plan', description: 'Write a plan', mode: 'plan' })
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await stopped(t.id)
    expect(repo.getTask(t.id).runState).toBe('failed')
    expect(existsSync(join(project.path, 'docs'))).toBe(false)
  })
})
