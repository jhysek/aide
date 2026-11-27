import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { AgentEvent, Project } from '../src/shared/types'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({
  emit: {
    taskChanged: vi.fn(),
    chatChanged: vi.fn(),
    chatCleared: vi.fn(),
    chatConversationChanged: vi.fn(),
    chatConversationRemoved: vi.fn(),
    chatApprovalChanged: vi.fn()
  }
}))
vi.mock('../src/main/orchestration/context', async (orig) => ({ ...await orig<typeof import('../src/main/orchestration/context')>(), loadProjectContext: vi.fn(), projectInstructions: vi.fn(() => 'Project instructions') }))
vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), isRunning: vi.fn(() => false), isGuardedTaskRunning: vi.fn(() => false) }))
vi.mock('../src/main/chat/checkpoint', () => ({ createCheckpoints: vi.fn(), diffSinceCheckpoint: vi.fn(), restoreCheckpoint: vi.fn() }))
vi.mock('../src/main/agentGuard/compatibility', async (orig) => ({ ...await orig<typeof import('../src/main/agentGuard/compatibility')>(), checkRuntimeGuardCompatibility: vi.fn(), detectCliVersion: vi.fn(() => null) }))
vi.mock('../src/main/agentGuard/script', () => ({ agentGuardScript: vi.fn() }))
vi.mock('../src/main/agentGuard/setup', () => ({ prepareGuard: vi.fn() }))
vi.mock('../src/main/agentTools/script', async (orig) => ({ ...await orig<typeof import('../src/main/agentTools/script')>(), agentToolsScript: vi.fn() }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/projectTools/script', () => ({ projectToolsScript: vi.fn(() => '/app/out/main/projectTools.js') }))
vi.mock('../src/main/projectTools/snapshot', async (orig) => {
  const actual = await orig<typeof import('../src/main/projectTools/snapshot')>()
  return {
    ...actual,
    buildProjectToolsContext: vi.fn(async (proj: Project, opts: { cwd: string; currentRepo: string | null }) => ({
      projectName: proj.name,
      projectPath: proj.path,
      isGitRepo: opts.currentRepo === '.',
      kind: 'single' as const,
      repos: [],
      hiddenRepos: [],
      currentRepo: opts.currentRepo,
      cwd: opts.cwd
    })),
    writeProjectToolsContext: vi.fn(actual.writeProjectToolsContext)
  }
})

import { saveServer } from '../src/main/mcp/registry'
import { setGlobalRoleDefaults } from '../src/main/agents/workers'
import { initAttachments } from '../src/main/attachments'
import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { emit } from '../src/main/events'
import { getAdapter } from '../src/main/agents/registry'
import { loadProjectContext } from '../src/main/orchestration/context'
import { writeProjectToolsContext } from '../src/main/projectTools/snapshot'
import { cancelAllChats, cancelChat, chatBusy, chatHistory, clearChat, configureChatRuntime, createConversation, deleteConversation, isChatTurnActive, listConversations, sendChat, startChatTurn, undoChatTurn } from '../src/main/chat/service'
import { createCheckpoints, diffSinceCheckpoint, restoreCheckpoint, type CheckpointManifest } from '../src/main/chat/checkpoint'
import { checkRuntimeGuardCompatibility } from '../src/main/agentGuard/compatibility'
import { agentGuardScript } from '../src/main/agentGuard/script'
import { prepareGuard } from '../src/main/agentGuard/setup'
import { agentToolsScript } from '../src/main/agentTools/script'
import { callBridge } from '../src/main/agentTools/client'
import { AGENT_TURN_TIMEOUT_MS, type AgentToolsContext } from '../src/shared/agentTools'
import { AgentToolsBridge } from '../src/main/agentTools/bridge'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'
import { tasks } from '../src/main/services/tasks'
import * as mcp from '../src/main/mcp/inject'
import { withChatProjectLock } from '../src/main/chat/approvals'
import { buildChatPrompt, CHAT_REPLY_LIMIT, chatHistoryForPrompt, validateChatResponse } from '../src/main/chat/prompt'
import { WORKSPACE_GIT_WARNING, WORKSPACE_RULE } from '../src/main/orchestration/workspace'
import { resetSessionUnavailableModels } from '../src/main/agents/fallback'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10))
const success = (structured: unknown): AgentResult => ({ exitCode: 0, sessionId: 'session', finalText: '', structured, isError: false, cancelled: false })
let dir: string
let project: Project
let calls: { opts: AgentRunOptions; event: (event: AgentEvent) => void; result: ReturnType<typeof deferred<AgentResult>>; cancel: ReturnType<typeof vi.fn> }[]
let manifest: CheckpointManifest
let guardCleanup: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-chat-test-'))
  initDb(dir)
  initAttachments(join(dir, 'attachments'))
  project = repo.createProject('Alpha', join(dir, 'non-git-project'))
  calls = []
  configureChatRuntime({})
  vi.mocked(isRunning).mockReturnValue(false)
  vi.mocked(checkRuntimeGuardCompatibility).mockReturnValue(null)
  vi.mocked(agentToolsScript).mockReturnValue(null)
  vi.mocked(agentGuardScript).mockReturnValue(null)
  guardCleanup = vi.fn()
  vi.mocked(prepareGuard).mockReset().mockReturnValue({ contextFile: '/private/guard.json', script: '/private/guard.js', execPath: process.execPath, codexRules: 'deny', sandboxDenyWrite: [], sandboxAllowWrite: [], cleanup: guardCleanup })
  manifest = {
    coverage: { roots: [project.path], repos: [], forbiddenRoots: ['/private'], uncoveredPaths: [], looseSnapshot: true },
    checkpoints: [{ id: 'checkpoint', expiresAt: Date.now() + 60_000 }], warnings: []
  } as unknown as CheckpointManifest
  vi.mocked(createCheckpoints).mockReset().mockResolvedValue(manifest)
  vi.mocked(diffSinceCheckpoint).mockReset().mockImplementation(async (cp, opts) => {
    const changes = [{ repo: '', path: 'edited.ts', status: 'modified' as const }]
    if (opts?.messageId) repo.setChatTurnChanges(opts.messageId, changes, cp.checkpoints)
    return { changes, changesTruncated: false, checkpoints: cp.checkpoints, historyChanges: [], warnings: [] }
  })
  vi.mocked(restoreCheckpoint).mockReset()
  vi.mocked(loadProjectContext).mockResolvedValue({ claudeMd: null, agentsMd: null, isGitRepo: false })
  vi.mocked(getAdapter).mockImplementation(() => ({ provider: 'claude', run(opts, event) {
    const call = { opts, event, result: deferred<AgentResult>(), cancel: vi.fn() }
    calls.push(call)
    return { result: call.result.promise, cancel: call.cancel }
  } }))
})
afterEach(async () => {
  vi.useRealTimers()
  cancelAllChats()
  for (const call of calls) call.result.resolve({ ...success(null), cancelled: true })
  await tick()
  vi.restoreAllMocks()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

function enableAgent() {
  project = repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent' } })
  const script = join(dir, 'agent.js')
  writeFileSync(script, '// built artifact')
  vi.mocked(agentToolsScript).mockReturnValue(script)
  vi.mocked(agentGuardScript).mockReturnValue(script)
  vi.mocked(checkRuntimeGuardCompatibility).mockImplementation((provider, profile) => ({ provider, profile, cliVersion: '1.0.0', evidence: 'test boundary only' }))
}

function bridgeContext(index = 0): AgentToolsContext {
  const file = calls[index].opts.mcpServers!.find((s) => s.name === 'aide_agent')!.env!.AIDE_AGENT_TOOLS_CONTEXT
  return JSON.parse(readFileSync(file, 'utf8'))
}

describe('Agent turn execution and finalization', () => {
  it('requires opt-in, and refuses automatic Agent triggers in Consult without consuming their ledger', () => {
    expect(() => startChatTurn(project.id, 'Work', { source: 'schedule', mode: 'agent', triggerKey: 's:1' })).toThrow('opt-in')
    expect(() => startChatTurn(project.id, 'Work', { source: 'user', mode: 'agent' })).toThrow('opt-in')
    expect(repo.listChatMessages(project.id)).toEqual([])
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(0)
    expect(chatBusy(project.id)).toBe(false)
  })

  it.each(['watch', 'follow_up'] as const)('rejects an implicit Agent %s trigger in Consult before reserving messages or budget', (source) => {
    project = repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'consult' } })
    const reserve = vi.spyOn(repo, 'reserveAutonomousChatTurn')
    expect(() => startChatTurn(project.id, 'Review outcome', { source, triggerKey: `${source}:run` })).toThrow('opt-in')
    expect(reserve).not.toHaveBeenCalled()
    expect(repo.listChatMessages(project.id)).toEqual([])
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(0)
    expect(emit.chatChanged).not.toHaveBeenCalled()
    expect(chatBusy(project.id)).toBe(false)
  })

  it.each(['watch', 'follow_up'] as const)('preserves Agent mode for an opted-in %s trigger without meta.mode', async (source) => {
    enableAgent()
    const accepted = startChatTurn(project.id, 'Review outcome', { source, triggerKey: `${source}:run` })
    expect(accepted.messages.every((message) => message.mode === 'agent')).toBe(true)
    await tick()
    expect(calls[0].opts.profile).toBe('agent')
  })

  it('reserves autonomous messages and budget atomically and rejects duplicate or over-budget triggers', async () => {
    enableAgent()
    const meta = { source: 'watch' as const, mode: 'agent' as const, triggerKey: 'task:run:review', triggerTaskIds: ['task'], depth: 1 }
    const accepted = startChatTurn(project.id, 'Review task', meta)
    expect(accepted.messages).toMatchObject([{ mode: 'agent', source: 'watch' }, { mode: 'agent', source: 'watch' }])
    expect(repo.getChatAutonomousBudget(project.id)).toMatchObject({ turns: 1, watchTaskTurns: { task: 1 } })
    expect(() => startChatTurn(project.id, 'Duplicate', meta)).toThrow('already has a running chat')
    await tick()
    calls[0].result.resolve(success({ reply: 'Reviewed', tasks: [] }))
    await tick()
    expect(() => startChatTurn(project.id, 'Duplicate', meta)).toThrow('already reserved')
    expect(chatBusy(project.id)).toBe(false)
    expect(repo.listChatMessages(project.id)).toHaveLength(2)
    const insert = getDb().$client.prepare('INSERT INTO chat_autonomous_runs (id, project_id, message_id, source, trigger_key, task_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (let i = 0; i < 49; i++) insert.run(`r${i}`, project.id, accepted.activeMessageId, 'schedule', `key${i}`, '[]', Date.now())
    expect(() => startChatTurn(project.id, 'Over budget', { source: 'schedule', triggerKey: 'fresh' })).toThrow('budget')
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(50)
    expect(repo.listChatMessages(project.id)).toHaveLength(2)
    expect(chatBusy(project.id)).toBe(false)
  })

  it.each(['provider', 'agent artifact', 'guard artifact', 'checkpoint', 'empty coverage', 'guard', 'lease', 'MCP'] as const)('fails closed with missing %s', async (missing) => {
    enableAgent()
    if (missing === 'provider') vi.mocked(checkRuntimeGuardCompatibility).mockReturnValue(null)
    if (missing === 'agent artifact') vi.mocked(agentToolsScript).mockReturnValue(null)
    if (missing === 'guard artifact') vi.mocked(agentGuardScript).mockReturnValue(null)
    if (missing === 'checkpoint') vi.mocked(createCheckpoints).mockRejectedValue(new Error('Checkpoint unavailable'))
    if (missing === 'empty coverage') vi.mocked(createCheckpoints).mockResolvedValue({ ...manifest, checkpoints: [] })
    if (missing === 'guard') vi.mocked(prepareGuard).mockImplementation(() => { throw Error('Guard unavailable') })
    if (missing === 'lease') vi.spyOn(AgentToolsBridge.prototype, 'lease').mockRejectedValue(new Error('Lease unavailable'))
    if (missing === 'MCP') vi.spyOn(mcp, 'resolveMcpForRun').mockResolvedValue({ servers: [], skipped: [], agentAllowed: [] })
    sendChat(project.id, 'Inspect')
    await tick()
    expect(calls).toHaveLength(0)
    expect(repo.listChatMessages(project.id)[1]).toMatchObject({ status: 'failed', mode: 'agent' })
    expect(chatBusy(project.id)).toBe(false)
    if (['provider', 'agent artifact', 'guard artifact'].includes(missing)) expect(createCheckpoints).not.toHaveBeenCalled()
    if (missing === 'MCP') expect(guardCleanup).toHaveBeenCalledOnce()
  })

  it('orders checkpoint, guard, lease and MCP before launching the protected agent, with inline project fallback', async () => {
    enableAgent()
    const lease = vi.spyOn(AgentToolsBridge.prototype, 'lease')
    const resolveMcp = vi.spyOn(mcp, 'resolveMcpForRun')
    vi.mocked(writeProjectToolsContext).mockImplementationOnce(() => { throw Error('Project snapshot unavailable') })
    sendChat(project.id, 'Do work')
    await tick()
    expect(calls[0].opts).toMatchObject({ profile: 'agent', readOnly: false, effort: 'high', cwd: project.path, codexApps: false, guard: expect.any(Object) })
    expect(calls[0].opts.mcpServers?.map((s) => s.name)).toEqual(['aide_agent'])
    expect(calls[0].opts.skipProjectDocs).toBeUndefined()
    expect(calls[0].opts.systemAppend).toContain('Project instructions')
    expect(calls[0].opts.systemAppend).toContain(WORKSPACE_RULE)
    expect(calls[0].opts.systemAppend).toContain('Authorized checkpoint scope')
    const order = [createCheckpoints, prepareGuard, lease, resolveMcp, getAdapter].map((fn) => vi.mocked(fn).mock.invocationCallOrder[0])
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(resolveMcp).toHaveBeenCalledWith(expect.objectContaining({ readOnly: false, agent: true }))
    calls[0].result.resolve(success({ reply: 'Done', tasks: [] }))
    await tick()
    expect(guardCleanup).toHaveBeenCalledOnce()
    expect(repo.listChatMessages(project.id)[1]).toMatchObject({ status: 'completed', changes: [{ path: 'edited.ts' }], undoable: true })
  })

  it('rejects Agent JSON tasks without duplicating a task already created through the real bridge', async () => {
    enableAgent()
    sendChat(project.id, 'Create a guarded task')
    await tick()
    const result = await callBridge(bridgeContext(), 'create_task', { title: 'Only once', description: '' })
    expect(result.ok).toBe(true)
    calls[0].result.resolve(success({ reply: 'Created', tasks: [{ title: 'Only once', description: '' }] }))
    await tick()
    expect(repo.listTasks(project.id)).toHaveLength(1)
    expect(repo.listTasks(project.id)[0]).toMatchObject({ title: 'Only once', agentGuard: true })
    expect(repo.listChatMessages(project.id)[1]).toMatchObject({ status: 'failed', createdTaskIds: [], actions: [{ tool: 'create_task', ok: true }] })
    expect(repo.listChatMessages(project.id)[1].error).toContain('tasks:[]')
  })

  it('keeps Stop busy until process exit, authorized operations, diff and cleanup finish, then calls settled', async () => {
    enableAgent()
    const operation = deferred<boolean>()
    const started = deferred<void>()
    const diff = deferred<Awaited<ReturnType<typeof diffSinceCheckpoint>>>()
    const settled = vi.fn(async () => {
      expect(chatBusy(project.id)).toBe(false)
      expect(guardCleanup).toHaveBeenCalledOnce()
      // The callback can acquire the executor gate after cleanup, without deadlocking.
      await withChatProjectLock(project.id, async () => {})
    })
    configureChatRuntime({ settled, notify: () => { started.resolve(); return operation.promise } })
    vi.mocked(diffSinceCheckpoint).mockReturnValue(diff.promise)
    const id = sendChat(project.id, 'Work').activeMessageId!
    await tick()
    const ctx = bridgeContext()
    const pending = callBridge(ctx, 'notify_user', { message: 'Review ready' })
    await started.promise
    cancelChat(project.id, id)
    expect(isChatTurnActive(project.id, id)).toBe(false)
    expect(calls[0].cancel).toHaveBeenCalledOnce()
    expect((await callBridge(ctx, 'create_task', { title: 'Late', description: '' })).ok).toBe(false)
    expect(chatBusy(project.id)).toBe(true)
    expect(() => sendChat(project.id, 'Too soon')).toThrow('already has a running chat')
    await expect(undoChatTurn(id)).rejects.toMatchObject({ code: 'busy' })
    calls[0].result.resolve(success({ reply: 'Late response', tasks: [] }))
    await tick()
    expect(diffSinceCheckpoint).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    operation.resolve(true)
    await pending
    await tick()
    expect(repo.getChatMessage(id)?.actions).toMatchObject([{ tool: 'notify_user', ok: true }])
    expect(diffSinceCheckpoint).toHaveBeenCalledOnce()
    expect(chatBusy(project.id)).toBe(true)
    expect(guardCleanup).not.toHaveBeenCalled()
    diff.resolve({ changes: [], changesTruncated: false, checkpoints: manifest.checkpoints, warnings: ['Finalization warning'], historyChanges: [] })
    await tick()
    expect(settled).toHaveBeenCalledOnce()
    expect(repo.getChatMessage(id)).toMatchObject({ status: 'cancelled', error: 'Stopped by you.', activity: expect.arrayContaining([expect.objectContaining({ text: 'Finalization warning' })]) })
  })

  it('retains the reservation when Stop races with finalization and still cleans up on diff failure', async () => {
    enableAgent()
    const diff = deferred<Awaited<ReturnType<typeof diffSinceCheckpoint>>>()
    vi.mocked(diffSinceCheckpoint).mockReturnValue(diff.promise)
    const id = sendChat(project.id, 'Work').activeMessageId!
    await tick()
    calls[0].result.resolve(success({ reply: 'Done', tasks: [] }))
    await tick()
    expect(isChatTurnActive(project.id, id)).toBe(false)
    expect(chatBusy(project.id)).toBe(true)
    cancelChat(project.id)
    diff.reject(new Error('Diff failed'))
    await tick()
    expect(chatBusy(project.id)).toBe(false)
    expect(guardCleanup).toHaveBeenCalledOnce()
    expect(repo.getChatMessage(id)).toMatchObject({ status: 'cancelled', undoable: false })
    expect(repo.getChatMessage(id)?.activity.at(-1)?.text).toContain('Could not determine turn changes')
  })

  it('does not launch after opt-in is withdrawn while context loads', async () => {
    enableAgent()
    const context = deferred<Awaited<ReturnType<typeof loadProjectContext>>>()
    vi.mocked(loadProjectContext).mockReturnValue(context.promise)
    const id = sendChat(project.id, 'Work').activeMessageId!
    await tick()
    repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'consult' } })
    context.resolve({ agentsMd: null, claudeMd: null, isGitRepo: false })
    await tick()
    expect(calls).toHaveLength(0)
    expect(repo.getChatMessage(id)).toMatchObject({ status: 'failed', error: 'Agent turn is no longer authorized' })
  })

  it('waits for checkpoint preparation after Stop and finalizes it without launching a process', async () => {
    enableAgent()
    const checkpoint = deferred<CheckpointManifest>()
    vi.mocked(createCheckpoints).mockReturnValue(checkpoint.promise)
    const id = sendChat(project.id, 'Work').activeMessageId!
    await tick()
    cancelChat(project.id, id)
    expect(chatBusy(project.id)).toBe(true)
    checkpoint.resolve(manifest)
    await tick()
    expect(calls).toHaveLength(0)
    expect(prepareGuard).not.toHaveBeenCalled()
    expect(diffSinceCheckpoint).toHaveBeenCalledOnce()
    expect(repo.getChatMessage(id)).toMatchObject({ status: 'cancelled', changes: [{ path: 'edited.ts' }] })
    expect(chatBusy(project.id)).toBe(false)
  })

  it('rechecks opt-in for bridge calls during an active turn', async () => {
    enableAgent()
    sendChat(project.id, 'Work')
    await tick()
    const ctx = bridgeContext()
    repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'consult' } })
    expect(await callBridge(ctx, 'create_task', { title: 'Denied', description: '' })).toMatchObject({ ok: false, error: { code: 'revoked' } })
    expect(repo.listTasks(project.id)).toHaveLength(0)
  })

  it('distinguishes the 30 minute timeout from user Stop and waits for process exit', async () => {
    enableAgent()
    const id = sendChat(project.id, 'Work').activeMessageId!
    // Real setup and socket I/O; fake only the turn deadline.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(AGENT_TURN_TIMEOUT_MS)
    expect(calls[0].cancel).toHaveBeenCalledOnce()
    expect(chatBusy(project.id)).toBe(true)
    cancelChat(project.id) // Stop must not overwrite the timeout cause.
    vi.useRealTimers()
    calls[0].result.resolve({ ...success(null), cancelled: true })
    await tick()
    expect(repo.getChatMessage(id)).toMatchObject({ status: 'failed', error: 'Agent turn timed out after 30 minutes.' })
    expect(chatBusy(project.id)).toBe(false)
  })

  it('shares limits and replays actual actions, task state and approvals across fallbacks', async () => {
    enableAgent()
    sendChat(project.id, 'Prepare work')
    await tick()
    const firstCtx = bridgeContext()
    const first = await callBridge(firstCtx, 'create_task', { title: 'Existing guarded work', description: '' })
    expect(first.ok).toBe(true)
    const id = chatHistory(project.id).activeMessageId!
    const approval = repo.createChatApproval({ projectId: project.id, messageId: id, title: 'Commit', reason: 'Ready', action: { kind: 'repo_commit', repo: '.', message: 'Done', files: ['file.ts'] }, preview: 'file.ts', fingerprint: 'secret' })
    // Exhaust create_task's remaining allowance before the first CLI hits quota.
    for (let i = 1; i < 20; i++) expect((await callBridge(firstCtx, 'create_task', { title: `Task ${i}`, description: '' })).ok).toBe(true)
    calls[0].result.resolve({ ...success(null), isError: true, rateLimited: true, errorMessage: 'Usage limit' })
    await tick()
    expect(calls).toHaveLength(2)
    expect(calls[1].opts.prompt).toContain('Existing guarded work')
    expect(calls[1].opts.prompt).toContain(approval.id)
    expect(calls[1].opts.prompt).toContain('create_task completed')
    expect(calls[1].opts.prompt).not.toContain('secret')
    expect((await callBridge(firstCtx, 'list_tasks', {})).ok).toBe(false)
    const refused = await callBridge(bridgeContext(1), 'create_task', { title: 'Over limit', description: '' })
    expect(refused).toMatchObject({ ok: false, error: { code: 'limit' } })
    calls[1].result.resolve(success({ reply: 'Work already prepared; approval pending.', tasks: [] }))
    await tick()
    expect(repo.listTasks(project.id)).toHaveLength(20)
    expect(createCheckpoints).toHaveBeenCalledOnce()
    expect(repo.getChatMessage(id)).toMatchObject({ status: 'completed', actions: expect.arrayContaining([expect.objectContaining({ tool: 'create_task', ok: true })]) })
  })

  it('switches back to a provider whose limit has reset once the rest of the chain is exhausted', async () => {
    resetSessionUnavailableModels()
    let offset = 0
    const realNow = Date.now.bind(Date)
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    const limit = (errorMessage: string): AgentResult => ({ ...success(null), exitCode: 1, isError: true, errorMessage })
    sendChat(project.id, 'Hello')
    await tick()
    const id = chatHistory(project.id).activeMessageId!
    const models = () => calls.map((c) => c.opts.model)
    expect(models()).toEqual(['claude-opus-5-5'])
    calls[0].result.resolve(limit('Usage limit reached · resets in 1m'))
    await tick()
    calls[1].result.resolve(limit('Usage limit reached'))
    await tick()
    calls[2].result.resolve(limit('RESOURCE_EXHAUSTED: Quota exceeded'))
    await tick()
    expect(models()).toEqual(['claude-opus-5-5', 'gpt-6.1-sol', 'gemini-4-neon-high', 'composer-2.5'])
    offset = 2 * 60_000
    calls[3].result.resolve(limit('Cursor usage limit reached'))
    await tick()
    expect(models()).toHaveLength(5)
    expect(models()[4]).toBe('claude-opus-5-5')
    calls[4].result.resolve(success({ reply: 'Back on Opus', tasks: [] }))
    await tick()
    expect(repo.getChatMessage(id)).toMatchObject({ status: 'completed' })
    expect(JSON.stringify(repo.getChatMessage(id))).toContain('usage limit has reset, switching back')
  })

  it('serializes Undo and rejects active approval or task executors', async () => {
    const id = repo.recordChatTurn(project.id, 'Work', project.settings.agents.orchestrator)[1].id
    repo.endChatTurn(id, 'failed', 'Failed')
    const approval = repo.createChatApproval({ projectId: project.id, messageId: id, title: 'Command', reason: 'Run', action: { kind: 'command', command: 'check', cwd: '', timeoutSec: 10 }, preview: 'check', fingerprint: 'secret' })
    repo.transitionChatApproval(approval.id, 'pending', 'running')
    await expect(undoChatTurn(id)).rejects.toMatchObject({ code: 'busy' })
    repo.transitionChatApproval(approval.id, 'running', 'succeeded')
    repo.createTask({ projectId: project.id, title: 'Executor', description: '' })
    vi.mocked(isRunning).mockReturnValue(true)
    await expect(undoChatTurn(id)).rejects.toMatchObject({ code: 'busy' })
    vi.mocked(isRunning).mockReturnValue(false)
    const restored = deferred<Awaited<ReturnType<typeof restoreCheckpoint>>>()
    vi.mocked(restoreCheckpoint).mockReturnValue(restored.promise)
    const undo = undoChatTurn(id)
    expect(chatBusy(project.id)).toBe(true)
    expect(() => sendChat(project.id, 'During Undo')).toThrow('already has a running chat')
    await expect(undoChatTurn(id)).rejects.toMatchObject({ code: 'busy' })
    restored.resolve({ ok: true, message: repo.getChatMessage(id)!, restored: [] })
    await expect(undo).resolves.toMatchObject({ id })
    expect(chatBusy(project.id)).toBe(false)
    vi.mocked(restoreCheckpoint).mockResolvedValue({ ok: false, reason: 'busy', error: 'Executor started during restore validation', partial: false, restored: [], failed: [] })
    await expect(undoChatTurn(id)).rejects.toMatchObject({ code: 'busy' })
  })

  it('refuses Undo when a workspace task starts during asynchronous Git checkpoint validation', async () => {
    const checkpoints = await vi.importActual<typeof import('../src/main/chat/checkpoint')>('../src/main/chat/checkpoint')
    const checkout = join(project.path, 'app')
    mkdirSync(checkout, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout, stdio: 'pipe' })
    git('init', '-q', '-b', 'main')
    writeFileSync(join(checkout, 'code.ts'), 'before repo edit')
    git('add', 'code.ts')
    git('-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', 'commit', '-qm', 'Initial')
    const looseFile = join(project.path, 'notes.txt')
    writeFileSync(looseFile, 'before workspace edit')
    project = repo.updateProject(project.id, { settings: { ...project.settings, repos: ['app'] } })
    const checkpoint = await checkpoints.createCheckpoints(project, { storageDir: join(dir, 'checkpoints') })
    const id = repo.recordChatTurn(project.id, 'Edit', project.settings.agents.orchestrator)[1].id
    writeFileSync(join(checkout, 'code.ts'), 'turn repo edit')
    writeFileSync(looseFile, 'turn workspace edit')
    await checkpoints.diffSinceCheckpoint(checkpoint, { messageId: id })
    repo.completeChatTurn(id, 'Done', [])
    const task = repo.createTask({ projectId: project.id, title: 'Workspace executor', description: '', repo: '@workspace' })
    const started = deferred<void>()
    let running = false
    vi.mocked(isRunning).mockImplementation((taskId) => taskId === task.id && running)
    vi.mocked(startTask).mockImplementation(() => {
      running = true
      writeFileSync(looseFile, 'active task edit')
    })
    let checks = 0
    vi.mocked(restoreCheckpoint).mockImplementation((messageId, options) => checkpoints.restoreCheckpoint(messageId, {
      ...options,
      assertCanRestore() {
        checks++
        options?.assertCanRestore?.()
        if (checks === 1) queueMicrotask(() => { void tasks.start(task.id).then(() => started.resolve(), started.reject) })
      }
    }))
    await expect(undoChatTurn(id)).rejects.toMatchObject({ code: 'busy' })
    await started.promise
    expect(startTask).toHaveBeenCalledWith(task.id, undefined)
    expect(checks).toBe(2)
    expect(readFileSync(looseFile, 'utf8')).toBe('active task edit')
    expect(readFileSync(join(checkout, 'code.ts'), 'utf8')).toBe('turn repo edit')
    expect(repo.getChatMessage(id)?.undoneAt).toBeNull()
    expect(chatBusy(project.id)).toBe(false)
  })
})

