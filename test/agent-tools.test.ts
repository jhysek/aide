import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { request } from 'node:http'
import { AGENT_TOOL_LIMITS, AGENT_TOOL_NAMES, type AgentToolsContext } from '../src/shared/agentTools'
import type { Project } from '../src/shared/types'
import { initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { AgentToolsBridge, BRIDGE_BODY_LIMIT, BRIDGE_TIMEOUT_MS } from '../src/main/agentTools/bridge'
import { AgentToolError, type AgentBridgeLease, type BridgeSession } from '../src/main/agentTools/types'
import { inputSchemas, listTools, READ_ONLY_TOOLS } from '../src/main/agentTools/definitions'
import { createAgentToolActions, DEFAULT_TASK_FOLLOW_UP } from '../src/main/agentTools/actions'
import { prepareAgentToolsContext } from '../src/main/agentTools/script'
import { callBridge, contextSchema } from '../src/main/agentTools/client'
import { handleLine, handleMessage } from '../src/main/agentTools/rpc'
import { withTaskLock } from '../src/main/services/taskLock'
import { operationContext } from '../src/main/services/operationContext'
import { tasks, executeGuardedTask as guardedTaskService } from '../src/main/services/tasks'
import * as approvalRequests from '../src/main/chat/approvals'
import { configureMcpStorage, saveServer, setSecret } from '../src/main/mcp/registry'
import { subscribe } from '../src/main/events'
import { isRunning, startTask, steerTask } from '../src/main/orchestration/pipeline'

vi.mock('../src/main/chat/service', () => ({ chatHistory: () => ({ activeMessageId: null, messages: [] }) }))
vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), steerTask: vi.fn(), cancelTask: vi.fn(), isRunning: vi.fn(() => false), isGuardedTaskRunning: vi.fn(() => false) }))
vi.mock('../src/main/orchestration/titles', () => ({ fallbackTitle: () => 'Task', generateTitle: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/services/tasks', async (original) => ({
  ...await original<typeof import('../src/main/services/tasks')>(), executeGuardedTask: vi.fn()
}))

let dir: string
let project: Project
let session: BridgeSession
let bridge: AgentToolsBridge | undefined
let valid: boolean
const notify = vi.fn(() => true)
// Unit boundary only; agent-task-guard.test.ts exercises the real service and pipeline.
const executeGuardedTask = vi.mocked(guardedTaskService)
const dispatch = createAgentToolActions({ notify })
const call = (name: typeof AGENT_TOOL_NAMES[number], args: unknown = {}) => dispatch(session, name, args) as Promise<any>
const task = (projectId = project.id) => repo.createTask({ projectId, title: 'Task', description: 'Description' })
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-agent-tools-test-'))
  initDb(join(dir, 'db'))
  project = repo.createProject('Agent test', dir)
  project = repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent' } })
  const messageId = repo.recordChatTurn(project.id, 'Do work', { provider: 'claude', model: 'test' }, { mode: 'agent', source: 'user', depth: 0 })[1].id
  valid = true
  session = { projectId: project.id, messageId, mode: 'agent', depth: 0, counters: {}, authorize: () => {
    if (!valid) throw new AgentToolError('revoked', 'Turn revoked')
  } }
  vi.mocked(isRunning).mockReturnValue(false)
  vi.mocked(startTask).mockClear()
  vi.mocked(steerTask).mockClear()
  notify.mockClear()
  executeGuardedTask.mockReset().mockImplementation(async (input, validate) => withTaskLock(input.taskId, () => {
    operationContext.getStore()?.authorize?.()
    validate()
    repo.updateTask(input.taskId, { agentGuard: true, runState: 'running' })
    return { taskId: input.taskId, startedAt: 12345, runState: 'running' }
  }))
})

