import { createStore } from 'zustand/vanilla'
import type { AideApi } from '@shared/api'
import type { PublicChatScheduleSpec } from '@shared/chatSchedule'
import type { AttachmentUpload, ChatApproval, ChatConversation, ChatMessage, ChatMode, ChatSchedule, ChatSnapshot } from '@shared/types'

export interface ApprovalActionState {
  kind: 'approve' | 'reject'
  submitting: boolean
  /** True after an IPC/network error: never allow a blind retry of a side effect until reloaded. */
  uncertain: boolean
  error: string | null
}

const NEW_CONVERSATION_DRAFT_KEY = '__new__'

function draftKey(conversationId: string | null): string {
  return conversationId ?? NEW_CONVERSATION_DRAFT_KEY
}

export interface ProjectChat {
  conversations: ChatConversation[]
  activeConversationId: string | null
  runningConversationId: string | null
  messagesByConversation: Record<string, ChatMessage[]>
  loadedConversations: Record<string, boolean>
  drafts: Record<string, string>
  creatingConversation: boolean
  deletingConversationId: string | null
  switchingConversation: boolean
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
  conversations: [],
  activeConversationId: null,
  runningConversationId: null,
  messagesByConversation: {},
  loadedConversations: {},
  drafts: {},
  creatingConversation: false,
  deletingConversationId: null,
  switchingConversation: false,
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
  focusApproval: { projectId: string; approvalId: string; conversationId?: string; nonce: number } | null
}

export type ChatStoreApi = Pick<AideApi, 'chat'> & {
  on: Pick<
    AideApi['on'],
    | 'chatChanged'
    | 'chatCleared'
    | 'chatConversationChanged'
    | 'chatConversationRemoved'
    | 'chatScheduleChanged'
    | 'chatScheduleRemoved'
    | 'chatApprovalChanged'
    | 'openChat'
  >
}

export function formatChatError(error: unknown): string {
  return String(error).replace(/^(?:Error:\s*)?Error invoking remote method '[^']*':\s*/, '')
}

export function mergeChatConversations(
  current: ChatConversation[],
  incoming: ChatConversation[],
  projectId: string
): ChatConversation[] {
  const byId = new Map(current.filter((c) => c.projectId === projectId).map((c) => [c.id, c]))
  for (const conv of incoming) {
    if (conv.projectId !== projectId) continue
    const previous = byId.get(conv.id)
    if (!previous || previous.revision < conv.revision) byId.set(conv.id, conv)
  }
  return [...byId.values()].sort(
    (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id)
  )
}

export function mergeChatMessages(
  current: ChatMessage[],
  incoming: ChatMessage[],
  projectId: string,
  conversationId?: string
): ChatMessage[] {
  const matches = (m: ChatMessage) =>
    m.projectId === projectId && (conversationId === undefined || m.conversationId === conversationId)
  const byId = new Map(current.filter(matches).map((m) => [m.id, m]))
  for (const message of incoming) {
    if (!matches(message)) continue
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
    // conversationId is resolved from the originating message, so orphaning does not bump the revision.
    const orphaned = previous?.revision === approval.revision && previous.conversationId !== null && approval.conversationId === null
    if (!previous || previous.revision < approval.revision || orphaned) byId.set(approval.id, approval)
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
    state.runningConversationId !== null ||
    state.messages.some((m) => m.status === 'running')
  )
}

export function isConversationBusy(state: ProjectChat, conversationId: string | null): boolean {
  if (!conversationId) {
    return (
      state.clearing ||
      state.undoingMessageId !== null ||
      state.sending ||
      state.activeMessageId !== null ||
      state.runningConversationId !== null ||
      state.messages.some((m) => m.status === 'running')
    )
  }
  return (
    state.runningConversationId === conversationId ||
    state.undoingMessageId !== null ||
    state.clearing ||
    state.deletingConversationId === conversationId ||
    (state.activeConversationId === conversationId &&
      (state.sending || state.stoppingMessageId !== null || state.messages.some((m) => m.status === 'running'))) ||
    (state.messagesByConversation[conversationId] ?? []).some((m) => m.status === 'running')
  )
}