describe('project chat lifecycle and persistence', () => {
  it('injects project MCP connections allowed for chat and logs their names', async () => {
    saveServer({ id: '', name: 'docs', transport: 'http', url: 'https://docs.example/mcp', auth: { kind: 'none' }, enabledByDefault: true, allowReadOnlyRoles: true, allowAgent: false })
    saveServer({ id: '', name: 'workers', transport: 'http', url: 'https://workers.example/mcp', auth: { kind: 'none' }, enabledByDefault: true, allowReadOnlyRoles: false, allowAgent: false })
    sendChat(project.id, 'Look up the docs')
    await tick()
    expect(calls[0].opts.mcpServers?.map((server) => server.name)).toContain('docs')
    expect(calls[0].opts.mcpServers?.map((server) => server.name)).not.toContain('workers')
    expect(chatHistory(project.id).messages.at(-1)?.activity).toContainEqual(expect.objectContaining({ text: expect.stringContaining('docs') }))
    calls[0].result.resolve(success({ reply: 'Found them', tasks: [] }))
    await tick()
  })

  it('skips per-run MCP and aide_project instructions when chat uses gemini', async () => {
    saveServer({ id: '', name: 'docs', transport: 'http', url: 'https://docs.example/mcp', auth: { kind: 'none' }, enabledByDefault: true, allowReadOnlyRoles: true, allowAgent: false })
    repo.updateProject(project.id, { settings: { ...project.settings, chatAgent: { provider: 'gemini', model: 'gemini-4-neon-high' } } })
    sendChat(project.id, 'Look up the docs')
    await tick()
    expect(calls[0].opts.mcpServers).toBeUndefined()
    expect(calls[0].opts.prompt).not.toContain('aide_project')
    const activityTexts = chatHistory(project.id).messages.at(-1)?.activity?.map((a) => a.text) ?? []
    expect(activityTexts.some((t) => t.startsWith('MCP servers:'))).toBe(false)
    expect(activityTexts.some((t) => t.includes('MCP server "docs" skipped'))).toBe(true)
    calls[0].result.resolve(success({ reply: 'Looked locally', tasks: [] }))
    await tick()
  })

  it.each(['success', 'error', 'cancelled'] as const)('warns about root .git after a %s chat run without deleting metadata', async (outcome) => {
    mkdirSync(project.path)
    sendChat(project.id, 'Inspect the workspace')
    await tick()
    mkdirSync(join(project.path, '.git'))
    writeFileSync(join(project.path, '.git', 'keep'), 'user data')
    if (outcome === 'cancelled') cancelChat(project.id)
    if (outcome === 'error') calls[0].result.reject(new Error('agent failed'))
    else calls[0].result.resolve({ ...success({ reply: 'Done', tasks: [] }), cancelled: outcome === 'cancelled' })
    await tick()
    const message = chatHistory(project.id).messages.at(-1)!
    expect(message.activity).toContainEqual(expect.objectContaining({ kind: 'error', text: WORKSPACE_GIT_WARNING }))
    expect(existsSync(join(project.path, '.git', 'keep'))).toBe(true)
  })

  it.each(['codex', 'openrouter'] as const)('persists a separate %s chat model per project and uses its provider and model for new turns', async (provider) => {
    const agents = structuredClone(project.settings.agents)
    const selected = { provider, model: provider === 'openrouter' ? 'vendor/model:exact' : 'gpt-6.1-sol', label: 'Selected model' }
    repo.updateProject(project.id, { settings: { ...project.settings, chatAgent: selected } })
    getDb().$client.close()
    initDb(dir)
    expect(repo.getProject(project.id).settings.chatAgent).toEqual(selected)
    expect(repo.getProject(project.id).settings.agents).toEqual(agents)

    const accepted = sendChat(project.id, 'Hello with the selected model')
    expect(accepted.messages.every((m) => m.provider === selected.provider && m.model === selected.model)).toBe(true)
    await tick()
    expect(getAdapter).toHaveBeenNthCalledWith(1, selected.provider)
    expect(calls[0].opts).toMatchObject({ model: selected.model, readOnly: true, webSearch: true, effort: 'medium' })

    const other = repo.createProject('Other project', '/other')
    sendChat(other.id, 'Hello with the project default')
    await tick()
    expect(getAdapter).toHaveBeenNthCalledWith(2, other.settings.agents.orchestrator.provider)
    expect(calls[1].opts.model).toBe(other.settings.agents.orchestrator.model)
    expect(calls[1].opts.effort).toBe('medium')
    expect(repo.getProject(other.id).settings.chatAgent).toBeUndefined()
  })

  it('uses updated global orchestrator default for new projects when chatAgent is unset without altering existing projects', async () => {
    const newDefault = { provider: 'gemini' as const, model: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' }
    setGlobalRoleDefaults({
      orchestrator: newDefault,
      reviewer: project.settings.agents.reviewer
    })
    const created = repo.createProject('With global default', '/with-global-default')
    sendChat(created.id, 'Use global orchestrator default')
    sendChat(project.id, 'Existing project keeps its orchestrator')
    await tick()
    expect(getAdapter).toHaveBeenNthCalledWith(1, newDefault.provider)
    expect(calls[0].opts.model).toBe(newDefault.model)
    expect(getAdapter).toHaveBeenNthCalledWith(2, project.settings.agents.orchestrator.provider)
    expect(calls[1].opts.model).toBe(project.settings.agents.orchestrator.model)
  })

  it('keeps an accepted turn on its selected model and applies a model change to the next turn', async () => {
    const selected = { provider: 'codex' as const, model: 'gpt-6.1-sol' }
    repo.updateProject(project.id, { settings: { ...project.settings, chatAgent: selected } })
    sendChat(project.id, 'Remember this question')
    const next = { provider: 'claude' as const, model: 'claude-sonnet-5-5' }
    repo.updateProject(project.id, { settings: { ...project.settings, chatAgent: next } })
    await tick()
    expect(getAdapter).toHaveBeenNthCalledWith(1, selected.provider)
    expect(calls[0].opts.model).toBe(selected.model)
    calls[0].result.resolve(success({ reply: 'I remember it.', tasks: [] }))
    await tick()

    sendChat(project.id, 'Follow up using the new model')
    await tick()
    expect(getAdapter).toHaveBeenNthCalledWith(2, next.provider)
    expect(calls[1].opts.model).toBe(next.model)
    expect(calls[1].opts.prompt).toContain('Remember this question')
    expect(calls[1].opts.prompt).toContain('I remember it.')
    expect(repo.listChatMessages(project.id).map((m) => m.model)).toEqual([
      selected.model, selected.model, next.model, next.model
    ])
  })

  it('acknowledges and reserves before async work, prevents duplicates, and allows other projects', async () => {
    const context = deferred<Awaited<ReturnType<typeof loadProjectContext>>>()
    vi.mocked(loadProjectContext).mockReturnValue(context.promise)
    const accepted = sendChat(project.id, 'Hello')
    expect(accepted.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(chatHistory(project.id).activeMessageId).toBe(accepted.activeMessageId)
    expect(() => sendChat(project.id, 'Again')).toThrow('already has a running chat')
    const other = repo.createProject('Beta', '/beta')
    expect(sendChat(other.id, 'Other').messages.every((m) => m.projectId === other.id)).toBe(true)
    await tick()
    expect(calls).toHaveLength(0)
    context.resolve({ claudeMd: null, agentsMd: null, isGitRepo: false })
    await tick()
    expect(calls).toHaveLength(2)
    expect(calls[0].opts).toMatchObject({ cwd: project.path, readOnly: true, webSearch: true, model: project.settings.agents.orchestrator.model })
    expect(calls[0].opts.systemAppend).toBe(WORKSPACE_RULE)
    expect(calls[0].opts.skipProjectDocs).toBe(true)
  })

  it('names guidance files and docs in the prompt without inlining their contents', async () => {
    mkdirSync(join(project.path, 'docs'), { recursive: true })
    vi.mocked(loadProjectContext).mockResolvedValue({ claudeMd: 'CLAUDE BODY TEXT', agentsMd: 'AGENTS BODY TEXT', isGitRepo: true })
    sendChat(project.id, 'How is this project organised?')
    await tick()
    const { prompt, systemAppend, skipProjectDocs } = calls[0].opts
    expect(prompt).toContain('Project guidance files (read them with your tools when relevant): AGENTS.md, CLAUDE.md, docs/')
    expect(prompt).not.toContain('BODY TEXT')
    expect(systemAppend).toBeUndefined()
    expect(skipProjectDocs).toBe(true)
    calls[0].result.resolve(success({ reply: 'Like this', tasks: [] }))
    await tick()
  })

  it('restores inline/native project context when snapshot creation fails without altering task authorization', async () => {
    vi.mocked(writeProjectToolsContext).mockImplementationOnce(() => {
      throw new Error('snapshot write failed')
    })
    vi.mocked(loadProjectContext).mockResolvedValue({ claudeMd: 'CLAUDE BODY', agentsMd: 'AGENTS BODY', isGitRepo: true })
    sendChat(project.id, 'Explain repo layout')
    await tick()
    expect(calls[0].opts.skipProjectDocs).toBeUndefined()
    expect(calls[0].opts.systemAppend).toBe('Project instructions')
    expect(calls[0].opts.prompt).not.toContain('aide_project')
    expect(chatHistory(project.id).messages.at(-1)?.activity).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('Built-in project tools unavailable') })
    )
    calls[0].result.resolve(success({ reply: 'Explained', tasks: [] }))
    await tick()
    expect(repo.listTasks(project.id)).toEqual([])
  })

  it('creates normal Backlog tasks once, only from the validated final result', async () => {
    const { activeMessageId } = sendChat(project.id, 'Create tasks to fix the bug')
    await tick()
    const response = { reply: 'Here is the work to do.', tasks: [{ title: ' Fix bug ', description: 'Reproduce and fix it' }] }
    calls[0].event({ type: 'text', text: JSON.stringify(response) })
    calls[0].event({ type: 'result', text: JSON.stringify(response), isError: false })
    calls[0].event({ type: 'result', text: JSON.stringify(response), isError: false })
    expect(repo.listTasks(project.id)).toEqual([])
    calls[0].result.resolve(success(response))
    await tick()
    const [task] = repo.listTasks(project.id)
    expect(task).toMatchObject({ title: 'Fix bug', projectId: project.id, column: 'backlog', runState: 'idle', worktreePath: null })
    expect(emit.taskChanged).toHaveBeenCalledExactlyOnceWith(task)
    expect(chatHistory(project.id)).toMatchObject({ activeMessageId: null })
    const reply = repo.listChatMessages(project.id)[1]
    expect(reply).toMatchObject({ id: activeMessageId, status: 'completed', content: response.reply, createdTaskIds: [task.id] })
    expect(reply.content).not.toContain('"tasks"')
    expect(repo.completeChatTurn(activeMessageId!, response.reply, response.tasks)).toBeUndefined()
    calls[0].event({ type: 'tool', name: 'late', input: 'ignored' })
    expect(repo.listTasks(project.id)).toHaveLength(1)
    getDb().$client.close()
    initDb(dir)
    expect(repo.listChatMessages(project.id)[1]).toEqual(reply)
  })

  it('saves ordinary replies without tasks and replays prior context on follow-up', async () => {
    sendChat(project.id, 'Remember the file foo.ts')
    await tick()
    calls[0].result.resolve({ ...success(null), finalText: JSON.stringify({ reply: 'I found foo.ts.', tasks: [] }) })
    await tick()
    expect(repo.listTasks(project.id)).toHaveLength(0)
    sendChat(project.id, 'What did I mention?')
    await tick()
    expect(calls[1].opts.prompt).toContain('Remember the file foo.ts')
    expect(calls[1].opts.prompt).toContain('I found foo.ts.')
    expect(calls[1].opts.prompt).toContain('What did I mention?')
    expect(calls[1].opts.resumeSessionId).toBeUndefined()
  })

  it('retains the detailed user request when retrying a failed reply', async () => {
    const request = 'Read src/main/repo.ts and explain how task ordering is persisted.'
    sendChat(project.id, request)
    await tick()
    calls[0].result.resolve({ ...success(null), isError: true, errorMessage: 'Connection lost' })
    await tick()
    sendChat(project.id, 'Try again')
    await tick()
    expect(calls[1].opts.prompt).toContain(request)
    expect(calls[1].opts.prompt).toContain('Try again')
    expect(calls[1].opts.prompt).not.toContain('Connection lost')
  })

  it('rolls back all tasks if an action insert fails before completion', async () => {
    getDb().$client.exec(`CREATE TRIGGER fail_chat_task BEFORE INSERT ON tasks
      WHEN NEW.title = 'fail' BEGIN SELECT RAISE(ABORT, 'simulated insert failure'); END`)
    sendChat(project.id, 'Create two tasks')
    await tick()
    calls[0].result.resolve(success({ reply: 'Proposed tasks', tasks: [
      { title: 'first', description: '' }, { title: 'fail', description: '' }
    ] }))
    await tick()
    expect(repo.listTasks(project.id)).toEqual([])
    expect(emit.taskChanged).not.toHaveBeenCalled()
    expect(repo.listChatMessages(project.id)[1]).toMatchObject({ status: 'failed', createdTaskIds: [], content: '' })
  })

  it.each([
    { reply: 'Bad', tasks: [{ title: '', description: 'bad' }] },
    { reply: 'Bad', tasks: [{ title: 'Valid first', description: '' }, { title: 'Wrong project', description: '', projectId: 'other' }] },
    { reply: 'Bad', tasks: [], deleteProject: true },
    { reply: '', tasks: [] },
    null
  ])('rejects an entire invalid response without partial actions: %j', async (response) => {
    sendChat(project.id, 'Create tasks')
    await tick()
    calls[0].result.resolve(success(response))
    await tick()
    expect(repo.listTasks(project.id)).toHaveLength(0)
    expect(emit.taskChanged).not.toHaveBeenCalled()
    expect(repo.listChatMessages(project.id)[1]).toMatchObject({ status: 'failed', content: '', createdTaskIds: [] })
    expect(chatHistory(project.id).activeMessageId).toBeNull()
  })

  it.each(['failure', 'rejection', 'cancelled'] as const)('does not execute actions on provider %s and releases the turn', async (mode) => {
    sendChat(project.id, 'Create a task')
    await tick()
    const result = success({ reply: 'Done', tasks: [{ title: 'Must not exist', description: '' }] })
    if (mode === 'rejection') calls[0].result.reject(new Error('Authentication required'))
    else calls[0].result.resolve({ ...result, isError: true, cancelled: mode === 'cancelled', errorMessage: 'Provider failed' })
    await tick()
    expect(repo.listTasks(project.id)).toHaveLength(0)
    expect(repo.listChatMessages(project.id)[1].status).toBe(mode === 'cancelled' ? 'cancelled' : 'failed')
    expect(() => sendChat(project.id, 'Try again')).not.toThrow()
  })

  it('handles synchronous CLI failures visibly', async () => {
    vi.mocked(getAdapter).mockImplementation(() => { throw new Error('Failed to start claude: ENOENT') })
    sendChat(project.id, 'Hello')
    await tick()
    expect(repo.listChatMessages(project.id)[1]).toMatchObject({ status: 'failed', error: 'Failed to start claude: ENOENT' })
    expect(chatHistory(project.id).activeMessageId).toBeNull()
  })

  it('ignores late callbacks/results after stop or deletion, including when a new turn exists', async () => {
    const first = sendChat(project.id, 'Create a task').activeMessageId!
    await tick()
    cancelChat(project.id, first)
    expect(calls[0].cancel).toHaveBeenCalledOnce()
    expect(chatBusy(project.id)).toBe(true)
    expect(isChatTurnActive(project.id, first)).toBe(false)
    expect(() => sendChat(project.id, 'Too early')).toThrow('already has a running chat')
    calls[0].event({ type: 'tool', name: 'late', input: '' })
    calls[0].result.resolve(success({ reply: 'Late', tasks: [{ title: 'No', description: '' }] }))
    await tick()
    expect(repo.listChatMessages(project.id)[1].status).toBe('cancelled')
    const second = sendChat(project.id, 'New question').activeMessageId!
    cancelChat(project.id, first) // An old renderer Stop request must not stop the new reply.
    await tick()
    expect(chatHistory(project.id).activeMessageId).toBe(second)
    calls[0].event({ type: 'tool', name: 'late', input: '' })
    calls[0].result.resolve(success({ reply: 'Late', tasks: [{ title: 'No', description: '' }] }))
    await tick()
    expect(repo.listTasks(project.id)).toHaveLength(0)
    cancelChat(project.id)
    repo.removeProject(project.id)
    calls[1].event({ type: 'text', text: 'Late' })
    calls[1].result.resolve(success({ reply: 'Late', tasks: [{ title: 'No', description: '' }] }))
    await tick()
    expect(repo.listChatMessages(project.id)).toHaveLength(0)
    expect(repo.listTasks(project.id)).toHaveLength(0)
  })

  it('cancels before context finishes without launching a CLI', async () => {
    const context = deferred<Awaited<ReturnType<typeof loadProjectContext>>>()
    vi.mocked(loadProjectContext).mockReturnValue(context.promise)
    const turn = sendChat(project.id, 'Hello')
    await tick()
    cancelChat(project.id, turn.activeMessageId!)
    context.resolve({ claudeMd: null, agentsMd: null, isGitRepo: false })
    await tick()
    expect(calls).toHaveLength(0)
    expect(repo.listChatMessages(project.id)[1].status).toBe('cancelled')
  })

  it('recovers unfinished turns after reopening the database', () => {
    repo.recordChatTurn(project.id, 'unfinished', project.settings.agents.orchestrator)
    getDb().$client.close()
    initDb(dir)
    repo.recoverStaleChatTurns()
    expect(chatHistory(project.id)).toMatchObject({ activeMessageId: null, messages: [{ content: 'unfinished' }, { status: 'interrupted', createdTaskIds: [] }] })
    expect(repo.listChatMessages(project.id)[1].error).toContain('Interrupted')
    repo.removeProject(project.id)
    expect(repo.listChatMessages(project.id)).toEqual([])
  })

  it('rejects blank, oversized, and unknown-project messages without history', () => {
    expect(() => sendChat(project.id, ' \n ')).toThrow('Enter a message')
    expect(() => sendChat(project.id, 'x'.repeat(32_001))).toThrow('32,000')
    expect(() => sendChat('missing', 'Hello')).toThrow('not found')
    expect(repo.listChatMessages(project.id)).toEqual([])
  })

  it('clears chat history, emits chatCleared, keeps tasks and other projects intact, and resets sequence', async () => {
    sendChat(project.id, 'Remember secret phrase X99')
    await tick()
    calls[0].result.resolve(success({
      reply: 'Created the task.',
      tasks: [{ title: 'Kept task', description: 'Must survive chat clear' }]
    }))
    await tick()

    const other = repo.createProject('Other', join(dir, 'other'))
    repo.recordChatTurn(other.id, 'Other project message', other.settings.agents.orchestrator)

    const convId = chatHistory(project.id).conversationId!
    expect(clearChat(project.id)).toMatchObject({
      conversationId: convId,
      messages: [],
      activeMessageId: null,
      activeConversationId: null
    })
    expect(emit.chatCleared).toHaveBeenCalledExactlyOnceWith(project.id, convId)
    expect(chatHistory(project.id)).toMatchObject({
      conversationId: convId,
      messages: [],
      activeMessageId: null,
      activeConversationId: null
    })
    expect(repo.listTasks(project.id)).toHaveLength(1)
    expect(repo.listTasks(project.id)[0].title).toBe('Kept task')
    expect(repo.listChatMessages(other.id)).toHaveLength(2)

    const next = sendChat(project.id, 'Fresh start')
    expect(next.messages.map((m) => m.sequence)).toEqual([1, 2])
    await tick()
    expect(calls[1].opts.prompt).toContain('Fresh start')
    expect(calls[1].opts.prompt).not.toContain('secret phrase X99')
    expect(calls[1].opts.prompt).not.toContain('Created the task.')
    calls[1].result.resolve(success({ reply: 'Fresh reply', tasks: [] }))
    await tick()
  })

  it('rejects clearChat while a turn is running, then succeeds after cancel, and handles empty or missing projects', async () => {
    expect(() => clearChat('missing')).toThrow('not found')
    expect(clearChat(project.id)).toEqual({
      conversationId: null,
      conversations: [],
      messages: [],
      activeMessageId: null,
      activeConversationId: null
    })
    expect(emit.chatCleared).toHaveBeenCalledExactlyOnceWith(project.id, null)

    const started = sendChat(project.id, 'Still running')
    const convId = started.conversationId!
    await tick()
    expect(() => clearChat(project.id)).toThrow('Stop the running reply before clearing chat history.')
    expect(repo.listChatMessages(project.id)).toHaveLength(2)

    cancelChat(project.id)
    expect(() => clearChat(project.id)).toThrow('Stop the running reply')
    calls[0].result.resolve({ ...success(null), cancelled: true })
    await tick()
    expect(clearChat(project.id)).toMatchObject({
      conversationId: convId,
      messages: [],
      activeMessageId: null,
      activeConversationId: null
    })
    expect(chatHistory(project.id)).toMatchObject({
      conversationId: convId,
      messages: [],
      activeMessageId: null,
      activeConversationId: null
    })
  })

  it('supports creating, listing, switching, continuing, clearing, and deleting multiple isolated conversations', async () => {
    // First send auto-creates a titled conversation.
    const turn1 = sendChat(project.id, 'First conversation topic alpha')
    const conv1Id = turn1.conversationId!
    expect(conv1Id).toBeTruthy()
    expect(turn1.conversations[0]).toMatchObject({ id: conv1Id, title: 'First conversation topic alpha', messageCount: 2 })
    await tick()
    calls[0].result.resolve(success({ reply: 'Alpha reply', tasks: [] }))
    await tick()

    // Create a second conversation and send a message to it; prompt must NOT leak conv1.
    const conv2 = createConversation(project.id)
    expect(conv2.title).toBe('')
    expect(conv2.messageCount).toBe(0)
    const turn2 = sendChat(project.id, 'Second conversation topic beta', [], conv2.id)
    expect(turn2.conversationId).toBe(conv2.id)
    expect(turn2.messages.map((m) => m.sequence)).toEqual([1, 2])
    await tick()
    expect(calls[1].opts.prompt).toContain('Second conversation topic beta')
    expect(calls[1].opts.prompt).not.toContain('First conversation topic alpha')
    expect(calls[1].opts.prompt).not.toContain('Alpha reply')
    calls[1].result.resolve(success({ reply: 'Beta reply', tasks: [] }))
    await tick()

    // Switch back to conv1 and continue it; prompt includes conv1 history and NOT conv2.
    const conv1Snap = chatHistory(project.id, conv1Id)
    expect(conv1Snap.conversationId).toBe(conv1Id)
    expect(conv1Snap.messages.map((m) => m.content)).toEqual(['First conversation topic alpha', 'Alpha reply'])
    const turn3 = sendChat(project.id, 'Continue alpha', [], conv1Id)
    expect(turn3.messages.map((m) => m.sequence)).toEqual([3, 4])
    await tick()
    expect(calls[2].opts.prompt).toContain('First conversation topic alpha')
    expect(calls[2].opts.prompt).toContain('Alpha reply')
    expect(calls[2].opts.prompt).toContain('Continue alpha')
    expect(calls[2].opts.prompt).not.toContain('Second conversation topic beta')
    expect(calls[2].opts.prompt).not.toContain('Beta reply')

    // While conv1 is running: deleting or clearing conv1 is blocked ('busy'), but clearing/deleting idle conv2 is allowed!
    expect(() => deleteConversation(project.id, conv1Id)).toThrow(/Stop the running reply/)
    expect(() => clearChat(project.id, conv1Id)).toThrow(/Stop the running reply/)

    const cleared2 = clearChat(project.id, conv2.id)
    expect(cleared2.conversationId).toBe(conv2.id)
    expect(cleared2.messages).toEqual([])
    expect(cleared2.activeConversationId).toBe(conv1Id)
    expect(repo.listChatMessages(project.id, conv1Id)).toHaveLength(4)

    const afterDelete2 = deleteConversation(project.id, conv2.id)
    expect(emit.chatConversationRemoved).toHaveBeenCalledWith(project.id, conv2.id)
    expect(afterDelete2.conversations.map((c) => c.id)).toEqual([conv1Id])
    expect(afterDelete2.activeConversationId).toBe(conv1Id)

    calls[2].result.resolve(success({ reply: 'Alpha continued', tasks: [] }))
    await tick()

    // After finishing, deleting conv1 succeeds and leaves empty snapshot.
    const approval = repo.createChatApproval({
      projectId: project.id,
      messageId: turn3.messages[1].id,
      title: 'Push',
      reason: 'Ready',
      action: { kind: 'repo_push', repo: '.' },
      preview: 'push',
      fingerprint: 'fp'
    })
    expect(approval.conversationId).toBe(conv1Id)
    const afterDelete1 = deleteConversation(project.id, conv1Id)
    expect(afterDelete1).toEqual({
      conversationId: null,
      conversations: [],
      messages: [],
      activeMessageId: null,
      activeConversationId: null
    })
    expect(listConversations(project.id)).toEqual([])
    expect(repo.getChatApproval(approval.id)?.conversationId).toBeNull()
  })
})

