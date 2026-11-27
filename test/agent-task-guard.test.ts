import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'
import { WORKSPACE_TARGET, type Project, type RepoAssignment } from '../src/shared/types'
import { initDb, getDb, schema } from '../src/main/db'
import { registerDevice } from '../src/main/remote/devices'
import { setChatOrigin, clearChatOrigin } from '../src/main/remote/watches'
import * as repo from '../src/main/repo'
import { createAgentToolActions } from '../src/main/agentTools/actions'
import type { BridgeSession } from '../src/main/agentTools/types'
import { AgentToolError } from '../src/main/agentTools/types'
import { createGuardedTask, executeGuardedTask, updateGuardedTask } from '../src/main/services/tasks'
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
import { prepareTaskGuard } from '../src/main/orchestration/taskGuard'
import * as worktrees from '../src/main/git/worktrees'
import * as browserScript from '../src/main/browserTools/script'
import * as browserRunDir from '../src/main/browserTools/runDir'
import { BROWSER_TOOLS_SERVER } from '../src/shared/browserTools'
import * as testScript from '../src/main/testTools/script'
import * as testRunDir from '../src/main/testTools/runDir'
import { TEST_TOOLS_SERVER } from '../src/shared/testTools'

// Only the model/process boundary is fake. Task service, locks, pipeline,
// worktrees, guard preparation, scope checks and action dispatch are real.
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/chat/service', () => ({ chatHistory: () => ({ activeMessageId: null, messages: [] }) }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/sleepGuard', () => ({ setKeepAwake: vi.fn() }))
vi.mock('../src/main/power/keepAwake', () => ({ setTasksRunning: vi.fn() }))

let dir: string, project: Project, session: BridgeSession, valid: boolean
let launches: { opts: AgentRunOptions; finish: (result?: Partial<AgentResult>) => void }[]
let readLaunches: AgentRunOptions[], readResult: Partial<AgentResult> | undefined, delayCancellation: boolean
const dispatch = createAgentToolActions({ notify: () => false })
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const result = (overrides: Partial<AgentResult> = {}): AgentResult => ({ exitCode: 0, sessionId: 'fake-session', finalText: 'Done', structured: null, isError: false, cancelled: false, ...overrides })
const task = () => repo.createTask({ projectId: project.id, title: 'Change', description: 'Do the work', repo: '.', direct: true, skipReview: true })
function gate() { let release!: () => void; const promise = new Promise<void>((r) => { release = r }); return { promise, release } }
async function stopped(id: string) { await vi.waitFor(() => expect(isRunning(id)).toBe(false), { timeout: 5000 }) }
const assignment = (path: string, extra: Partial<RepoAssignment> = {}): RepoAssignment => ({
  repo: path, newRepo: false, title: `Change ${path}`, tier: 'light', workerIndex: 0, review: false,
  executor: 'worker', summary: 'Change', instructions: 'Do the work', images: [], ...extra
})

function useWorkspace() {
  const root = join(dir, 'workspace'), settings = project.settings
  mkdirSync(root)
  for (const name of ['api', 'web']) {
    const path = join(root, name)
    mkdirSync(path)
    git(path, 'init', '-q', '-b', 'main')
    git(path, 'config', 'user.name', 'Test')
    git(path, 'config', 'user.email', 'test@example.com')
    writeFileSync(join(path, 'README.md'), '# Base\n')
    git(path, 'add', '.')
    git(path, 'commit', '-qm', 'Initial')
  }
  project = repo.createProject('Workspace', root)
  project = repo.updateProject(project.id, { settings: { ...settings, repos: ['api', 'web'] } })
  session.projectId = project.id
  session.messageId = repo.recordChatTurn(project.id, 'Work', settings.agents.orchestrator, { source: 'user', mode: 'agent' }).at(-1)!.id
}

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
  readLaunches = []
  readResult = undefined
  delayCancellation = false
  vi.mocked(getAdapter).mockImplementation((provider) => ({ provider, run(opts) {
    if (opts.readOnly) {
      readLaunches.push(opts)
      return { result: Promise.resolve(result(readResult ?? { structured: { tier: 'light', workerIndex: 0, review: false, executor: 'worker', summary: 'Continue', instructions: '', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [], question: '' } })), cancel() {} }
    }
    let finish!: (r?: Partial<AgentResult>) => void
    const pending = new Promise<AgentResult>((resolve) => { finish = (r = {}) => resolve(result(r)) })
    launches.push({ opts, finish })
    return { result: pending, cancel: () => { if (!delayCancellation) finish({ exitCode: null, cancelled: true }) } }
  } }))
})

