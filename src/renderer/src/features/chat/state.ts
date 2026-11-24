import { createStore } from 'zustand/vanilla'
import type { AideApi } from '@shared/api'
import type { PublicChatScheduleSpec } from '@shared/chatSchedule'
import type { AttachmentUpload, ChatApproval, ChatMessage, ChatMode, ChatSchedule } from '@shared/types'

export interface ApprovalActionState {
  kind: 'approve' | 'reject'
  submitting: boolean
  /** True after an IPC/network error: never allow a blind retry of a side effect until reloaded. */
  uncertain: boolean
  error: string | null
}

export interface ProjectChat {
  messages: ChatMessage[]
  activeMessageId: string | null
  schedules: ChatSchedule[]
  approvals: ChatApproval[]
  draft: string
  loading: boolean
  loaded: boolean
  connectEpoch: number
  historySyncedEpoch: number
  schedulesLoading: boolean
  schedulesLoaded: boolean
  schedulesError: string | null
  approvalsLoading: boolean
  approvalsLoaded: boolean
  approvalsSyncedEpoch: number
  approvalsError: string | null
  sending: boolean
  clearing: boolean
  stoppingMessageId: string | null
  undoingMessageId: string | null
  undoErrors: Record<string, string>
  approvalActions: Record<string, ApprovalActionState>
  reloadingApprovals: boolean
  pendingScheduleIds: Record<string, 'save' | 'toggle' | 'delete' | 'run'>
  creatingSchedule: boolean
  error: string | null
}

export const EMPTY_CHAT: ProjectChat = {
  messages: [],
  activeMessageId: null,
  schedules: [],
  approvals: [],
  draft: '',
  loading: true,
  loaded: false,
  connectEpoch: 0,
  historySyncedEpoch: 0,
  schedulesLoading: true,
  schedulesLoaded: false,
  schedulesError: null,
  approvalsLoading: true,
  approvalsLoaded: false,
  approvalsSyncedEpoch: 0,
  approvalsError: null,
  sending: false,
  clearing: false,
  stoppingMessageId: null,
  undoingMessageId: null,
  undoErrors: {},
  approvalActions: {},
  reloadingApprovals: false,
  pendingScheduleIds: {},
  creatingSchedule: false,
  error: null
}

export interface ChatStoreState {
  projects: Record<string, ProjectChat>
  focusApproval: { projectId: string; approvalId: string; nonce: number } | null
}

export type ChatStoreApi = Pick<AideApi, 'chat'> & {
  on: Pick<
    AideApi['on'],
    'chatChanged' | 'chatCleared' | 'chatScheduleChanged' | 'chatScheduleRemoved' | 'chatApprovalChanged' | 'openChat'
  >
}

export function formatChatError(error: unknown): string {
  return String(error).replace(/^(?:Error:\s*)?Error invoking remote method '[^']*':\s*/, '')
}

export function mergeChatMessages(current: ChatMessage[], incoming: ChatMessage[], projectId: string): ChatMessage[] {
  const byId = new Map(current.filter((m) => m.projectId === projectId).map((m) => [m.id, m]))
  for (const message of incoming) {
    if (message.projectId !== projectId) continue
    const previous = byId.get(message.id)
    if (!previous || previous.revision < message.revision) byId.set(message.id, message)
  }
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence)
}

