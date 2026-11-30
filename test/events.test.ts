import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import type { BrowserWindow, WebContents } from 'electron'
import { EventEmitter } from 'node:events'
import type { AideApi } from '../src/shared/api'
import type { AideEvent, RemoteSnapshot } from '../src/shared/remote'
import type { Project } from '../src/shared/types'

const electron = vi.hoisted(() => ({
  send: vi.fn(), destroyedSend: vi.fn(), handle: vi.fn(), on: vi.fn(), showOpenDialog: vi.fn(),
  exposeInMainWorld: vi.fn(), ipcInvoke: vi.fn(), ipcSend: vi.fn(), ipcOn: vi.fn(), ipcRemoveListener: vi.fn(),
  windowByContents: new Map<unknown, unknown>(), focusedWindow: null as unknown,
  notificationSupported: true, notices: [] as unknown[]
}))
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { send: electron.send } },
      { isDestroyed: () => true, webContents: { send: electron.destroyedSend } }
    ],
    getFocusedWindow: () => electron.focusedWindow,
    fromWebContents: (sender: unknown) => electron.windowByContents.get(sender)
  },
  Notification: class {
    static isSupported() { return electron.notificationSupported }
    on = vi.fn()
    show() { electron.notices.push(this) }
  },
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: { invoke: electron.ipcInvoke, send: electron.ipcSend, on: electron.ipcOn, removeListener: electron.ipcRemoveListener },
  dialog: { showOpenDialog: electron.showOpenDialog },
  ipcMain: { handle: electron.handle, on: electron.on, removeHandler: vi.fn() }
}))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn(), ensureTerminal: vi.fn(), resizeTerminal: vi.fn(), writeTerminal: vi.fn() }))
vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), cancelTask: vi.fn(), isRunning: vi.fn(() => false) }))

import { IPC } from '../src/shared/api'
import { emit, currentSeq, epoch, eventsSince, EVENT_BUFFER_SIZE, subscribe } from '../src/main/events'
import { initDb, getDb, schema } from '../src/main/db'
import * as repo from '../src/main/repo'
import { registerDevice, requireDevice, revokeDevice } from '../src/main/remote/devices'
import { subscribeRemote, snapshot, resume } from '../src/main/remote/sync'
import { dispatch } from '../src/main/remote/dispatcher'
import { registerIpc } from '../src/main/ipc'
import { tasks } from '../src/main/services/tasks'
import { requestApproval, requestScheduleApproval } from '../src/main/chat/approvals'
import { createSchedule } from '../src/main/chat/schedules'
import { cancelAllChats } from '../src/main/chat/service'
import { notifyChatResult, startChatNotifications, stopChatNotifications } from '../src/main/chat/notifications'
import { operationContext } from '../src/main/services/operationContext'
import * as shell from '../src/main/chat/shell'
import * as context from '../src/main/orchestration/context'

