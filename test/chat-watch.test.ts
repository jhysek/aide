import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import type { BrowserWindow, WebContents } from 'electron'
import type { ChatMessage, Project, Task } from '../src/shared/types'
import { getDb, initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { emit, eventsSince, currentSeq, subscribe } from '../src/main/events'
import { ChatScheduler } from '../src/main/chat/scheduler'
import { startChatTurn } from '../src/main/chat/service'
import { enqueueTaskFollowUp, enqueueFollowUp } from '../src/main/chat/schedules'
import { getTaskTransition, startTaskTransitions, stopTaskTransitions, taskFollowUpReady } from '../src/main/chat/taskTransitions'
import { runWatch } from '../src/main/chat/watch'
import { recoverApprovals } from '../src/main/chat/approvals'
import { stopNewOperations } from '../src/main/services/operationContext'
import { ServiceError } from '../src/main/services/errors'
import { createAgentToolActions } from '../src/main/agentTools/actions'
import type { BridgeSession } from '../src/main/agentTools/types'
import { startTask } from '../src/main/orchestration/pipeline'
import { taskFailureKey } from '../src/main/chat/failures'
import {
  notifyChatApproval, notifyChatResult, notifyChatUser, setChatViewState,
  startChatNotifications, stopChatNotifications
} from '../src/main/chat/notifications'

const desktop = vi.hoisted(() => ({
  supported: true, fail: false, notices: [] as { options: unknown; handlers: Record<string, () => void> }[],
  focused: null as unknown, windows: [] as unknown[], handle: vi.fn(), removeHandler: vi.fn()
}))
vi.mock('electron', () => ({
  Notification: class {
    static isSupported() { return desktop.supported }
    handlers: Record<string, () => void> = {}
    constructor(public options: unknown) { desktop.notices.push(this) }
    on(name: string, fn: () => void) { this.handlers[name] = fn }
    show() { if (desktop.fail) throw new Error('OS denied notification') }
  },
  BrowserWindow: {
    fromWebContents: (sender: unknown) => desktop.windows.find((win: any) => win.webContents === sender),
    getFocusedWindow: () => desktop.focused,
    getAllWindows: () => desktop.windows
  },
  ipcMain: { handle: desktop.handle, removeHandler: desktop.removeHandler }
}))
vi.mock('../src/main/chat/service', () => ({ chatBusy: vi.fn(() => false), startChatTurn: vi.fn() }))
vi.mock('../src/main/orchestration/pipeline', () => ({ cancelTask: vi.fn(), startTask: vi.fn(), isRunning: vi.fn(() => false) }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))

let dir: string
let project: Project
let scheduler: ChatScheduler
let busy: boolean
let accept: ReturnType<typeof vi.fn<typeof startChatTurn>>
let budgetLimited: ReturnType<typeof vi.fn>
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms)
const watch = () => runWatch(project.id, Date.now(), { start: accept, busy: () => busy, budgetLimited })
const agent = () => project.settings.agents.orchestrator
const reopen = () => { stopTaskTransitions(); getDb().$client.close(); initDb(dir); startTaskTransitions() }
const task = () => repo.createTask({ projectId: project.id, title: 'Watch task', description: 'Requirements' })
function settle(id: string, state: Task['runState'] = 'waiting', statusText?: string) {
  advance(1)
  const startedAt = Date.now()
  repo.updateTask(id, { runState: 'running' })
  const run = repo.createRun({ taskId: id, provider: 'codex', model: 'test', role: 'worker' })
  advance(1)
  repo.updateRun(run.id, { status: state === 'failed' ? 'failed' : 'succeeded', endedAt: Date.now() })
  repo.updateTask(id, { runState: state, statusText: statusText ?? (state === 'failed' ? 'Same build failure' : 'Ready') })
  return { taskId: id, startedAt, runState: 'running' as const }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse('2026-11-21T12:00:00Z'))
  dir = mkdtempSync(join(tmpdir(), 'aide-watch-'))
  initDb(dir)
  project = repo.createProject('Watch', dir)
  project = repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent' } })
  busy = false
  budgetLimited = vi.fn()
  accept = vi.fn((id, prompt, meta, reservation) => {
    const messages = repo.reserveAutonomousChatTurn(id, prompt, agent(), { ...meta, source: meta.source as 'watch' }, reservation)
    if (!messages) throw new ServiceError('conflict', 'Rejected')
    busy = true
    return { messages, activeMessageId: messages[1].id }
  })
  scheduler = new ChatScheduler({ start: accept, busy: () => busy, notifyBudget: budgetLimited, agentAvailability: () => ({ available: true }) })
  desktop.supported = true
  desktop.fail = false
  desktop.focused = null
  desktop.windows = []
  desktop.notices.length = 0
})
afterEach(() => {
  scheduler.stop()
  stopTaskTransitions()
  stopChatNotifications()
  vi.useRealTimers()
  vi.restoreAllMocks()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('task transitions and registration races', () => {
  it('recognizes a task that settled before its follow-up was registered', () => {
    startTaskTransitions()
    const start = settle(task().id)
    const plan = enqueueTaskFollowUp(project.id, 'Review', start, { depth: 1 })
    expect(repo.getChatSchedule(plan.id)?.nextRunAt).toBe(Date.now())
    expect(taskFollowUpReady(plan)).toBe(true)
    scheduler.start()
    expect(accept.mock.calls[0][2]).toMatchObject({ source: 'follow_up', triggerTaskIds: [start.taskId] })
  })

  it('checks current newer runs on restart, ignoring an old completed run', () => {
    const start = settle(task().id)
    const old = enqueueTaskFollowUp(project.id, 'Current', { ...start, startedAt: Date.now() + 1 }, { depth: 1 })
    const ready = enqueueTaskFollowUp(project.id, 'Review', start, { depth: 1 })
    reopen()
    expect(repo.getChatSchedule(old.id)?.nextRunAt).toBeNull()
    expect(repo.getChatSchedule(ready.id)?.nextRunAt).toBe(Date.now())
    expect(taskFollowUpReady(old)).toBe(false)
    expect(taskFollowUpReady(ready)).toBe(true)
  })

  it('defers a previously due task follow-up while a newer run is running', () => {
    startTaskTransitions()
    const start = settle(task().id)
    const plan = enqueueTaskFollowUp(project.id, 'Review', start, { depth: 1 })
    advance(1)
    repo.updateTask(start.taskId, { runState: 'running' })
    const newRun = repo.createRun({ taskId: start.taskId, role: 'worker', provider: 'codex', model: 'test' })
    scheduler.start()
    expect(accept).not.toHaveBeenCalled()
    repo.updateRun(newRun.id, { status: 'succeeded', endedAt: Date.now() })
    repo.updateTask(start.taskId, { runState: 'waiting' })
    scheduler.tick()
    expect(accept).toHaveBeenCalledOnce()
    expect(repo.getChatSchedule(plan.id)?.status).toBe('finished')
  })

  it('persists a running-to-failed registration without a created run', () => {
    startTaskTransitions()
    const item = task()
    repo.updateTask(item.id, { runState: 'running' })
    const startedAt = Date.now()
    advance(1)
    repo.updateTask(item.id, { runState: 'failed', statusText: 'Preparation failed' })
    reopen()
    const plan = enqueueTaskFollowUp(project.id, 'Review', { taskId: item.id, startedAt, runState: 'running' }, { depth: 1 })
    expect(taskFollowUpReady(plan)).toBe(true)
    expect(repo.getChatSchedule(plan.id)?.nextRunAt).toBe(Date.now())
  })

  it('finishes follow-ups and removes transition evidence on taskRemoved', () => {
    startTaskTransitions()
    const item = task()
    repo.updateTask(item.id, { runState: 'running' })
    const plan = enqueueTaskFollowUp(project.id, 'Review', { taskId: item.id, startedAt: Date.now(), runState: 'running' }, { depth: 1 })
    repo.removeTask(item.id)
    expect(repo.getChatSchedule(plan.id)).toMatchObject({ status: 'finished', nextRunAt: null })
    expect(getTaskTransition(item.id)).toBeUndefined()
  })
})

describe('Watch with Agent mode unavailable', () => {
  const unavailable = { available: false as const, reason: 'no guarded profile' }
  const failedTask = () => { startTaskTransitions(); const item = task(); settle(item.id, 'failed'); advance(60_000); return item }

  it('skips without consuming the trigger, notifies once per 24h and starts exactly once after recovery', () => {
    const notify = vi.fn()
    let availability: { available: boolean; reason?: string } = unavailable
    const probe = vi.fn(() => availability as never)
    scheduler = new ChatScheduler({ start: accept, busy: () => busy, notifyBudget: budgetLimited, notifyAgentUnavailable: notify, agentAvailability: probe })
    const item = failedTask()
    scheduler.start()
    expect(accept).not.toHaveBeenCalled()
    expect(repo.listChatMessages(project.id)).toHaveLength(0)
    expect(repo.getChatAutonomousBudget(project.id, Date.now()).turns).toBe(0)
    expect(notify).toHaveBeenCalledOnce()
    expect(notify).toHaveBeenCalledWith(project.id, 'no guarded profile')
    advance(31_000)
    scheduler.tick()
    expect(notify).toHaveBeenCalledOnce()
    expect(accept).not.toHaveBeenCalled()
    availability = { available: true }
    advance(31_000)
    scheduler.tick()
    expect(accept).toHaveBeenCalledOnce()
    expect(accept.mock.calls[0][2]).toMatchObject({ source: 'watch', triggerTaskIds: [item.id] })
    busy = false
    scheduler.tick()
    expect(accept).toHaveBeenCalledOnce()
  })

  it('does not probe availability when nothing would start, including normal settled tasks', () => {
    const probe = vi.fn(() => ({ available: true }) as never)
    runWatch(project.id, Date.now(), { start: accept, busy: () => busy, budgetLimited, agentAvailability: probe })
    startTaskTransitions()
    settle(task().id, 'waiting')
    settle(task().id, 'needs_input')
    advance(60_000)
    runWatch(project.id, Date.now(), { start: accept, busy: () => busy, budgetLimited, agentAvailability: probe })
    repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'consult' } })
    failedTask()
    runWatch(project.id, Date.now(), { start: accept, busy: () => busy, budgetLimited, agentAvailability: probe })
    expect(probe).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()
  })
})

