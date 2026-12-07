import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { AgentConfig, AgentEvent, ChatMessage, Project } from '../src/shared/types'
import type { AideEvent } from '../src/shared/remote'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

/**
 * T13 cross-layer integration of Agent mode (docs/agent-mode-verification.md).
 * Real: DB/repo, chat service, checkpoints, guard preparation, aide_agent bridge and actions,
 * protected task service and pipeline, worktrees, approvals executor, scheduler, task transitions,
 * events and the remote mapper/snapshot/replay. Fake: model adapters (no CLI, account or network),
 * the guard compatibility matrix (production evidence lives in agent-guard-cli-smoke.test.ts) and
 * the final git mutation boundary applyToMain.
 */
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn(), listModels: vi.fn(() => []) }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/sleepGuard', () => ({ setKeepAwake: vi.fn() }))
vi.mock('../src/main/power/keepAwake', () => ({ setTasksRunning: vi.fn() }))
vi.mock('../src/main/usage', () => ({ getSubscriptionUsage: vi.fn() }))
vi.mock('electron', () => ({ powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() } }))

import { getDb, initDb } from '../src/main/db'
import { initAttachments } from '../src/main/attachments'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { cancelAllChats, cancelChat, chatBusy, clearChat, configureChatRuntime, sendChat, undoChatTurn } from '../src/main/chat/service'
import { ChatScheduler, settleScheduledTurn } from '../src/main/chat/scheduler'
import { approve, recoverApprovals } from '../src/main/chat/approvals'
import { stopTaskTransitions } from '../src/main/chat/taskTransitions'
import { CHAT_RESPONSE_SCHEMA } from '../src/main/chat/prompt'
import * as checkpoints from '../src/main/chat/checkpoint'
import * as setup from '../src/main/agentGuard/setup'
import * as compatibility from '../src/main/agentGuard/compatibility'
import * as guardScript from '../src/main/agentGuard/script'
import * as agentToolsScript from '../src/main/agentTools/script'
import { callBridge } from '../src/main/agentTools/client'
import * as worktrees from '../src/main/git/worktrees'
import { cancelTask, isRunning } from '../src/main/orchestration/pipeline'
import { currentSeq, eventsSince, subscribe } from '../src/main/events'
import { registerDevice, requireDevice } from '../src/main/remote/devices'
import { resume, snapshot, subscribeRemote } from '../src/main/remote/sync'
import { dispatch } from '../src/main/remote/dispatcher'
import { operations } from '../src/main/remote/operations'
import { AGENT_TOOLS_CONTEXT_ENV, AGENT_TOOLS_SERVER, MAX_AUTONOMOUS_TURNS_PER_DAY, type AgentToolsContext } from '../src/shared/agentTools'

// The pre-existing mobile contract (mobile-react/src/remote/types.ts), mirrored rather than imported
// so a desktop change can never silently widen it. Mobile strips unknown fields, as zod does here.
const MOBILE = {
  roles: ['user', 'assistant'],
  statuses: ['running', 'completed', 'failed', 'cancelled', 'interrupted'],
  providers: ['claude', 'codex', 'gemini', 'openrouter'],
  activity: ['progress', 'tool', 'error'],
  columns: ['backlog', 'in_progress', 'review', 'done'],
  events: ['projectChanged', 'projectRemoved', 'taskChanged', 'taskRemoved', 'chatChanged', 'chatCleared', 'chatConversationChanged', 'chatConversationRemoved', 'chatApprovalChanged', 'runChanged', 'runEvent']
} as const
const mobileMessage = z.object({
  id: z.string(), projectId: z.string(), sequence: z.number(), role: z.enum(MOBILE.roles),
  content: z.string(), status: z.enum(MOBILE.statuses), provider: z.enum(MOBILE.providers), model: z.string(),
  createdAt: z.number(), updatedAt: z.number(),
  activity: z.array(z.object({ ts: z.number(), kind: z.enum(MOBILE.activity), text: z.string() })),
  createdTaskIds: z.array(z.string()), error: z.string().nullable(), revision: z.number()
})
const mobileTask = z.object({ id: z.string(), projectId: z.string(), title: z.string(), column: z.enum(MOBILE.columns), runState: z.string() })