let dir: string
let project: Project
let other: Project
let disposers: (() => void)[]
beforeEach(() => {
  vi.clearAllMocks()
  electron.windowByContents.clear()
  electron.focusedWindow = null
  electron.notificationSupported = true
  electron.notices.length = 0
  dir = mkdtempSync(join(tmpdir(), 'aide-events-'))
  initDb(dir)
  project = repo.createProject('Alpha', join(dir, 'alpha'))
  other = repo.createProject('Other', join(dir, 'other'))
  mkdirSync(project.path, { recursive: true })
  mkdirSync(other.path, { recursive: true })
  registerDevice({ id: 'phone', name: 'Phone', canRead: true, canControl: true, projectIds: [project.id] })
  disposers = []
})
afterEach(() => {
  cancelAllChats()
  stopChatNotifications()
  disposers.forEach((dispose) => dispose())
  vi.restoreAllMocks()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('transport-neutral event stream', () => {
  it('orders immutable events, replays them and unsubscribes', () => {
    const events: AideEvent[] = []
    const start = currentSeq()
    const dispose = subscribe((event) => { events.push(event) })
    const task = repo.createTask({ projectId: project.id, title: 'Task', description: '' })
    repo.updateTask(task.id, { title: 'Changed' })
    expect(events.map((event) => event.seq)).toEqual([start + 1, start + 2])
    task.title = 'Mutated after emit'
    const replay = eventsSince(start, epoch)
    expect(replay).toMatchObject({ epoch, seq: start + 2, gap: false, events: [{ payload: { title: 'Task' } }, { payload: { title: 'Changed' } }] })
    events[0].projectId = 'changed by subscriber'
    expect(eventsSince(start, epoch)).toEqual(replay)
    dispose()
    repo.updateTask(task.id, { title: 'Unsubscribed' })
    expect(events).toHaveLength(2)
  })
  it('reports overflow, restart and invalid cursors as gaps', () => {
    const start = currentSeq()
    for (let i = 0; i < EVENT_BUFFER_SIZE + 1; i++) emit.projectChanged(project)
    expect(eventsSince(start)).toMatchObject({ gap: true })
    expect(eventsSince(start + 1)).toMatchObject({ gap: false })
    expect(eventsSince(currentSeq(), 'previous-epoch')).toMatchObject({ gap: true })
    expect(eventsSince(currentSeq() + 1)).toMatchObject({ gap: true })
    expect(eventsSince(-1)).toMatchObject({ gap: true })
    expect(eventsSince(NaN)).toMatchObject({ gap: true })
  })
  it('keeps terminal traffic out of replay without creating false gaps across sequence holes', () => {
    const start = currentSeq()
    emit.terminalData('local', 'before')
    const task = repo.createTask({ projectId: project.id, title: 'Retained', description: '' })
    const taskSeq = currentSeq()
    for (let i = 0; i < EVENT_BUFFER_SIZE * 2; i++) emit.terminalData('local', 'output')
    emit.terminalExit('local', 0)
    expect(eventsSince(start)).toMatchObject({ gap: false, seq: currentSeq(), events: [{ type: 'taskChanged', payload: task }] })
    for (let i = 0; i < EVENT_BUFFER_SIZE; i++) emit.projectChanged(project)
    expect(eventsSince(taskSeq - 1)).toMatchObject({ gap: true })
    // The oldest retained event is far beyond taskSeq, but nothing remote was lost after it.
    expect(eventsSince(taskSeq)).toMatchObject({ gap: false })
  })
  it('forwards original desktop channels/payloads and registers all request channels', async () => {
    registerIpc()
    const handled = electron.handle.mock.calls.map(([channel]) => channel)
    const on = electron.on.mock.calls.map(([channel]) => channel)
    const expected = Object.entries(IPC).filter(([key]) => !key.startsWith('ev')).map(([, value]) => value)
    expect([...handled, ...on].sort()).toEqual([...expected].sort())
    const task = repo.createTask({ projectId: project.id, title: 'Task', description: '' })
    const run = repo.createRun({ taskId: task.id, role: 'worker', provider: 'codex', model: 'm' })
    const event = repo.addRunEvent(run.id, task.id, { type: 'text', text: 'hello' })
    emit.terminalData('local', 'text')
    emit.terminalExit('local', 0)
    emit.chatCleared(project.id)
    expect(electron.send).toHaveBeenCalledWith(IPC.evTaskChanged, task)
    expect(electron.send).toHaveBeenCalledWith(IPC.evRunChanged, run)
    expect(electron.send).toHaveBeenCalledWith(IPC.evRunEvent, { ...event, taskId: task.id })
    expect(electron.send).toHaveBeenCalledWith(IPC.evTerminalData, { id: 'local', data: 'text' })
    expect(electron.send).toHaveBeenCalledWith(IPC.evTerminalExit, { id: 'local', code: 0 })
    expect(electron.send).toHaveBeenCalledWith(IPC.evChatCleared, { projectId: project.id })
    expect(electron.destroyedSend).not.toHaveBeenCalled()
    const get = (channel: string) => electron.handle.mock.calls.find(([name]) => name === channel)![1]
    expect(await get(IPC.tasksList)({}, project.id)).toEqual(await tasks.list(project.id))
    await get(IPC.tasksUpdate)({}, task.id, { description: 'From desktop' })
    expect(repo.getTask(task.id).description).toBe('From desktop')
    expect(await get(IPC.tasksStart)({}, task.id)).toBeUndefined()
    expect(await get(IPC.tasksRequestChanges)({}, task.id, 'Feedback')).toBeUndefined()
    electron.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
    expect(await get(IPC.projectsCreate)({})).toBeNull()
  })
  it('filters live and resumed events by scope and removes local terminal data', () => {
    const events: AideEvent[] = []
    disposers.push(subscribeRemote('phone', (event) => { events.push(event) }))
    const { epoch: remoteEpoch, seq } = snapshot(requireDevice('phone'))
    const task = repo.createTask({ projectId: project.id, title: 'Own', description: '' })
    repo.createTask({ projectId: other.id, title: 'Secret', description: '' })
    const run = repo.createRun({ taskId: task.id, role: 'worker', provider: 'codex', model: 'm' })
    repo.addRunEvent(run.id, task.id, { type: 'text', text: 'progress' })
    emit.terminalData('local', 'secret output')
    emit.terminalExit('local', 0)
    emit.chatCleared(project.id)
    emit.chatCleared(other.id)
    expect(events.map((event) => event.type)).toEqual(['taskChanged', 'runChanged', 'runEvent', 'chatCleared'])
    expect(events.every((event) => event.projectId === project.id)).toBe(true)
    expect(resume(requireDevice('phone', 'read'), remoteEpoch, seq)).toEqual({ gap: false, epoch: remoteEpoch, seq: currentSeq(), events })
    const count = events.length
    revokeDevice('phone')
    repo.updateTask(task.id, { title: 'After revocation' })
    expect(events).toHaveLength(count)
    expect(() => subscribeRemote('phone', () => {})).toThrow('revoked')
  })
  it('reauthorizes project scopes on every delivered event', () => {
    const events: AideEvent[] = []
    disposers.push(subscribeRemote('phone', (event) => { events.push(event) }))
    getDb().update(schema.remoteDevices).set({ projectIds: [] }).where(eq(schema.remoteDevices.id, 'phone')).run()
    repo.createTask({ projectId: project.id, title: 'Removed scope', description: '' })
    expect(events).toEqual([])
  })
  it('requires a new snapshot after scope changes and rechecks stale device records', () => {
    const device = requireDevice('phone', 'read')
    const state = snapshot(device)
    getDb().update(schema.remoteDevices).set({ projectIds: [] }).where(eq(schema.remoteDevices.id, 'phone')).run()
    expect(resume(device, state.epoch, state.seq)).toMatchObject({ gap: true })
    expect(snapshot(device).projects).toEqual([])
    revokeDevice('phone')
    expect(() => snapshot(device)).toThrow('revoked')
    expect(() => resume(device, state.epoch, state.seq)).toThrow('revoked')
  })
  it('never exposes late run callbacks without an owning task', () => {
    const task = repo.createTask({ projectId: project.id, title: 'Removed', description: '' })
    const run = repo.createRun({ taskId: task.id, role: 'worker', provider: 'codex', model: 'm' })
    const event = repo.addRunEvent(run.id, task.id, { type: 'text', text: 'late' })
    repo.removeTask(task.id)
    const state = snapshot(requireDevice('phone'))
    const received: AideEvent[] = []
    disposers.push(subscribeRemote('phone', (ev) => { received.push(ev) }))
    emit.runChanged(run)
    emit.runEvent({ ...event, taskId: task.id })
    expect(received).toEqual([])
    expect(resume(requireDevice('phone'), state.epoch, state.seq)).toMatchObject({ gap: false, events: [] })
  })
  it('takes a synchronous consistent snapshot and bridges events emitted before its response', async () => {
    const buffered: AideEvent[] = []
    disposers.push(subscribeRemote('phone', (event) => { buffered.push(event) }))
    const task = repo.createTask({ projectId: project.id, title: 'Before', description: '' })
    const pendingSnapshot = dispatch({ deviceId: 'phone', op: 'sync.snapshot', params: {} })
    // The snapshot has been read synchronously, but the transport has not received it yet.
    repo.updateTask(task.id, { title: 'After' })
    const response = await pendingSnapshot
    expect(response.ok).toBe(true)
    if (!response.ok) throw new Error('Snapshot failed')
    const state = response.result as RemoteSnapshot
    expect(state.projects.map((p) => p.id)).toEqual([project.id])
    expect(state.tasks[project.id][0].title).toBe('Before')
    expect(state.chat[project.id]).toEqual({
      conversationId: null,
      conversations: [],
      messages: [],
      activeMessageId: null,
      activeConversationId: null
    })
    const flush = buffered.filter((event) => event.seq > state.seq)
    expect(flush).toMatchObject([{ type: 'taskChanged', payload: { title: 'After' } }])
    expect(snapshot(requireDevice('phone', 'read')).tasks[project.id][0].title).toBe('After')
    const replay = resume(requireDevice('phone', 'read'), state.epoch, state.seq)
    expect(replay).toMatchObject({ gap: false, events: flush })
  })
  it('publishes project changes and removals for remote snapshots', () => {
    const events: AideEvent[] = []
    disposers.push(subscribeRemote('phone', (event) => { events.push(event) }))
    repo.updateProject(project.id, { name: 'Renamed' })
    repo.removeProject(project.id)
    expect(events.map((e) => e.type)).toEqual(['projectChanged', 'projectRemoved'])
  })
  it('replays project-scoped chat conversation events and conversation-scoped chatCleared', () => {
    const seq = currentSeq()
    const received: AideEvent[] = []
    disposers.push(subscribeRemote('phone', (event) => { received.push(event) }))
    const conv = repo.createChatConversation(project.id, 'Planning')
    emit.chatConversationChanged(conv)
    emit.chatCleared(project.id, conv.id)
    emit.chatConversationRemoved(project.id, conv.id)
    expect(received.map((e) => e.type)).toEqual(['chatConversationChanged', 'chatCleared', 'chatConversationRemoved'])
    expect(received[0].payload).toEqual(conv)
    expect(received[1].payload).toEqual({ projectId: project.id, conversationId: conv.id })
    expect(received[2].payload).toEqual({ projectId: project.id, conversationId: conv.id })
    expect(received.every((e) => e.localOnly === false)).toBe(true)
    const replay = resume(requireDevice('phone', 'read'), snapshot(requireDevice('phone', 'read')).epoch, seq)
    expect(replay).toMatchObject({ gap: false, events: received })
  })

  it('synchronizes additive attempt_metrics, normalized usage, and codexApps via snapshot and resume without credentials', () => {
    const events: AideEvent[] = []
    disposers.push(subscribeRemote('phone', (event) => { events.push(event) }))
    const initial = snapshot(requireDevice('phone', 'read'))
    expect(initial.projects[0].settings.codexApps).toBe(false)

    const updated = repo.updateProject(project.id, { settings: { ...project.settings, codexApps: true } })
    const task = repo.createTask({ projectId: project.id, title: 'Sync metrics', description: 'Check sync' })
    const run = repo.createRun({ taskId: task.id, role: 'worker', provider: 'codex', model: 'gpt-6.1-sol' })
    const usageEv = repo.addRunEvent(run.id, task.id, {
      type: 'usage',
      inputTokens: 100,
      totalInputTokens: 100,
      uncachedInputTokens: 20,
      cacheReadTokens: 80,
      outputTokens: 15,
      reasoningTokens: 5
    })
    const metricsEv = repo.addRunEvent(run.id, task.id, {
      type: 'attempt_metrics',
      version: 1,
      promptVersion: 'context-2',
      promptKind: 'worker',
      contextMode: 'project-tools',
      toolProfile: 'worker',
      resumed: false,
      promptChars: 420,
      systemAppendChars: 110,
      outputSchemaChars: 0,
      projectToolSchemaChars: 800,
      imageCount: 0,
      toolEventCount: 2,
      outcome: 'succeeded',
      deliveryConfirmed: true
    })

    const replayed = resume(requireDevice('phone', 'read'), initial.epoch, initial.seq)
    expect(replayed.gap).toBe(false)
    expect(replayed.events).toEqual(events)
    expect(events).toContainEqual(expect.objectContaining({ type: 'projectChanged', projectId: project.id, payload: updated }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'runEvent', projectId: project.id, payload: { ...usageEv, taskId: task.id } }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'runEvent', projectId: project.id, payload: { ...metricsEv, taskId: task.id } }))
    expect(JSON.stringify(snapshot(requireDevice('phone', 'read')))).not.toMatch(/sk-or-|mcpSecrets|openrouterKey/)
  })

  it('delivers chatApprovalChanged live and on resume only to devices allowed for the approval project', () => {
    const other = repo.createProject('Elsewhere', join(dir, 'elsewhere'))
    registerDevice({ id: 'outsider', name: 'Outsider', canRead: true, canControl: true, projectIds: [other.id] })
    const allowed: AideEvent[] = []
    const denied: AideEvent[] = []
    disposers.push(subscribeRemote('phone', (event) => { allowed.push(event) }), subscribeRemote('outsider', (event) => { denied.push(event) }))
    const phone = snapshot(requireDevice('phone', 'read'))
    const outsider = snapshot(requireDevice('outsider', 'read'))
    const approval = repo.createChatApproval({
      projectId: project.id, messageId: 'm1', title: 'Run check', reason: 'Verify tests',
      action: { kind: 'command', command: 'echo ok', cwd: '', timeoutSec: 10 }, preview: 'echo ok', fingerprint: 'fp-1'
    })

    expect(allowed).toMatchObject([{ type: 'chatApprovalChanged', projectId: project.id, payload: approval }])
    expect(resume(requireDevice('phone', 'read'), phone.epoch, phone.seq)).toMatchObject({ gap: false, events: allowed })
    expect(denied).toEqual([])
    expect(resume(requireDevice('outsider', 'read'), outsider.epoch, outsider.seq)).toMatchObject({ gap: false, events: [] })
  })

  it('keeps localOnly autonomous chat events out of replay and remote streams while forwarding to windowSink', () => {
    registerIpc()
    const remoteEvents: AideEvent[] = []
    disposers.push(subscribeRemote('phone', (event) => { remoteEvents.push(event) }))
    const initial = snapshot(requireDevice('phone', 'read'))

    const schedule = repo.createChatSchedule({
      projectId: project.id,
      title: 'Daily check',
      prompt: 'Check status',
      spec: { kind: 'interval', everyMinutes: 30 }
    })
    const approval = repo.createChatApproval({
      projectId: project.id,
      messageId: 'm1',
      title: 'Run check',
      reason: 'Verify tests',
      action: { kind: 'command', command: 'echo ok', cwd: '', timeoutSec: 10 },
      preview: 'echo ok',
      fingerprint: 'fp-1'
    })
    emit.openChat({ projectId: project.id, approvalId: approval.id })
    repo.removeChatSchedule(schedule.id)

    // Only the approval leaves the desktop.
    expect(remoteEvents).toMatchObject([{ type: 'chatApprovalChanged', projectId: project.id, localOnly: false, payload: approval }])
    expect(resume(requireDevice('phone', 'read'), initial.epoch, initial.seq)).toEqual({
      gap: false,
      epoch: initial.epoch,
      seq: currentSeq(),
      events: remoteEvents
    })
    expect(eventsSince(initial.seq)).toEqual({ epoch, gap: false, seq: currentSeq(), events: remoteEvents })

    expect(electron.send).toHaveBeenCalledWith(IPC.evChatScheduleChanged, schedule)
    expect(electron.send).toHaveBeenCalledWith(IPC.evChatApprovalChanged, approval)
    expect(electron.send.mock.calls.filter(([channel]) => channel === IPC.evChatApprovalChanged)).toHaveLength(1)
    expect(electron.send).toHaveBeenCalledWith(IPC.evOpenChat, { projectId: project.id, approvalId: approval.id })
    expect(electron.send).toHaveBeenCalledWith(IPC.evChatScheduleRemoved, { id: schedule.id, projectId: project.id })
    expect(electron.destroyedSend).not.toHaveBeenCalled()
  })

  it('exposes desktop autonomous chat IPC handlers with validation, immediate approve, and window-bound viewState', async () => {
    registerIpc()
    const get = (channel: string) => electron.handle.mock.calls.find(([name]) => name === channel)![1]

    // Schedule CRUD + runScheduleNow
    expect(() => get(IPC.chatScheduleCreate)({}, { projectId: project.id, title: '', prompt: 'p', spec: { kind: 'interval', everyMinutes: 15 }, mode: 'consult' })).toThrow()
    expect(() => get(IPC.chatScheduleCreate)({}, { projectId: project.id, title: 'T', prompt: 'p', spec: { kind: 'interval', everyMinutes: 15 } })).toThrow(/mode/i)
    expect(() => get(IPC.chatScheduleCreate)({}, { projectId: project.id, title: 'T', prompt: 'p', spec: { kind: 'interval', everyMinutes: 15 }, mode: 'invalid' })).toThrow(/mode/i)
    expect(() => get(IPC.chatScheduleCreate)({}, { projectId: project.id, title: 'T', prompt: 'p', spec: { kind: 'interval', everyMinutes: 15, extra: true }, mode: 'consult' })).toThrow(/Unknown schedule spec/)
    expect(() => get(IPC.chatScheduleCreate)({}, { projectId: project.id, title: 'T', prompt: 'p', spec: { kind: 'daily', time: '09:00', extra: 1 }, mode: 'consult' })).toThrow(/Unknown schedule spec/)
    expect(() => get(IPC.chatScheduleCreate)({}, { projectId: project.id, title: 'T', prompt: 'p', spec: { kind: 'onTaskSettled', taskId: 't', startedAt: 1 }, mode: 'consult' })).toThrow()
    expect(() => get(IPC.chatScheduleCreate)({}, { projectId: project.id, title: 'T', prompt: 'p', spec: { kind: 'interval', everyMinutes: 15 }, mode: 'consult', extra: true })).toThrow()
    expect(() => get(IPC.chatSchedules)({}, '')).toThrow()

    const created = await get(IPC.chatScheduleCreate)({}, {
      projectId: project.id,
      title: 'Check build',
      prompt: 'Inspect build output',
      spec: { kind: 'interval', everyMinutes: 30 },
      mode: 'consult'
    })
    expect(created).toMatchObject({ projectId: project.id, title: 'Check build', status: 'active', mode: 'consult' })
    expect(await get(IPC.chatSchedules)({}, project.id)).toEqual([created])

    expect(() => get(IPC.chatScheduleUpdate)({}, created.id, { status: 'finished' })).toThrow()
    expect(() => get(IPC.chatScheduleUpdate)({}, created.id, { extra: 1 })).toThrow()
    expect(() => get(IPC.chatScheduleUpdate)({}, created.id, { spec: { kind: 'interval', everyMinutes: 15, extra: true } })).toThrow(/Unknown schedule spec/)
    const paused = await get(IPC.chatScheduleUpdate)({}, created.id, { title: 'Updated title', status: 'paused' })
    expect(paused).toMatchObject({ id: created.id, title: 'Updated title', status: 'paused' })
    const resumed = await get(IPC.chatScheduleUpdate)({}, created.id, { status: 'active' })
    expect(resumed).toMatchObject({ id: created.id, status: 'active' })

    // Invalidating pending schedule approval on edit and removal
    const turn = repo.recordChatTurn(project.id, 'Propose plan', project.settings.agents.orchestrator)
    const agentPlan = createSchedule(project.id, {
      title: 'Agent plan',
      prompt: 'Check',
      spec: { kind: 'interval', everyMinutes: 60 },
      mode: 'consult'
    }, 'agent')
    const planApproval = await requestScheduleApproval(project.id, turn[1].id, {
      title: 'Activate agent plan',
      reason: 'Periodic check',
      action: { kind: 'schedule_activate', scheduleId: agentPlan.id }
    })
    expect(() => get(IPC.chatScheduleUpdate)({}, agentPlan.id, { title: 123, status: 'paused' })).toThrow(expect.objectContaining({ code: 'invalid_request' }))
    expect(() => get(IPC.chatScheduleUpdate)({}, agentPlan.id, { title: '  ', status: 'paused' })).toThrow(expect.objectContaining({ code: 'invalid_request' }))
    expect(() => get(IPC.chatScheduleUpdate)({}, agentPlan.id, { prompt: 456, status: 'paused' })).toThrow(expect.objectContaining({ code: 'invalid_request' }))
    expect(() => get(IPC.chatScheduleUpdate)({}, agentPlan.id, { mode: 'bad', status: 'paused' })).toThrow(expect.objectContaining({ code: 'invalid_request' }))
    expect(() => get(IPC.chatScheduleUpdate)({}, agentPlan.id, { spec: { kind: 'interval', everyMinutes: 15, extra: 1 }, status: 'paused' })).toThrow(expect.objectContaining({ code: 'invalid_request' }))
    expect(() => get(IPC.chatScheduleUpdate)({}, agentPlan.id, { spec: { toJSON() { throw new Error('boom') } }, status: 'paused' })).toThrow(expect.objectContaining({ code: 'invalid_request' }))
    const editedAgentPlan = await get(IPC.chatScheduleUpdate)({}, agentPlan.id, { prompt: 'Updated check' })
    expect(editedAgentPlan).toMatchObject({ status: 'pending_approval', approvalId: null })
    expect(repo.getChatApproval(planApproval.id)?.status).toBe('stale')

    await get(IPC.chatScheduleRemove)({}, agentPlan.id)
    expect(repo.getChatSchedule(agentPlan.id)).toBeUndefined()

    // Manual runScheduleNow returns ChatSnapshot
    let resolveContext: ((value: { agentsMd: null; claudeMd: null; isGitRepo: false }) => void) | undefined
    vi.spyOn(context, 'loadProjectContext').mockImplementation(() => new Promise((resolve) => { resolveContext = resolve }))
    const runSnapshot = await get(IPC.chatScheduleRun)({}, created.id)
    expect(runSnapshot).toMatchObject({ activeMessageId: expect.any(String) })
    expect(runSnapshot.messages.at(-1)).toMatchObject({ scheduleId: created.id, source: 'user', mode: 'consult' })
    cancelAllChats()
    resolveContext?.({ agentsMd: null, claudeMd: null, isGitRepo: false })
    await vi.waitFor(() => expect(repo.getChatMessage(runSnapshot.activeMessageId!)?.status).toBe('cancelled'))

    await get(IPC.chatScheduleRemove)({}, created.id)
    expect(await get(IPC.chatSchedules)({}, project.id)).toEqual([])

    // Approvals: approve returns 'approved' immediately without waiting for slow shell/deploy
    let releaseShell!: () => void
    const shellGate = new Promise<{ ok: boolean; output: string }>((resolve) => {
      releaseShell = () => resolve({ ok: true, output: 'done' })
    })
    const shellSpy = vi.spyOn(shell, 'runProjectShell').mockReturnValue(shellGate as ReturnType<typeof shell.runProjectShell>)
    const slowApproval = await requestApproval(project.id, turn[1].id, {
      title: 'Slow shell',
      reason: 'Run slow check',
      action: { kind: 'command', command: 'sleep 30', cwd: '', timeoutSec: 60 }
    })
    const rejectApproval = await requestApproval(project.id, turn[1].id, {
      title: 'Rejectable',
      reason: 'Check rejection',
      action: { kind: 'command', command: 'echo no', cwd: '', timeoutSec: 10 }
    })
    expect(await get(IPC.chatApprovals)({}, project.id)).toHaveLength(3)

    const approvedCard = await get(IPC.chatApprove)({}, slowApproval.id)
    expect(approvedCard).toMatchObject({ id: slowApproval.id, status: 'approved' })

    expect(() => get(IPC.chatReject)({}, rejectApproval.id, 123)).toThrow()
    const rejectedCard = await get(IPC.chatReject)({}, rejectApproval.id, '  Not now  ')
    expect(rejectedCard).toMatchObject({ id: rejectApproval.id, status: 'rejected', result: 'Not now' })

    await vi.waitFor(() => expect(shellSpy).toHaveBeenCalledOnce())
    releaseShell()
    await vi.waitFor(() => expect(repo.getChatApproval(slowApproval.id)?.status).toBe('succeeded'))

    // undoTurn validation & delegation
    await expect(get(IPC.chatUndoTurn)({}, '')).rejects.toThrow()
    await expect(get(IPC.chatUndoTurn)({}, 'missing-msg')).rejects.toThrow(/not found/)
    await expect(get(IPC.chatUndoTurn)({}, turn[1].id)).rejects.toThrow(/still running/)
    repo.completeChatTurn(turn[1].id, 'Done', [])
    await expect(get(IPC.chatUndoTurn)({}, turn[1].id)).rejects.toThrow(/no file changes/)

    // setViewState window binding, blur, destroyed, single-owner IPC registration + authorizeOperation
    const contents = Object.assign(new EventEmitter(), { id: 42 }) as unknown as WebContents & EventEmitter
    const win = Object.assign(new EventEmitter(), {
      webContents: contents,
      isDestroyed: () => false,
      isFocused: () => electron.focusedWindow === win,
      isVisible: () => true
    }) as unknown as BrowserWindow & EventEmitter
    electron.windowByContents.set(contents, win)
    electron.focusedWindow = win

    const handleCallsBeforeNotifications = electron.handle.mock.calls.filter(([name]) => name === IPC.chatSetViewState).length
    startChatNotifications(() => win)
    expect(electron.handle.mock.calls.filter(([name]) => name === IPC.chatSetViewState)).toHaveLength(handleCallsBeforeNotifications)
    expect(() => operationContext.run({ authorize: () => { throw new Error('Operation unauthorized') } }, () =>
      get(IPC.chatSetViewState)({ sender: contents }, project.id)
    )).toThrow('Operation unauthorized')

    expect(() => get(IPC.chatSetViewState)({ sender: contents }, '')).toThrow()
    await get(IPC.chatSetViewState)({ sender: contents }, project.id)
    const msg1 = repo.recordChatTurn(project.id, 'bg1', project.settings.agents.orchestrator, { source: 'schedule', depth: 0, triggerKey: 'bg1' })[1]
    const done1 = repo.completeChatTurn(msg1.id, 'Suppressed while focused', [])!
    expect(notifyChatResult(done1)).toBe(false)

    win.emit('blur')
    const msg2 = repo.recordChatTurn(project.id, 'bg2', project.settings.agents.orchestrator, { source: 'schedule', depth: 0, triggerKey: 'bg2' })[1]
    const done2 = repo.completeChatTurn(msg2.id, 'Notified after blur', [])!
    expect(notifyChatResult(done2)).toBe(true)

    await get(IPC.chatSetViewState)({ sender: contents }, project.id)
    contents.emit('destroyed')
    const msg3 = repo.recordChatTurn(project.id, 'bg3', project.settings.agents.orchestrator, { source: 'schedule', depth: 0, triggerKey: 'bg3' })[1]
    const done3 = repo.completeChatTurn(msg3.id, 'Notified after destroy', [])!
    expect(notifyChatResult(done3)).toBe(true)
  })

  it('exposes matching preload AideApi chat methods and localOnly event subscriptions', async () => {
    await import('../src/preload/index')
    expect(electron.exposeInMainWorld).toHaveBeenCalledOnce()
    const [globalName, exposed] = electron.exposeInMainWorld.mock.calls[0] as [string, AideApi]
    expect(globalName).toBe('aide')

    const spec = { kind: 'interval' as const, everyMinutes: 15 }
    await exposed.chat.schedules('p1')
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatSchedules, 'p1')
    await exposed.chat.createSchedule({ projectId: 'p1', title: 'T', prompt: 'P', spec, mode: 'agent' })
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatScheduleCreate, { projectId: 'p1', title: 'T', prompt: 'P', spec, mode: 'agent' })
    await exposed.chat.updateSchedule('s1', { status: 'paused' })
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatScheduleUpdate, 's1', { status: 'paused' })
    await exposed.chat.removeSchedule('s1')
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatScheduleRemove, 's1')
    await exposed.chat.runScheduleNow('s1')
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatScheduleRun, 's1')
    await exposed.chat.approvals('p1')
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatApprovals, 'p1')
    await exposed.chat.approve('a1')
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatApprove, 'a1')
    await exposed.chat.reject('a1', 'no')
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatReject, 'a1', 'no')
    await exposed.chat.undoTurn('m1')
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatUndoTurn, 'm1')
    await exposed.chat.setViewState('p1')
    expect(electron.ipcInvoke).toHaveBeenLastCalledWith(IPC.chatSetViewState, 'p1')

    for (const [method, channel, payload] of [
      ['chatScheduleChanged', IPC.evChatScheduleChanged, { id: 's1' }],
      ['chatScheduleRemoved', IPC.evChatScheduleRemoved, { id: 's1', projectId: 'p1' }],
      ['chatApprovalChanged', IPC.evChatApprovalChanged, { id: 'a1' }],
      ['openChat', IPC.evOpenChat, { projectId: 'p1', approvalId: 'a1' }]
    ] as const) {
      const cb = vi.fn()
      const off = exposed.on[method](cb as never)
      const [registeredChannel, listener] = electron.ipcOn.mock.calls.at(-1)!
      expect(registeredChannel).toBe(channel)
      listener({}, payload)
      expect(cb).toHaveBeenCalledExactlyOnceWith(payload)
      off()
      expect(electron.ipcRemoveListener).toHaveBeenLastCalledWith(channel, listener)
    }
  })
})
