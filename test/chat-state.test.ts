import { describe, expect, it, vi } from 'vitest'
import type { ChatApproval, ChatMessage, ChatSchedule, ChatSnapshot } from '../src/shared/types'
import {
  bindChatViewState,
  createChatStore,
  isChatTurnBusy,
  partitionApprovals,
  type ChatStoreApi
} from '../src/renderer/src/features/chat/state'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function message(
  id: string,
  projectId = 'p',
  revision = 0,
  status: ChatMessage['status'] = 'completed',
  overrides: Partial<ChatMessage> = {}
): ChatMessage {
  return {
    attachments: [],
    source: 'user',
    mode: 'consult',
    scheduleId: null,
    approvalId: null,
    actions: [],
    changes: [],
    changesTruncated: false,
    undoable: false,
    undoneAt: null,
    id,
    projectId,
    revision,
    status,
    sequence: Number(id) || 1,
    role: 'assistant',
    content: id,
    provider: 'claude',
    model: 'model',
    createdAt: 1,
    updatedAt: 1,
    activity: [],
    createdTaskIds: [],
    error: null,
    ...overrides
  }
}

function schedule(
  id: string,
  projectId = 'p',
  revision = 0,
  overrides: Partial<ChatSchedule> = {}
): ChatSchedule {
  return {
    id,
    projectId,
    purpose: 'recurring',
    title: `Schedule ${id}`,
    prompt: 'Check status',
    spec: { kind: 'interval', everyMinutes: 60 },
    mode: 'agent',
    status: 'active',
    createdBy: 'user',
    depth: 0,
    approvalId: null,
    nextRunAt: 10_000,
    lastRunAt: null,
    lastMessageId: null,
    lastStatus: null,
    createdAt: 100,
    updatedAt: 100,
    revision,
    ...overrides
  }
}

function approval(
  id: string,
  projectId = 'p',
  messageId = '1',
  revision = 0,
  status: ChatApproval['status'] = 'pending',
  overrides: Partial<ChatApproval> = {}
): ChatApproval {
  return {
    id,
    projectId,
    messageId,
    title: `Approval ${id}`,
    reason: 'Agent needs this action',
    action: { kind: 'repo_push', repo: '.' },
    preview: 'Push branch main to origin',
    status,
    result: null,
    continueAfter: true,
    createdAt: 200,
    decidedAt: null,
    finishedAt: null,
    expiresAt: 999_999,
    revision,
    ...overrides
  }
}