afterEach(async () => {
  vi.useRealTimers()
  await bridge?.close()
  bridge = undefined
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('agent MCP schemas and stdio dispatch', () => {
  it('publishes exactly the allowed tools, strict schemas and accurate mutation hints', async () => {
    const tools = listTools(AGENT_TOOL_NAMES)
    expect(tools.map((tool) => tool.name)).toEqual(AGENT_TOOL_NAMES)
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(tool.annotations.readOnlyHint).toBe(READ_ONLY_TOOLS.has(tool.name))
    }
    for (const denied of ['apply', 'push', 'deploy', 'discard', 'remove', 'schedule_activate']) {
      expect(tools.some((tool) => tool.name === denied as string)).toBe(false)
    }
    const ctx: AgentToolsContext = { url: 'http://127.0.0.1:1234', token: 'a'.repeat(64), projectName: 'Project', tools: ['get_task'] }
    const list = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx) as any
    expect(list.result.tools.map((tool: any) => tool.name)).toEqual(['get_task'])
    expect(await handleLine('{', ctx)).toContain('-32700')
    expect(await handleLine('{"jsonrpc":"2.0","method":"tools/call","params":{"name":"create_task"}}', ctx)).toBeNull()
    const missing = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_task' } }, null) as any
    expect(missing.result.isError).toBe(true)
  })

  it('rejects extra properties, internal actions, malformed IDs and out-of-range inputs', () => {
    const bad = [
      ['list_tasks', { limit: 101 }], ['list_tasks', { query: 'a'.repeat(201) }],
      ['get_task', { taskId: '' }], ['get_task', { taskId: 't', projectId: 'other' }],
      ['create_task', { title: 'a'.repeat(201), description: '' }],
      ['update_task', { taskId: 't', agentGuard: false }],
      ['schedule_follow_up', { inMinutes: 0, prompt: 'Later' }],
      ['schedule_follow_up', { inMinutes: 1.5, prompt: 'Later' }],
      ['notify_user', { message: 'x'.repeat(301) }],
      ['create_schedule', { title: 'a', prompt: 'b', spec: { kind: 'onTaskSettled', taskId: 't', startedAt: 1 } }],
      ['create_schedule', { title: 'a', prompt: 'b', spec: { kind: 'interval', everyMinutes: 1 } }],
      ['request_approval', { title: 'a', reason: 'b', action: { kind: 'schedule_activate', scheduleId: 's' } }]
    ] as const
    for (const [name, args] of bad) expect(inputSchemas[name].safeParse(args).success, name).toBe(false)
    expect(inputSchemas.start_task.parse({ taskId: 't' }).followUp).toBe(false)
    expect(inputSchemas.create_task.parse({ title: 't', description: '' }).followUp).toBe(false)
    expect(inputSchemas.request_approval.parse({ title: 't', reason: 'r', action: { kind: 'command', command: 'echo hi' } })).toMatchObject({
      continueAfter: true, action: { cwd: '', timeoutSec: 600 }
    })
  })

  it('keeps the complete context private with idempotent cleanup and validates loopback destination', () => {
    const context = { url: 'http://127.0.0.1:1234', token: 'a'.repeat(64), projectName: 'Name', tools: [...AGENT_TOOL_NAMES] }
    const prepared = prepareAgentToolsContext(context)
    expect(statSync(prepared.file).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(prepared.file)).mode & 0o777).toBe(0o700)
    expect(JSON.parse(readFileSync(prepared.file, 'utf8'))).toEqual(context)
    prepared.cleanup()
    prepared.cleanup()
    for (const url of ['http://localhost:1234', 'https://127.0.0.1:1234', 'http://127.0.0.1:1234/elsewhere']) {
      expect(contextSchema.safeParse({ ...context, url }).success).toBe(false)
    }
  })
})