export function partitionApprovals(
  messages: ChatMessage[],
  approvals: ChatApproval[],
  _activeConversationId?: string | null
) {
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
    } else if (approval.conversationId === null) {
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

function runningMessage(messages: ChatMessage[]): ChatMessage | undefined {
  return messages.find((m) => m.status === 'running')
}

function findRunningInCache(
  messagesByConversation: Record<string, ChatMessage[]>,
  preferredConvId?: string | null
): ChatMessage | undefined {
  if (preferredConvId) {
    const hit = runningMessage(messagesByConversation[preferredConvId] ?? [])
    if (hit) return hit
  }
  for (const list of Object.values(messagesByConversation)) {
    const hit = runningMessage(list)
    if (hit) return hit
  }
  return undefined
}

/** An invoke response can be older than events already received, so cached message status wins. */
function reconcileRunning(
  messagesByConversation: Record<string, ChatMessage[]>,
  activeMessageId: string | null,
  runningConversationId: string | null,
  preferredConvId: string | null
): Pick<ProjectChat, 'activeMessageId' | 'runningConversationId'> {
  if (activeMessageId && runningConversationId) {
    const known = (messagesByConversation[runningConversationId] ?? []).find((m) => m.id === activeMessageId)
    if (known && known.status !== 'running') {
      activeMessageId = null
      runningConversationId = null
    }
  }
  if (!activeMessageId) {
    const cached = findRunningInCache(messagesByConversation, preferredConvId)
    if (cached) return { activeMessageId: cached.id, runningConversationId: cached.conversationId }
  }
  return { activeMessageId, runningConversationId }
}

function orphanApprovalsFor(
  approvals: ChatApproval[],
  predicate: (approval: ChatApproval) => boolean
): ChatApproval[] {
  let changed = false
  const next = approvals.map((approval) => {
    if (approval.conversationId !== null && predicate(approval)) {
      changed = true
      return { ...approval, conversationId: null }
    }
    return approval
  })
  return changed ? next : approvals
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

type BufferedChatEvent =
  | { type: 'changed'; message: ChatMessage }
  | { type: 'cleared'; conversationId?: string | null }
  | { type: 'conversationChanged'; conversation: ChatConversation }
  | { type: 'conversationRemoved'; conversationId: string }

/** Kept outside the view so drafts and pending actions survive tab/project switches. */
export function createChatStore(api: ChatStoreApi) {
  const store = createStore<ChatStoreState>(() => ({ projects: {}, focusApproval: null }))
  let focusNonce = 0
  const removedSchedules = new Map<string, Set<string>>()
  const switchSeq = new Map<string, number>()
  const clearSeq = new Map<string, number>()
  const pendingOpenConversation = new Map<string, string>()
  const removedConversations = new Map<string, Set<string>>()

  const get = (id: string) => store.getState().projects[id] ?? EMPTY_CHAT
  const update = (id: string, patch: Partial<ProjectChat>) =>
    store.setState((s) => ({ projects: { ...s.projects, [id]: { ...get(id), ...patch } } }))

  const isRemoved = (id: string, conversationId: string | null | undefined): boolean =>
    !!conversationId && !!removedConversations.get(id)?.has(conversationId)

  const markRemoved = (id: string, conversationId: string) => {
    const removed = removedConversations.get(id)
    if (removed) removed.add(conversationId)
    else removedConversations.set(id, new Set([conversationId]))
  }

  /** Snapshots computed before a removal must not bring the conversation back. */
  const withoutRemoved = (id: string, conversations: ChatConversation[]): ChatConversation[] =>
    conversations.filter((c) => !isRemoved(id, c.id))

  const nextSwitchSeq = (id: string): number => {
    const next = (switchSeq.get(id) ?? 0) + 1
    switchSeq.set(id, next)
    return next
  }

  const bumpClearSeq = (id: string, conversationId?: string | null) => {
    const key = `${id}:${conversationId ?? '*'}`
    clearSeq.set(key, (clearSeq.get(key) ?? 0) + 1)
    if (conversationId) {
      const allKey = `${id}:*`
      clearSeq.set(allKey, (clearSeq.get(allKey) ?? 0))
    }
  }

  const getClearStamp = (id: string, conversationId: string): string =>
    `${clearSeq.get(`${id}:${conversationId}`) ?? 0}:${clearSeq.get(`${id}:*`) ?? 0}`

  const mergeConversation = (id: string, incoming: ChatConversation[]) => {
    const state = get(id)
    update(id, { conversations: mergeChatConversations(state.conversations, incoming, id) })
  }

  const mergeIncomingMessages = (
    id: string,
    incoming: ChatMessage[],
    explicit?: { activeMessageId?: string | null; activeConversationId?: string | null; adoptIfEmpty?: boolean }
  ) => {
    const state = get(id)
    const nextByConv = { ...state.messagesByConversation }
    const touched = new Set<string>()
    for (const msg of incoming) {
      if (msg.projectId !== id) continue
      const cid = msg.conversationId
      nextByConv[cid] = mergeChatMessages(nextByConv[cid] ?? [], [msg], id, cid)
      touched.add(cid)
    }

    let activeConversationId = state.activeConversationId
    if (activeConversationId === null && explicit?.adoptIfEmpty !== false && touched.size > 0) {
      activeConversationId = [...touched][0]
    }
    const messages =
      activeConversationId !== null
        ? (nextByConv[activeConversationId] ?? (state.activeConversationId === activeConversationId ? state.messages : []))
        : state.messages

    let activeMessageId = state.activeMessageId
    let runningConversationId = state.runningConversationId

    const liveRunning = incoming.find((m) => m.projectId === id && m.status === 'running')
    if (liveRunning) {
      activeMessageId = liveRunning.id
      runningConversationId = liveRunning.conversationId
    } else {
      if (activeMessageId) {
        const finished = incoming.find((m) => m.projectId === id && m.id === activeMessageId && m.status !== 'running')
        if (finished) {
          activeMessageId = null
          runningConversationId = null
        }
      }
      if (!activeMessageId && explicit?.activeMessageId) {
        const targetConv = explicit.activeConversationId ?? activeConversationId
        const existing = targetConv ? (nextByConv[targetConv] ?? []).find((m) => m.id === explicit.activeMessageId) : undefined
        if (!existing || existing.status === 'running') {
          activeMessageId = explicit.activeMessageId
          runningConversationId = explicit.activeConversationId ?? targetConv ?? null
        }
      }
      if (!activeMessageId) {
        const cachedRunning = findRunningInCache(nextByConv, activeConversationId)
        if (cachedRunning) {
          activeMessageId = cachedRunning.id
          runningConversationId = cachedRunning.conversationId
        }
      }
    }

    const stopping =
      state.stoppingMessageId &&
      activeMessageId === state.stoppingMessageId
        ? state.stoppingMessageId
        : null

    const nextDraft =
      activeConversationId !== state.activeConversationId
        ? state.drafts[draftKey(activeConversationId)] ?? ''
        : state.draft

    update(id, {
      activeConversationId,
      messagesByConversation: nextByConv,
      messages,
      draft: nextDraft,
      activeMessageId,
      runningConversationId,
      stoppingMessageId: stopping
    })
  }

  const applyClearLocal = (id: string, conversationId?: string | null) => {
    bumpClearSeq(id, conversationId)
    const state = get(id)
    if (conversationId) {
      const prevMsgs = state.messagesByConversation[conversationId] ?? (state.activeConversationId === conversationId ? state.messages : [])
      const prevIds = new Set(prevMsgs.map((m) => m.id))
      const nextByConv = { ...state.messagesByConversation, [conversationId]: [] }
      const nextApprovals = orphanApprovalsFor(
        state.approvals,
        (a) => a.conversationId === conversationId || prevIds.has(a.messageId)
      )
      const clearedRunning = state.runningConversationId === conversationId
      update(id, {
        messagesByConversation: nextByConv,
        ...(state.activeConversationId === conversationId ? { messages: [] } : {}),
        ...(clearedRunning ? { activeMessageId: null, runningConversationId: null, stoppingMessageId: null } : {}),
        approvals: nextApprovals
      })
      return
    }
    const nextApprovals = orphanApprovalsFor(state.approvals, () => true)
    update(id, {
      messagesByConversation: {},
      messages: [],
      activeMessageId: null,
      runningConversationId: null,
      stoppingMessageId: null,
      approvals: nextApprovals
    })
  }

  const removeConversationLocal = (
    id: string,
    conversationId: string,
    snapshot?: ChatSnapshot,
    autoLoadNext = true
  ) => {
    markRemoved(id, conversationId)
    const state = get(id)
    const kept = state.conversations.filter((c) => c.id !== conversationId)
    const remainingConvs = snapshot
      ? mergeChatConversations(kept, withoutRemoved(id, snapshot.conversations), id)
      : kept
    const snapshotConvId = snapshot && !isRemoved(id, snapshot.conversationId) ? snapshot.conversationId : null

    const nextByConv = { ...state.messagesByConversation }
    const removedMsgs = nextByConv[conversationId] ?? (state.activeConversationId === conversationId ? state.messages : [])
    const removedMsgIds = new Set(removedMsgs.map((m) => m.id))
    delete nextByConv[conversationId]

    const nextLoaded = { ...state.loadedConversations }
    delete nextLoaded[conversationId]

    const nextDrafts = { ...state.drafts }
    delete nextDrafts[conversationId]

    const nextApprovals = orphanApprovalsFor(
      state.approvals,
      (a) => a.conversationId === conversationId || removedMsgIds.has(a.messageId)
    )

    const removedWasActive = state.activeConversationId === conversationId
    let activeConversationId = state.activeConversationId
    let messages = state.messages
    let draft = state.draft
    let needLoadId: string | null = null

    if (snapshot && snapshotConvId) {
      nextByConv[snapshotConvId] = mergeChatMessages(
        nextByConv[snapshotConvId] ?? [],
        snapshot.messages,
        id,
        snapshotConvId
      )
      nextLoaded[snapshotConvId] = true
    }

    if (removedWasActive) {
      nextSwitchSeq(id)
      const fallbackId = snapshotConvId ?? remainingConvs[0]?.id ?? null
      activeConversationId = fallbackId
      messages = fallbackId ? (nextByConv[fallbackId] ?? []) : []
      draft = nextDrafts[draftKey(fallbackId)] ?? ''
      if (fallbackId && !nextLoaded[fallbackId] && autoLoadNext) {
        needLoadId = fallbackId
      }
    }

    const removedWasRunning = state.runningConversationId === conversationId
    update(id, {
      conversations: remainingConvs,
      activeConversationId,
      messagesByConversation: nextByConv,
      loadedConversations: nextLoaded,
      drafts: nextDrafts,
      messages,
      draft,
      approvals: nextApprovals,
      // The in-flight load for a removed conversation is discarded, so it cannot end this state itself.
      ...(removedWasActive ? { switchingConversation: false } : {}),
      ...(removedWasRunning ? { activeMessageId: null, runningConversationId: null, stoppingMessageId: null } : {})
    })

    if (needLoadId) {
      void selectConversation(id, needLoadId)
    }
  }

  const selectConversation = async (projectId: string, conversationId: string): Promise<void> => {
    const seq = nextSwitchSeq(projectId)
    const before = get(projectId)
    const cached = before.messagesByConversation[conversationId] ?? []
    const alreadyLoaded = !!before.loadedConversations[conversationId]
    const nextDraft = before.drafts[draftKey(conversationId)] ?? ''
    const clearStampBefore = getClearStamp(projectId, conversationId)

    update(projectId, {
      activeConversationId: conversationId,
      messages: cached,
      draft: nextDraft,
      switchingConversation: !alreadyLoaded,
      error: null
    })

    try {
      const snapshot = await api.chat.history(projectId, conversationId)
      if ((switchSeq.get(projectId) ?? 0) !== seq) return
      const latest = get(projectId)
      const clearedInFlight = getClearStamp(projectId, conversationId) !== clearStampBefore
      const mergedConversations = mergeChatConversations(latest.conversations, withoutRemoved(projectId, snapshot.conversations), projectId)
      const existingConvMsgs = latest.messagesByConversation[conversationId] ?? []
      const mergedConvMsgs = clearedInFlight
        ? existingConvMsgs
        : mergeChatMessages(existingConvMsgs, snapshot.messages, projectId, conversationId)
      const nextByConv = { ...latest.messagesByConversation, [conversationId]: mergedConvMsgs }
      const nextLoaded = { ...latest.loadedConversations, [conversationId]: true }

      const runningRemoved = isRemoved(projectId, snapshot.activeConversationId)
      let activeMessageId = runningRemoved ? null : snapshot.activeMessageId
      let runningConversationId = runningRemoved ? null : snapshot.activeConversationId
      const cachedRunning = findRunningInCache(nextByConv, conversationId)
      if (cachedRunning) {
        activeMessageId = cachedRunning.id
        runningConversationId = cachedRunning.conversationId
      } else if (activeMessageId && runningConversationId) {
        const known = (nextByConv[runningConversationId] ?? []).find((m) => m.id === activeMessageId)
        if (known && known.status !== 'running') {
          activeMessageId = null
          runningConversationId = null
        }
      }

      const stopping =
        latest.stoppingMessageId && activeMessageId === latest.stoppingMessageId ? latest.stoppingMessageId : null

      update(projectId, {
        conversations: mergedConversations,
        activeConversationId: conversationId,
        messagesByConversation: nextByConv,
        loadedConversations: nextLoaded,
        messages: mergedConvMsgs,
        activeMessageId,
        runningConversationId,
        stoppingMessageId: stopping,
        switchingConversation: false,
        loading: false,
        loaded: true
      })
    } catch (error) {
      if ((switchSeq.get(projectId) ?? 0) !== seq) return
      const reason = formatChatError(error)
      // A stale notification or cache can point at a conversation deleted elsewhere.
      if (/Conversation not found/i.test(reason)) removeConversationLocal(projectId, conversationId)
      else update(projectId, { switchingConversation: false, error: reason })
    }
  }

  /** Selects now when history has settled; otherwise connect() consumes the target exactly once. */
  const openConversation = (projectId: string, conversationId: string): void => {
    const current = get(projectId)
    if (!current.loaded || current.loading) {
      pendingOpenConversation.set(projectId, conversationId)
      return
    }
    pendingOpenConversation.delete(projectId)
    if (conversationId !== current.activeConversationId) void selectConversation(projectId, conversationId)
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
    draft(id: string, draft: string) {
      const state = get(id)
      const key = draftKey(state.activeConversationId)
      update(id, { draft, drafts: { ...state.drafts, [key]: draft } })
    },
    selectConversation(projectId: string, conversationId: string): Promise<void> {
      // A manual choice supersedes a notification target still waiting for connect().
      pendingOpenConversation.delete(projectId)
      return selectConversation(projectId, conversationId)
    },
    async createConversation(id: string, title?: string): Promise<ChatConversation | null> {
      const before = get(id)
      if (before.creatingConversation) return null
      pendingOpenConversation.delete(id)
      update(id, { creatingConversation: true, error: null })
      try {
        const created = await (title === undefined ? api.chat.createConversation(id) : api.chat.createConversation(id, title))
        if (isRemoved(id, created.id)) {
          update(id, { creatingConversation: false })
          return null
        }
        nextSwitchSeq(id)
        const latest = get(id)
        const conversations = mergeChatConversations(latest.conversations, [created], id)
        const nextByConv = { ...latest.messagesByConversation, [created.id]: [] }
        const nextLoaded = { ...latest.loadedConversations, [created.id]: true }
        const nextDraft = latest.drafts[draftKey(created.id)] ?? ''
        update(id, {
          conversations,
          activeConversationId: created.id,
          messagesByConversation: nextByConv,
          loadedConversations: nextLoaded,
          messages: [],
          draft: nextDraft,
          loaded: true,
          loading: false,
          switchingConversation: false,
          creatingConversation: false
        })
        return created
      } catch (error) {
        update(id, { creatingConversation: false, error: formatChatError(error) })
        return null
      }
    },
    async deleteConversation(id: string, conversationId: string): Promise<boolean> {
      const before = get(id)
      if (isConversationBusy(before, conversationId)) return false
      update(id, { deletingConversationId: conversationId, error: null })
      try {
        const snapshot = await api.chat.deleteConversation(id, conversationId)
        removeConversationLocal(id, conversationId, snapshot, true)
        return true
      } catch (error) {
        update(id, { error: formatChatError(error) })
        return false
      } finally {
        const latest = get(id)
        if (latest.deletingConversationId === conversationId) {
          update(id, { deletingConversationId: null })
        }
      }
    },
    focusApproval(projectId: string, approvalId: string, conversationId?: string) {
      const current = get(projectId)
      const targetConvId =
        conversationId ?? current.approvals.find((a) => a.id === approvalId)?.conversationId ?? undefined
      if (targetConvId) openConversation(projectId, targetConvId)
      store.setState({
        focusApproval: {
          projectId,
          approvalId,
          ...(targetConvId ? { conversationId: targetConvId } : {}),
          nonce: ++focusNonce
        }
      })
    },
    clearFocusApproval(nonce?: number) {
      store.setState((s) => {
        if (!s.focusApproval) return s
        if (nonce !== undefined && s.focusApproval.nonce !== nonce) return s
        return { focusApproval: null }
      })
    },
    bindOpenChat(navigate: (projectId: string) => void) {
      return api.on.openChat(({ projectId, conversationId, approvalId }) => {
        if (conversationId) openConversation(projectId, conversationId)
        navigate(projectId)
        if (approvalId) {
          store.setState({
            focusApproval: {
              projectId,
              approvalId,
              ...(conversationId ? { conversationId } : {}),
              nonce: ++focusNonce
            }
          })
        }
      })
    },
    setViewState(projectId: string | null, conversationId?: string | null) {
      return Promise.resolve(
        conversationId === undefined ? api.chat.setViewState(projectId) : api.chat.setViewState(projectId, conversationId)
      ).catch(() => {})
    },
    connect(id: string) {
      let alive = true
      let messagesSettled = false
      let schedulesSettled = false
      let approvalsSettled = false
      const epoch = get(id).connectEpoch + 1
      const connectSwitchSeq = nextSwitchSeq(id)
      const pendingEvents: BufferedChatEvent[] = []
      const pendingSchedules: Array<{ type: 'changed'; schedule: ChatSchedule } | { type: 'removed'; id: string }> = []
      const pendingApprovals: ChatApproval[] = []
      removedSchedules.delete(id)
      removedConversations.delete(id)
      // Clears and deletes seen while the approvals snapshot is in flight, which may predate them.
      const orphanedBeforeApprovals = new Set<string>()
      let allOrphanedBeforeApprovals = false
      const orphanForClear = (conversationId?: string | null) => {
        const matches = (a: ChatApproval) => !conversationId || a.conversationId === conversationId
        if (!approvalsSettled) {
          if (conversationId) orphanedBeforeApprovals.add(conversationId)
          else allOrphanedBeforeApprovals = true
          pendingApprovals.splice(0, pendingApprovals.length, ...orphanApprovalsFor(pendingApprovals, matches))
        }
        // Applied in arrival order, so approvals created after the clear stay attached.
        if (!messagesSettled) update(id, { approvals: orphanApprovalsFor(get(id).approvals, matches) })
      }

      const openConvId = pendingOpenConversation.get(id)
      if (openConvId) pendingOpenConversation.delete(id)
      let desiredConvId: string | undefined = openConvId ?? get(id).activeConversationId ?? undefined

      update(id, {
        // Events may have been missed while disconnected, so cached histories cannot be merged into.
        messagesByConversation: {},
        loadedConversations: {},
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
        if (!messagesSettled) pendingEvents.push({ type: 'changed', message })
        else mergeIncomingMessages(id, [message])
      })
      const unsubCleared = api.on.chatCleared((payload) => {
        if (!alive || payload.projectId !== id) return
        orphanForClear(payload.conversationId)
        if (!messagesSettled) pendingEvents.push({ type: 'cleared', conversationId: payload.conversationId })
        else applyClearLocal(id, payload.conversationId)
      })
      const unsubConvChanged = api.on.chatConversationChanged((conversation) => {
        if (!alive || conversation.projectId !== id) return
        if (!messagesSettled) pendingEvents.push({ type: 'conversationChanged', conversation })
        else mergeConversation(id, [conversation])
      })
      const unsubConvRemoved = api.on.chatConversationRemoved((payload) => {
        if (!alive || payload.projectId !== id) return
        orphanForClear(payload.conversationId)
        if (!messagesSettled) pendingEvents.push({ type: 'conversationRemoved', conversationId: payload.conversationId })
        else removeConversationLocal(id, payload.conversationId)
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

      const applyHistory = (snapshot: ChatSnapshot) => {
        if (!alive) return
        messagesSettled = true
        const state = get(id)
        const userSwitchedDuringConnect = (switchSeq.get(id) ?? 0) !== connectSwitchSeq

        let conversations = mergeChatConversations([], withoutRemoved(id, snapshot.conversations ?? []), id)
        const nextByConv: Record<string, ChatMessage[]> = { ...state.messagesByConversation }
        const nextLoaded: Record<string, boolean> = { ...state.loadedConversations }
        const nextDrafts: Record<string, string> = { ...state.drafts }

        const snapshotConvId = snapshot.conversationId ?? snapshot.messages[0]?.conversationId ?? null
        if (snapshotConvId) {
          nextByConv[snapshotConvId] = mergeChatMessages([], snapshot.messages, id, snapshotConvId)
          nextLoaded[snapshotConvId] = true
        }

        let activeConversationId: string | null = userSwitchedDuringConnect
          ? state.activeConversationId
          : desiredConvId && conversations.some((c) => c.id === desiredConvId)
            ? desiredConvId
            : snapshotConvId ?? conversations[0]?.id ?? null

        let activeMessageId: string | null = snapshot.activeMessageId
        let runningConversationId: string | null = snapshot.activeConversationId ?? (snapshot.activeMessageId ? snapshotConvId : null)
        let sawClearForActive = false
        let needLoadFallbackId: string | null = null

        for (const ev of pendingEvents) {
          if (ev.type === 'conversationChanged') {
            conversations = mergeChatConversations(conversations, [ev.conversation], id)
          } else if (ev.type === 'conversationRemoved') {
            markRemoved(id, ev.conversationId)
            conversations = conversations.filter((c) => c.id !== ev.conversationId)
            delete nextByConv[ev.conversationId]
            delete nextLoaded[ev.conversationId]
            delete nextDrafts[ev.conversationId]
            if (runningConversationId === ev.conversationId) {
              activeMessageId = null
              runningConversationId = null
            }
            if (activeConversationId === ev.conversationId) {
              activeConversationId = conversations[0]?.id ?? null
              if (activeConversationId && !nextLoaded[activeConversationId]) {
                needLoadFallbackId = activeConversationId
              }
            }
          } else if (ev.type === 'cleared') {
            bumpClearSeq(id, ev.conversationId)
            if (ev.conversationId) {
              nextByConv[ev.conversationId] = []
              if (runningConversationId === ev.conversationId) {
                activeMessageId = null
                runningConversationId = null
              }
              if (activeConversationId === ev.conversationId) sawClearForActive = true
            } else {
              for (const k of Object.keys(nextByConv)) nextByConv[k] = []
              activeMessageId = null
              runningConversationId = null
              sawClearForActive = true
            }
          } else if (ev.type === 'changed') {
            const cid = ev.message.conversationId
            nextByConv[cid] = mergeChatMessages(nextByConv[cid] ?? [], [ev.message], id, cid)
            if (ev.message.status === 'running') {
              activeMessageId = ev.message.id
              runningConversationId = cid
            } else if (activeMessageId === ev.message.id) {
              activeMessageId = null
              runningConversationId = null
            }
            if (!userSwitchedDuringConnect && activeConversationId === null) {
              activeConversationId = cid
            }
          }
        }

        const cachedRunning = findRunningInCache(nextByConv, activeConversationId)
        if (cachedRunning) {
          activeMessageId = cachedRunning.id
          runningConversationId = cachedRunning.conversationId
        } else if (sawClearForActive && runningConversationId === activeConversationId) {
          activeMessageId = null
          runningConversationId = null
        } else if (activeMessageId && runningConversationId) {
          const msg = (nextByConv[runningConversationId] ?? []).find((m) => m.id === activeMessageId)
          if (msg && msg.status !== 'running') {
            activeMessageId = null
            runningConversationId = null
          }
        }

        const visibleMessages = activeConversationId
          ? (nextByConv[activeConversationId] ?? [])
          : []
        const stopping =
          state.stoppingMessageId && activeMessageId === state.stoppingMessageId
            ? state.stoppingMessageId
            : null

        const nextDraft = userSwitchedDuringConnect
          ? state.draft
          : nextDrafts[draftKey(activeConversationId)] ?? (activeConversationId === state.activeConversationId ? state.draft : '')

        update(id, {
          conversations,
          activeConversationId,
          messagesByConversation: nextByConv,
          loadedConversations: nextLoaded,
          drafts: nextDrafts,
          messages: visibleMessages,
          draft: nextDraft,
          activeMessageId,
          runningConversationId,
          stoppingMessageId: stopping,
          loading: false,
          loaded: true,
          switchingConversation: userSwitchedDuringConnect && state.switchingConversation,
          historySyncedEpoch: epoch
        })

        // A notification clicked while this connect was loading wins over the initial selection.
        const lateOpenId = pendingOpenConversation.get(id)
        if (lateOpenId) openConversation(id, lateOpenId)
        else if (!userSwitchedDuringConnect && needLoadFallbackId) {
          void selectConversation(id, needLoadFallbackId)
        }
      }

      const onHistoryError = (error: unknown) => {
        if (!alive) return
        if (desiredConvId && /Conversation not found/i.test(formatChatError(error))) {
          desiredConvId = undefined
          void api.chat.history(id).then(applyHistory, onHistoryError)
          return
        }
        update(id, { loading: false, loaded: false, error: formatChatError(error) })
      }

      void (desiredConvId ? api.chat.history(id, desiredConvId) : api.chat.history(id)).then(applyHistory, onHistoryError)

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
        // A non-null event still pending here arrived after any clear, so it overrides the orphaning.
        const attachedSince = new Set(pendingApprovals.filter((a) => a.conversationId !== null).map((a) => a.id))
        let approvals = orphanApprovalsFor(
          mergeChatApprovals([], snapshot, id),
          (a) => !attachedSince.has(a.id) &&
            (allOrphanedBeforeApprovals || orphanedBeforeApprovals.has(a.conversationId!))
        )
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
        unsubConvChanged()
        unsubConvRemoved()
        unsubScheduleChanged()
        unsubScheduleRemoved()
        unsubApprovalChanged()
      }
    },
    /** Lightweight active-turn sync for views outside ChatView without altering ChatView loading/connect epochs or activeConversationId. */
    connectTurnStatus(id: string, onSettled?: () => void) {
      let alive = true
      let settled = false
      const pending: BufferedChatEvent[] = []
      const unsubChanged = api.on.chatChanged((message) => {
        if (!alive || message.projectId !== id) return
        if (!settled) pending.push({ type: 'changed', message })
        else mergeIncomingMessages(id, [message], { adoptIfEmpty: false })
      })
      const unsubCleared = api.on.chatCleared((payload) => {
        if (!alive || payload.projectId !== id) return
        if (!settled) pending.push({ type: 'cleared', conversationId: payload.conversationId })
        else applyClearLocal(id, payload.conversationId)
      })
      const unsubConvRemoved = api.on.chatConversationRemoved((payload) => {
        if (!alive || payload.projectId !== id) return
        if (!settled) pending.push({ type: 'conversationRemoved', conversationId: payload.conversationId })
        else {
          markRemoved(id, payload.conversationId)
          const state = get(id)
          if (state.runningConversationId === payload.conversationId) {
            update(id, { activeMessageId: null, runningConversationId: null, stoppingMessageId: null })
          }
        }
      })
      void api.chat.history(id).then((snapshot) => {
        if (!alive) return
        settled = true
        const state = get(id)
        const nextByConv: Record<string, ChatMessage[]> = { ...state.messagesByConversation }
        const nextLoaded = { ...state.loadedConversations }
        // Caches may be stale from while no view was connected: the snapshot replaces them, then newer events replay.
        const existing = new Set(snapshot.conversations.map((c) => c.id))
        for (const cid of new Set([...Object.keys(nextByConv), ...Object.keys(nextLoaded)])) {
          if (!existing.has(cid)) {
            delete nextByConv[cid]
            delete nextLoaded[cid]
          }
        }
        const snapshotConvId = snapshot.conversationId ?? snapshot.messages[0]?.conversationId ?? null
        if (snapshotConvId) {
          nextByConv[snapshotConvId] = mergeChatMessages([], snapshot.messages, id, snapshotConvId)
        }
        let activeMessageId = snapshot.activeMessageId
        let runningConversationId = snapshot.activeConversationId ?? (snapshot.activeMessageId ? snapshotConvId : null)

        for (const ev of pending) {
          if (ev.type === 'cleared') {
            if (!ev.conversationId || ev.conversationId === runningConversationId) {
              activeMessageId = null
              runningConversationId = null
            }
            if (ev.conversationId) nextByConv[ev.conversationId] = []
            else for (const k of Object.keys(nextByConv)) nextByConv[k] = []
          } else if (ev.type === 'conversationRemoved') {
            markRemoved(id, ev.conversationId)
            delete nextByConv[ev.conversationId]
            delete nextLoaded[ev.conversationId]
            if (runningConversationId === ev.conversationId) {
              activeMessageId = null
              runningConversationId = null
            }
          } else if (ev.type === 'changed') {
            const cid = ev.message.conversationId
            nextByConv[cid] = mergeChatMessages(nextByConv[cid] ?? [], [ev.message], id, cid)
            if (ev.message.status === 'running') {
              activeMessageId = ev.message.id
              runningConversationId = cid
            } else if (activeMessageId === ev.message.id) {
              activeMessageId = null
              runningConversationId = null
            }
          }
        }

        if (activeMessageId && runningConversationId) {
          const known = (nextByConv[runningConversationId] ?? []).find((m) => m.id === activeMessageId)
          if (known && known.status !== 'running') {
            activeMessageId = null
            runningConversationId = null
          }
        }

        const isStale = (m: ChatMessage) => m.status === 'running' && m.id !== activeMessageId
        for (const [cid, list] of Object.entries(nextByConv)) {
          if (list.some(isStale)) {
            delete nextByConv[cid]
            delete nextLoaded[cid]
          }
        }

        const nextMessages = (
          state.activeConversationId && nextByConv[state.activeConversationId]
            ? nextByConv[state.activeConversationId]
            : state.messages.map((m) => {
                const updated = snapshot.messages.find((s) => s.id === m.id)
                return updated && updated.revision > m.revision ? updated : m
              })
        ).filter((m) => !isStale(m))

        const stopping =
          state.stoppingMessageId && activeMessageId === state.stoppingMessageId ? state.stoppingMessageId : null

        update(id, {
          conversations: mergeChatConversations(state.conversations, withoutRemoved(id, snapshot.conversations), id),
          messagesByConversation: nextByConv,
          loadedConversations: nextLoaded,
          messages: nextMessages,
          activeMessageId,
          runningConversationId,
          stoppingMessageId: stopping
        })
        onSettled?.()
      }, () => {
        if (alive) onSettled?.()
      })
      return () => {
        alive = false
        unsubChanged()
        unsubCleared()
        unsubConvRemoved()
      }
    },
    /** Resolves true when the message was accepted; the caller then clears its pending files. */
    async send(id: string, uploads: AttachmentUpload[] = []): Promise<boolean> {
      const before = get(id)
      if (
        !before.loaded ||
        before.loading ||
        before.switchingConversation ||
        isChatTurnBusy(before) ||
        (!before.draft.trim() && !uploads.length)
      ) {
        return false
      }
      const content = before.draft
      const origConvId = before.activeConversationId
      const origDraftKey = draftKey(origConvId)
      update(id, { sending: true, error: null })
      try {
        const snapshot = await (origConvId
          ? api.chat.send(id, content, uploads, origConvId)
          : uploads.length
            ? api.chat.send(id, content, uploads)
            : api.chat.send(id, content))
        const latest = get(id)
        const targetConvId = snapshot.conversationId ?? snapshot.messages[0]?.conversationId ?? origConvId
        const targetRemoved = isRemoved(id, targetConvId)
        const nextConversations = snapshot.conversations
          ? mergeChatConversations(latest.conversations, withoutRemoved(id, snapshot.conversations), id)
          : latest.conversations
        const nextByConv = { ...latest.messagesByConversation }
        const nextLoaded = { ...latest.loadedConversations }
        if (targetConvId && !targetRemoved) {
          nextByConv[targetConvId] = mergeChatMessages(nextByConv[targetConvId] ?? [], snapshot.messages, id, targetConvId)
          nextLoaded[targetConvId] = true
        }
        const nextDrafts = { ...latest.drafts }
        const currentOrigDraft = nextDrafts[origDraftKey] ?? (latest.activeConversationId === origConvId ? latest.draft : '')
        const clearedOrig = currentOrigDraft === content ? '' : currentOrigDraft
        if (targetRemoved) {
          // Its own drafts were dropped with it; only the new-conversation draft can still hold the sent text.
          if (origConvId === null) nextDrafts[NEW_CONVERSATION_DRAFT_KEY] = clearedOrig
        } else if (origConvId === null && targetConvId !== null) {
          delete nextDrafts[NEW_CONVERSATION_DRAFT_KEY]
          // chatChanged may already have opened the target, where newer text can have been typed.
          nextDrafts[targetConvId] = nextDrafts[targetConvId] || clearedOrig
        } else {
          nextDrafts[origDraftKey] = clearedOrig
        }

        const stillOnSent =
          latest.activeConversationId === origConvId ||
          (origConvId === null && latest.activeConversationId === targetConvId)
        const shouldAdopt = !targetRemoved && stillOnSent
        const activeConversationId = shouldAdopt ? targetConvId : latest.activeConversationId
        const visibleMessages =
          activeConversationId !== null
            ? (nextByConv[activeConversationId] ?? [])
            : latest.messages
        const visibleDraft =
          shouldAdopt || activeConversationId === null ? (nextDrafts[draftKey(activeConversationId)] ?? '') : latest.draft

        const responseRunningId = snapshot.activeConversationId ?? (snapshot.activeMessageId ? targetConvId : null)
        const responseRunningRemoved = isRemoved(id, responseRunningId)
        const turn = reconcileRunning(
          nextByConv,
          responseRunningRemoved ? null : snapshot.activeMessageId,
          responseRunningRemoved ? null : responseRunningId,
          activeConversationId
        )

        update(id, {
          conversations: nextConversations,
          activeConversationId,
          messagesByConversation: nextByConv,
          loadedConversations: nextLoaded,
          messages: visibleMessages,
          drafts: nextDrafts,
          draft: visibleDraft,
          ...turn
        })
        return true
      } catch (error) {
        update(id, { error: formatChatError(error) })
        return false
      } finally {
        update(id, { sending: false })
      }
    },
    async clear(id: string, conversationId?: string) {
      const before = get(id)
      const targetConvId = conversationId ?? before.activeConversationId
      const targetMessages = targetConvId
        ? (before.messagesByConversation[targetConvId] ?? (before.activeConversationId === targetConvId ? before.messages : []))
        : before.messages
      if (
        !before.loaded ||
        before.loading ||
        before.switchingConversation ||
        isConversationBusy(before, targetConvId) ||
        targetMessages.length === 0
      ) {
        return
      }
      const beforeIds = new Set(targetMessages.map((m) => m.id))
      update(id, { clearing: true, error: null })
      try {
        const snapshot = await (targetConvId ? api.chat.clear(id, targetConvId) : api.chat.clear(id))
        bumpClearSeq(id, targetConvId)
        const latest = get(id)
        const nextByConv = { ...latest.messagesByConversation }
        let remainingVisible = latest.messages
        if (isRemoved(id, targetConvId)) {
          // Deleted while the clear was in flight: do not recreate its cache.
        } else if (targetConvId) {
          const cur = nextByConv[targetConvId] ?? (latest.activeConversationId === targetConvId ? latest.messages : [])
          const remaining = cur.filter((m) => !beforeIds.has(m.id))
          nextByConv[targetConvId] = remaining
          if (latest.activeConversationId === targetConvId) remainingVisible = remaining
        } else {
          remainingVisible = latest.messages.filter((m) => !beforeIds.has(m.id))
          for (const k of Object.keys(nextByConv)) {
            nextByConv[k] = nextByConv[k].filter((m) => !beforeIds.has(m.id))
          }
        }
        const nextApprovals = orphanApprovalsFor(
          latest.approvals,
          (a) => (targetConvId !== null && a.conversationId === targetConvId) || beforeIds.has(a.messageId)
        )
        const nextConversations = snapshot?.conversations
          ? mergeChatConversations(latest.conversations, withoutRemoved(id, snapshot.conversations), id)
          : latest.conversations
        const cachedRunning = findRunningInCache(nextByConv, latest.activeConversationId)
        const activeMessageId = cachedRunning?.id ?? (latest.runningConversationId && latest.runningConversationId !== targetConvId ? latest.activeMessageId : null)
        const runningConversationId = cachedRunning?.conversationId ?? (latest.runningConversationId && latest.runningConversationId !== targetConvId ? latest.runningConversationId : null)
        update(id, {
          conversations: nextConversations,
          messagesByConversation: nextByConv,
          messages: remainingVisible,
          approvals: nextApprovals,
          activeMessageId,
          runningConversationId,
          stoppingMessageId: latest.stoppingMessageId && activeMessageId === latest.stoppingMessageId ? latest.stoppingMessageId : null
        })
      } catch (error) {
        update(id, { error: formatChatError(error) })
      } finally {
        update(id, { clearing: false })
      }
    },
    async stop(id: string, messageId: string) {
      const before = get(id)
      if (before.stoppingMessageId === messageId) return
      const isRunningMsg =
        before.messages.some((m) => m.id === messageId && m.status === 'running') ||
        Object.values(before.messagesByConversation).some((list) => list.some((m) => m.id === messageId && m.status === 'running')) ||
        before.activeMessageId === messageId
      if (!isRunningMsg) return
      update(id, { stoppingMessageId: messageId, error: null })
      try {
        await api.chat.cancel(id, messageId)
        const after = get(id)
        if (after.stoppingMessageId === messageId && after.activeMessageId !== messageId) {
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
    async approve(id: string, approvalId: string, input?: { secret?: string }) {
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
        const updated = input !== undefined ? await api.chat.approve(approvalId, input) : await api.chat.approve(approvalId)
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
        mergeIncomingMessages(id, [updated])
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
        const snapshot = await (before.activeConversationId
          ? api.chat.runScheduleNow(scheduleId, before.activeConversationId)
          : api.chat.runScheduleNow(scheduleId))
        const latest = get(projectId)
        const convId = snapshot.conversationId ?? snapshot.messages[0]?.conversationId ?? latest.activeConversationId
        const convRemoved = isRemoved(projectId, convId)
        const nextConversations = snapshot.conversations
          ? mergeChatConversations(latest.conversations, withoutRemoved(projectId, snapshot.conversations), projectId)
          : latest.conversations
        const nextByConv = { ...latest.messagesByConversation }
        const nextLoaded = { ...latest.loadedConversations }
        if (convId && !convRemoved) {
          nextByConv[convId] = mergeChatMessages(nextByConv[convId] ?? [], snapshot.messages, projectId, convId)
          nextLoaded[convId] = true
        }
        const activeConversationId =
          !convRemoved && latest.activeConversationId === before.activeConversationId
            ? (convId ?? latest.activeConversationId)
            : latest.activeConversationId
        const visibleMessages = activeConversationId ? (nextByConv[activeConversationId] ?? []) : latest.messages
        const nextDraft =
          activeConversationId !== latest.activeConversationId
            ? latest.drafts[draftKey(activeConversationId)] ?? ''
            : latest.draft
        const responseRunningId = snapshot.activeConversationId ?? (snapshot.activeMessageId ? convId : null)
        const responseRunningRemoved = isRemoved(projectId, responseRunningId)
        update(projectId, {
          conversations: nextConversations,
          activeConversationId,
          messagesByConversation: nextByConv,
          loadedConversations: nextLoaded,
          messages: visibleMessages,
          draft: nextDraft,
          ...reconcileRunning(
            nextByConv,
            responseRunningRemoved ? null : snapshot.activeMessageId,
            responseRunningRemoved ? null : responseRunningId,
            activeConversationId
          )
        })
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