interface ChatCall { opts: AgentRunOptions; emit: (event: AgentEvent) => void; result: ReturnType<typeof deferred<AgentResult>>; cancel: ReturnType<typeof vi.fn> }
interface WorkerCall { opts: AgentRunOptions; finish: (result?: Partial<AgentResult>) => void }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}
const result = (overrides: Partial<AgentResult> = {}): AgentResult => ({ exitCode: 0, sessionId: 'session', finalText: '', structured: null, isError: false, cancelled: false, ...overrides })
const reply = (text: string, tasks: { title: string; description: string }[] = []) => result({ structured: { reply: text, tasks } })
const TRIAGE = { tier: 'light', workerIndex: 0, review: false, executor: 'worker', summary: 'Change', instructions: '', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [], question: '' }
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = (fn: () => void, timeout = 15_000) => vi.waitFor(fn, { timeout, interval: 10 })
const bridge = (call: ChatCall): AgentToolsContext =>
  JSON.parse(readFileSync(call.opts.mcpServers!.find((s) => s.name === AGENT_TOOLS_SERVER)!.env![AGENT_TOOLS_CONTEXT_ENV], 'utf8'))
const assistant = (id: string) => repo.getChatMessage(id)!

let dir: string, root: string, remote: string, project: Project, agent: AgentConfig
let chats: ChatCall[], workers: WorkerCall[], reads: AgentRunOptions[]
let scheduler: ChatScheduler
let applyToMain: ReturnType<typeof vi.spyOn<typeof worktrees, 'applyToMain'>>
let local: AideEvent[], remoteLive: AideEvent[], offLocal: () => void, offRemote: () => void
let startSeq: number, startEpoch: string
let budgetNotices: string[]
const admitted = new Set(['claude'])

function setSettings(patch: Partial<Project['settings']>) {
  project = repo.updateProject(project.id, { settings: { ...repo.getProject(project.id).settings, ...patch } })
}

async function nextChat(count: number): Promise<ChatCall> {
  await waitFor(() => expect(chats.length).toBeGreaterThanOrEqual(count))
  return chats[count - 1]
}

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-agent-integration-'))
  root = join(dir, 'project')
  remote = join(dir, 'remote.git')
  mkdirSync(root)
  // Git fixtures live only in this temporary directory, never in the aIDE workspace.
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote)
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'Test')
  git(root, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(root, 'README.md'), '# Base\n')
  writeFileSync(join(root, 'app.txt'), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'Initial')
  git(root, 'remote', 'add', 'origin', remote)
  git(root, 'push', '-q', '-u', 'origin', 'main')
  initDb(join(dir, 'db'))
  initAttachments(join(dir, 'attachments'))
  checkpoints.configureCheckpoints(join(dir, 'checkpoints'))
  agent = { provider: 'claude', model: 'test', tier: 'light' }
  project = repo.createProject('Agent integration', root)
  setSettings({ repos: ['.'], chatMode: 'agent', projectTools: false, verifyGates: false,
    agents: { ...project.settings.agents, orchestrator: agent, workers: [agent], reviewer: agent } })

  const artifact = join(dir, 'artifact.js')
  writeFileSync(artifact, '// built entry fixture\n')
  vi.spyOn(guardScript, 'agentGuardScript').mockReturnValue(artifact)
  vi.spyOn(agentToolsScript, 'agentToolsScript').mockReturnValue(artifact)
  // Test boundary only: production VERIFIED_PROFILES is admitted solely by the real CLI smoke.
  vi.spyOn(compatibility, 'checkRuntimeGuardCompatibility').mockImplementation((provider, profile) =>
    admitted.has(provider) ? { provider, profile, cliVersion: 'integration', evidence: 'fake adapter fixture' } : null)
  vi.spyOn(compatibility, 'requireGuardCompatibility').mockImplementation(() => {})
  vi.spyOn(compatibility, 'detectCliVersion').mockImplementation((provider) =>
    provider === 'claude' ? '2.1.331' : provider === 'gemini' || provider === 'cursor' || provider === 'openrouter' ? null : '0.169.0'
  )
  applyToMain = vi.spyOn(worktrees, 'applyToMain').mockResolvedValue({ ok: true, commit: 'abc1234' })

  chats = []; workers = []; reads = []
  vi.mocked(getAdapter).mockImplementation((provider) => ({ provider, run(opts, onEvent) {
    if (opts.jsonSchema === CHAT_RESPONSE_SCHEMA) {
      const call: ChatCall = { opts, emit: onEvent, result: deferred<AgentResult>(), cancel: vi.fn() }
      chats.push(call)
      // Cancel only signals; the "process" settles when the test resolves it, like a real child.
      return { result: call.result.promise, cancel: call.cancel }
    }
    if (opts.readOnly) {
      reads.push(opts)
      return { result: Promise.resolve(result({ structured: TRIAGE })), cancel() {} }
    }
    let finish!: WorkerCall['finish']
    const pending = new Promise<AgentResult>((resolve) => { finish = (r = {}) => resolve(result({ finalText: 'Done', ...r })) })
    workers.push({ opts, finish })
    return { result: pending, cancel: () => finish({ exitCode: null, cancelled: true }) }
  } }))

  budgetNotices = []
  configureChatRuntime({ settled: (message) => settleScheduledTurn(message), notify: () => false })
  scheduler = new ChatScheduler({ notifyBudget: (_id, kind) => { budgetNotices.push(kind) } })
  scheduler.start()

  registerDevice({ id: 'phone', name: 'Phone', canRead: true, canControl: true, projectIds: [project.id] })
  local = []; remoteLive = []
  offLocal = subscribe((event) => { local.push(event) })
  offRemote = subscribeRemote('phone', (event) => { remoteLive.push(event) })
  const initial = snapshot(requireDevice('phone', 'read'))
  startSeq = initial.seq; startEpoch = initial.epoch
})