describe('agent action scope, protection and durable continuation', () => {
  it('inserts agentGuard atomically, exposes bounded fields and logs actions', async () => {
    const create = vi.spyOn(repo, 'createTask')
    const created = await call('create_task', { title: 'Guarded', description: 'x'.repeat(10000) })
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ agentGuard: true }), created.taskId)
    expect(repo.getTask(created.taskId).agentGuard).toBe(true)
    expect(executeGuardedTask).not.toHaveBeenCalled()
    const details = await call('get_task', { taskId: created.taskId })
    expect(details.task.description).toHaveLength(8000)
    expect(details.task).not.toHaveProperty('worktreePath')
    expect((await call('list_tasks')).tasks[0]).not.toHaveProperty('description')
    expect(repo.getChatMessage(session.messageId)?.actions).toMatchObject([{ tool: 'create_task', ok: true, taskId: created.taskId }])
  })

  it('uses the protected create service and its exact start timestamp, defaulting followUp=false unless requested', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(12345)
    const quiet = await call('create_task', { title: 'Guarded quiet', description: '', start: true })
    expect(quiet.followUpScheduleId).toBeUndefined()
    expect(repo.listChatSchedules(project.id)).toEqual([])
    const created = await call('create_task', { title: 'Guarded', description: '', start: true, followUp: true })
    const followUp = repo.getChatSchedule(created.followUpScheduleId)!
    expect(followUp.spec).toEqual({ kind: 'onTaskSettled', taskId: created.taskId, startedAt: 12345 })
    expect(followUp.prompt).toBe(DEFAULT_TASK_FOLLOW_UP)
    expect(followUp.depth).toBe(1)
    expect(executeGuardedTask).not.toHaveBeenCalled()
    expect(startTask).toHaveBeenCalledWith(created.taskId, undefined)
    expect(steerTask).not.toHaveBeenCalled()
    expect(session.counters).toMatchObject({ create_task: 2, start_task: 2 })
  })

  it('routes questions through requestChanges and rejects active unguarded tasks', async () => {
    const t = task()
    repo.updateTask(t.id, { runState: 'needs_input', statusText: 'Which option?' })
    await expect(call('start_task', { taskId: t.id })).rejects.toMatchObject({ code: 'invalid_request' })
    await call('start_task', { taskId: t.id, comment: 'Use the existing requirements', followUp: false })
    expect(executeGuardedTask).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'requestChanges', comment: 'Use the existing requirements' }), expect.any(Function))
    repo.updateTask(t.id, { runState: 'needs_input' })
    await call('steer_task', { taskId: t.id, comment: 'Keep the same approach' })
    expect(executeGuardedTask).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'requestChanges' }), expect.any(Function))
    repo.updateTask(t.id, { agentGuard: false })
    vi.mocked(isRunning).mockReturnValue(true)
    await expect(call('steer_task', { taskId: t.id, comment: 'Continue' })).rejects.toMatchObject({ code: 'busy' })
    await expect(call('start_task', { taskId: t.id })).rejects.toMatchObject({ code: 'busy' })
    expect(repo.getTask(t.id).agentGuard).toBe(false)
  })

  it('defaults to the production protected task executor', () => {
    expect(createAgentToolActions({ notify })).toBeTypeOf('function')
  })

  it('checks every task/schedule/action ID against the project', async () => {
    const other = repo.createProject('Other', join(dir, 'other'))
    const foreign = task(other.id)
    for (const [name, args] of [
      ['get_task', { taskId: foreign.id }], ['get_task_diff', { taskId: foreign.id }],
      ['update_task', { taskId: foreign.id, title: 'Bad' }], ['start_task', { taskId: foreign.id }],
      ['steer_task', { taskId: foreign.id, comment: 'Bad' }],
      ['request_approval', { title: 'Bad', reason: 'Bad', action: { kind: 'task_remove', taskId: foreign.id } }]
    ] as const) await expect(call(name, args)).rejects.toMatchObject({ code: 'forbidden' })
    const schedule = repo.createChatSchedule({ projectId: other.id, title: 'Other', prompt: 'Other', purpose: 'recurring', spec: { kind: 'interval', everyMinutes: 15 }, mode: 'agent', status: 'active', createdBy: 'user', nextRunAt: Date.now() })
    await expect(call('pause_schedule', { scheduleId: schedule.id })).rejects.toMatchObject({ code: 'not_found' })
    await expect(call('request_approval', { title: 'Bad', reason: 'Bad', action: { kind: 'command', command: 'true', cwd: '../' } })).rejects.toThrow()
    await expect(call('request_approval', { title: 'Bad', reason: 'Bad', action: { kind: 'repo_push', repo: 'missing' } })).rejects.toThrow()
  })

  it.each(['update_task', 'start_task', 'steer_task'] as const)('rechecks authorization and scope after the task lock (%s)', async (name) => {
    const t = task()
    const hold = gate()
    const locked = gate()
    const lock = withTaskLock(t.id, async () => { locked.release(); await hold.promise })
    await locked.promise
    const result = call(name, { taskId: t.id, ...(name === 'update_task' ? { title: 'New' } : { comment: 'Continue' }) }).catch((error) => error)
    valid = false
    hold.release()
    await lock
    expect(await result).toMatchObject({ code: 'revoked' })
    expect(repo.getTask(t.id)).toMatchObject({ title: 'Task', agentGuard: false })
  })

  it('rechecks project ownership after waiting for a task lock', async () => {
    const t = task()
    const other = repo.createProject('Other', dir)
    const hold = gate(), locked = gate()
    const lock = withTaskLock(t.id, async () => { locked.release(); await hold.promise })
    await locked.promise
    const result = call('update_task', { taskId: t.id, title: 'Bad' }).catch((error) => error)
    repo.updateTask(t.id, { projectId: other.id })
    hold.release()
    await lock
    expect(await result).toMatchObject({ code: 'forbidden' })
    expect(repo.getTask(t.id).title).toBe('Task')
  })

  it('does not relabel an unguarded process that became active while waiting for the lock', async () => {
    const t = task()
    const hold = gate(), locked = gate()
    const lock = withTaskLock(t.id, async () => { locked.release(); await hold.promise })
    await locked.promise
    const result = call('steer_task', { taskId: t.id, comment: 'Continue' }).catch((error) => error)
    vi.mocked(isRunning).mockReturnValue(true)
    hold.release()
    await lock
    expect(await result).toMatchObject({ code: 'busy' })
    expect(repo.getTask(t.id).agentGuard).toBe(false)
  })

  it('bounds diff to 60000 characters and exposes only the last five runs', async () => {
    const t = task()
    vi.spyOn(tasks, 'diffSummary').mockResolvedValue({ files: [], insertions: 0, deletions: 0, hasChanges: true })
    vi.spyOn(tasks, 'diff').mockResolvedValue('a'.repeat(60001))
    const diff = await call('get_task_diff', { taskId: t.id })
    expect(diff.diff).toHaveLength(60000)
    expect(diff.truncated).toBe(true)
    vi.spyOn(repo, 'listRuns').mockReturnValue(Array.from({ length: 8 }, (_, i) => ({ role: 'worker', status: 'succeeded', model: `${i}`, startedAt: i, endedAt: i + 1, cliSessionId: 'PRIVATE' })) as any)
    const details = await call('get_task', { taskId: t.id })
    expect(details.runs.map((run: any) => run.model)).toEqual(['3', '4', '5', '6', '7'])
    expect(JSON.stringify(details)).not.toContain('PRIVATE')

    vi.restoreAllMocks()
    const failedRun = repo.createRun({ taskId: t.id, role: 'worker', provider: 'codex', model: 'gpt-5', cliSessionId: 'SECRET-SESSION' })
    repo.addRunEvent(failedRun.id, t.id, { type: 'stderr', text: `${'x'.repeat(2500)}ROOT-CAUSE-TAIL` })
    repo.addRunEvent(failedRun.id, t.id, { type: 'result', isError: true, text: 'Build exited 1' })
    repo.updateRun(failedRun.id, { status: 'failed', exitCode: 1, endedAt: Date.now() })
    const failedDetails = await call('get_task', { taskId: t.id })
    expect(failedDetails.runs.at(-1)).toMatchObject({ role: 'worker', provider: 'codex', status: 'failed', exitCode: 1 })
    expect(failedDetails.runs.at(-1).errors).toContain('ROOT-CAUSE-TAIL')
    expect(failedDetails.runs.at(-1).errors).toContain('Build exited 1')
    expect(failedDetails.runs.at(-1).errors.length).toBeLessThanOrEqual(2000)
    expect(JSON.stringify(failedDetails)).not.toContain('SECRET-SESSION')
  })

  it('creates pending recurring plans with linked internal approval and durable follow-ups', async () => {
    const created = await call('create_schedule', { title: 'Check', prompt: 'Review', spec: { kind: 'interval', everyMinutes: 15 }, mode: 'agent' })
    expect(created.status).toBe('pending_approval')
    expect(repo.getChatSchedule(created.scheduleId)).toMatchObject({ status: 'pending_approval', createdBy: 'agent', approvalId: created.approvalId })
    expect(repo.getChatApproval(created.approvalId)?.action).toEqual({ kind: 'schedule_activate', scheduleId: created.scheduleId })
    const later = await call('schedule_follow_up', { inMinutes: 2, prompt: 'Check later' })
    expect(repo.getChatSchedule(later.scheduleId)).toMatchObject({ depth: 1, spec: { kind: 'once', at: later.runAt } })
    expect((await call('list_schedules')).schedules).toHaveLength(2)
    expect((await call('list_approvals', { status: 'pending' })).approvals).toHaveLength(1)
  })

  it.each(['project', 'turn'] as const)('removes an unapproved new schedule when the %s approval limit is exhausted', async (limit) => {
    const count = limit === 'project' ? 20 : 5
    for (let i = 0; i < count; i++) {
      const messageId = limit === 'turn' ? session.messageId
        : repo.recordChatTurn(project.id, `Earlier turn ${i}`, { provider: 'claude', model: 'test' }).at(-1)!.id
      await approvalRequests.requestApproval(project.id, messageId, {
        title: `Approval ${i}`, reason: 'Existing request', action: { kind: 'command', command: `echo ${i}`, cwd: '', timeoutSec: 10 }
      })
    }
    const existing = repo.createChatSchedule({ projectId: project.id, title: 'Existing', prompt: 'Keep this plan', spec: { kind: 'interval', everyMinutes: 30 } })
    const removed: string[] = []
    const unsubscribe = subscribe((event) => {
      if (event.type === 'chatScheduleRemoved') removed.push(event.payload.id)
    })
    try {
      await expect(call('create_schedule', { title: 'New', prompt: 'Review', spec: { kind: 'interval', everyMinutes: 15 } }))
        .rejects.toThrow(limit === 'project' ? '20 pending approvals' : '5 new approvals')
    } finally { unsubscribe() }
    expect(repo.listChatSchedules(project.id)).toEqual([existing])
    expect(repo.listChatApprovals(project.id)).toHaveLength(count)
    expect(removed).toHaveLength(1)
    expect(repo.getChatMessage(session.messageId)?.actions.at(-1)).toMatchObject({ tool: 'create_schedule', ok: false })
    expect(repo.getChatMessage(session.messageId)?.actions.at(-1)).not.toHaveProperty('scheduleId')
  })

  it('preserves a committed schedule and approval pair after an uncertain approval result', async () => {
    const original = approvalRequests.requestScheduleApproval
    vi.spyOn(approvalRequests, 'requestScheduleApproval').mockImplementation(async (...args) => {
      await original(...args)
      throw new Error('Response interrupted after commit')
    })
    await expect(call('create_schedule', { title: 'Check', prompt: 'Review', spec: { kind: 'interval', everyMinutes: 15 } }))
      .rejects.toThrow('Response interrupted after commit')
    const [schedule] = repo.listChatSchedules(project.id)
    const [approval] = repo.listChatApprovals(project.id)
    expect(schedule).toMatchObject({ status: 'pending_approval', approvalId: approval.id })
    expect(approval.action).toEqual({ kind: 'schedule_activate', scheduleId: schedule.id })
    expect(repo.getChatMessage(session.messageId)?.actions.at(-1)).toMatchObject({ ok: false, scheduleId: schedule.id })
  })

  it('enforces every mutation budget across action factories/fallbacks', async () => {
    const otherDispatch = createAgentToolActions({ notify })
    for (const [name, limit] of Object.entries(AGENT_TOOL_LIMITS)) {
      const args: Record<string, unknown> = {
        create_task: { title: 't', description: '' }, update_task: { taskId: 'x' }, start_task: { taskId: 'x' }, steer_task: { taskId: 'x', comment: 'c' },
        create_schedule: { title: 't', prompt: 'p', spec: { kind: 'interval', everyMinutes: 15 } }, pause_schedule: { scheduleId: 'x' },
        schedule_follow_up: { prompt: 'p', inMinutes: 1 }, request_approval: { title: 't', reason: 'r', action: { kind: 'command', command: 'true' } }, notify_user: { message: 'm' }
      }
      const t = task()
      const schedule = repo.createChatSchedule({ projectId: project.id, title: 't', prompt: 'p', spec: { kind: 'interval', everyMinutes: 15 }, purpose: 'recurring', createdBy: 'user', mode: 'agent', status: 'active', nextRunAt: Date.now() })
      const a = args[name] as any
      if (a.taskId) a.taskId = t.id
      if (a.scheduleId) a.scheduleId = schedule.id
      session.counters[name as keyof typeof session.counters] = limit
      await expect(otherDispatch(session, name as any, a)).rejects.toMatchObject({ code: 'limit' })
    }
    expect(executeGuardedTask).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('rejects excess depth before task insertion/start and rate limits notification across turns', async () => {
    session.depth = 5
    await expect(call('schedule_follow_up', { prompt: 'Later', inMinutes: 1 })).rejects.toMatchObject({ code: 'limit' })
    await expect(call('create_task', { title: 't', description: '', start: true, followUp: true })).rejects.toMatchObject({ code: 'limit' })
    expect(repo.listTasks(project.id)).toEqual([])
    await call('notify_user', { message: 'Done' })
    session.counters = {}
    await expect(call('notify_user', { message: 'Again' })).rejects.toMatchObject({ code: 'limit' })
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('retains a created task in action history even when the subsequent protected start fails', async () => {
    vi.mocked(startTask).mockImplementationOnce(() => { throw new AgentToolError('conflict', 'Unavailable') })
    await expect(call('create_task', { title: 't', description: '', start: true })).rejects.toMatchObject({ code: 'conflict' })
    const [created] = repo.listTasks(project.id)
    expect(created.agentGuard).toBe(true)
    expect(repo.getChatMessage(session.messageId)?.actions).toMatchObject([{ ok: false, tool: 'create_task', taskId: created.id }])
  })

  it('re-authorizes an approval after its asynchronous preview, before inserting it', async () => {
    const pending = call('request_approval', { title: 'Review', reason: 'Required', action: { kind: 'command', command: 'echo hi' } })
    valid = false
    await expect(pending).rejects.toMatchObject({ code: 'revoked' })
    expect(repo.listChatApprovals(project.id)).toEqual([])
  })

  it('lists MCP servers with strict safe fields and no secrets, env values, or raw args', async () => {
    configureMcpStorage({
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`enc:${s}`),
      decryptString: (b) => b.toString().slice(4)
    })
    const bearer = saveServer({
      id: '', name: 'github', transport: 'http', url: 'https://gh.example/mcp',
      auth: { kind: 'bearer' }, enabledByDefault: true, allowReadOnlyRoles: false, allowAgent: true
    }, 'SUPER_SECRET_BEARER')
    const header = saveServer({
      id: '', name: 'custom_hdr', transport: 'http', url: 'https://hdr.example/mcp',
      auth: { kind: 'header', headerName: 'X-Api-Key' }, enabledByDefault: false, allowReadOnlyRoles: false, allowAgent: false
    }, 'SUPER_SECRET_HEADER')
    const local = saveServer({
      id: '', name: 'local_cli', transport: 'stdio', command: 'npx', args: ['-y', 'secret-arg-value'],
      env: { CONFIG_MODE: 'secret-env-value' }, auth: { kind: 'none' }, enabledByDefault: true, allowReadOnlyRoles: true, allowAgent: false
    })
    const oauth = saveServer({
      id: '', name: 'oauth_srv', transport: 'http', url: 'https://oauth.example/mcp?api_key=SUPER_SECRET_QUERY',
      auth: { kind: 'oauth', clientId: 'public-client', scopes: 'read' }, enabledByDefault: false, allowReadOnlyRoles: false, allowAgent: false
    })
    setSecret(oauth.id, {
      accessToken: 'SUPER_SECRET_ACCESS', refreshToken: 'SUPER_SECRET_REFRESH', clientSecret: 'SUPER_SECRET_CLIENT'
    })
    repo.updateProject(project.id, { settings: { ...project.settings, mcpOverrides: { [header.id]: true, [local.id]: false } } })

    const res = await call('list_mcp_servers')
    expect(res.servers).toHaveLength(4)
    const serialized = JSON.stringify(res)
    // Covers stored tokens, OAuth secrets and credentials in a URL query saved from Settings.
    expect(serialized).not.toContain('SUPER_SECRET')
    expect(res.servers.find((s: any) => s.id === oauth.id)).toMatchObject({ url: 'https://oauth.example/mcp?<redacted>', authStatus: 'ok' })

    // The agent also reads approval previews (list_approvals), so they are redacted too.
    const enable = await call('request_approval', {
      title: 'Enable OAuth server', reason: 'Test', action: { kind: 'mcp_enable', serverId: oauth.id }
    })
    expect(JSON.stringify(enable)).not.toContain('SUPER_SECRET')
    expect(JSON.stringify(await call('list_approvals'))).not.toContain('SUPER_SECRET')
    delete session.counters.request_approval
    expect(serialized).not.toContain('SUPER_SECRET_BEARER')
    expect(serialized).not.toContain('SUPER_SECRET_HEADER')
    expect(serialized).not.toContain('secret-env-value')
    expect(serialized).not.toContain('secret-arg-value')

    const byName = Object.fromEntries(res.servers.map((s: any) => [s.name, s]))
    expect(Object.keys(byName.github).sort()).toEqual(['allowAgent', 'authKind', 'authStatus', 'enabledForProject', 'id', 'name', 'transport', 'url'])
    expect(byName.github).toMatchObject({ id: bearer.id, authKind: 'bearer', authStatus: 'ok', enabledForProject: true, allowAgent: true })

    expect(Object.keys(byName.custom_hdr).sort()).toEqual(['allowAgent', 'authKind', 'authStatus', 'enabledForProject', 'headerName', 'id', 'name', 'transport', 'url'])
    expect(byName.custom_hdr).toMatchObject({ id: header.id, authKind: 'header', headerName: 'X-Api-Key', authStatus: 'ok', enabledForProject: true, allowAgent: false })

    expect(Object.keys(byName.local_cli).sort()).toEqual(['allowAgent', 'argCount', 'authKind', 'authStatus', 'command', 'enabledForProject', 'id', 'name', 'transport'])
    expect(byName.local_cli).toMatchObject({ id: local.id, command: 'npx', argCount: 2, authKind: 'none', authStatus: 'n/a', enabledForProject: false, allowAgent: false })

    for (const entry of res.servers) {
      for (const forbidden of ['env', 'args', 'hasSecret', 'token', 'headers', 'secret', 'clientSecret', 'tokenExpiresAt']) {
        expect(entry).not.toHaveProperty(forbidden)
      }
    }

    // Invalid mcp_add returns invalid_request without burning turn quota
    await expect(call('request_approval', {
      title: 'Bad MCP', reason: 'Test',
      action: { kind: 'mcp_add', name: 'aide_agent', transport: 'http', url: 'https://a.example/mcp', auth: { kind: 'none' } }
    })).rejects.toMatchObject({ code: 'invalid_request' })
    expect(session.counters.request_approval).toBeUndefined()
  })
})

async function http(lease: AgentBridgeLease, options: { method?: string; path?: string; headers?: Record<string, string>; body?: string; chunked?: boolean } = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const bodyText = options.body ?? (options.method === 'GET' ? '' : '{}')
    const req = request(`${lease.url}${options.path ?? '/v1/tools/list_tasks'}`, {
      method: options.method ?? 'POST', headers: { Authorization: `Bearer ${lease.token}`, 'Content-Type': 'application/json', ...options.headers }
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(body) }))
    })
    req.on('error', (error) => reject(new Error(`${JSON.stringify({ ...options, body: options.body?.length })}: ${error.message}`)))
    if (options.chunked) req.write(bodyText)
    req.end(options.chunked ? undefined : bodyText)
  })
}