describe('Watch', () => {
  it('starts the live debounce at the failed transition after lengthy pipeline verification', () => {
    startTaskTransitions()
    const item = task()
    repo.updateTask(item.id, { runState: 'running' })
    const run = repo.createRun({ taskId: item.id, provider: 'codex', model: 'test', role: 'worker' })
    repo.updateRun(run.id, { status: 'failed', endedAt: Date.now() })
    advance(5 * 60_000)
    repo.updateTask(item.id, { runState: 'failed', statusText: 'Pipeline error' })
    expect(getTaskTransition(item.id)?.settledAt).toBe(Date.now())
    watch()
    advance(59_999)
    watch()
    expect(accept).not.toHaveBeenCalled()
    // Recovery must retain a known transition timestamp rather than revert to endedAt.
    reopen()
    watch()
    expect(accept).not.toHaveBeenCalled()
    advance(1)
    watch()
    expect(accept).toHaveBeenCalledOnce()
  })

  it('prevents a second repair of the same failure in Watch → task → follow-up across restart', async () => {
    startTaskTransitions()
    const item = task()
    settle(item.id, 'failed')
    const key = taskFailureKey(repo.getTask(item.id))!
    advance(60_000)
    watch()
    const watchMessage = accept.mock.results[0].value!.messages[1]
    const actions = createAgentToolActions({ notify: () => true })
    const session = (messageId: string, depth: number): BridgeSession => ({
      projectId: project.id, messageId, mode: 'agent', depth, counters: {}, authorize: () => {}
    })
    vi.mocked(startTask).mockImplementation((id) => { settle(id, 'failed') })
    const repair = await actions(session(watchMessage.id, 1), 'start_task', { taskId: item.id, followUp: true }) as { followUpScheduleId: string }
    expect(startTask).toHaveBeenCalledOnce()
    expect(taskFailureKey(repo.getTask(item.id))).toBe(key)
    expect(repo.getChatFailureContext(watchMessage.id)).toEqual([key])
    repo.completeChatTurn(watchMessage.id, 'Review repair outcome', [])
    repo.clearChatMessages(project.id)
    reopen()
    busy = false
    scheduler.start()
    const followUpMessage = accept.mock.results[1].value!.messages[1]
    expect(followUpMessage).toMatchObject({ source: 'follow_up', scheduleId: repair.followUpScheduleId })
    expect(repo.getChatFailureContext(followUpMessage.id)).toEqual([key])
    await expect(actions(session(followUpMessage.id, 2), 'start_task', { taskId: item.id })).rejects.toMatchObject({ code: 'limit' })
    await expect(actions(session(followUpMessage.id, 2), 'steer_task', { taskId: item.id, comment: 'Retry' })).rejects.toMatchObject({ code: 'limit' })
    expect(startTask).toHaveBeenCalledOnce()
    // A different failure and explicit user authorization remain actionable.
    repo.updateTask(item.id, { statusText: 'Different failure' })
    await actions(session(followUpMessage.id, 2), 'start_task', { taskId: item.id, followUp: false })
    expect(startTask).toHaveBeenCalledTimes(2)
    const user = repo.recordChatTurn(project.id, 'Try the original failure again', agent(), { source: 'user', mode: 'agent' })[1]
    await actions(session(user.id, 0), 'start_task', { taskId: item.id, followUp: false })
    expect(startTask).toHaveBeenCalledTimes(3)
  })

  it('debounces running → failed for 60s, defers busy, investigates failures and deduplicates updates/restarts', () => {
    startTaskTransitions()
    const item = task()
    settle(item.id, 'failed')
    advance(59_999)
    watch()
    expect(accept).not.toHaveBeenCalled()
    advance(1)
    busy = true
    watch()
    expect(accept).not.toHaveBeenCalled()
    busy = false
    watch()
    expect(accept).toHaveBeenCalledOnce()
    expect(accept.mock.calls[0][1]).toContain('Investigate why it failed')
    expect(accept.mock.calls[0][1]).toContain('propose a concrete solution')
    expect(accept.mock.calls[0][1]).not.toContain('For needs_input, answer only')
    expect(accept.mock.calls[0][2]).toMatchObject({ source: 'watch', depth: 1, triggerTaskIds: [item.id] })
    const key = accept.mock.calls[0][2].triggerKey
    repo.updateTask(item.id, { statusText: 'Unrelated metadata change' })
    repo.clearChatMessages(project.id)
    reopen()
    busy = false
    watch()
    expect(getTaskTransition(item.id)?.triggerKey).toBe(key)
    expect(accept).toHaveBeenCalledOnce()
  })

  it.each(['waiting', 'needs_input', 'idle'] as const)('ignores normal %s outcomes even with agentWatch enabled and after restart', (state) => {
    repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent', agentWatch: true } })
    startTaskTransitions()
    const item = task()
    settle(item.id, state)
    advance(120_000)
    watch()
    reopen()
    advance(120_000)
    watch()
    expect(accept).not.toHaveBeenCalled()
    expect(repo.getChatAutonomousBudget(project.id, Date.now()).turns).toBe(0)
  })

  it('initializes failed run evidence at startup while ignoring waiting, needs_input and idle tasks', () => {
    const failed = task()
    settle(failed.id, 'failed')
    const waiting = task()
    settle(waiting.id, 'waiting')
    const needsInput = task()
    settle(needsInput.id, 'needs_input')
    const idle = task()
    advance(60_000)
    startTaskTransitions()
    watch()
    expect(accept).toHaveBeenCalledOnce()
    expect(accept.mock.calls[0][2].triggerTaskIds).toEqual([failed.id])
    expect(getTaskTransition(idle.id)?.triggerKey).toBeUndefined()
  })

  it('rechecks current task, Agent mode and Watch opt-in before starting', () => {
    startTaskTransitions()
    const item = task()
    settle(item.id, 'failed')
    advance(60_000)
    for (const settings of [{ chatMode: 'consult' as const }, { chatMode: 'agent' as const, agentWatch: false }]) {
      repo.updateProject(project.id, { settings: { ...project.settings, ...settings } })
      watch()
      expect(accept).not.toHaveBeenCalled()
    }
    repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent', agentWatch: true } })
    repo.updateTask(item.id, { runState: 'running' })
    watch()
    expect(accept).not.toHaveBeenCalled()
    settle(item.id, 'failed')
    advance(60_000)
    watch()
    expect(accept).toHaveBeenCalledOnce()
  })

  it('gives explicit follow-ups ownership, including their accepted task result', () => {
    startTaskTransitions()
    const start = settle(task().id, 'failed')
    enqueueTaskFollowUp(project.id, 'Review explicitly', start, { depth: 1 })
    advance(60_000)
    watch()
    expect(accept).not.toHaveBeenCalled()
    scheduler.start()
    expect(accept).toHaveBeenCalledOnce()
    expect(accept.mock.calls[0][2].source).toBe('follow_up')
    busy = false
    scheduler.tick()
    expect(accept).toHaveBeenCalledOnce()
  })

  it('runs regular plans before Watch and allows a later, distinct task failure', () => {
    startTaskTransitions()
    const item = task()
    settle(item.id, 'failed', 'First failure')
    advance(60_000)
    repo.createChatSchedule({ projectId: project.id, title: 'Regular', prompt: 'Scheduled', mode: 'agent',
      spec: { kind: 'once', at: Date.now() }, nextRunAt: Date.now() })
    scheduler.start()
    expect(accept.mock.calls.map((call) => call[2].source)).toEqual(['schedule'])
    busy = false
    scheduler.tick()
    expect(accept.mock.calls.map((call) => call[2].source)).toEqual(['schedule', 'watch'])
    busy = false
    settle(item.id, 'failed', 'Second failure')
    advance(60_000)
    scheduler.tick()
    expect(accept.mock.calls.map((call) => call[2].source)).toEqual(['schedule', 'watch', 'watch'])
    expect(accept.mock.calls[1][2].triggerKey).not.toBe(accept.mock.calls[2][2].triggerKey)
  })

  it('does not invent a transition when settled task metadata/state changes without a new run', () => {
    startTaskTransitions()
    const item = task()
    settle(item.id, 'waiting')
    advance(60_000)
    watch()
    expect(accept).not.toHaveBeenCalled()
    repo.updateTask(item.id, { runState: 'failed', statusText: 'Metadata only' })
    advance(60_000)
    watch()
    expect(accept).not.toHaveBeenCalled()
  })

  it('limits Watch to 6/hour from the persistent ledger after clearing history and reopening', () => {
    startTaskTransitions()
    const item = task()
    settle(item.id, 'failed')
    advance(60_000)
    for (let i = 0; i < 6; i++) repo.reserveAutonomousChatTurn(project.id, 'Seed', agent(), { source: 'watch', triggerKey: `seed:${i}`, triggerTaskIds: [`other:${i}`] })
    repo.clearChatMessages(project.id)
    reopen()
    watch()
    expect(accept).not.toHaveBeenCalled()
    expect(budgetLimited).toHaveBeenCalledWith(project.id, 'watchHour')
    advance(3_600_000)
    watch()
    expect(accept).toHaveBeenCalledOnce()
  })

  it('limits a task to 3 Watch reactions/24h even after undo/reset and restart', () => {
    startTaskTransitions()
    const item = task()
    settle(item.id, 'failed')
    advance(60_000)
    for (let i = 0; i < 3; i++) {
      const messages = repo.reserveAutonomousChatTurn(project.id, 'Seed', agent(), { source: 'watch', triggerKey: `seed:${i}`, triggerTaskIds: [item.id] })!
      repo.markChatTurnUndone(messages[1].id, Date.now())
    }
    repo.clearChatMessages(project.id)
    reopen()
    advance(3_600_000)
    watch()
    expect(accept).not.toHaveBeenCalled()
    expect(budgetLimited).toHaveBeenCalledWith(project.id, 'watchTask')
  })

  it('blocks Watch at the shared 50 autonomous turns/day budget', () => {
    startTaskTransitions()
    settle(task().id, 'failed')
    advance(60_000)
    for (let i = 0; i < 50; i++) repo.reserveAutonomousChatTurn(project.id, 'Seed', agent(), { source: 'schedule', triggerKey: `seed:${i}` })
    watch()
    expect(accept).not.toHaveBeenCalled()
    expect(budgetLimited).toHaveBeenCalledWith(project.id, 'day')
  })

  it('automatically reacts to the same failure only once across different runs and restart', () => {
    startTaskTransitions()
    const item = task()
    settle(item.id, 'failed')
    advance(60_000)
    watch()
    expect(accept).toHaveBeenCalledOnce()
    repo.clearChatMessages(project.id)
    reopen()
    busy = false
    settle(item.id, 'failed')
    advance(60_000)
    watch()
    expect(accept).toHaveBeenCalledOnce()
    repo.updateTask(item.id, { statusText: 'A different failure' })
    watch()
    expect(accept).toHaveBeenCalledTimes(2)
  })
})