afterEach(async () => {
  scheduler.stop()
  stopTaskTransitions()
  offLocal(); offRemote()
  cancelAllChats()
  for (const call of chats) call.result.resolve(result({ cancelled: true }))
  for (const t of repo.listTasks(project.id)) cancelTask(t.id)
  for (const w of workers) w.finish({ exitCode: null, cancelled: true })
  await waitFor(() => expect(repo.listTasks(project.id).some((t) => isRunning(t.id)) || chatBusy(project.id)).toBe(false))
  await pause(30)
  configureChatRuntime({})
  checkpoints.configureCheckpoints(null)
  vi.restoreAllMocks()
  admitted.clear(); admitted.add('claude')
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Every remote surface: live stream, replay buffer, resume, snapshot and the mobile query operations. */
async function remotePayloads() {
  const device = requireDevice('phone', 'read')
  const call = async (op: string, params: unknown) => {
    const response = await dispatch({ deviceId: 'phone', op, params })
    expect(response, op).toMatchObject({ ok: true })
    return (response as { result: unknown }).result
  }
  return {
    live: remoteLive,
    buffer: eventsSince(startSeq),
    resumed: resume(device, startEpoch, startSeq),
    snapshot: snapshot(device),
    history: await call('chat.history', { projectId: project.id }),
    tasks: await call('tasks.list', { projectId: project.id }),
    syncSnapshot: await call('sync.snapshot', {}),
    syncResume: await call('sync.resume', { epoch: startEpoch, sinceSeq: startSeq })
  }
}

function assertMobileCompatible(payloads: Awaited<ReturnType<typeof remotePayloads>>, secrets: string[]) {
  const json = JSON.stringify(payloads)
  for (const secret of secrets) expect(secret.length, 'private sentinel must be specific').toBeGreaterThan(6)
  for (const secret of secrets) expect(json, `private value leaked to remote: ${secret.slice(0, 40)}`).not.toContain(secret)
  const replayed = [...payloads.live, ...(payloads.buffer.gap ? [] : payloads.buffer.events),
    ...(payloads.resumed.gap ? [] : payloads.resumed.events)]
  expect(replayed.length).toBeGreaterThan(0)
  for (const event of replayed) {
    expect(MOBILE.events).toContain(event.type)
    expect(event.localOnly).toBe(false)
    if (event.type === 'chatChanged') mobileMessage.parse(event.payload)
    if (event.type === 'taskChanged') mobileTask.parse(event.payload)
  }
  const messages = [...payloads.snapshot.chat[project.id].messages, ...(payloads.history as { messages: ChatMessage[] }).messages]
  expect(messages.length).toBeGreaterThan(0)
  for (const message of messages) mobileMessage.parse(message)
  for (const task of [...payloads.snapshot.tasks[project.id], ...(payloads.tasks as unknown[])]) mobileTask.parse(task)
}

describe('Agent mode end to end', () => {
  it('runs message → checkpoint → guard → guarded task → completion → follow-up → approval → single apply → continuation, mobile-safe', async () => {
    const createCheckpoints = vi.spyOn(checkpoints, 'createCheckpoints')
    const prepareGuard = vi.spyOn(setup, 'prepareGuard')
    const first = sendChat(project.id, 'Change the README through a protected task').activeMessageId!
    const turn1 = await nextChat(1)

    // 1. Checkpoint → guard → adapter, with a guard bound to the turn's checkpoint coverage.
    const order = [createCheckpoints, prepareGuard, vi.mocked(getAdapter)].map((fn) => fn.mock.invocationCallOrder[0])
    expect(order.every(Number.isFinite)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(turn1.opts).toMatchObject({ profile: 'agent', readOnly: false, cwd: root, guard: expect.any(Object) })
    const chatGuard = turn1.opts.guard!
    const chatContext = JSON.parse(readFileSync(chatGuard.contextFile, 'utf8'))
    expect(chatContext).toMatchObject({ allowGitCommit: false, repos: [expect.stringContaining('project')] })
    expect(chatGuard.sandboxDenyWrite).toContain(chatContext.repos[0] + '/.git')
    const checkpointState = repo.getChatTurnState(first)!.checkpoints
    expect(checkpointState.length).toBeGreaterThan(0)

    // 2. The model creates and starts a protected task through the real aide_agent bridge.
    const ctx1 = bridge(turn1)
    const activitySecrets = [chatGuard.contextFile, ctx1.token, 'SENTINEL-ACTIVITY-TOKEN-8c32',
      'SENTINEL-ACTIVITY-FINGERPRINT-3db1', 'refs/aide/chat/SENTINEL-ACTIVITY-CHECKPOINT-6a94']
    // Exercise the actual adapter callback, publication, persistence and every remote surface
    // while the process is still running. Tool results and model commentary are private too.
    turn1.emit({ type: 'tool', name: 'Read', input: chatGuard.contextFile })
    turn1.emit({ type: 'tool_result', output: activitySecrets.join(' '), isError: true })
    turn1.emit({ type: 'tool', name: 'mcp__aide_agent__create_task', input: JSON.stringify(activitySecrets) })
    turn1.emit({ type: 'thinking', text: activitySecrets.join(' ') })
    turn1.emit({ type: 'tool', name: activitySecrets[2], input: ctx1.token })
    const livePayloads = await remotePayloads()
    expect(livePayloads.live.filter((e) => e.type === 'chatChanged').some((e) =>
      (e.payload as ChatMessage).activity.some((a) => a.kind === 'tool'))).toBe(true)
    expect(livePayloads.snapshot.chat[project.id].messages.find((m) => m.id === first)?.activity)
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'tool' }), expect.objectContaining({ kind: 'error' })]))
    assertMobileCompatible(livePayloads, activitySecrets)
    const created = await callBridge(ctx1, 'create_task', { title: 'Guarded README change', description: 'Update README', start: true, followUp: true })
    expect(created).toMatchObject({ ok: true })
    const taskId = (created as { result: { taskId: string } }).result.taskId
    expect(repo.getTask(taskId)).toMatchObject({ agentGuard: true })
    await waitFor(() => expect(workers).toHaveLength(1))
    const worker = workers[0]
    const task = repo.getTask(taskId)
    expect(worker.opts.guard).toBeDefined()
    expect(worker.opts.cwd).toBe(task.worktreePath)
    expect(worker.opts.profile).toBe('worker')
    const workerContext = JSON.parse(readFileSync(worker.opts.guard!.contextFile, 'utf8'))
    expect(workerContext).toMatchObject({ allowGitCommit: true, roots: [expect.stringContaining('.aide/worktrees')] })
    // A worker may never write the shared git metadata of the main checkout.
    expect(worker.opts.guard!.sandboxDenyWrite).toContain(chatContext.repos[0] + '/.git')
    expect(reads.every((opts) => !!opts.guard)).toBe(true)
    writeFileSync(join(task.worktreePath!, 'README.md'), '# Changed by the guarded worker\n')

    turn1.result.resolve(reply('Started a protected task.'))
    await waitFor(() => expect(assistant(first).status).toBe('completed'))
    expect(assistant(first)).toMatchObject({ mode: 'agent', createdTaskIds: [], actions: [{ tool: 'create_task', ok: true, taskId }] })

    // 3. The task completes through the real pipeline/taskTransitions path; its durable follow-up becomes due.
    const followUp = () => repo.listChatSchedules(project.id).find((s) => s.purpose === 'follow_up' && s.spec.kind === 'onTaskSettled' && s.spec.taskId === taskId)
    expect(followUp()).toMatchObject({ depth: 1, mode: 'agent', status: 'active', nextRunAt: null })
    worker.finish()
    await waitFor(() => expect(isRunning(taskId)).toBe(false))
    await waitFor(() => expect(followUp()?.nextRunAt).not.toBeNull())

    // 4. A scheduler tick starts the follow-up turn, which requests approval to apply.
    scheduler.tick()
    const turn2 = await nextChat(2)
    const second = repo.listChatMessages(project.id).at(-1)!
    expect(second).toMatchObject({ role: 'assistant', source: 'follow_up', mode: 'agent', scheduleId: followUp()!.id })
    scheduler.tick() // Busy: never a duplicate follow-up turn.
    await pause(30)
    expect(chats).toHaveLength(2)
    const ctx2 = bridge(turn2)
    const requested = await callBridge(ctx2, 'request_approval', {
      title: 'Apply README change', reason: 'Reviewed task diff', action: { kind: 'task_apply', taskId, stash: false }
    })
    expect(requested).toMatchObject({ ok: true, result: { status: 'pending' } })
    const approvalId = (requested as { result: { approvalId: string } }).result.approvalId

    // 5. Approve during the turn, plus a double click: accepted, but executed only after finalization, once.
    expect(approve(approvalId).status).toBe('approved')
    expect(approve(approvalId).status).toBe('approved')
    await pause(120)
    expect(applyToMain).not.toHaveBeenCalled()
    expect(repo.getChatApproval(approvalId)?.status).toBe('approved')
    turn2.result.resolve(reply('Requested approval to apply.'))
    await waitFor(() => expect(repo.getChatApproval(approvalId)?.status).toBe('succeeded'))
    expect(applyToMain).toHaveBeenCalledOnce()
    expect(applyToMain).toHaveBeenCalledWith(expect.objectContaining({ worktree: task.worktreePath, branch: task.branch, taskId }))
    expect(approve(approvalId).status).toBe('succeeded') // A late repeated click is a no-op.
    expect(repo.getTask(taskId)).toMatchObject({ column: 'done', appliedCommit: 'abc1234' })

    // 6. The continuation is recorded once and runs as a new turn that is told not to repeat the action.
    const continuations = repo.listChatSchedules(project.id).filter((s) => s.approvalId === approvalId && s.spec.kind === 'once')
    expect(continuations).toHaveLength(1)
    scheduler.tick()
    const turn3 = await nextChat(3)
    const third = repo.listChatMessages(project.id).at(-1)!
    expect(third).toMatchObject({ source: 'follow_up', mode: 'agent', approvalId })
    expect(turn3.opts.prompt).toContain('Do not execute the approved action again')
    turn3.result.resolve(reply('Applied; nothing else to do.'))
    await waitFor(() => expect(assistant(third.id).status).toBe('completed'))
    scheduler.tick()
    await pause(50)
    expect(chats).toHaveLength(3)
    expect(applyToMain).toHaveBeenCalledOnce()

    // Mobile compatibility of everything this flow produced.
    const fingerprint = repo.getChatApprovalFingerprint(approvalId)!
    const secrets = [
      ctx1.token, ctx2.token, fingerprint, chatGuard.contextFile, worker.opts.guard!.contextFile,
      // Private checkpoint identity: snapshot commit/tree, internal ref, digest and manifest location.
      ...checkpointState.flatMap((cp) => ['id', 'bundleId', 'ref', 'commit', 'tree', 'refsDigest', 'manifestPath']
        .map((key) => cp[key]).filter((v): v is string => typeof v === 'string' && v.length > 6))
    ]
    // Explicit sentinels as well, through the same private persistence paths.
    const sentinel = repo.createChatApproval({ projectId: project.id, messageId: third.id, title: 'Sentinel', reason: 'Sentinel', action: { kind: 'command', command: 'true', cwd: '', timeoutSec: 10 }, preview: 'true', fingerprint: 'SENTINEL-FINGERPRINT-7f3a', expiresAt: Date.now() + 60_000 })
    repo.setChatTurnChanges(third.id, [{ repo: '', path: 'app.txt', status: 'modified' }], [{ id: 'SENTINEL-CHECKPOINT-91c2', ref: 'refs/aide/chat/SENTINEL-REF-44d1', expiresAt: Date.now() + 60_000 }])
    const payloads = await remotePayloads()
    assertMobileCompatible(payloads, [...secrets, ...activitySecrets, 'SENTINEL-FINGERPRINT-7f3a', 'SENTINEL-CHECKPOINT-91c2', 'SENTINEL-REF-44d1'])
    expect(payloads.live).toContainEqual(expect.objectContaining({ type: 'chatApprovalChanged', payload: sentinel }))
    expect(JSON.stringify([payloads.snapshot, payloads.syncSnapshot])).not.toContain(sentinel.id)

    // Schedule events exist locally but are localOnly and never reach remote/replay.
    const localOnly = local.filter((e) => ['chatScheduleChanged', 'chatScheduleRemoved', 'openChat'].includes(e.type))
    expect(localOnly.map((e) => e.type)).toEqual(expect.arrayContaining(['chatScheduleChanged']))
    expect(localOnly.every((e) => e.localOnly)).toBe(true)
    expect(Object.keys(operations).filter((op) => /approv|reject|undo|schedule|viewState/i.test(op)).sort())
      .toEqual(['chat.approvals', 'chat.approve', 'chat.reject'])
  }, 30_000)

  it('Consult keeps read-only JSON Backlog tasks; JSON tasks from an Agent turn are never executed', async () => {
    setSettings({ chatMode: 'consult' })
    const createCheckpoints = vi.spyOn(checkpoints, 'createCheckpoints')
    const prepareGuard = vi.spyOn(setup, 'prepareGuard')
    const consult = sendChat(project.id, 'Plan the work').activeMessageId!
    const call = await nextChat(1)
    expect(call.opts).toMatchObject({ readOnly: true })
    expect(call.opts.guard).toBeUndefined()
    expect(call.opts.mcpServers?.some((s) => s.name === AGENT_TOOLS_SERVER) ?? false).toBe(false)
    call.result.resolve(reply('Two tasks', [{ title: 'Backlog one', description: 'First' }, { title: 'Backlog two', description: 'Second' }]))
    await waitFor(() => expect(assistant(consult).status).toBe('completed'))
    expect(createCheckpoints).not.toHaveBeenCalled()
    expect(prepareGuard).not.toHaveBeenCalled()
    const created = repo.listTasks(project.id).sort((a, b) => a.title.localeCompare(b.title))
    expect(created.map((t) => [t.title, t.column, t.agentGuard, t.runState])).toEqual([['Backlog one', 'backlog', false, 'idle'], ['Backlog two', 'backlog', false, 'idle']])
    expect(assistant(consult).createdTaskIds.slice().sort()).toEqual(created.map((t) => t.id).sort())
    expect(readFileSync(join(root, 'app.txt'), 'utf8')).toBe('original\n')

    setSettings({ chatMode: 'agent' })
    const agentTurn = sendChat(project.id, 'Do it').activeMessageId!
    const agentCall = await nextChat(2)
    agentCall.result.resolve(reply('Created via JSON', [{ title: 'Must not run', description: 'JSON task' }]))
    await waitFor(() => expect(assistant(agentTurn).status).toBe('failed'))
    expect(repo.listTasks(project.id)).toHaveLength(2)
    expect(assistant(agentTurn).createdTaskIds).toEqual([])
    expect(workers).toHaveLength(0)
  }, 20_000)

  it('edits a file in an Agent turn and Undo restores the checkpointed state', async () => {
    const id = sendChat(project.id, 'Edit app.txt').activeMessageId!
    const call = await nextChat(1)
    writeFileSync(join(root, 'app.txt'), 'agent edit\n')
    writeFileSync(join(root, 'new.txt'), 'created\n')
    call.result.resolve(reply('Edited.'))
    await waitFor(() => expect(assistant(id).status).toBe('completed'))
    expect(assistant(id)).toMatchObject({ undoable: true, changes: expect.arrayContaining([expect.objectContaining({ path: 'app.txt' }), expect.objectContaining({ path: 'new.txt' })]) })
    await undoChatTurn(id)
    expect(readFileSync(join(root, 'app.txt'), 'utf8')).toBe('original\n')
    expect(existsSync(join(root, 'new.txt'))).toBe(false)
    expect(assistant(id).undoable).toBe(false)
  }, 20_000)

  it('runs an Agent turn on Gemini without a guard or aide_agent tools, still checkpointed for Undo', async () => {
    admitted.add('gemini')
    const chatAgent: AgentConfig = { provider: 'gemini', model: 'gemini-4-neon-high', tier: 'light' }
    setSettings({ chatAgent, agents: { ...project.settings.agents, workers: [chatAgent] } })
    const id = sendChat(project.id, 'Edit app.txt').activeMessageId!
    const call = await nextChat(1)
    expect(getAdapter).toHaveBeenCalledWith('gemini')
    expect(call.opts).toMatchObject({ profile: 'agent', readOnly: false })
    expect(call.opts.guard).toBeUndefined()
    expect(call.opts.mcpServers ?? []).toEqual([])
    writeFileSync(join(root, 'app.txt'), 'gemini edit\n')
    call.result.resolve(reply('Edited.', [{ title: 'Follow-up work', description: 'Do it' }]))
    await waitFor(() => expect(assistant(id).status).toBe('completed'))
    expect(assistant(id).createdTaskIds).toHaveLength(1)
    await undoChatTurn(id)
    expect(readFileSync(join(root, 'app.txt'), 'utf8')).toBe('original\n')
  }, 20_000)
})