describe('authenticated loopback bridge', () => {
  it('checks exact Host, any Origin, token, route, content type and both body limits', async () => {
    const handler = vi.fn(async () => ({ tasks: [] }))
    bridge = new AgentToolsBridge(handler)
    const lease = await bridge.lease(session)
    expect(lease.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(lease.token).toMatch(/^[a-f0-9]{64}$/)
    for (const headers of [{ Host: 'localhost' }, { Origin: '' }, { Origin: 'http://example.test' }, { Authorization: 'Bearer wrong' }]) {
      const result = await http(lease, { headers })
      expect(result.status).toBe(401)
      expect(result.body).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
    }
    expect((await http(lease, { method: 'GET' })).status).toBe(404)
    expect((await http(lease, { path: '/v1/tools/push' })).status).toBe(404)
    expect((await http(lease, { path: '/v1/tools/list_tasks?x=1' })).status).toBe(404)
    expect((await http(lease, { headers: { 'Content-Type': 'text/plain' } })).status).toBe(400)
    expect((await http(lease, { headers: { 'Content-Encoding': 'gzip' } })).status).toBe(400)
    expect((await http(lease, { body: '{' })).status).toBe(400)
    const body = JSON.stringify({ data: 'x'.repeat(BRIDGE_BODY_LIMIT) })
    expect((await http(lease, { body, headers: { 'Content-Length': String(Buffer.byteLength(body)) } })).status).toBe(413)
    expect((await http(lease, { body, chunked: true })).status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
    expect((await http(lease)).body).toEqual({ ok: true, result: { tasks: [] } })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('isolates tokens and allowed tools and immediately rejects revoked leases', async () => {
    bridge = new AgentToolsBridge(dispatch)
    const one = await bridge.lease(session, ['list_tasks'])
    const two = await bridge.lease(session)
    expect(one.token).not.toBe(two.token)
    expect((await http(one, { path: '/v1/tools/create_task', body: '{"title":"t","description":""}' })).status).toBe(403)
    one.revoke()
    expect((await http(one)).status).toBe(401)
    expect((await http(two)).body.ok).toBe(true)
    expect(repo.listTasks(project.id)).toEqual([])
  })

  it('expires authorization after 60 seconds without retrying or losing track of in-flight work', async () => {
    const arrived = gate(), hold = gate()
    const sideEffect = vi.fn()
    bridge = new AgentToolsBridge(async (session) => {
      arrived.release()
      await hold.promise
      operationContext.getStore()?.authorize?.()
      session.authorize()
      sideEffect()
      return {}
    })
    const lease = await bridge.lease(session)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = http(lease)
    await arrived.promise
    await vi.advanceTimersByTimeAsync(BRIDGE_TIMEOUT_MS)
    expect((await result).body).toMatchObject({ ok: false, error: { code: 'revoked', message: expect.stringContaining('timed out') } })
    const drained = vi.fn()
    const drain = bridge.drain().then(drained)
    await Promise.resolve()
    expect(drained).not.toHaveBeenCalled()
    hold.release()
    await drain
    expect(sideEffect).not.toHaveBeenCalled()
  })

  it('revokes queued mutations under their lock, then drains before finalization', async () => {
    const t = task()
    const hold = gate(), locked = gate(), arrived = gate()
    const lock = withTaskLock(t.id, async () => { locked.release(); await hold.promise })
    await locked.promise
    bridge = new AgentToolsBridge(async (...args) => { arrived.release(); return dispatch(...args) })
    const lease = await bridge.lease(session)
    const result = http(lease, { path: '/v1/tools/update_task', body: JSON.stringify({ taskId: t.id, title: 'Bad' }) })
    await arrived.promise
    lease.revoke()
    hold.release()
    await lock
    expect((await result).body).toMatchObject({ ok: false, error: { code: 'revoked' } })
    await bridge.drain()
    expect(repo.getTask(t.id).title).toBe('Task')
  })

  it('retains completed mutation results after revoke and never retries client failures', async () => {
    const done = gate(), hold = gate()
    bridge = new AgentToolsBridge(async () => { done.release(); await hold.promise; return { taskId: 'completed' } })
    const lease = await bridge.lease(session)
    const result = http(lease)
    await done.promise
    lease.revoke()
    hold.release()
    expect((await result).body).toEqual({ ok: true, result: { taskId: 'completed' } })
    const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('uncertain'))
    const response = await callBridge({ ...lease, projectName: 'Project', tools: ['create_task'] }, 'create_task', { title: 't', description: '' })
    expect(response).toMatchObject({ ok: false, error: { code: 'internal', message: expect.stringContaining('Do not automatically retry') } })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
