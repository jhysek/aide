import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import type { AideEvent, RemoteSnapshot } from '../src/shared/remote'
import type { Project } from '../src/shared/types'

const electron = vi.hoisted(() => ({
  send: vi.fn(), destroyedSend: vi.fn(), handle: vi.fn(), on: vi.fn(), showOpenDialog: vi.fn()
}))
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { send: electron.send } },
      { isDestroyed: () => true, webContents: { send: electron.destroyedSend } }
    ],
    getFocusedWindow: () => null
  },
  dialog: { showOpenDialog: electron.showOpenDialog },
  ipcMain: { handle: electron.handle, on: electron.on }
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

let dir: string
let project: Project
let other: Project
let disposers: (() => void)[]
beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-events-'))
  initDb(dir)
  project = repo.createProject('Alpha', join(dir, 'alpha'))
  other = repo.createProject('Other', join(dir, 'other'))
  registerDevice({ id: 'phone', name: 'Phone', canRead: true, canControl: true, projectIds: [project.id] })
  disposers = []
})
afterEach(() => {
  disposers.forEach((dispose) => dispose())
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
    expect(state.chat[project.id]).toEqual({ messages: [], activeMessageId: null })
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
})