describe('Agent mode release gate across layers', () => {
  async function approvalFromTurn(action: Record<string, unknown>) {
    const id = sendChat(project.id, 'Prepare an action').activeMessageId!
    const call = await nextChat(chats.length + 1)
    const requested = await callBridge(bridge(call), 'request_approval', { title: 'Reviewed action', reason: 'Ready', action, continueAfter: false })
    expect(requested).toMatchObject({ ok: true })
    return { id, call, approvalId: (requested as { result: { approvalId: string } }).result.approvalId }
  }

  it('marks an approval stale after the reviewed state or the push remote URL changes, without executing', async () => {
    writeFileSync(join(root, 'app.txt'), 'reviewed content\n')
    const commit = await approvalFromTurn({ kind: 'repo_commit', repo: '.', message: 'Reviewed', files: ['app.txt'] })
    commit.call.result.resolve(reply('Requested commit approval.'))
    await waitFor(() => expect(chatBusy(project.id)).toBe(false))
    writeFileSync(join(root, 'app.txt'), 'changed after review\n')
    const head = git(root, 'rev-parse', 'HEAD')
    approve(commit.approvalId)
    await waitFor(() => expect(repo.getChatApproval(commit.approvalId)?.status).toBe('stale'))
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head)

    git(root, 'commit', '-qam', 'Local work')
    const push = await approvalFromTurn({ kind: 'repo_push', repo: '.' })
    push.call.result.resolve(reply('Requested push approval.'))
    await waitFor(() => expect(chatBusy(project.id)).toBe(false))
    const other = join(dir, 'other.git')
    git(dir, 'init', '-q', '--bare', '-b', 'main', other)
    git(root, 'remote', 'set-url', 'origin', other)
    const remoteRefs = git(remote, 'for-each-ref')
    approve(push.approvalId)
    await waitFor(() => expect(repo.getChatApproval(push.approvalId)?.status).toBe('stale'))
    expect(git(remote, 'for-each-ref')).toBe(remoteRefs)
    expect(git(other, 'for-each-ref')).toBe('')
  }, 30_000)

  it('fails an approval accepted during a turn as interrupted after restart and never retries it', async () => {
    const task = repo.createTask({ projectId: project.id, title: 'Remove me', description: '' })
    const { call, approvalId } = await approvalFromTurn({ kind: 'task_remove', taskId: task.id })
    expect(approve(approvalId).status).toBe('approved')
    // Simulated restart: the DB is reopened and startup recovery runs before the old turn could settle.
    scheduler.stop()
    getDb().$client.close()
    initDb(join(dir, 'db'))
    recoverApprovals()
    expect(repo.getChatApproval(approvalId)).toMatchObject({ status: 'failed', result: 'Interrupted by app restart' })
    call.result.resolve(reply('Late result from before the restart.'))
    await pause(150)
    recoverApprovals()
    expect(repo.getChatApproval(approvalId)?.status).toBe('failed')
    expect(repo.getTask(task.id).id).toBe(task.id)
  }, 20_000)

  it('keeps the project locked after Stop until the old process and finalization finish, then Undo covers its late writes', async () => {
    const id = sendChat(project.id, 'Edit then stop').activeMessageId!
    const call = await nextChat(1)
    writeFileSync(join(root, 'app.txt'), 'first edit\n')
    cancelChat(project.id, id)
    expect(call.cancel).toHaveBeenCalledOnce()
    expect(chatBusy(project.id)).toBe(true)
    await expect(undoChatTurn(id)).rejects.toMatchObject({ code: 'busy' })
    expect(() => sendChat(project.id, 'Too soon')).toThrow('already has a running chat')
    // The old process (or a descendant) is still writing after Stop.
    writeFileSync(join(root, 'late.txt'), 'late write\n')
    await pause(50)
    expect(chatBusy(project.id)).toBe(true)
    call.result.resolve(result({ cancelled: true, exitCode: null }))
    await waitFor(() => expect(chatBusy(project.id)).toBe(false))
    expect(assistant(id)).toMatchObject({ status: 'cancelled', undoable: true })
    expect(assistant(id).changes.map((c) => c.path).sort()).toEqual(['app.txt', 'late.txt'])
    await undoChatTurn(id)
    expect(readFileSync(join(root, 'app.txt'), 'utf8')).toBe('original\n')
    expect(existsSync(join(root, 'late.txt'))).toBe(false)
  }, 20_000)

  it('defers a due plan while busy, catches up once after restart and keeps the daily budget after clear', async () => {
    const plan = repo.createChatSchedule({ projectId: project.id, title: 'Check', prompt: 'Check status', mode: 'agent', spec: { kind: 'interval', everyMinutes: 30 }, nextRunAt: Date.now() - 60_000 })
    const user = sendChat(project.id, 'Busy user turn').activeMessageId!
    const busyCall = await nextChat(1)
    scheduler.tick()
    await pause(30)
    expect(chats).toHaveLength(1)
    expect(repo.getChatSchedule(plan.id)?.nextRunAt).toBe(plan.nextRunAt)
    busyCall.result.resolve(reply('Done.'))
    await waitFor(() => expect(assistant(user).status).toBe('completed'))

    // Restart: a fresh DB connection and scheduler tick twice, yet the overdue plan runs exactly once.
    scheduler.stop()
    getDb().$client.close()
    initDb(join(dir, 'db'))
    scheduler = new ChatScheduler({ notifyBudget: (_id, kind) => { budgetNotices.push(kind) } })
    scheduler.start()
    scheduler.tick()
    const scheduled = await nextChat(2)
    scheduler.tick()
    await pause(30)
    expect(chats).toHaveLength(2)
    scheduled.result.resolve(reply('Checked.'))
    await waitFor(() => expect(chatBusy(project.id)).toBe(false))
    scheduler.tick()
    await pause(30)
    expect(chats).toHaveLength(2)
    expect(repo.getChatSchedule(plan.id)!.nextRunAt!).toBeGreaterThan(Date.now())
    expect(repo.listChatMessages(project.id).filter((m) => m.role === 'assistant' && m.scheduleId === plan.id)).toHaveLength(1)

    // Fill the rest of today's autonomous budget, clear chat, and the plan still cannot run.
    const used = repo.getChatAutonomousBudget(project.id).turns
    const insert = getDb().$client.prepare('INSERT INTO chat_autonomous_runs (id, project_id, message_id, source, trigger_key, task_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (let i = used; i < MAX_AUTONOMOUS_TURNS_PER_DAY; i++) insert.run(`budget-${i}`, project.id, user, 'schedule', `budget-${i}`, '[]', Date.now())
    clearChat(project.id)
    repo.updateChatSchedule(plan.id, { nextRunAt: Date.now() - 1000 })
    scheduler.tick()
    scheduler.tick()
    await pause(30)
    expect(chats).toHaveLength(2)
    expect(repo.listChatMessages(project.id)).toEqual([])
    expect(budgetNotices).toEqual(['day'])
  }, 30_000)

  it.each([
    { provider: 'codex' as const, expected: 'codex (CLI not installed): Codex CLI is not installed or its version could not be read' },
    { provider: 'openrouter' as const, expected: 'openrouter (runtime sandbox unavailable): OpenRouter API runtime requires the macOS sandbox (sandbox-exec)' },
    { provider: 'claude' as const, expected: 'claude (CLI not installed): Claude Code is not installed or its version could not be read' }
  ])('ends an Agent turn on unavailable $provider with a visible concrete reason', async ({ provider, expected }) => {
    admitted.clear()
    vi.spyOn(compatibility, 'detectCliVersion').mockReturnValue(null)
    const chatAgent: AgentConfig = { provider, model: provider === 'openrouter' ? 'anthropic/claude-sonnet-5.5' : 'model', tier: 'light' }
    setSettings({ chatAgent, agents: { ...project.settings.agents, workers: [chatAgent] } })
    const createCheckpoints = vi.spyOn(checkpoints, 'createCheckpoints')
    const id = sendChat(project.id, 'Work').activeMessageId!
    await waitFor(() => expect(assistant(id).status).toBe('failed'))
    const error = assistant(id).error!
    expect(error.startsWith(compatibility.GUARD_UNAVAILABLE_MESSAGE)).toBe(true)
    expect(error).toContain(expected)
    expect(getAdapter).not.toHaveBeenCalled()
    expect(createCheckpoints).not.toHaveBeenCalled()
    expect(chatBusy(project.id)).toBe(false)
  }, 20_000)
})