function setup() {
  const snapshots: ReturnType<typeof deferred<ChatSnapshot>>[] = []
  const scheduleSnapshots: ReturnType<typeof deferred<ChatSchedule[]>>[] = []
  const approvalSnapshots: ReturnType<typeof deferred<ChatApproval[]>>[] = []
  const clears: ReturnType<typeof deferred<ChatSnapshot>>[] = []
  const approves: ReturnType<typeof deferred<ChatApproval>>[] = []
  const rejects: ReturnType<typeof deferred<ChatApproval>>[] = []
  const undos: ReturnType<typeof deferred<ChatMessage>>[] = []
  const scheduleRuns: ReturnType<typeof deferred<ChatSnapshot>>[] = []
  const listeners = new Set<(m: ChatMessage) => void>()
  const clearedListeners = new Set<(payload: { projectId: string }) => void>()
  const scheduleChangedListeners = new Set<(s: ChatSchedule) => void>()
  const scheduleRemovedListeners = new Set<(payload: { id: string; projectId: string }) => void>()
  const approvalChangedListeners = new Set<(a: ChatApproval) => void>()
  const openChatListeners = new Set<(payload: { projectId: string; approvalId?: string }) => void>()
  const sent = deferred<ChatSnapshot>()

  const api = {
    chat: {
      history: vi.fn(() => { const d = deferred<ChatSnapshot>(); snapshots.push(d); return d.promise }),
      send: vi.fn(() => sent.promise),
      attachmentData: vi.fn(async () => ''),
      cancel: vi.fn(async () => {}),
agentAvailability: vi.fn(async () => ({ available: true })),
      clear: vi.fn(() => { const d = deferred<ChatSnapshot>(); clears.push(d); return d.promise }),
      schedules: vi.fn(() => { const d = deferred<ChatSchedule[]>(); scheduleSnapshots.push(d); return d.promise }),
      createSchedule: vi.fn(async (input) => schedule('created', input.projectId, 0, { title: input.title, prompt: input.prompt, spec: input.spec, mode: input.mode })),
      updateSchedule: vi.fn(async (id, patch) => schedule(id, 'p', 1, patch)),
      removeSchedule: vi.fn(async () => {}),
      runScheduleNow: vi.fn(() => { const d = deferred<ChatSnapshot>(); scheduleRuns.push(d); return d.promise }),
      approvals: vi.fn(() => { const d = deferred<ChatApproval[]>(); approvalSnapshots.push(d); return d.promise }),
      approve: vi.fn(() => { const d = deferred<ChatApproval>(); approves.push(d); return d.promise }),
      reject: vi.fn(() => { const d = deferred<ChatApproval>(); rejects.push(d); return d.promise }),
      undoTurn: vi.fn(() => { const d = deferred<ChatMessage>(); undos.push(d); return d.promise }),
      setViewState: vi.fn(async () => {})
    },
    on: {
      chatChanged: (cb: (m: ChatMessage) => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
      chatCleared: (cb: (payload: { projectId: string }) => void) => { clearedListeners.add(cb); return () => { clearedListeners.delete(cb) } },
      chatScheduleChanged: (cb: (s: ChatSchedule) => void) => { scheduleChangedListeners.add(cb); return () => { scheduleChangedListeners.delete(cb) } },
      chatScheduleRemoved: (cb: (payload: { id: string; projectId: string }) => void) => { scheduleRemovedListeners.add(cb); return () => { scheduleRemovedListeners.delete(cb) } },
      chatApprovalChanged: (cb: (a: ChatApproval) => void) => { approvalChangedListeners.add(cb); return () => { approvalChangedListeners.delete(cb) } },
      openChat: (cb: (payload: { projectId: string; approvalId?: string }) => void) => { openChatListeners.add(cb); return () => { openChatListeners.delete(cb) } }
    }
  } satisfies ChatStoreApi

  return {
    ...createChatStore(api),
    api,
    snapshots,
    scheduleSnapshots,
    approvalSnapshots,
    clears,
    approves,
    rejects,
    undos,
    scheduleRuns,
    sent,
    listeners,
    clearedListeners,
    scheduleChangedListeners,
    scheduleRemovedListeners,
    approvalChangedListeners,
    openChatListeners,
    event: (m: ChatMessage) => listeners.forEach((l) => l(m)),
    cleared: (projectId: string) => clearedListeners.forEach((l) => l({ projectId })),
    scheduleChanged: (s: ChatSchedule) => scheduleChangedListeners.forEach((l) => l(s)),
    scheduleRemoved: (id: string, projectId: string) => scheduleRemovedListeners.forEach((l) => l({ id, projectId })),
    approvalChanged: (a: ChatApproval) => approvalChangedListeners.forEach((l) => l(a)),
    emitOpenChat: (payload: { projectId: string; approvalId?: string }) => openChatListeners.forEach((l) => l(payload))
  }
}

describe('chat renderer state', () => {
  it('subscribes before loading, merges by revision, and ignores stale project snapshots', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    chat.event(message('2', 'p', 2))
    chat.event(message('3', 'other'))
    chat.snapshots[0].resolve({ activeMessageId: '2', messages: [message('1'), message('2', 'p', 0, 'running')] })
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages.map((m) => [m.id, m.revision])).toEqual([['1', 0], ['2', 2]])
    stop()
    expect(chat.listeners.size).toBe(0)
    expect(chat.clearedListeners.size).toBe(0)
    expect(chat.scheduleChangedListeners.size).toBe(0)
    expect(chat.scheduleRemovedListeners.size).toBe(0)
    expect(chat.approvalChangedListeners.size).toBe(0)

    const staleStop = chat.connect('other')
    staleStop()
    chat.snapshots[1].resolve({ activeMessageId: null, messages: [message('4', 'other')] })
    chat.scheduleSnapshots[1].resolve([schedule('s-other', 'other')])
    chat.approvalSnapshots[1].resolve([approval('a-other', 'other')])
    await Promise.resolve()
    expect(chat.store.getState().projects.other.messages).toEqual([])
    expect(chat.store.getState().projects.other.schedules).toEqual([])
    expect(chat.store.getState().projects.other.approvals).toEqual([])
  })

  it('buffers schedule and approval events before snapshots resolve and enforces monotonic revisions', async () => {
    const chat = setup()
    const stop = chat.connect('p')

    // Events arrive BEFORE schedule and approval snapshots resolve.
    chat.scheduleChanged(schedule('s1', 'p', 3, { title: 'Newer s1' }))
    chat.scheduleRemoved('s2', 'p')
    chat.scheduleChanged(schedule('s-other', 'other', 1))
    chat.approvalChanged(approval('a1', 'p', '1', 2, 'running', { result: 'step 1' }))
    chat.approvalChanged(approval('a-other', 'other', '1', 1))

    // Stale snapshots resolve later with lower revisions and an already-deleted schedule s2.
    chat.scheduleSnapshots[0].resolve([
      schedule('s1', 'p', 1, { title: 'Stale s1' }),
      schedule('s2', 'p', 0, { title: 'Deleted s2' })
    ])
    chat.approvalSnapshots[0].resolve([
      approval('a1', 'p', '1', 0, 'pending'),
      approval('a2', 'p', '1', 1, 'succeeded', { result: 'ok' })
    ])
    await Promise.resolve()

    expect(chat.store.getState().projects.p.schedules.map((s) => [s.id, s.revision, s.title])).toEqual([
      ['s1', 3, 'Newer s1']
    ])
    expect(chat.store.getState().projects.p.approvals.map((a) => [a.id, a.revision, a.status])).toEqual([
      ['a1', 2, 'running'],
      ['a2', 1, 'succeeded']
    ])

    // Live out-of-order lower or equal revisions are ignored; higher revision wins.
    chat.scheduleChanged(schedule('s1', 'p', 2, { title: 'Regressed' }))
    chat.scheduleChanged(schedule('s1', 'p', 3, { title: 'Same rev' }))
    chat.approvalChanged(approval('a1', 'p', '1', 1, 'approved'))
    chat.approvalChanged(approval('a1', 'p', '1', 2, 'failed'))
    expect(chat.store.getState().projects.p.schedules[0].title).toBe('Newer s1')
    expect(chat.store.getState().projects.p.approvals[0].status).toBe('running')

    chat.scheduleChanged(schedule('s1', 'p', 4, { status: 'paused' }))
    chat.approvalChanged(approval('a1', 'p', '1', 3, 'succeeded', { result: 'done' }))
    expect(chat.store.getState().projects.p.schedules[0]).toMatchObject({ revision: 4, status: 'paused' })
    expect(chat.store.getState().projects.p.approvals[0]).toMatchObject({ revision: 3, status: 'succeeded', result: 'done' })
    stop()
  })

  it('prevents duplicate sends and retains separate drafts and pending actions while switching projects', async () => {
    const chat = setup()
    const stopP = chat.connect('p')
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [message('1', 'p', 0)] })
    chat.approvalSnapshots[0].resolve([approval('a1', 'p', '1', 0, 'pending')])
    chat.scheduleSnapshots[0].resolve([])
    await Promise.resolve()

    chat.draft('p', 'hello')
    chat.draft('other', 'other draft')
    const pendingSend = chat.send('p')
    const pendingApprove = chat.approve('p', 'a1')
    await chat.send('p')
    await chat.approve('p', 'a1')
    expect(chat.api.chat.send).toHaveBeenCalledOnce()
    expect(chat.api.chat.approve).toHaveBeenCalledOnce()

    // Switch away to another project while send and approve are still in flight.
    stopP()
    const stopOther = chat.connect('other')
    chat.snapshots[1].resolve({ activeMessageId: null, messages: [] })
    chat.scheduleSnapshots[1].resolve([])
    chat.approvalSnapshots[1].resolve([])
    await Promise.resolve()

    expect(chat.store.getState().projects.p.sending).toBe(true)
    expect(chat.store.getState().projects.p.approvalActions.a1).toMatchObject({ kind: 'approve', submitting: true })
    chat.draft('p', 'next draft')

    chat.sent.resolve({ activeMessageId: '2', messages: [message('2', 'p', 0, 'running')] })
    chat.approves[0].resolve(approval('a1', 'p', '1', 1, 'approved'))
    await Promise.all([pendingSend, pendingApprove])

    expect(chat.store.getState().projects.p.draft).toBe('next draft')
    expect(chat.store.getState().projects.other.draft).toBe('other draft')
    expect(chat.store.getState().projects.p.approvals[0]).toMatchObject({ id: 'a1', status: 'approved', revision: 1 })
    expect(chat.store.getState().projects.p.approvalActions.a1).toBeUndefined()

    await chat.send('p')
    expect(chat.api.chat.send).toHaveBeenCalledOnce()
    stopOther()
  })

  it('disables double-click on approve and refuses blind side-effect retries on network errors until reloaded', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [message('1', 'p', 0)] })
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([approval('a1', 'p', '1', 0, 'pending')])
    await Promise.resolve()

    // Synchronous double-click triggers only a single IPC call.
    const first = chat.approve('p', 'a1')
    const second = chat.approve('p', 'a1')
    const rejectDuringApprove = chat.reject('p', 'a1')
    expect(chat.api.chat.approve).toHaveBeenCalledOnce()
    expect(chat.api.chat.reject).not.toHaveBeenCalled()
    expect(chat.store.getState().projects.p.approvalActions.a1).toMatchObject({
      kind: 'approve',
      submitting: true,
      uncertain: false
    })

    // IPC/transport error leaves the action uncertain so blind retry is blocked.
    chat.approves[0].reject(new Error('IPC timeout'))
    await Promise.all([first, second, rejectDuringApprove])

    expect(chat.store.getState().projects.p.approvalActions.a1).toMatchObject({
      kind: 'approve',
      submitting: false,
      uncertain: true,
      error: 'Error: IPC timeout'
    })

    // Calling approve or reject again MUST be a no-op until card status is reloaded.
    await chat.approve('p', 'a1')
    await chat.reject('p', 'a1')
    expect(chat.api.chat.approve).toHaveBeenCalledOnce()
    expect(chat.api.chat.reject).not.toHaveBeenCalled()

    // Reloading uses read-only approvals() and reconciles authoritative server state.
    const reload = chat.refreshApprovals('p', 'a1')
    chat.approvalSnapshots[1].resolve([approval('a1', 'p', '1', 1, 'approved')])
    await reload

    expect(chat.store.getState().projects.p.approvals[0]).toMatchObject({ id: 'a1', status: 'approved', revision: 1 })
    expect(chat.store.getState().projects.p.approvalActions.a1).toBeUndefined()
    stop()
  })

  it('restores completed background replies on remount and clears only an accepted draft', async () => {
    const chat = setup()
    const disconnect = chat.connect('p')
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [] })
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()
    chat.draft('p', 'hello')
    const pending = chat.send('p')
    chat.sent.resolve({ activeMessageId: '1', messages: [message('1', 'p', 0, 'running')] })
    await pending
    expect(chat.store.getState().projects.p.draft).toBe('')
    disconnect()
    const stop = chat.connect('p')
    chat.snapshots[1].resolve({ activeMessageId: null, messages: [message('1', 'p', 1)] })
    chat.scheduleSnapshots[1].resolve([])
    chat.approvalSnapshots[1].resolve([])
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages[0].status).toBe('completed')
    stop()
  })

  it('clears messages while preserving draft, schedules, and orphan approvals, and prevents duplicate or busy clears', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    await chat.clear('p')
    expect(chat.api.chat.clear).not.toHaveBeenCalled()

    chat.snapshots[0].resolve({ activeMessageId: null, messages: [message('1')] })
    chat.scheduleSnapshots[0].resolve([schedule('s1', 'p', 0)])
    chat.approvalSnapshots[0].resolve([approval('a1', 'p', '1', 0, 'pending')])
    await Promise.resolve()
    chat.draft('p', 'unsent text')

    // Before clear, a1 is anchored to message 1.
    expect(partitionApprovals(chat.store.getState().projects.p.messages, chat.store.getState().projects.p.approvals).orphans).toEqual([])

    const pending = chat.clear('p')
    expect(chat.store.getState().projects.p.clearing).toBe(true)
    await chat.clear('p')
    await chat.send('p')
    expect(chat.api.chat.clear).toHaveBeenCalledOnce()
    expect(chat.api.chat.send).not.toHaveBeenCalled()

    chat.clears[0].resolve({ activeMessageId: null, messages: [] })
    await pending
    const afterClear = chat.store.getState().projects.p
    expect(afterClear).toMatchObject({ messages: [], draft: 'unsent text', clearing: false, error: null })
    expect(afterClear.schedules.map((s) => s.id)).toEqual(['s1'])
    expect(afterClear.approvals.map((a) => a.id)).toEqual(['a1'])
    // After clear, a1 becomes an orphan approval in the standalone list.
    expect(partitionApprovals(afterClear.messages, afterClear.approvals).orphans.map((a) => a.id)).toEqual(['a1'])

    await chat.clear('p')
    expect(chat.api.chat.clear).toHaveBeenCalledOnce()

    chat.event(message('2', 'p', 0, 'running'))
    await chat.clear('p')
    expect(chat.api.chat.clear).toHaveBeenCalledOnce()
    stop()
  })

  it('applies live project-scoped chatCleared without dropping schedules/approvals and buffers clear + subsequent message during connect', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    chat.cleared('p')
    chat.event(message('2', 'p', 0))
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [message('1', 'p', 0)] })
    chat.scheduleSnapshots[0].resolve([schedule('s1', 'p', 0)])
    chat.approvalSnapshots[0].resolve([approval('a1', 'p', '1', 0, 'pending')])
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages.map((m) => m.id)).toEqual(['2'])
    expect(chat.store.getState().projects.p.schedules.map((s) => s.id)).toEqual(['s1'])
    expect(chat.store.getState().projects.p.approvals.map((a) => a.id)).toEqual(['a1'])

    chat.cleared('other')
    expect(chat.store.getState().projects.p.messages.map((m) => m.id)).toEqual(['2'])

    chat.cleared('p')
    expect(chat.store.getState().projects.p.messages).toEqual([])
    expect(chat.store.getState().projects.p.schedules.map((s) => s.id)).toEqual(['s1'])
    expect(chat.store.getState().projects.p.approvals.map((a) => a.id)).toEqual(['a1'])
    stop()
  })

  it('replaces stale messages on remount after a remote clear while unmounted and surfaces clear errors', async () => {
    const chat = setup()
    const firstStop = chat.connect('p')
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [message('1', 'p', 0)] })
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages).toHaveLength(1)
    firstStop()

    const secondStop = chat.connect('p')
    chat.snapshots[1].resolve({ activeMessageId: null, messages: [] })
    chat.scheduleSnapshots[1].resolve([])
    chat.approvalSnapshots[1].resolve([])
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages).toEqual([])

    chat.event(message('2', 'p', 0))
    const failed = chat.clear('p')
    chat.clears[0].reject(new Error('Clear failed'))
    await failed
    expect(chat.store.getState().projects.p).toMatchObject({
      clearing: false,
      error: 'Error: Clear failed'
    })
    expect(chat.store.getState().projects.p.messages.map((m) => m.id)).toEqual(['2'])
    secondStop()
  })

  it('handles Undo failure without marking undone, prevents double Undo, and updates message on Undo success', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    const turn = message('10', 'p', 1, 'completed', {
      mode: 'agent',
      undoable: true,
      changes: [{ repo: '.', path: 'src/a.ts', status: 'modified' }]
    })
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [turn] })
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()

    const first = chat.undoTurn('p', '10')
    const duplicate = chat.undoTurn('p', '10')
    expect(chat.api.chat.undoTurn).toHaveBeenCalledOnce()
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(true)

    chat.undos[0].reject(new Error('Repository history changed since checkpoint'))
    expect(await first).toBe(false)
    expect(await duplicate).toBe(false)

    const afterFail = chat.store.getState().projects.p
    expect(afterFail.undoingMessageId).toBeNull()
    expect(afterFail.undoErrors['10']).toBe('Error: Repository history changed since checkpoint')
    expect(afterFail.messages[0]).toMatchObject({ undoneAt: null, undoable: true })

    // Retry after user fixes state succeeds and clears the error.
    const retry = chat.undoTurn('p', '10')
    chat.undos[1].resolve({ ...turn, revision: 2, undoable: false, undoneAt: 5000 })
    expect(await retry).toBe(true)

    const afterOk = chat.store.getState().projects.p
    expect(afterOk.undoErrors['10']).toBeUndefined()
    expect(afterOk.messages[0]).toMatchObject({ revision: 2, undoable: false, undoneAt: 5000 })
    stop()
  })

  it('keeps stored schedule cadence untouched on Run now and tracks stopping/finalizing busy state', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    const plan = schedule('s1', 'p', 2, { nextRunAt: 99_000, spec: { kind: 'daily', time: '09:00' } })
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [] })
    chat.scheduleSnapshots[0].resolve([plan])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()

    const run = chat.runScheduleNow('p', 's1')
    chat.scheduleRuns[0].resolve({
      activeMessageId: '5',
      messages: [message('5', 'p', 0, 'running', { source: 'user', mode: 'agent', scheduleId: 's1' })]
    })
    await run

    expect(chat.store.getState().projects.p.schedules[0]).toEqual(plan)
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(true)

    // Stopping keeps busy true while finalizing until the message leaves running status.
    await chat.stop('p', '5')
    expect(chat.api.chat.cancel).toHaveBeenCalledWith('p', '5')
    expect(chat.store.getState().projects.p.stoppingMessageId).toBe('5')
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(true)

    chat.event(message('5', 'p', 1, 'cancelled', { source: 'user', mode: 'agent', scheduleId: 's1', error: 'Stopped by you.' }))
    expect(chat.store.getState().projects.p.stoppingMessageId).toBeNull()
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(false)
    stop()
  })

  it('wires openChat to navigate and focus approval on the same store, and tracks actual chat view-state', () => {
    const chat = setup()
    const navigated: string[] = []
    const offOpen = chat.bindOpenChat((projectId) => navigated.push(projectId))

    chat.emitOpenChat({ projectId: 'proj-2', approvalId: 'appr-7' })
    expect(navigated).toEqual(['proj-2'])
    expect(chat.store.getState().focusApproval).toMatchObject({ projectId: 'proj-2', approvalId: 'appr-7' })

    chat.clearFocusApproval(chat.store.getState().focusApproval!.nonce)
    expect(chat.store.getState().focusApproval).toBeNull()
    offOpen()
    expect(chat.openChatListeners.size).toBe(0)

    // View-state reporting tracks focus, visibility, and actual visible chat project.
    let focused = true
    let visible = true
    let activeChat: string | null = 'proj-1'
    const focusListeners = new Set<() => void>()
    const blurListeners = new Set<() => void>()
    const visListeners = new Set<() => void>()
    const reported: Array<string | null> = []

    const tracker = bindChatViewState(
      (id) => reported.push(id),
      () => activeChat,
      {
        hasFocus: () => focused,
        isVisible: () => visible,
        onFocus: (cb) => { focusListeners.add(cb); return () => focusListeners.delete(cb) },
        onBlur: (cb) => { blurListeners.add(cb); return () => blurListeners.delete(cb) },
        onVisibilityChange: (cb) => { visListeners.add(cb); return () => visListeners.delete(cb) }
      }
    )

    expect(reported).toEqual(['proj-1'])

    focused = false
    blurListeners.forEach((cb) => cb())
    expect(reported).toEqual(['proj-1', null])

    focused = true
    focusListeners.forEach((cb) => cb())
    expect(reported).toEqual(['proj-1', null, 'proj-1'])

    visible = false
    visListeners.forEach((cb) => cb())
    expect(reported).toEqual(['proj-1', null, 'proj-1', null])

    visible = true
    activeChat = null
    visListeners.forEach((cb) => cb())
    expect(reported).toEqual(['proj-1', null, 'proj-1', null, null])

    tracker.dispose()
    expect(focusListeners.size).toBe(0)
    expect(blurListeners.size).toBe(0)
    expect(visListeners.size).toBe(0)
  })

  it('guards stop() against completion races before, during, and across disconnect without wedging busy state', async () => {
    const chat = setup()
    const cancelGate = deferred<void>()
    chat.api.chat.cancel.mockImplementationOnce(() => cancelGate.promise)

    const stop = chat.connect('p')
    chat.snapshots[0].resolve({
      activeMessageId: null,
      messages: [message('1', 'p', 1, 'completed')]
    })
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()

    // Already completed before stop() click: no-op, never wedges stoppingMessageId.
    await chat.stop('p', '1')
    expect(chat.api.chat.cancel).not.toHaveBeenCalled()
    expect(chat.store.getState().projects.p.stoppingMessageId).toBeNull()
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(false)

    // Turn completes while api.chat.cancel is still in flight.
    chat.event(message('2', 'p', 0, 'running'))
    const pendingStop = chat.stop('p', '2')
    expect(chat.store.getState().projects.p.stoppingMessageId).toBe('2')
    chat.event(message('2', 'p', 1, 'completed'))
    cancelGate.resolve()
    await pendingStop
    expect(chat.store.getState().projects.p.stoppingMessageId).toBeNull()
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(false)

    // Turn finishes while unsubscribed after stop(): reconnect clears stoppingMessageId.
    chat.event(message('3', 'p', 0, 'running'))
    await chat.stop('p', '3')
    expect(chat.store.getState().projects.p.stoppingMessageId).toBe('3')
    stop()

    const stopAgain = chat.connect('p')
    chat.snapshots[1].resolve({ activeMessageId: null, messages: [message('3', 'p', 1, 'completed')] })
    chat.scheduleSnapshots[1].resolve([])
    chat.approvalSnapshots[1].resolve([])
    await Promise.resolve()
    expect(chat.store.getState().projects.p.stoppingMessageId).toBeNull()
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(false)
    stopAgain()
  })

  it('tracks per-connect sync epochs and resets approvalsLoaded on revisit until both history and approvals settle', async () => {
    const chat = setup()
    const first = chat.connect('p')
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [message('1', 'p', 0)] })
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([approval('a1', 'p', '1', 0, 'pending')])
    await Promise.resolve()

    expect(chat.store.getState().projects.p).toMatchObject({
      connectEpoch: 1,
      historySyncedEpoch: 1,
      approvalsSyncedEpoch: 1,
      approvalsLoaded: true,
      loading: false
    })
    first()

    // Revisit after a background approval a2 was created while away.
    const second = chat.connect('p')
    expect(chat.store.getState().projects.p).toMatchObject({
      connectEpoch: 2,
      historySyncedEpoch: 1,
      approvalsSyncedEpoch: 1,
      approvalsLoaded: false,
      approvalsLoading: true,
      loading: true
    })

    // Approvals snapshot resolves BEFORE history snapshot.
    chat.approvalSnapshots[1].resolve([
      approval('a1', 'p', '1', 0, 'pending'),
      approval('a2', 'p', '2', 0, 'pending')
    ])
    await Promise.resolve()
    expect(chat.store.getState().projects.p).toMatchObject({
      connectEpoch: 2,
      historySyncedEpoch: 1,
      approvalsSyncedEpoch: 2,
      approvalsLoaded: true,
      approvalsLoading: false,
      loading: true
    })

    // History snapshot resolves next, completing the connect epoch.
    chat.snapshots[1].resolve({
      activeMessageId: null,
      messages: [message('1', 'p', 0), message('2', 'p', 0)]
    })
    chat.scheduleSnapshots[1].resolve([])
    await Promise.resolve()
    expect(chat.store.getState().projects.p).toMatchObject({
      connectEpoch: 2,
      historySyncedEpoch: 2,
      approvalsSyncedEpoch: 2,
      loading: false,
      loaded: true
    })
    second()
  })

  it('syncs active turn status via connectTurnStatus without disrupting ChatView loading/connect state', async () => {
    const chat = setup()
    // Leave a stale running turn in the store after disconnecting ChatView.
    const disconnectChat = chat.connect('p')
    chat.snapshots[0].resolve({ activeMessageId: '1', messages: [message('1', 'p', 0, 'running')] })
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(true)
    disconnectChat()

    // Opening ProjectSettings from another tab syncs turn status and clears stale busy state.
    let settledCount = 0
    const stopStatus = chat.connectTurnStatus('p', () => { settledCount++ })
    expect(chat.store.getState().projects.p.loading).toBe(false)
    expect(chat.store.getState().projects.p.connectEpoch).toBe(1)

    chat.snapshots[1].resolve({ activeMessageId: null, messages: [message('1', 'p', 1, 'completed')] })
    await Promise.resolve()
    expect(settledCount).toBe(1)
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(false)

    // An autonomous turn starting while ProjectSettings is open immediately marks busy, then clears on finish.
    chat.event(message('2', 'p', 0, 'running', { source: 'schedule', mode: 'agent' }))
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(true)
    chat.event(message('2', 'p', 1, 'completed', { source: 'schedule', mode: 'agent' }))
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(false)

    stopStatus()
    expect(chat.listeners.size).toBe(0)
    expect(chat.clearedListeners.size).toBe(0)
  })
})