export function mergeChatSchedules(current: ChatSchedule[], incoming: ChatSchedule[], projectId: string): ChatSchedule[] {
  const byId = new Map(current.filter((s) => s.projectId === projectId).map((s) => [s.id, s]))
  for (const schedule of incoming) {
    if (schedule.projectId !== projectId) continue
    const previous = byId.get(schedule.id)
    if (!previous || previous.revision < schedule.revision) byId.set(schedule.id, schedule)
  }
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

export function mergeChatApprovals(current: ChatApproval[], incoming: ChatApproval[], projectId: string): ChatApproval[] {
  const byId = new Map(current.filter((a) => a.projectId === projectId).map((a) => [a.id, a]))
  for (const approval of incoming) {
    if (approval.projectId !== projectId) continue
    const previous = byId.get(approval.id)
    if (!previous || previous.revision < approval.revision) byId.set(approval.id, approval)
  }
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

export function isChatTurnBusy(state: ProjectChat): boolean {
  return (
    state.sending ||
    state.clearing ||
    state.stoppingMessageId !== null ||
    state.undoingMessageId !== null ||
    state.activeMessageId !== null ||
    state.messages.some((m) => m.status === 'running')
  )
}

export function partitionApprovals(messages: ChatMessage[], approvals: ChatApproval[]) {
  const messageIds = new Set(messages.map((m) => m.id))
  const byMessageId = new Map<string, ChatApproval[]>()
  const orphans: ChatApproval[] = []
  const pending: ChatApproval[] = []
  const active: ChatApproval[] = []
  for (const approval of approvals) {
    if (approval.status === 'pending') pending.push(approval)
    if (approval.status === 'pending' || approval.status === 'approved' || approval.status === 'running') active.push(approval)
    if (messageIds.has(approval.messageId)) {
      const list = byMessageId.get(approval.messageId)
      if (list) list.push(approval)
      else byMessageId.set(approval.messageId, [approval])
    } else {
      orphans.push(approval)
    }
  }
  const activeStatuses = new Set(['pending', 'approved', 'running'])
  const sortedOrphans = [...orphans].sort((a, b) => {
    const aActive = activeStatuses.has(a.status) ? 0 : 1
    const bActive = activeStatuses.has(b.status) ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    return b.createdAt - a.createdAt || a.id.localeCompare(b.id)
  })
  return { byMessageId, orphans: sortedOrphans, pending, active }
}

function runningMessageId(messages: ChatMessage[]): string | null {
  return messages.find((m) => m.status === 'running')?.id ?? null
}

function reconcileApprovalActions(
  current: Record<string, ApprovalActionState>,
  approvals: ChatApproval[]
): Record<string, ApprovalActionState> {
  if (!Object.keys(current).length) return current
  const byId = new Map(approvals.map((a) => [a.id, a]))
  let changed = false
  const next: Record<string, ApprovalActionState> = {}
  for (const [id, action] of Object.entries(current)) {
    const approval = byId.get(id)
    if (!action.submitting && approval && approval.status !== 'pending') {
      changed = true
      continue
    }
    next[id] = action
  }
  return changed ? next : current
}

/** Kept outside the view so drafts and pending actions survive tab/project switches. */
export function createChatStore(api: ChatStoreApi) {
  const store = createStore<ChatStoreState>(() => ({ projects: {}, focusApproval: null }))
  let focusNonce = 0
  const removedSchedules = new Map<string, Set<string>>()
  const get = (id: string) => store.getState().projects[id] ?? EMPTY_CHAT
  const update = (id: string, patch: Partial<ProjectChat>) =>
    store.setState((s) => ({ projects: { ...s.projects, [id]: { ...get(id), ...patch } } }))

  const applyMessages = (id: string, messages: ChatMessage[], explicitActiveId?: string | null) => {
    const state = get(id)
    const active = runningMessageId(messages) ?? (explicitActiveId && messages.some((m) => m.id === explicitActiveId && m.status === 'running') ? explicitActiveId : null)
    const stopping = state.stoppingMessageId && messages.some((m) => m.id === state.stoppingMessageId && m.status === 'running')
      ? state.stoppingMessageId
      : null
    update(id, { messages, activeMessageId: active, stoppingMessageId: stopping })
  }

  const mergeMessages = (id: string, incoming: ChatMessage[], explicitActiveId?: string | null) => {
    applyMessages(id, mergeChatMessages(get(id).messages, incoming, id), explicitActiveId)
  }

  const mergeSchedules = (id: string, incoming: ChatSchedule[]) => {
    const removed = removedSchedules.get(id)
    const filtered = removed ? incoming.filter((s) => !removed.has(s.id)) : incoming
    update(id, { schedules: mergeChatSchedules(get(id).schedules, filtered, id) })
  }

  const removeScheduleLocal = (id: string, scheduleId: string) => {
    let removed = removedSchedules.get(id)
    if (!removed) {
      removed = new Set()
      removedSchedules.set(id, removed)
    }
    removed.add(scheduleId)
    const state = get(id)
    update(id, { schedules: state.schedules.filter((s) => s.id !== scheduleId) })
  }

  const mergeApprovals = (id: string, incoming: ChatApproval[]) => {
    const state = get(id)
    const approvals = mergeChatApprovals(state.approvals, incoming, id)
    update(id, { approvals, approvalActions: reconcileApprovalActions(state.approvalActions, approvals) })
  }

  const setSchedulePending = (id: string, scheduleId: string, kind?: 'save' | 'toggle' | 'delete' | 'run') => {
    const next = { ...get(id).pendingScheduleIds }
    if (kind) next[scheduleId] = kind
    else delete next[scheduleId]
    update(id, { pendingScheduleIds: next })
  }

  return {
    store,
    draft(id: string, draft: string) { update(id, { draft }) },
    focusApproval(projectId: string, approvalId: string) {
      store.setState({ focusApproval: { projectId, approvalId, nonce: ++focusNonce } })
    },
    clearFocusApproval(nonce?: number) {
      store.setState((s) => {
        if (!s.focusApproval) return s
        if (nonce !== undefined && s.focusApproval.nonce !== nonce) return s
        return { focusApproval: null }
      })
    },
    bindOpenChat(navigate: (projectId: string) => void) {
      return api.on.openChat(({ projectId, approvalId }) => {
        navigate(projectId)
        if (approvalId) {
          store.setState({ focusApproval: { projectId, approvalId, nonce: ++focusNonce } })
        }
      })
    },
    setViewState(projectId: string | null) {
      return Promise.resolve(api.chat.setViewState(projectId)).catch(() => {})
    },
    connect(id: string) {
      let alive = true
      let messagesSettled = false
      let schedulesSettled = false
      let approvalsSettled = false
      const epoch = get(id).connectEpoch + 1
      const pendingMessages: Array<{ type: 'changed'; message: ChatMessage } | { type: 'cleared' }> = []
      const pendingSchedules: Array<{ type: 'changed'; schedule: ChatSchedule } | { type: 'removed'; id: string }> = []
      const pendingApprovals: ChatApproval[] = []
      removedSchedules.delete(id)

      update(id, {
        connectEpoch: epoch,
        loading: true,
        error: null,
        schedulesLoading: true,
        schedulesError: null,
        approvalsLoading: true,
        approvalsLoaded: false,
        approvalsError: null
      })

      // Subscribe first and buffer per stream until initial snapshots resolve so updates/deletes replay in order.
      const unsubChanged = api.on.chatChanged((message) => {
        if (!alive || message.projectId !== id) return
        if (!messagesSettled) pendingMessages.push({ type: 'changed', message })
        else mergeMessages(id, [message])
      })
      const unsubCleared = api.on.chatCleared((payload) => {
        if (!alive || payload.projectId !== id) return
        if (!messagesSettled) pendingMessages.push({ type: 'cleared' })
        else update(id, { messages: [], activeMessageId: null, stoppingMessageId: null })
      })
      const unsubScheduleChanged = api.on.chatScheduleChanged((schedule) => {
        if (!alive || schedule.projectId !== id) return
        removedSchedules.get(id)?.delete(schedule.id)
        if (!schedulesSettled) pendingSchedules.push({ type: 'changed', schedule })
        else mergeSchedules(id, [schedule])
      })
      const unsubScheduleRemoved = api.on.chatScheduleRemoved((payload) => {
        if (!alive || payload.projectId !== id) return
        if (!schedulesSettled) pendingSchedules.push({ type: 'removed', id: payload.id })
        else removeScheduleLocal(id, payload.id)
      })
      const unsubApprovalChanged = api.on.chatApprovalChanged((approval) => {
        if (!alive || approval.projectId !== id) return
        if (!approvalsSettled) pendingApprovals.push(approval)
        else mergeApprovals(id, [approval])
      })

      void api.chat.history(id).then((snapshot) => {
        if (!alive) return
        messagesSettled = true
        let messages = mergeChatMessages([], snapshot.messages, id)
        let sawClear = false
        for (const ev of pendingMessages) {
          if (ev.type === 'cleared') {
            messages = []
            sawClear = true
          } else {
            messages = mergeChatMessages(messages, [ev.message], id)
          }
        }
        const active = runningMessageId(messages) ?? (!sawClear && snapshot.activeMessageId && messages.some((m) => m.id === snapshot.activeMessageId && m.status === 'running') ? snapshot.activeMessageId : null)
        const state = get(id)
        const stopping = state.stoppingMessageId && messages.some((m) => m.id === state.stoppingMessageId && m.status === 'running')
          ? state.stoppingMessageId
          : null
        update(id, {
          messages,
          activeMessageId: active,
          stoppingMessageId: stopping,
          loading: false,
          loaded: true,
          historySyncedEpoch: epoch
        })
      }, (error) => {
        if (alive) update(id, { loading: false, loaded: false, error: formatChatError(error) })
      })

      void api.chat.schedules(id).then((snapshot) => {
        if (!alive) return
        schedulesSettled = true
        let schedules = mergeChatSchedules([], snapshot, id)
        for (const ev of pendingSchedules) {
          if (ev.type === 'removed') {
            schedules = schedules.filter((s) => s.id !== ev.id)
          } else {
            schedules = mergeChatSchedules(schedules, [ev.schedule], id)
          }
        }
        update(id, { schedules, schedulesLoading: false, schedulesLoaded: true, schedulesError: null })
      }, (error) => {
        if (alive) update(id, { schedulesLoading: false, schedulesLoaded: false, schedulesError: formatChatError(error) })
      })

      void api.chat.approvals(id).then((snapshot) => {
        if (!alive) return
        approvalsSettled = true
        let approvals = mergeChatApprovals([], snapshot, id)
        for (const approval of pendingApprovals) {
          approvals = mergeChatApprovals(approvals, [approval], id)
        }
        const state = get(id)
        update(id, {
          approvals,
          approvalActions: reconcileApprovalActions(state.approvalActions, approvals),
          approvalsLoading: false,
          approvalsLoaded: true,
          approvalsSyncedEpoch: epoch,
          approvalsError: null
        })
      }, (error) => {
        if (alive) update(id, { approvalsLoading: false, approvalsLoaded: false, approvalsError: formatChatError(error) })
      })

      return () => {
        alive = false
        unsubChanged()
        unsubCleared()
        unsubScheduleChanged()
        unsubScheduleRemoved()
        unsubApprovalChanged()
      }
    },
    /** Lightweight active-turn sync for views outside ChatView without altering ChatView loading/connect epochs. */
    connectTurnStatus(id: string, onSettled?: () => void) {
      let alive = true
      let settled = false
      const pending: Array<{ type: 'changed'; message: ChatMessage } | { type: 'cleared' }> = []
      const unsubChanged = api.on.chatChanged((message) => {
        if (!alive || message.projectId !== id) return
        if (!settled) pending.push({ type: 'changed', message })
        else mergeMessages(id, [message])
      })
      const unsubCleared = api.on.chatCleared((payload) => {
        if (!alive || payload.projectId !== id) return
        if (!settled) pending.push({ type: 'cleared' })
        else update(id, { messages: [], activeMessageId: null, stoppingMessageId: null })
      })
      void api.chat.history(id).then((snapshot) => {
        if (!alive) return
        settled = true
        let messages = mergeChatMessages([], snapshot.messages, id)
        let sawClear = false
        for (const ev of pending) {
          if (ev.type === 'cleared') {
            messages = []
            sawClear = true
          } else {
            messages = mergeChatMessages(messages, [ev.message], id)
          }
        }
        const active = runningMessageId(messages) ?? (!sawClear && snapshot.activeMessageId && messages.some((m) => m.id === snapshot.activeMessageId && m.status === 'running') ? snapshot.activeMessageId : null)
        const state = get(id)
        const stopping = state.stoppingMessageId && messages.some((m) => m.id === state.stoppingMessageId && m.status === 'running')
          ? state.stoppingMessageId
          : null
        update(id, { messages, activeMessageId: active, stoppingMessageId: stopping })
        onSettled?.()
      }, () => {
        if (alive) onSettled?.()
      })
      return () => {
        alive = false
        unsubChanged()
        unsubCleared()
      }
    },
    /** Resolves true when the message was accepted; the caller then clears its pending files. */
    async send(id: string, uploads: AttachmentUpload[] = []): Promise<boolean> {
      const before = get(id)
      if (!before.loaded || before.loading || isChatTurnBusy(before) || (!before.draft.trim() && !uploads.length)) return false
      const content = before.draft
      update(id, { sending: true, error: null })
      try {
        const snapshot = await (uploads.length ? api.chat.send(id, content, uploads) : api.chat.send(id, content))
        mergeMessages(id, snapshot.messages, snapshot.activeMessageId)
        update(id, { draft: get(id).draft === content ? '' : get(id).draft })
        return true
      } catch (error) {
        update(id, { error: formatChatError(error) })
        return false
      } finally {
        update(id, { sending: false })
      }
    },
    async clear(id: string) {
      const before = get(id)
      if (!before.loaded || before.loading || isChatTurnBusy(before) || before.messages.length === 0) return
      const beforeIds = new Set(before.messages.map((m) => m.id))
      update(id, { clearing: true, error: null })
      try {
        await api.chat.clear(id)
        // Preserve schedules, approvals, drafts and pending approval actions across clear.
        const remaining = get(id).messages.filter((m) => !beforeIds.has(m.id))
        applyMessages(id, remaining)
      } catch (error) {
        update(id, { error: formatChatError(error) })
      } finally {
        update(id, { clearing: false })
      }
    },
    async stop(id: string, messageId: string) {
      const before = get(id)
      if (before.stoppingMessageId === messageId) return
      if (!before.messages.some((m) => m.id === messageId && m.status === 'running')) return
      update(id, { stoppingMessageId: messageId, error: null })
      try {
        await api.chat.cancel(id, messageId)
        const after = get(id)
        if (after.stoppingMessageId === messageId && !after.messages.some((m) => m.id === messageId && m.status === 'running')) {
          update(id, { stoppingMessageId: null })
        }
      } catch (error) {
        const after = get(id)
        update(id, {
          ...(after.stoppingMessageId === messageId ? { stoppingMessageId: null } : {}),
          error: formatChatError(error)
        })
      }
    },
    async approve(id: string, approvalId: string) {
      const before = get(id)
      const current = before.approvals.find((a) => a.id === approvalId)
      const pendingAction = before.approvalActions[approvalId]
      // Guard synchronously against double-click and against blind retry after uncertain errors.
      if (pendingAction?.submitting || pendingAction?.uncertain) return
      if (current && current.status !== 'pending') return
      update(id, {
        approvalActions: {
          ...before.approvalActions,
          [approvalId]: { kind: 'approve', submitting: true, uncertain: false, error: null }
        }
      })
      try {
        const updated = await api.chat.approve(approvalId)
        const latest = get(id)
        const nextActions = { ...latest.approvalActions }
        delete nextActions[approvalId]
        const approvals = mergeChatApprovals(latest.approvals, [updated], id)
        update(id, { approvals, approvalActions: reconcileApprovalActions(nextActions, approvals) })
      } catch (error) {
        const latest = get(id)
        update(id, {
          approvalActions: {
            ...latest.approvalActions,
            [approvalId]: { kind: 'approve', submitting: false, uncertain: true, error: formatChatError(error) }
          }
        })
      }
    },
    async reject(id: string, approvalId: string, note?: string) {
      const before = get(id)
      const current = before.approvals.find((a) => a.id === approvalId)
      const pendingAction = before.approvalActions[approvalId]
      if (pendingAction?.submitting || pendingAction?.uncertain) return
      if (current && current.status !== 'pending') return
      update(id, {
        approvalActions: {
          ...before.approvalActions,
          [approvalId]: { kind: 'reject', submitting: true, uncertain: false, error: null }
        }
      })
      try {
        const updated = await api.chat.reject(approvalId, note)
        const latest = get(id)
        const nextActions = { ...latest.approvalActions }
        delete nextActions[approvalId]
        const approvals = mergeChatApprovals(latest.approvals, [updated], id)
        update(id, { approvals, approvalActions: reconcileApprovalActions(nextActions, approvals) })
      } catch (error) {
        const latest = get(id)
        update(id, {
          approvalActions: {
            ...latest.approvalActions,
            [approvalId]: { kind: 'reject', submitting: false, uncertain: true, error: formatChatError(error) }
          }
        })
      }
    },
    async refreshApprovals(id: string, clearApprovalId?: string) {
      if (get(id).reloadingApprovals) return
      update(id, { reloadingApprovals: true, approvalsError: null })
      try {
        const fresh = await api.chat.approvals(id)
        const latest = get(id)
        const approvals = mergeChatApprovals(latest.approvals, fresh, id)
        const nextActions = { ...latest.approvalActions }
        if (clearApprovalId && !nextActions[clearApprovalId]?.submitting) delete nextActions[clearApprovalId]
        update(id, {
          approvals,
          approvalActions: reconcileApprovalActions(nextActions, approvals),
          approvalsLoaded: true,
          approvalsLoading: false
        })
      } catch (error) {
        update(id, { approvalsError: formatChatError(error) })
      } finally {
        update(id, { reloadingApprovals: false })
      }
    },
    async undoTurn(id: string, messageId: string): Promise<boolean> {
      const before = get(id)
      const target = before.messages.find((m) => m.id === messageId)
      if (!target || !target.undoable || target.undoneAt !== null) return false
      if (isChatTurnBusy(before) || before.approvals.some((a) => a.status === 'running')) return false
      const clearedErrors = { ...before.undoErrors }
      delete clearedErrors[messageId]
      update(id, { undoingMessageId: messageId, undoErrors: clearedErrors })
      try {
        const updated = await api.chat.undoTurn(messageId)
        mergeMessages(id, [updated])
        return true
      } catch (error) {
        const latest = get(id)
        update(id, { undoErrors: { ...latest.undoErrors, [messageId]: formatChatError(error) } })
        return false
      } finally {
        const latest = get(id)
        if (latest.undoingMessageId === messageId) update(id, { undoingMessageId: null })
      }
    },
    async createSchedule(input: { projectId: string; title: string; prompt: string; spec: PublicChatScheduleSpec; mode: ChatMode }): Promise<ChatSchedule> {
      const id = input.projectId
      if (get(id).creatingSchedule) throw new Error('A schedule is already being created.')
      update(id, { creatingSchedule: true, schedulesError: null })
      try {
        const created = await api.chat.createSchedule(input)
        removedSchedules.get(id)?.delete(created.id)
        mergeSchedules(id, [created])
        return created
      } finally {
        update(id, { creatingSchedule: false })
      }
    },
    async updateSchedule(
      projectId: string,
      scheduleId: string,
      patch: { title?: string; prompt?: string; spec?: PublicChatScheduleSpec; mode?: ChatMode; status?: 'active' | 'paused' }
    ): Promise<ChatSchedule> {
      if (get(projectId).pendingScheduleIds[scheduleId]) throw new Error('Schedule update is already in progress.')
      setSchedulePending(projectId, scheduleId, patch.status !== undefined && Object.keys(patch).length === 1 ? 'toggle' : 'save')
      try {
        const updated = await api.chat.updateSchedule(scheduleId, patch)
        mergeSchedules(projectId, [updated])
        return updated
      } finally {
        setSchedulePending(projectId, scheduleId)
      }
    },
    async removeSchedule(projectId: string, scheduleId: string): Promise<void> {
      if (get(projectId).pendingScheduleIds[scheduleId]) return
      setSchedulePending(projectId, scheduleId, 'delete')
      try {
        await api.chat.removeSchedule(scheduleId)
        removeScheduleLocal(projectId, scheduleId)
      } finally {
        setSchedulePending(projectId, scheduleId)
      }
    },
    async runScheduleNow(projectId: string, scheduleId: string): Promise<void> {
      const before = get(projectId)
      if (isChatTurnBusy(before) || before.pendingScheduleIds[scheduleId]) return
      setSchedulePending(projectId, scheduleId, 'run')
      update(projectId, { error: null })
      try {
        // Manual run starts a user turn without altering the schedule's saved cadence or nextRunAt.
        const snapshot = await api.chat.runScheduleNow(scheduleId)
        mergeMessages(projectId, snapshot.messages, snapshot.activeMessageId)
      } catch (error) {
        update(projectId, { error: formatChatError(error) })
        throw error
      } finally {
        setSchedulePending(projectId, scheduleId)
      }
    }
  }
}

export type ChatStore = ReturnType<typeof createChatStore>

export interface ViewStateEnvironment {
  hasFocus(): boolean
  isVisible(): boolean
  onFocus(cb: () => void): () => void
  onBlur(cb: () => void): () => void
  onVisibilityChange(cb: () => void): () => void
}

/** Reports the actually visible, focused chat project to main so desktop notifications suppress accurately. */
export function bindChatViewState(
  setViewState: (projectId: string | null) => unknown,
  getVisibleProjectId: () => string | null,
  env: ViewStateEnvironment
) {
  const report = () => {
    const shown = env.isVisible() && env.hasFocus() ? getVisibleProjectId() : null
    void setViewState(shown)
  }
  report()
  const offFocus = env.onFocus(report)
  const offBlur = env.onBlur(report)
  const offVis = env.onVisibilityChange(report)
  return {
    report,
    dispose() {
      offFocus()
      offBlur()
      offVis()
    }
  }
}

let sharedChatStore: ChatStore | null = null

/** Single shared chat store for the desktop renderer (never instantiates a second competing store). */
export function getChatStore(): ChatStore {
  if (!sharedChatStore) sharedChatStore = createChatStore(window.aide)
  return sharedChatStore
}
