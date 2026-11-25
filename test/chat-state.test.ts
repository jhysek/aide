import { describe, expect, it, vi } from 'vitest'
import type { ChatApproval, ChatConversation, ChatMessage, ChatSchedule, ChatSnapshot } from '../src/shared/types'
import {
  bindChatViewState,
  createChatStore,
  isChatTurnBusy,
  isConversationBusy,
  partitionApprovals,
  type ChatStoreApi
} from '../src/renderer/src/features/chat/state'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function conversation(
  id = 'conv-1',
  projectId = 'p',
  revision = 0,
  overrides: Partial<ChatConversation> = {}
): ChatConversation {
  return {
    id,
    projectId,
    title: `Conv ${id}`,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 1,
    revision,
    ...overrides
  }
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
    conversationId: 'conv-1',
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

function snap(
  messages: ChatMessage[],
  activeMessageId: string | null = null,
  overrides: Partial<ChatSnapshot> = {}
): ChatSnapshot {
  const convId = overrides.conversationId !== undefined
    ? overrides.conversationId
    : messages[0]?.conversationId ?? (messages.length ? 'conv-1' : null)
  const conversations = overrides.conversations ?? (convId ? [conversation(convId, messages[0]?.projectId ?? 'p', 0, { messageCount: messages.length })] : [])
  const activeConversationId = overrides.activeConversationId !== undefined
    ? overrides.activeConversationId
    : activeMessageId
      ? messages.find((m) => m.id === activeMessageId)?.conversationId ?? convId
      : null
  return {
    conversationId: convId,
    conversations,
    messages,
    activeMessageId,
    activeConversationId,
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
    conversationId: null,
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
    conversationId: 'conv-1',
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
  const createdConversations: ReturnType<typeof deferred<ChatConversation>>[] = []
  const deletedConversations: ReturnType<typeof deferred<ChatSnapshot>>[] = []
  const scheduleSnapshots: ReturnType<typeof deferred<ChatSchedule[]>>[] = []
  const approvalSnapshots: ReturnType<typeof deferred<ChatApproval[]>>[] = []
  const clears: ReturnType<typeof deferred<ChatSnapshot>>[] = []
  const approves: ReturnType<typeof deferred<ChatApproval>>[] = []
  const rejects: ReturnType<typeof deferred<ChatApproval>>[] = []
  const undos: ReturnType<typeof deferred<ChatMessage>>[] = []
  const scheduleRuns: ReturnType<typeof deferred<ChatSnapshot>>[] = []
  const listeners = new Set<(m: ChatMessage) => void>()
  const clearedListeners = new Set<(payload: { projectId: string; conversationId?: string | null }) => void>()
  const conversationChangedListeners = new Set<(c: ChatConversation) => void>()
  const conversationRemovedListeners = new Set<(payload: { projectId: string; conversationId: string }) => void>()
  const scheduleChangedListeners = new Set<(s: ChatSchedule) => void>()
  const scheduleRemovedListeners = new Set<(payload: { id: string; projectId: string }) => void>()
  const approvalChangedListeners = new Set<(a: ChatApproval) => void>()
  const openChatListeners = new Set<(payload: { projectId: string; conversationId?: string; approvalId?: string }) => void>()
  const sent = deferred<ChatSnapshot>()

  const api = {
    chat: {
      conversations: vi.fn(async () => []),
      createConversation: vi.fn(() => { const d = deferred<ChatConversation>(); createdConversations.push(d); return d.promise }),
      deleteConversation: vi.fn(() => { const d = deferred<ChatSnapshot>(); deletedConversations.push(d); return d.promise }),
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
      chatCleared: (cb: (payload: { projectId: string; conversationId?: string | null }) => void) => { clearedListeners.add(cb); return () => { clearedListeners.delete(cb) } },
      chatConversationChanged: (cb: (c: ChatConversation) => void) => { conversationChangedListeners.add(cb); return () => { conversationChangedListeners.delete(cb) } },
      chatConversationRemoved: (cb: (payload: { projectId: string; conversationId: string }) => void) => { conversationRemovedListeners.add(cb); return () => { conversationRemovedListeners.delete(cb) } },
      chatScheduleChanged: (cb: (s: ChatSchedule) => void) => { scheduleChangedListeners.add(cb); return () => { scheduleChangedListeners.delete(cb) } },
      chatScheduleRemoved: (cb: (payload: { id: string; projectId: string }) => void) => { scheduleRemovedListeners.add(cb); return () => { scheduleRemovedListeners.delete(cb) } },
      chatApprovalChanged: (cb: (a: ChatApproval) => void) => { approvalChangedListeners.add(cb); return () => { approvalChangedListeners.delete(cb) } },
      openChat: (cb: (payload: { projectId: string; conversationId?: string; approvalId?: string }) => void) => { openChatListeners.add(cb); return () => { openChatListeners.delete(cb) } }
    }
  } satisfies ChatStoreApi

  return {
    ...createChatStore(api),
    api,
    snapshots,
    createdConversations,
    deletedConversations,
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
    conversationChangedListeners,
    conversationRemovedListeners,
    scheduleChangedListeners,
    scheduleRemovedListeners,
    approvalChangedListeners,
    openChatListeners,
    event: (m: ChatMessage) => listeners.forEach((l) => l(m)),
    cleared: (projectId: string, conversationId?: string | null) =>
      clearedListeners.forEach((l) => l(conversationId === undefined ? { projectId } : { projectId, conversationId })),
    conversationChanged: (c: ChatConversation) => conversationChangedListeners.forEach((l) => l(c)),
    conversationRemoved: (projectId: string, conversationId: string) =>
      conversationRemovedListeners.forEach((l) => l({ projectId, conversationId })),
    scheduleChanged: (s: ChatSchedule) => scheduleChangedListeners.forEach((l) => l(s)),
    scheduleRemoved: (id: string, projectId: string) => scheduleRemovedListeners.forEach((l) => l({ id, projectId })),
    approvalChanged: (a: ChatApproval) => approvalChangedListeners.forEach((l) => l(a)),
    emitOpenChat: (payload: { projectId: string; conversationId?: string; approvalId?: string }) => openChatListeners.forEach((l) => l(payload))
  }
}

describe('chat renderer state', () => {
  it('subscribes before loading, merges by revision, and ignores stale project snapshots', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    chat.event(message('2', 'p', 2))
    chat.event(message('3', 'other'))
    chat.snapshots[0].resolve(snap([message('1'), message('2', 'p', 0, 'running')], '2'))
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages.map((m) => [m.id, m.revision])).toEqual([['1', 0], ['2', 2]])
    stop()
    expect(chat.listeners.size).toBe(0)
    expect(chat.clearedListeners.size).toBe(0)
    expect(chat.conversationChangedListeners.size).toBe(0)
    expect(chat.conversationRemovedListeners.size).toBe(0)
    expect(chat.scheduleChangedListeners.size).toBe(0)
    expect(chat.scheduleRemovedListeners.size).toBe(0)
    expect(chat.approvalChangedListeners.size).toBe(0)

    const staleStop = chat.connect('other')
    staleStop()
    chat.snapshots[1].resolve(snap([message('4', 'other')], null))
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
    chat.snapshots[0].resolve(snap([message('1', 'p', 0)], null))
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
    chat.snapshots[1].resolve(snap([], null))
    chat.scheduleSnapshots[1].resolve([])
    chat.approvalSnapshots[1].resolve([])
    await Promise.resolve()

    expect(chat.store.getState().projects.p.sending).toBe(true)
    expect(chat.store.getState().projects.p.approvalActions.a1).toMatchObject({ kind: 'approve', submitting: true })
    chat.draft('p', 'next draft')

    chat.sent.resolve(snap([message('2', 'p', 0, 'running')], '2'))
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
    chat.snapshots[0].resolve(snap([message('1', 'p', 0)], null))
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
    chat.snapshots[0].resolve(snap([], null))
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()
    chat.draft('p', 'hello')
    const pending = chat.send('p')
    chat.sent.resolve(snap([message('1', 'p', 0, 'running')], '1'))
    await pending
    expect(chat.store.getState().projects.p.draft).toBe('')
    disconnect()
    const stop = chat.connect('p')
    chat.snapshots[1].resolve(snap([message('1', 'p', 1)], null))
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

    chat.snapshots[0].resolve(snap([message('1')], null))
    chat.scheduleSnapshots[0].resolve([schedule('s1', 'p', 0)])
    chat.approvalSnapshots[0].resolve([approval('a1', 'p', '1', 0, 'pending')])
    await Promise.resolve()
    chat.draft('p', 'unsent text')

    // Before clear, a1 is anchored to message 1.
    expect(partitionApprovals(chat.store.getState().projects.p.messages, chat.store.getState().projects.p.approvals, 'conv-1').orphans).toEqual([])

    const pending = chat.clear('p')
    expect(chat.store.getState().projects.p.clearing).toBe(true)
    await chat.clear('p')
    await chat.send('p')
    expect(chat.api.chat.clear).toHaveBeenCalledOnce()
    expect(chat.api.chat.send).not.toHaveBeenCalled()

    chat.clears[0].resolve(snap([], null, { conversationId: 'conv-1', conversations: [conversation('conv-1', 'p', 1, { title: '', messageCount: 0 })] }))
    await pending
    const afterClear = chat.store.getState().projects.p
    expect(afterClear).toMatchObject({ messages: [], draft: 'unsent text', clearing: false, error: null })
    expect(afterClear.schedules.map((s) => s.id)).toEqual(['s1'])
    expect(afterClear.approvals.map((a) => [a.id, a.conversationId])).toEqual([['a1', null]])
    // After clear, a1 becomes an orphan approval in the standalone list.
    expect(partitionApprovals(afterClear.messages, afterClear.approvals, 'conv-1').orphans.map((a) => a.id)).toEqual(['a1'])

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
    chat.snapshots[0].resolve(snap([message('1', 'p', 0)], null))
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
    chat.snapshots[0].resolve(snap([message('1', 'p', 0)], null))
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages).toHaveLength(1)
    firstStop()

    const secondStop = chat.connect('p')
    chat.snapshots[1].resolve(snap([], null, { conversationId: 'conv-1', conversations: [conversation('conv-1', 'p', 1, { title: '', messageCount: 0 })] }))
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
    chat.snapshots[0].resolve(snap([turn], null))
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
    chat.snapshots[0].resolve(snap([], null))
    chat.scheduleSnapshots[0].resolve([plan])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()

    const run = chat.runScheduleNow('p', 's1')
    chat.scheduleRuns[0].resolve(
      snap([message('5', 'p', 0, 'running', { source: 'user', mode: 'agent', scheduleId: 's1' })], '5')
    )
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

    chat.emitOpenChat({ projectId: 'proj-2', conversationId: 'conv-9', approvalId: 'appr-7' })
    expect(navigated).toEqual(['proj-2'])
    expect(chat.store.getState().focusApproval).toMatchObject({ projectId: 'proj-2', conversationId: 'conv-9', approvalId: 'appr-7' })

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
    chat.snapshots[0].resolve(snap([message('1', 'p', 1, 'completed')], null))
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
    chat.snapshots[1].resolve(snap([message('3', 'p', 1, 'completed')], null))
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
    chat.snapshots[0].resolve(snap([message('1', 'p', 0)], null))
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
    chat.snapshots[1].resolve(snap([message('1', 'p', 0), message('2', 'p', 0)], null))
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

  it('syncs active turn status via connectTurnStatus without disrupting ChatView loading/connect state or activeConversationId', async () => {
    const chat = setup()
    const c1 = conversation('c1', 'p', 0, { updatedAt: 20 })
    const c2 = conversation('c2', 'p', 0, { updatedAt: 10 })
    // Leave a stale running turn in the store after disconnecting ChatView.
    const disconnectChat = chat.connect('p')
    chat.snapshots[0].resolve(
      snap([message('1', 'p', 0, 'running', { conversationId: 'c1' })], '1', {
        conversationId: 'c1',
        conversations: [c1, c2],
        activeConversationId: 'c1'
      })
    )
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

    chat.snapshots[1].resolve(
      snap([message('1', 'p', 1, 'completed', { conversationId: 'c1' })], null, {
        conversationId: 'c1',
        conversations: [c1, c2],
        activeConversationId: null
      })
    )
    await Promise.resolve()
    expect(settledCount).toBe(1)
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(false)
    expect(chat.store.getState().projects.p.activeConversationId).toBe('c1')

    // An autonomous turn starting in another conversation marks project busy without clobbering activeConversationId.
    chat.event(message('2', 'p', 0, 'running', { conversationId: 'c2', source: 'schedule', mode: 'agent' }))
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(true)
    expect(chat.store.getState().projects.p.runningConversationId).toBe('c2')
    expect(chat.store.getState().projects.p.activeConversationId).toBe('c1')
    chat.event(message('2', 'p', 1, 'completed', { conversationId: 'c2', source: 'schedule', mode: 'agent' }))
    expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(false)

    stopStatus()
    expect(chat.listeners.size).toBe(0)
    expect(chat.clearedListeners.size).toBe(0)
    expect(chat.conversationRemovedListeners.size).toBe(0)
  })

  it('handles rapid selectConversation out-of-order responses, preserves per-conversation drafts, and merges live events', async () => {
    const chat = setup()
    const c1 = conversation('c1', 'p', 0, { updatedAt: 30 })
    const c2 = conversation('c2', 'p', 0, { updatedAt: 20 })
    const c3 = conversation('c3', 'p', 0, { updatedAt: 10 })
    const stop = chat.connect('p')
    chat.snapshots[0].resolve(
      snap([message('1', 'p', 0, 'completed', { conversationId: 'c1' })], null, {
        conversationId: 'c1',
        conversations: [c1, c2, c3]
      })
    )
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([])
    await Promise.resolve()

    chat.draft('p', 'draft for c1')
    const sw2 = chat.selectConversation('p', 'c2')
    chat.draft('p', 'draft for c2')
    const sw3 = chat.selectConversation('p', 'c3')
    chat.draft('p', 'draft for c3')

    // Snapshot for c3 resolves first, then stale snapshot for c2 resolves later and MUST be ignored.
    chat.snapshots[2].resolve(
      snap([message('30', 'p', 0, 'completed', { conversationId: 'c3' })], null, {
        conversationId: 'c3',
        conversations: [c1, c2, c3]
      })
    )
    await sw3
    chat.snapshots[1].resolve(
      snap([message('20', 'p', 0, 'completed', { conversationId: 'c2' })], null, {
        conversationId: 'c2',
        conversations: [c1, c2, c3]
      })
    )
    await sw2

    const afterRace = chat.store.getState().projects.p
    expect(afterRace.activeConversationId).toBe('c3')
    expect(afterRace.messages.map((m) => m.id)).toEqual(['30'])
    expect(afterRace.draft).toBe('draft for c3')

    // Switching back to c1 restores its draft immediately.
    const sw1 = chat.selectConversation('p', 'c1')
    expect(chat.store.getState().projects.p.draft).toBe('draft for c1')
    expect(chat.store.getState().projects.p.messages.map((m) => m.id)).toEqual(['1'])
    chat.snapshots[3].resolve(
      snap([message('1', 'p', 0, 'completed', { conversationId: 'c1' })], null, {
        conversationId: 'c1',
        conversations: [c1, c2, c3]
      })
    )
    await sw1
    stop()
  })

  it('supports createConversation, deleteConversation (active vs non-active), conversation events, and cross-conversation approvals', async () => {
    const chat = setup()
    const c1 = conversation('c1', 'p', 0, { updatedAt: 20, title: 'One' })
    const c2 = conversation('c2', 'p', 0, { updatedAt: 10, title: 'Two' })
    const stop = chat.connect('p')
    chat.snapshots[0].resolve(
      snap([message('1', 'p', 0, 'running', { conversationId: 'c1' })], '1', {
        conversationId: 'c1',
        conversations: [c1, c2],
        activeConversationId: 'c1'
      })
    )
    chat.scheduleSnapshots[0].resolve([])
    chat.approvalSnapshots[0].resolve([
      approval('a-c1', 'p', '1', 0, 'pending', { conversationId: 'c1' }),
      approval('a-c2', 'p', '2', 0, 'pending', { conversationId: 'c2' }),
      approval('a-orphan', 'p', 'gone', 0, 'pending', { conversationId: null })
    ])
    await Promise.resolve()

    // Partitioning: a-c2 belongs to another conversation so it is NOT an orphan, while still in pending/active.
    const part = partitionApprovals(
      chat.store.getState().projects.p.messages,
      chat.store.getState().projects.p.approvals,
      'c1'
    )
    expect(part.byMessageId.get('1')?.map((a) => a.id)).toEqual(['a-c1'])
    expect(part.orphans.map((a) => a.id)).toEqual(['a-orphan'])
    expect(part.pending.map((a) => a.id)).toEqual(['a-c1', 'a-c2', 'a-orphan'])

    // Running conversation c1 is busy; idle conversation c2 is NOT busy.
    expect(isConversationBusy(chat.store.getState().projects.p, 'c1')).toBe(true)
    expect(isConversationBusy(chat.store.getState().projects.p, 'c2')).toBe(false)
    expect(await chat.deleteConversation('p', 'c1')).toBe(false)
    expect(chat.api.chat.deleteConversation).not.toHaveBeenCalled()

    // Deleting non-active c2 keeps activeConversationId on c1 and turns a-c2 into an orphan.
    const del2 = chat.deleteConversation('p', 'c2')
    chat.deletedConversations[0].resolve(
      snap([message('1', 'p', 0, 'running', { conversationId: 'c1' })], '1', {
        conversationId: 'c1',
        conversations: [c1],
        activeConversationId: 'c1'
      })
    )
    expect(await del2).toBe(true)
    expect(chat.store.getState().projects.p.activeConversationId).toBe('c1')
    expect(chat.store.getState().projects.p.conversations.map((c) => c.id)).toEqual(['c1'])
    expect(chat.store.getState().projects.p.approvals.find((a) => a.id === 'a-c2')?.conversationId).toBeNull()

    // Creating a new conversation switches to it with empty messages and loaded=true.
    const creating = chat.createConversation('p')
    const c3 = conversation('c3', 'p', 0, { updatedAt: 30, title: '', messageCount: 0 })
    chat.createdConversations[0].resolve(c3)
    expect(await creating).toEqual(c3)
    expect(chat.store.getState().projects.p.activeConversationId).toBe('c3')
    expect(chat.store.getState().projects.p.messages).toEqual([])
    expect(chat.store.getState().projects.p.conversations.map((c) => c.id)).toEqual(['c3', 'c1'])

    // Live chatConversationChanged respects monotonic revision & re-sorts by updatedAt DESC.
    chat.conversationChanged(conversation('c1', 'p', 2, { updatedAt: 50, title: 'Updated One' }))
    chat.conversationChanged(conversation('c1', 'p', 1, { updatedAt: 5, title: 'Stale One' }))
    expect(chat.store.getState().projects.p.conversations.map((c) => [c.id, c.title])).toEqual([
      ['c1', 'Updated One'],
      ['c3', '']
    ])

    // Live chatConversationRemoved on active c3 switches back to c1.
    chat.conversationRemoved('p', 'c3')
    expect(chat.store.getState().projects.p.activeConversationId).toBe('c1')
    expect(chat.store.getState().projects.p.conversations.map((c) => c.id)).toEqual(['c1'])

    // focusApproval switches to another conversation when needed.
    chat.conversationChanged(conversation('c4', 'p', 0, { updatedAt: 60, title: 'Four' }))
    chat.approvalChanged(approval('a-c4', 'p', '40', 0, 'pending', { conversationId: 'c4' }))
    chat.focusApproval('p', 'a-c4')
    expect(chat.store.getState().projects.p.activeConversationId).toBe('c4')
    expect(chat.store.getState().focusApproval).toMatchObject({ projectId: 'p', approvalId: 'a-c4', conversationId: 'c4' })
    stop()
  })

  const rows = () => [
    conversation('c1', 'p', 0, { updatedAt: 30 }),
    conversation('c2', 'p', 0, { updatedAt: 20 }),
    conversation('c3', 'p', 0, { updatedAt: 10 })
  ]
  const history = (id: string, ids: string[], conversations = rows()) =>
    snap(ids.map((m) => message(m, 'p', 0, 'completed', { conversationId: id })), null, { conversationId: id, conversations })
  async function connected(chat: ReturnType<typeof setup>, id = 'c1', ids = ['1'], conversations = rows()) {
    const next = chat.snapshots.length
    const stop = chat.connect('p')
    chat.snapshots[next].resolve(history(id, ids, conversations))
    chat.scheduleSnapshots.at(-1)!.resolve([])
    chat.approvalSnapshots.at(-1)!.resolve([])
    await Promise.resolve()
    return stop
  }
  async function select(chat: ReturnType<typeof setup>, id: string, ids: string[]) {
    const next = chat.snapshots.length
    const done = chat.selectConversation('p', id)
    chat.snapshots[next].resolve(history(id, ids))
    await done
  }

  it('drops cached messages of other conversations that may have been cleared while unmounted', async () => {
    const chat = setup()
    const stop = await connected(chat)
    await select(chat, 'c2', ['20'])
    await select(chat, 'c1', ['1'])
    stop()

    const restop = await connected(chat)
    const switching = chat.selectConversation('p', 'c2')
    expect(chat.store.getState().projects.p.messages).toEqual([])
    chat.snapshots.at(-1)!.resolve(history('c2', []))
    await switching
    expect(chat.store.getState().projects.p.messages).toEqual([])
    restop()
  })

  it('does not stay in the switching state when the conversation being opened is removed', async () => {
    const chat = setup()
    const stop = await connected(chat)
    await select(chat, 'c2', ['20'])
    await select(chat, 'c1', ['1'])

    const switching = chat.selectConversation('p', 'c3')
    expect(chat.store.getState().projects.p.switchingConversation).toBe(true)
    chat.conversationRemoved('p', 'c3')
    // The fallback (c1) is cached, so nothing else will ever end the loading state.
    expect(chat.store.getState().projects.p).toMatchObject({ activeConversationId: 'c1', switchingConversation: false })
    chat.snapshots.at(-1)!.reject(new Error('Conversation not found.'))
    await switching
    expect(chat.store.getState().projects.p).toMatchObject({ activeConversationId: 'c1', switchingConversation: false, error: null })
    stop()
  })

  it('falls back to a remaining conversation when a selected conversation no longer exists', async () => {
    const chat = setup()
    const stop = await connected(chat)
    await select(chat, 'c2', ['20'])

    const switching = chat.selectConversation('p', 'c3')
    chat.snapshots.at(-1)!.reject(new Error('Conversation not found.'))
    await switching
    const state = chat.store.getState().projects.p
    expect(state.conversations.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(state.activeConversationId).toBe('c1')
    expect(state.error).toBeNull()
    stop()
  })

  it('does not let a consumed openChat target override a later manual switch on remount', async () => {
    const chat = setup()
    chat.bindOpenChat(() => {})
    const stop = await connected(chat)
    chat.emitOpenChat({ projectId: 'p', conversationId: 'c2' })
    chat.snapshots.at(-1)!.resolve(history('c2', ['20']))
    await Promise.resolve()
    await select(chat, 'c3', ['30'])
    stop()

    const next = chat.snapshots.length
    const restop = chat.connect('p')
    expect(chat.api.chat.history).toHaveBeenLastCalledWith('p', 'c3')
    chat.snapshots[next].resolve(history('c3', ['30']))
    await Promise.resolve()
    expect(chat.store.getState().projects.p.activeConversationId).toBe('c3')
    restop()
  })

  it('applies an openChat target that arrives while the first connect is still loading', async () => {
    const chat = setup()
    chat.bindOpenChat(() => {})
    const stop = chat.connect('p')
    chat.emitOpenChat({ projectId: 'p', conversationId: 'c2' })
    chat.snapshots[0].resolve(history('c1', ['1']))
    await Promise.resolve()
    expect(chat.api.chat.history).toHaveBeenLastCalledWith('p', 'c2')
    chat.snapshots.at(-1)!.resolve(history('c2', ['20']))
    await Promise.resolve()
    await Promise.resolve()
    expect(chat.store.getState().projects.p.activeConversationId).toBe('c2')
    expect(chat.store.getState().projects.p.messages.map((m) => m.id)).toEqual(['20'])
    stop()
  })

  it('keeps the user on the conversation they switched to while Run now was in flight', async () => {
    const chat = setup()
    const stop = await connected(chat)
    const running = chat.runScheduleNow('p', 's1')
    await select(chat, 'c2', ['20'])
    chat.scheduleRuns[0].resolve(
      snap([message('2', 'p', 0, 'running', { conversationId: 'c1' })], '2', {
        conversationId: 'c1', conversations: rows(), activeConversationId: 'c1'
      })
    )
    await running
    const state = chat.store.getState().projects.p
    expect(state.activeConversationId).toBe('c2')
    expect(state.messages.map((m) => m.id)).toEqual(['20'])
    expect(state.runningConversationId).toBe('c1')
    stop()
  })

  const running = (id: string, conversationId: string, revision = 0) =>
    message(id, 'p', revision, 'running', { conversationId })
  const done = (id: string, conversationId: string, revision = 1, status: ChatMessage['status'] = 'completed') =>
    message(id, 'p', revision, status, { conversationId })
  const ids = (chat: ReturnType<typeof setup>) => chat.store.getState().projects.p.conversations.map((c) => c.id)
  const tick = async () => { await Promise.resolve(); await Promise.resolve() }

  describe('connectTurnStatus stale running messages', () => {
    async function leftRunning(chat: ReturnType<typeof setup>) {
      const stop = await connected(chat)
      chat.event(running('2', 'c1'))
      stop()
      expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(true)
    }
    async function sync(chat: ReturnType<typeof setup>, snapshot: ChatSnapshot) {
      const next = chat.snapshots.length
      const stop = chat.connectTurnStatus('p')
      chat.snapshots[next].resolve(snapshot)
      await tick()
      return stop
    }

    it('rebuilds the snapshot conversation when it was cleared while unmounted', async () => {
      const chat = setup()
      await leftRunning(chat)
      const stop = await sync(chat, history('c1', []))
      const state = chat.store.getState().projects.p
      expect(state.messages).toEqual([])
      expect(state.messagesByConversation.c1).toEqual([])
      expect(isChatTurnBusy(state)).toBe(false)
      stop()
    })

    it.each([
      ['superseded as most recent', rows()],
      ['deleted', rows().filter((c) => c.id !== 'c1')]
    ])('drops a stale running cache when the active conversation was %s', async (_name, conversations) => {
      const chat = setup()
      await leftRunning(chat)
      const stop = await sync(chat, history('c2', ['20'], conversations))
      const state = chat.store.getState().projects.p
      expect(state.activeConversationId).toBe('c1')
      expect(state.messagesByConversation.c1).toBeUndefined()
      expect(state.loadedConversations.c1).toBeUndefined()
      expect(state.messages.some((m) => m.status === 'running')).toBe(false)
      expect(isChatTurnBusy(state)).toBe(false)
      stop()
    })

    it('keeps a turn that is still running', async () => {
      const chat = setup()
      await leftRunning(chat)
      const stop = await sync(chat, snap([running('2', 'c1')], '2', { conversationId: 'c1', conversations: rows(), activeConversationId: 'c1' }))
      expect(chat.store.getState().projects.p.messages.map((m) => m.id)).toEqual(['2'])
      expect(isChatTurnBusy(chat.store.getState().projects.p)).toBe(true)
      stop()
    })
  })

  it.each(['failed', 'completed'] as const)('does not stay busy when a Run now turn is already %s before invoke resolves', async (status) => {
    const chat = setup()
    const stop = await connected(chat)
    const run = chat.runScheduleNow('p', 's1')
    chat.event(running('2', 'c1'))
    chat.event(done('2', 'c1', 1, status))
    chat.scheduleRuns[0].resolve(snap([running('2', 'c1')], '2', { conversationId: 'c1', conversations: rows(), activeConversationId: 'c1' }))
    await run
    const state = chat.store.getState().projects.p
    expect(state).toMatchObject({ activeMessageId: null, runningConversationId: null })
    expect(isChatTurnBusy(state)).toBe(false)
    stop()
  })

  describe('stale snapshots after a conversation is removed', () => {
    it('does not resurrect it from selectConversation', async () => {
      const chat = setup()
      const stop = await connected(chat)
      const switching = chat.selectConversation('p', 'c2')
      chat.conversationRemoved('p', 'c3')
      chat.snapshots.at(-1)!.resolve(history('c2', ['20']))
      await switching
      expect(ids(chat)).toEqual(['c1', 'c2'])
      stop()
    })

    it.each(['send', 'runScheduleNow'] as const)('does not resurrect or reopen it from %s', async (action) => {
      const chat = setup()
      const stop = await connected(chat)
      chat.draft('p', 'hello')
      const pending = action === 'send' ? chat.send('p') : chat.runScheduleNow('p', 's1')
      // The turn finishes and its conversation is deleted before the invoke response lands.
      chat.conversationRemoved('p', 'c1')
      chat.snapshots.at(-1)!.resolve(history('c2', ['20']))
      await tick()
      const response = snap([running('2', 'c1')], '2', { conversationId: 'c1', conversations: rows(), activeConversationId: 'c1' })
      ;(action === 'send' ? chat.sent : chat.scheduleRuns[0]).resolve(response)
      await pending
      const state = chat.store.getState().projects.p
      expect(ids(chat)).toEqual(['c2', 'c3'])
      expect(state.activeConversationId).toBe('c2')
      expect(state.messagesByConversation.c1).toBeUndefined()
      expect(isChatTurnBusy(state)).toBe(false)
      stop()
    })

    it('does not resurrect it from clear', async () => {
      const chat = setup()
      const stop = await connected(chat)
      const clearing = chat.clear('p')
      chat.conversationRemoved('p', 'c1')
      chat.clears[0].resolve(history('c1', []))
      await clearing
      expect(ids(chat)).toEqual(['c2', 'c3'])
      expect(chat.store.getState().projects.p.messagesByConversation.c1).toBeUndefined()
      stop()
    })

    it('does not resurrect it from an earlier deleteConversation response', async () => {
      const chat = setup()
      const stop = await connected(chat)
      const first = chat.deleteConversation('p', 'c2')
      const second = chat.deleteConversation('p', 'c3')
      chat.deletedConversations[1].resolve(history('c1', ['1'], [rows()[0]]))
      await second
      // Computed before c3 was deleted.
      chat.deletedConversations[0].resolve(history('c1', ['1'], [rows()[0], rows()[2]]))
      await first
      expect(ids(chat)).toEqual(['c1'])
      stop()
    })

    it('does not resurrect it from connectTurnStatus', async () => {
      const chat = setup()
      const stop = await connected(chat)
      const next = chat.snapshots.length
      const stopStatus = chat.connectTurnStatus('p')
      chat.conversationRemoved('p', 'c3')
      chat.snapshots[next].resolve(history('c1', ['1']))
      await tick()
      expect(ids(chat)).toEqual(['c1', 'c2'])
      stopStatus()
      stop()
    })

    it('does not resurrect one removed while connect was loading', async () => {
      const chat = setup()
      const stop = chat.connect('p')
      chat.conversationRemoved('p', 'c3')
      chat.snapshots[0].resolve(history('c1', ['1']))
      await tick()
      const switching = chat.selectConversation('p', 'c2')
      chat.snapshots.at(-1)!.resolve(history('c2', ['20']))
      await switching
      expect(ids(chat)).toEqual(['c1', 'c2'])
      stop()
    })
  })

  describe('approvals orphaned without a revision bump', () => {
    const stale = () => [
      approval('a1', 'p', '10', 0, 'pending', { conversationId: 'c1' }),
      approval('a2', 'p', '20', 0, 'pending', { conversationId: 'c2' })
    ]
    const conversationOf = (chat: ReturnType<typeof setup>) =>
      Object.fromEntries(chat.store.getState().projects.p.approvals.map((a) => [a.id, a.conversationId]))
    const events = {
      cleared: (chat: ReturnType<typeof setup>) => chat.cleared('p', 'c2'),
      removed: (chat: ReturnType<typeof setup>) => chat.conversationRemoved('p', 'c2')
    }

    it.each([
      ['cleared', 'history first'], ['cleared', 'history last'],
      ['removed', 'history first'], ['removed', 'history last']
    ] as const)('orphans a stale approvals snapshot when %s arrives before it settles (%s)', async (kind, order) => {
      const chat = setup()
      const stop = chat.connect('p')
      chat.approvalChanged(stale()[1])
      events[kind](chat)
      if (order === 'history first') { chat.snapshots[0].resolve(history('c1', ['1'])); await tick() }
      chat.approvalSnapshots[0].resolve(stale())
      await tick()
      if (order === 'history last') { chat.snapshots[0].resolve(history('c1', ['1'])); await tick() }
      expect(conversationOf(chat)).toEqual({ a1: 'c1', a2: null })
      stop()
    })

    it('orphans everything when an all-clear arrives before approvals settle', async () => {
      const chat = setup()
      const stop = chat.connect('p')
      chat.cleared('p', null)
      chat.approvalSnapshots[0].resolve(stale())
      await tick()
      expect(conversationOf(chat)).toEqual({ a1: null, a2: null })
      stop()
    })

    it.each(['approvals first', 'history first'])('keeps an approval created after the clear attached (%s)', async (order) => {
      const chat = setup()
      const stop = chat.connect('p')
      chat.cleared('p', 'c2')
      const fresh = approval('a3', 'p', '30', 0, 'pending', { conversationId: 'c2' })
      chat.approvalChanged(fresh)
      if (order === 'history first') { chat.snapshots[0].resolve(history('c1', ['1'])); await tick() }
      chat.approvalSnapshots[0].resolve([...stale(), fresh])
      await tick()
      if (order === 'approvals first') { chat.snapshots[0].resolve(history('c1', ['1'])); await tick() }
      expect(conversationOf(chat)).toEqual({ a1: 'c1', a2: null, a3: 'c2' })
      stop()
    })

    it('accepts a same-revision orphaning on refresh but never re-attaches an orphan', async () => {
      const chat = setup()
      const stop = chat.connect('p')
      chat.snapshots[0].resolve(history('c1', ['1']))
      chat.approvalSnapshots[0].resolve(stale())
      await tick()
      const refresh = chat.refreshApprovals('p')
      chat.approvalSnapshots[1].resolve([stale()[0], { ...stale()[1], conversationId: null }])
      await refresh
      expect(conversationOf(chat)).toEqual({ a1: 'c1', a2: null })
      chat.approvalChanged(stale()[1])
      expect(conversationOf(chat).a2).toBeNull()
      stop()
    })
  })

  describe('first message under Electron event ordering', () => {
    async function firstSend(chat: ReturnType<typeof setup>) {
      const stop = chat.connect('p')
      chat.snapshots[0].resolve(snap([]))
      await tick()
      chat.draft('p', 'hello')
      return { stop, sending: chat.send('p') }
    }
    const response = () => snap([running('2', 'new')], '2', { conversationId: 'new', activeConversationId: 'new' })
    const expectDraft = (chat: ReturnType<typeof setup>, draft: string) => {
      const state = chat.store.getState().projects.p
      expect(state.draft).toBe(draft)
      expect(state.drafts.new).toBe(draft)
      expect(state.drafts.__new__).toBeUndefined()
    }

    it.each([
      ['nothing more is typed', null, null, ''],
      ['text is typed before chatChanged', 'next idea', null, 'next idea'],
      ['text is typed after chatChanged', null, 'follow up', 'follow up'],
      ['text is typed both times', 'next idea', 'follow up', 'follow up']
    ])('keeps the visible draft in sync when %s', async (_name, before, after, expected) => {
      const chat = setup()
      const { stop, sending } = await firstSend(chat)
      if (before) chat.draft('p', before)
      chat.event(running('2', 'new'))
      if (after) chat.draft('p', after)
      chat.sent.resolve(response())
      await sending
      expectDraft(chat, expected)
      stop()
    })
  })

  it('does not restore sent text when the first conversation is deleted before send resolves', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    chat.snapshots[0].resolve(snap([]))
    await tick()
    chat.draft('p', 'hello')
    const sending = chat.send('p')
    chat.event(running('2', 'new'))
    chat.event(done('2', 'new'))
    chat.conversationRemoved('p', 'new')
    chat.sent.resolve(snap([running('2', 'new')], '2', { conversationId: 'new', activeConversationId: 'new' }))
    await sending
    const state = chat.store.getState().projects.p
    expect(state).toMatchObject({ activeConversationId: null, draft: '', activeMessageId: null })
    expect(state.conversations).toEqual([])
    expect(isChatTurnBusy(state)).toBe(false)
    stop()
  })

  describe('pending openChat target versus a later manual choice', () => {
    async function loadingWithTarget(chat: ReturnType<typeof setup>) {
      chat.bindOpenChat(() => {})
      const stop = chat.connect('p')
      chat.emitOpenChat({ projectId: 'p', conversationId: 'c2' })
      return stop
    }

    it('is dropped by a manual switch', async () => {
      const chat = setup()
      const stop = await loadingWithTarget(chat)
      const switching = chat.selectConversation('p', 'c3')
      chat.snapshots[0].resolve(history('c1', ['1']))
      await tick()
      chat.snapshots[1].resolve(history('c3', ['30']))
      await switching
      expect(chat.store.getState().projects.p.activeConversationId).toBe('c3')
      expect(chat.api.chat.history).toHaveBeenCalledTimes(2)
      stop()
    })

    it.each(['before', 'after'])('is dropped by + New when connect settles %s creation', async (order) => {
      const chat = setup()
      const stop = await loadingWithTarget(chat)
      const creating = chat.createConversation('p')
      const created = conversation('c4', 'p', 0, { updatedAt: 40, messageCount: 0 })
      const settleConnect = async () => {
        chat.snapshots[0].resolve(history('c1', ['1'], order === 'after' ? [created, ...rows()] : rows()))
        await tick()
      }
      if (order === 'before') await settleConnect()
      chat.createdConversations[0].resolve(created)
      await creating
      if (order === 'after') await settleConnect()
      expect(chat.store.getState().projects.p.activeConversationId).toBe('c4')
      expect(chat.api.chat.history).toHaveBeenCalledTimes(1)
      stop()
    })
  })
})