describe('desktop notifications', () => {
  const result = (): ChatMessage => {
    const message = repo.reserveAutonomousChatTurn(project.id, 'Check', agent(), { source: 'schedule', triggerKey: `result:${Date.now()}` })![1]
    return repo.completeChatTurn(message.id, 'Ready for review', [])!
  }
  function window() {
    const contents = Object.assign(new EventEmitter(), { id: Math.random() })
    const win = Object.assign(new EventEmitter(), {
      webContents: contents, isDestroyed: () => false, isFocused: () => desktop.focused === win,
      isVisible: () => true, isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn()
    })
    desktop.windows.push(win)
    desktop.focused = win
    return win
  }

  it('deduplicates results and approvals persistently and opens the local chat on click', () => {
    const win = window()
    startChatNotifications(() => win as unknown as BrowserWindow)
    const message = result()
    expect(notifyChatResult(message)).toBe(true)
    expect(notifyChatResult(message)).toBe(false)
    const approval = repo.createChatApproval({ projectId: project.id, messageId: message.id, title: 'Apply task', reason: 'Ready',
      action: { kind: 'task_apply', taskId: 'task', stash: false }, preview: 'diff', fingerprint: 'x' })
    expect(desktop.notices).toHaveLength(2)
    expect(notifyChatApproval(approval)).toBe(false)
    const events: unknown[] = []
    const seq = currentSeq()
    const off = subscribe((event) => { events.push(event) })
    desktop.notices[1].handlers.click()
    off()
    expect(win.restore).toHaveBeenCalledOnce()
    expect(win.show).toHaveBeenCalledOnce()
    expect(win.focus).toHaveBeenCalledOnce()
    expect(events).toMatchObject([{ type: 'openChat', localOnly: true, payload: { projectId: project.id, approvalId: approval.id } }])
    expect(eventsSince(seq)).toMatchObject({ gap: false, events: [] })
    stopChatNotifications()
    reopen()
    startChatNotifications(() => win as unknown as BrowserWindow)
    expect(notifyChatResult(message)).toBe(false)
    expect(desktop.notices).toHaveLength(2)
  })

  it('suppresses a result only for the focused window actually viewing that chat', () => {
    const win = window()
    setChatViewState(win.webContents as unknown as WebContents, project.id)
    expect(notifyChatResult(result())).toBe(false)
    advance(1)
    win.emit('blur')
    expect(notifyChatResult(result())).toBe(true)
    advance(1)
    setChatViewState(win.webContents as unknown as WebContents, project.id)
    desktop.focused = null
    expect(notifyChatResult(result())).toBe(true)
    advance(1)
    desktop.focused = win
    setChatViewState(win.webContents as unknown as WebContents, null)
    expect(notifyChatResult(result())).toBe(true)
    advance(1)
    setChatViewState(win.webContents as unknown as WebContents, project.id)
    win.webContents.emit('destroyed')
    expect(notifyChatResult(result())).toBe(true)
  })

  it('handles other chats, navigation, and invalid view-state inputs without touching IPC registration', () => {
    const win = window()
    startChatNotifications(() => win as unknown as BrowserWindow)
    expect(desktop.handle).not.toHaveBeenCalled()
    const other = repo.createProject('Other', dir)
    setChatViewState(win.webContents as unknown as WebContents, other.id)
    expect(notifyChatResult(result())).toBe(true)
    advance(1)
    setChatViewState(win.webContents as unknown as WebContents, project.id)
    win.webContents.emit('did-start-navigation')
    expect(notifyChatResult(result())).toBe(true)
    expect(() => setChatViewState(win.webContents as unknown as WebContents, 123 as never)).toThrow(/Invalid/)
  })

  it('rate limits notify_user to once per minute per project across restarts', () => {
    expect(notifyChatUser(project.id, 'First')).toBe(true)
    reopen()
    expect(notifyChatUser(project.id, 'Again')).toBe(false)
    const other = repo.createProject('Other', dir)
    expect(notifyChatUser(other.id, 'Separate project')).toBe(true)
    advance(60_000)
    expect(notifyChatUser(project.id, 'Next minute')).toBe(true)
  })

  it('respects unsupported or denied OS notifications and ignores user results', () => {
    desktop.supported = false
    expect(notifyChatResult(result())).toBe(false)
    expect(desktop.notices).toHaveLength(0)
    desktop.supported = true
    desktop.fail = true
    advance(1)
    expect(() => notifyChatResult(result())).not.toThrow()
    advance(1)
    expect(notifyChatResult({ ...result(), source: 'user' })).toBe(false)
  })
})

describe('shutdown', () => {
  it('stops ticks, rejects new follow-ups/approvals and never enqueues approval continuations', () => {
    const approval = repo.createChatApproval({ projectId: project.id, messageId: 'old', title: 'Running', reason: 'Test',
      action: { kind: 'command', command: 'echo ok', cwd: '', timeoutSec: 10 }, preview: 'echo ok', fingerprint: 'x' })
    repo.transitionChatApproval(approval.id, 'pending', 'approved')
    scheduler.start()
    enqueueFollowUp(project.id, 'Due', { depth: 1 })
    stopNewOperations()
    scheduler.tick()
    scheduler.stop()
    expect(accept).not.toHaveBeenCalled()
    expect(() => enqueueFollowUp(project.id, 'During quit', { depth: 1 })).toThrow(/shutting down/)
    recoverApprovals()
    expect(repo.listChatSchedules(project.id)).toHaveLength(1)
    expect(repo.getChatApproval(approval.id)?.status).toBe('failed')
  })
})