afterEach(async () => {
  for (const t of repo.listTasks(project.id)) cancelTask(t.id)
  for (const launch of launches) launch.finish({ exitCode: null, cancelled: true })
  for (const t of repo.listTasks(project.id)) await stopped(t.id)
  configureCheckpoints(null)
  vi.restoreAllMocks()
  vi.mocked(getAdapter).mockReset()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('production guarded task executor and pipeline', () => {
  it.each([true, false])('only attaches available browser and test artifacts to unguarded workers (guarded=%s)', async (guarded) => {
    const artifact = join(dir, 'artifacts', 'browserTools.js')
    const testArtifact = join(dir, 'artifacts', 'testTools.js')
    writeFileSync(artifact, '// available browser entry fixture\n')
    writeFileSync(testArtifact, '// available test runner entry fixture\n')
    vi.spyOn(browserScript, 'browserToolsScript').mockReturnValue(artifact)
    vi.spyOn(testScript, 'testToolsScript').mockReturnValue(testArtifact)
    const createBrowserRunDir = vi.spyOn(browserRunDir, 'createBrowserRunDir')
    const createTestToolsRunDir = vi.spyOn(testRunDir, 'createTestToolsRunDir')
    const t = task()
    if (guarded) await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    else startTask(t.id)
    await vi.waitFor(() => expect(launches).toHaveLength(1))
    const opts = launches[0].opts
    expect(opts.mcpServers?.some((server) => server.name === BROWSER_TOOLS_SERVER) ?? false).toBe(!guarded)
    expect(opts.mcpServers?.some((server) => server.name === TEST_TOOLS_SERVER) ?? false).toBe(!guarded)
    expect(opts.systemAppend?.includes('Browser verification:') ?? false).toBe(!guarded)
    expect(opts.systemAppend?.includes('aide_tests.run_tests') ?? false).toBe(!guarded)
    expect(opts.systemAppend ?? '').not.toContain('Playwright CLI fallback')
    expect(opts.systemAppend ?? '').not.toContain('Test runner (CLI fallback')
    if (guarded) {
      expect(opts.guard).toBeDefined()
      expect(createBrowserRunDir).not.toHaveBeenCalled()
      expect(createTestToolsRunDir).not.toHaveBeenCalled()
      expect(opts.readablePaths ?? []).toEqual([])
    } else {
      expect(createBrowserRunDir).toHaveBeenCalledOnce()
      expect(createTestToolsRunDir).toHaveBeenCalledOnce()
      const run = createBrowserRunDir.mock.results[0].value
      const tRun = createTestToolsRunDir.mock.results[0].value
      expect(opts.readablePaths).toContain(run.readableAnchor)
      expect(opts.readablePaths).toContain(tRun.readableLogAnchor)
      expect(opts.mcpServers?.find((server) => server.name === BROWSER_TOOLS_SERVER)?.args).toContain(artifact)
      expect(opts.mcpServers?.find((server) => server.name === TEST_TOOLS_SERVER)?.args).toContain(testArtifact)
    }
    launches[0].finish()
    await stopped(t.id)
  })

  it('creates and starts a protected task while holding its task lock from the first event', async () => {
    let probe: Promise<void> | undefined, probeFinished = false
    const events: { guard: boolean; running: boolean; lockHeld: boolean }[] = []
    const off = subscribe((event) => {
      if (event.type !== 'taskChanged') return
      if (!probe) probe = withTaskLock(event.payload.id, () => { probeFinished = true })
      events.push({ guard: event.payload.agentGuard, running: isRunning(event.payload.id), lockHeld: !probeFinished })
    })
    let created: any
    try {
      created = await dispatch(session, 'create_task', { title: 'Created', description: 'Work', start: true, followUp: false })
    } finally { off() }
    await probe
    expect(events).toContainEqual({ guard: true, running: false, lockHeld: true })
    expect(events).toContainEqual({ guard: true, running: true, lockHeld: true })
    await vi.waitFor(() => expect(launches).toHaveLength(1))
    expect(launches[0].opts.guard).toBeDefined()
    launches[0].finish()
    await stopped(created.taskId)
  })

  it('watches create_task results only for the phone that originated the turn', async () => {
    registerDevice({ id: 'phone', name: 'Phone', canRead: true, canControl: true })
    const input = { title: 'Created', description: 'Work', start: false, followUp: false }
    await dispatch(session, 'create_task', input)
    setChatOrigin(session.messageId, 'phone')
    try {
      const created = await dispatch(session, 'create_task', input) as { taskId: string }
      expect(getDb().select().from(schema.remoteTaskWatches).all()).toMatchObject([{ taskId: created.taskId, deviceId: 'phone' }])
    } finally { clearChatOrigin(session.messageId) }
  })

  it('protects an idle task on agent update before a later public retry', async () => {
    const t = task()
    await dispatch(session, 'update_task', { taskId: t.id, title: ' Updated ' })
    expect(repo.getTask(t.id)).toMatchObject({ title: 'Updated', agentGuard: true })
    expect(isRunning(t.id)).toBe(false)
    startTask(t.id)
    await vi.waitFor(() => expect(launches).toHaveLength(1))
    expect(launches[0].opts.guard).toBeDefined()
    launches[0].finish()
    await stopped(t.id)
  })

  it.each(['start_task', 'steer_task', 'update_task'] as const)('rejects an active unguarded task without changing it (%s)', async (name) => {
    const t = task()
    startTask(t.id)
    const input = name === 'update_task' ? { taskId: t.id, title: 'Changed' }
      : { taskId: t.id, comment: 'Continue', ...(name === 'start_task' ? { followUp: false } : {}) }
    await expect(dispatch(session, name, input)).rejects.toMatchObject({ code: 'busy' })
    expect(repo.getTask(t.id)).toMatchObject({ title: t.title, agentGuard: false })
  })

  it('does not mistake a DB flag for protection of an already running process', async () => {
    const t = task()
    startTask(t.id)
    await vi.waitFor(() => expect(launches).toHaveLength(1))
    expect(launches[0].opts.guard).toBeUndefined()
    repo.updateTask(t.id, { agentGuard: true })
    await expect(dispatch(session, 'steer_task', { taskId: t.id, comment: 'Continue' })).rejects.toMatchObject({ code: 'busy' })
    await expect(dispatch(session, 'update_task', { taskId: t.id, title: 'Changed' })).rejects.toMatchObject({ code: 'busy' })
    expect(launches).toHaveLength(1)
    expect(repo.getTask(t.id).title).toBe(t.title)
  })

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

  it.each(['start_task', 'steer_task', 'update_task'] as const)('re-authorizes after acquiring the real task lock (%s)', async (name) => {
    const t = task(), hold = gate(), locked = gate()
    const lock = withTaskLock(t.id, async () => { locked.release(); await hold.promise })
    await locked.promise
    const input = name === 'update_task' ? { taskId: t.id, title: 'Changed' }
      : { taskId: t.id, comment: 'Continue', ...(name === 'start_task' ? { followUp: false } : {}) }
    const pending = dispatch(session, name, input).catch((e) => e)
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

  it('prepares a fresh guard on a verified fallback and never falls back to an unverified provider', async () => {
    vi.mocked(compatibility.checkRuntimeGuardCompatibility).mockImplementation((provider, profile) => provider === 'claude' || provider === 'codex'
      ? { provider, profile, cliVersion: 'test', evidence: 'fake adapter unit fixture' } : null)
    project = repo.updateProject(project.id, { settings: { ...project.settings, agents: { ...project.settings.agents,
      workers: [project.settings.agents.workers[0], { provider: 'gemini', model: 'unsupported', tier: 'light' }, { provider: 'codex', model: 'fallback', tier: 'light' }] } } })
    const t = task()
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await vi.waitFor(() => expect(launches).toHaveLength(1))
    const first = launches[0].opts.guard!.contextFile
    launches[0].finish({ isError: true, rateLimited: true, errorMessage: 'Rate limit' })
    await vi.waitFor(() => expect(launches).toHaveLength(2))
    const fallback = launches[1].opts
    expect(vi.mocked(getAdapter).mock.calls.map(([provider]) => provider)).toEqual(['claude', 'codex'])
    expect(repo.getTask(t.id).agentGuard).toBe(true)
    expect(existsSync(first)).toBe(false)
    expect(fallback.guard!.contextFile).not.toBe(first)
    expect(existsSync(fallback.guard!.contextFile)).toBe(true)
    expect(fallback.resumeSessionId).toBeNull()
    expect(JSON.parse(readFileSync(fallback.guard!.contextFile, 'utf8'))).toMatchObject({ roots: [canonicalPath(fallback.cwd)], allowGitCommit: true })
    launches[1].finish({ isError: true, rateLimited: true, errorMessage: 'Rate limit' })
    await stopped(t.id)
    expect(repo.getTask(t.id)).toMatchObject({ agentGuard: true, runState: 'failed' })
    expect(launches).toHaveLength(2)
  })

  it('keeps protection on retry and on a warm-session resume after a worker question', async () => {
    const t = task()
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await vi.waitFor(() => expect(launches).toHaveLength(1))
    launches[0].finish({ isError: true, errorMessage: 'Temporary worker failure' })
    await stopped(t.id)
    expect(repo.getTask(t.id)).toMatchObject({ agentGuard: true, runState: 'failed' })
    startTask(t.id)
    await vi.waitFor(() => expect(launches).toHaveLength(2))
    expect(launches[1].opts.guard).toBeDefined()
    launches[1].finish({ finalText: '<needs_input>Which option?</needs_input>' })
    await stopped(t.id)
    expect(repo.getTask(t.id).runState).toBe('needs_input')
    await dispatch(session, 'start_task', { taskId: t.id, comment: 'Use option A', followUp: false })
    await vi.waitFor(() => expect(launches).toHaveLength(3))
    expect(launches[2].opts.resumeSessionId).toBe('fake-session')
    expect(launches[2].opts.guard).toBeDefined()
    expect(launches[2].opts.guard!.contextFile).not.toBe(launches[1].opts.guard!.contextFile)
    expect(repo.getTask(t.id).agentGuard).toBe(true)
    launches[2].finish()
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

  it('inherits guard through the real implementation split and launches only isolated children', async () => {
    useWorkspace()
    readResult = { structured: { summary: 'Both repositories', question: '', assignments: [assignment('api'), assignment('web')] } }
    const parent = repo.createTask({ projectId: project.id, title: 'Parent', description: 'Both repositories', skipReview: true })
    await dispatch(session, 'start_task', { taskId: parent.id, followUp: false })
    await vi.waitFor(() => expect(launches).toHaveLength(2), { timeout: 5000 })
    const children = repo.listTasks(project.id).filter((t) => t.parentId === parent.id)
    expect(children).toHaveLength(2)
    expect(children.every((t) => t.agentGuard)).toBe(true)
    expect(readLaunches[0]).toMatchObject({ cwd: project.path, readOnly: true, guard: expect.any(Object) })
    for (const { opts, finish } of launches) {
      const child = children.find((t) => t.worktreePath === opts.cwd)!
      expect(child).toBeDefined()
      const context = JSON.parse(readFileSync(opts.guard!.contextFile, 'utf8'))
      expect(context.roots).toEqual([canonicalPath(child.worktreePath!)])
      expect(checkGuardPath(join(project.path, child.repo!, 'README.md'), context, opts.cwd).allow).toBe(false)
      finish()
    }
    for (const t of [parent, ...children]) await stopped(t.id)
  })

  it('inherits guard through real planning child creation and protects their first worker', async () => {
    readResult = { finalText: '# Plan\n<create_tasks>[{"title":"Child","description":"Implement","tier":"light","review":false}]</create_tasks>' }
    const parent = repo.createTask({ projectId: project.id, title: 'Plan', description: 'Plan and split', mode: 'plan' })
    await dispatch(session, 'start_task', { taskId: parent.id, followUp: false })
    await stopped(parent.id)
    const children = repo.listTasks(project.id).filter((t) => t.parentId === parent.id)
    expect(children).toHaveLength(1)
    expect(children[0].agentGuard).toBe(true)
    startTask(children[0].id)
    await vi.waitFor(() => expect(launches).toHaveLength(1), { timeout: 3000 })
    expect(launches[0].opts.guard).toBeDefined()
    launches[0].finish()
    await stopped(children[0].id)
  })

  it.each([
    [WORKSPACE_TARGET, false], ['new-repository', true]
  ] as const)('rejects protected assignment %s (newRepo=%s) before worker execution', async (path, newRepo) => {
    useWorkspace()
    readResult = { structured: { summary: 'Unsupported target', question: '', assignments: [assignment(path, { newRepo })] } }
    const t = repo.createTask({ projectId: project.id, title: 'Change', description: 'Work' })
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await stopped(t.id)
    expect(repo.getTask(t.id)).toMatchObject({ agentGuard: true, runState: 'failed', statusText: expect.stringContaining('workspace and new repositories are not supported') })
    expect(launches).toHaveLength(0)
    expect(existsSync(join(project.path, '.git'))).toBe(false)
    expect(existsSync(join(project.path, 'new-repository'))).toBe(false)
  })

  it('rejects a directly assigned protected workspace worker before invoking any adapter', async () => {
    useWorkspace()
    const t = repo.createTask({ projectId: project.id, title: 'Loose files', description: 'Work', repo: WORKSPACE_TARGET })
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await stopped(t.id)
    expect(repo.getTask(t.id).runState).toBe('failed')
    expect(getAdapter).not.toHaveBeenCalled()
    expect(existsSync(join(project.path, '.git'))).toBe(false)
  })

  it('rejects a forged main-checkout binding without launching a worker or changing main', async () => {
    const t = task(), head = git(project.path, 'rev-parse', 'HEAD')
    repo.updateTask(t.id, { worktreePath: project.path, branch: 'main' })
    await expect(prepareTaskGuard({ ...repo.getTask(t.id), agentGuard: true, branch: 'aide/forged' }, project.path, 'claude', 'worker', false))
      .rejects.toThrow('only in its own worktree')
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await stopped(t.id)
    expect(repo.getTask(t.id).runState).toBe('failed')
    expect(getAdapter).not.toHaveBeenCalled()
    expect(git(project.path, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(project.path, 'README.md'), 'utf8')).toBe('# Base\n')
  })

  it('applies the same scope and worktree checks to unguarded Gemini/Cursor workers, then returns no guard', async () => {
    vi.mocked(compatibility.checkRuntimeGuardCompatibility).mockImplementation((provider, profile) =>
      ({ provider, profile, cliVersion: compatibility.UNGUARDED_CLI_VERSION, evidence: 'fixture', ownerAdmitted: true }))
    const t = task(), path = join(project.path, '.aide', 'worktrees', 'unguarded')
    git(project.path, 'worktree', 'add', '-q', '-b', 'aide/unguarded', path)
    repo.updateTask(t.id, { worktreePath: path, branch: 'aide/unguarded' })
    const bound = { ...repo.getTask(t.id), agentGuard: true }
    for (const provider of ['gemini', 'cursor'] as const) {
      await expect(prepareTaskGuard(bound, path, provider, 'worker', false)).resolves.toBeUndefined()
      // Forged main-checkout binding, a cwd outside the task worktree, a non-task branch and a workspace target are still rejected.
      await expect(prepareTaskGuard({ ...bound, worktreePath: project.path, branch: 'aide/forged' }, project.path, provider, 'worker', false))
        .rejects.toThrow('only in its own worktree')
      await expect(prepareTaskGuard(bound, project.path, provider, 'worker', false)).rejects.toThrow('only in its own worktree')
      await expect(prepareTaskGuard({ ...bound, branch: 'shared' }, path, provider, 'worker', false)).rejects.toThrow('own task worktree')
      await expect(prepareTaskGuard({ ...bound, repo: WORKSPACE_TARGET }, path, provider, 'worker', false)).rejects.toThrow('own task worktree')
      await expect(prepareTaskGuard(bound, dir, provider, 'read-only', true)).rejects.toThrow()
    }
  })

  it('retains guard artifacts until the cancelled process actually settles', async () => {
    delayCancellation = true
    const t = task()
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await vi.waitFor(() => expect(launches).toHaveLength(1))
    const file = launches[0].opts.guard!.contextFile
    cancelTask(t.id)
    expect(isRunning(t.id)).toBe(true)
    expect(existsSync(file)).toBe(true)
    launches[0].finish({ exitCode: null, cancelled: true })
    await stopped(t.id)
    expect(existsSync(file)).toBe(false)
  })

  it('rejects a non-task branch before deterministic conflict merges or commits', async () => {
    const merge = vi.spyOn(worktrees, 'mergeMainIntoWorktree'), commit = vi.spyOn(worktrees, 'commitAll')
    const t = task(), path = join(project.path, '.aide', 'worktrees', 'shared')
    git(project.path, 'worktree', 'add', '-b', 'shared', path)
    repo.updateTask(t.id, { agentGuard: true, worktreePath: path, branch: 'shared' })
    startTask(t.id, { resolveConflicts: true })
    await stopped(t.id)
    expect(repo.getTask(t.id)).toMatchObject({ runState: 'failed', statusText: expect.stringContaining('aide/ task branch') })
    expect(merge).not.toHaveBeenCalled()
    expect(commit).not.toHaveBeenCalled()
    expect(getAdapter).not.toHaveBeenCalled()
  })

  it('requires an authorization context even for direct internal callers', async () => {
    const t = task()
    await expect(executeGuardedTask({ projectId: project.id, taskId: t.id, operation: 'start' }, () => {})).rejects.toMatchObject({ code: 'forbidden' })
    expect(repo.getTask(t.id).agentGuard).toBe(false)
    expect(isRunning(t.id)).toBe(false)
    await expect(updateGuardedTask({ projectId: project.id, taskId: t.id, patch: { title: 'Changed' } }, () => {})).rejects.toMatchObject({ code: 'forbidden' })
    await expect(createGuardedTask({ projectId: project.id, title: 'Created', description: '' }, true, () => {})).rejects.toMatchObject({ code: 'forbidden' })
    expect(repo.listTasks(project.id)).toHaveLength(1)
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

  it('refuses to restart a protected parent with an active unguarded legacy child', async () => {
    const parent = repo.createTask({ projectId: project.id, title: 'Parent', description: '', agentGuard: true })
    const child = repo.createTask({ projectId: project.id, parentId: parent.id, title: 'Child', description: '', repo: '.', direct: true, column: 'in_progress' })
    repo.updateTask(child.id, { agentGuard: false })
    startTask(child.id)
    await dispatch(session, 'start_task', { taskId: parent.id, followUp: false })
    await stopped(parent.id)
    expect(repo.getTask(parent.id)).toMatchObject({ agentGuard: true, runState: 'failed', statusText: expect.stringContaining('active unguarded child') })
    expect(repo.getTask(child.id).agentGuard).toBe(false)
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

  it('snapshots the current dirty plan document before replacing it', async () => {
    const capture = vi.spyOn(checkpoints, 'createCheckpoints')
    mkdirSync(join(project.path, 'docs'))
    writeFileSync(join(project.path, 'docs', 'plan.md'), 'Uncommitted user plan\n')
    const t = repo.createTask({ projectId: project.id, title: 'Plan', description: 'Revise', mode: 'plan' })
    repo.updateTask(t.id, { documentPath: 'docs/plan.md' })
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await stopped(t.id)
    const manifest = await capture.mock.results[0].value as checkpoints.CheckpointManifest
    expect(git(project.path, 'show', `${manifest.repos[0].commit}:docs/plan.md`)).toBe('Uncommitted user plan')
    expect(readFileSync(join(project.path, 'docs', 'plan.md'), 'utf8')).toBe('Done\n')
    expect(readLaunches[0]).toMatchObject({ readOnly: true, guard: expect.any(Object) })
  })

  it('rejects a plan output directory that resolves outside the project', async () => {
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(project.path, 'docs'))
    const t = repo.createTask({ projectId: project.id, title: 'Plan', description: 'Write', mode: 'plan' })
    await dispatch(session, 'start_task', { taskId: t.id, followUp: false })
    await stopped(t.id)
    expect(repo.getTask(t.id).runState).toBe('failed')
    expect(existsSync(join(outside, `${new Date().toISOString().slice(0, 10)}-plan.md`))).toBe(false)
  })
})