describe('chat prompt and action contract', () => {
  it.each(['failed', 'cancelled', 'interrupted'] as const)('retains unanswered requests after %s turns, with bounded history and no failed assistant output', (status) => {
    repo.recordChatTurn(project.id, 'earlier question', project.settings.agents.orchestrator)
    repo.completeChatTurn(repo.listChatMessages(project.id)[1].id, 'earlier answer', [])
    repo.recordChatTurn(project.id, 'detailed unanswered request', project.settings.agents.orchestrator)
    repo.endChatTurn(repo.listChatMessages(project.id)[3].id, status, 'Provider error')
    repo.recordChatTurn(project.id, 'Try again', project.settings.agents.orchestrator)
    const messages = repo.listChatMessages(project.id).map((message) => message.status === status
      ? { ...message, content: 'Unusable assistant output' } : message)
    expect(chatHistoryForPrompt(messages).map((m) => m.content)).toEqual([
      'earlier question', 'earlier answer', 'detailed unanswered request', 'Try again'
    ])
    expect(chatHistoryForPrompt(messages, 36).map((m) => m.content)).toEqual(['detailed unanswered request', 'Try again'])
    expect(chatHistoryForPrompt(messages, 35).map((m) => m.content)).toEqual(['Try again'])
    expect(buildChatPrompt(project, [], messages)).not.toContain('Unusable assistant output')
    expect(repo.listChatMessages(project.id)).toHaveLength(6)
  })

  it('bounds complete recent exchanges, retains latest input, and isolates project data', () => {
    repo.recordChatTurn(project.id, 'old question', project.settings.agents.orchestrator)
    const old = repo.listChatMessages(project.id)[1]
    repo.completeChatTurn(old.id, 'old answer', [])
    repo.recordChatTurn(project.id, 'new question', project.settings.agents.orchestrator)
    repo.completeChatTurn(repo.listChatMessages(project.id)[3].id, 'new answer', [])
    repo.recordChatTurn(project.id, 'latest question', project.settings.agents.orchestrator)
    const messages = repo.listChatMessages(project.id)
    expect(chatHistoryForPrompt(messages, 40).map((m) => m.content)).toEqual(['new question', 'new answer', 'latest question'])
    expect(chatHistoryForPrompt(messages, 1).map((m) => m.content)).toEqual(['latest question'])
    expect(repo.listChatMessages(project.id)).toHaveLength(6)
    const other = repo.createProject('SECRET PROJECT', '/secret')
    const task = repo.createTask({ projectId: other.id, title: 'SECRET TASK', description: '' })
    const alien = repo.recordChatTurn(other.id, 'SECRET MESSAGE', other.settings.agents.orchestrator)
    const prompt = buildChatPrompt(project, [task], [...alien, ...messages])
    expect(prompt).not.toContain('SECRET')
    expect(prompt).toContain(project.path)
    expect(prompt).toContain('latest question')
  })

  it('sends a compact partial task snapshot without descriptions', () => {
    const tasks = Array.from({ length: 60 }, (_, i) => repo.createTask({ projectId: project.id, title: `Task ${i} ${'t'.repeat(200)}`, description: `DESCRIPTION BODY ${i}` }))
    repo.recordChatTurn(project.id, 'What is on the board?', project.settings.agents.orchestrator)
    const prompt = buildChatPrompt(project, tasks, repo.listChatMessages(project.id))
    const context = JSON.parse(prompt.slice(prompt.indexOf('{"project"')))
    expect(prompt).not.toContain('DESCRIPTION BODY')
    expect(context.tasks.length).toBeGreaterThan(0)
    expect(context.tasks.length).toBeLessThanOrEqual(50)
    expect(JSON.stringify(context.tasks).length).toBeLessThanOrEqual(4_000)
    expect(context.tasks[0]).toEqual({ id: tasks[0].id, title: tasks[0].title.slice(0, 120), column: tasks[0].column })
  })

  it('keeps history small, shortens long earlier replies, and never truncates the latest request', () => {
    const agent = project.settings.agents.orchestrator
    for (let i = 0; i < 10; i++) {
      repo.recordChatTurn(project.id, `question ${i}`, agent)
      repo.completeChatTurn(repo.listChatMessages(project.id).at(-1)!.id, `answer ${i} ${'a'.repeat(5_000)}`, [])
    }
    const latest = 'q'.repeat(20_000)
    repo.recordChatTurn(project.id, latest, agent)
    const history = chatHistoryForPrompt(repo.listChatMessages(project.id))
    expect(history.at(-1)?.content).toBe(latest)
    expect(history).toHaveLength(1)
    const shorter = repo.listChatMessages(project.id).map((m) => m.content === latest ? { ...m, content: 'latest' } : m)
    const recent = chatHistoryForPrompt(shorter)
    const replies = recent.filter((m) => m.role === 'assistant')
    expect(replies.length).toBeGreaterThan(0)
    expect(replies.every((m) => m.content.length === CHAT_REPLY_LIMIT + '…[truncated]'.length && m.content.endsWith('…[truncated]'))).toBe(true)
    expect(recent.reduce((total, m) => total + m.content.length, 0)).toBeLessThanOrEqual(12_000)
    expect(recent.at(-2)?.content.startsWith('answer 9 ')).toBe(true)
    expect(repo.listChatMessages(project.id).at(-3)?.content).toHaveLength('answer 9 '.length + 5_000)
  })

  it('rejects extra operations and malformed task data', () => {
    expect(() => validateChatResponse({ reply: 'OK', tasks: [{ title: 'x', description: '', operation: 'run' }] })).toThrow()
    expect(() => validateChatResponse({ reply: 'OK', tasks: [{ title: 'x'.repeat(201), description: '' }] })).toThrow()
    expect(validateChatResponse({ reply: ' OK ', tasks: [] })).toEqual({ reply: 'OK', tasks: [] })
  })
})
