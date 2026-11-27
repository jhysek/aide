import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStore as useZustandStore } from 'zustand'
import {
  AlertTriangle,
  ArrowUp,
  ArrowUpRight,
  Bot,
  CalendarClock,
  CheckCircle2,
  Eye,
  FileDiff,
  LoaderCircle,
  MessageSquare,
  PanelLeft,
  Plus,
  RotateCcw,
  ShieldAlert,
  Square,
  Trash2,
  XCircle
} from 'lucide-react'
import { toast } from 'sonner'
import { isImageAttachment, type AgentConfig, type ChatConversation, type TaskAttachment, ChatApproval, ChatChange, ChatMessage, ChatMode, ChatSource, Project, Task } from '@shared/types'
import { AttachButton, downloadDataUrl, ThumbStrip, useAttachmentDropHandlers, usePendingAttachments } from '@/components/ImageAttachments'
import { Button, Dialog } from '@/components/ui'
import { FileMentionTextarea } from '@/components/FileMentionTextarea'
import { Markdown } from '@/components/Markdown'
import { ModelPicker } from '@/components/ModelPicker'
import { useStore } from '@/store/useStore'
import { cn } from '@/lib/cn'
import { timeAgo } from '@/lib/format'
import { ChatApprovalCard } from './ChatApprovalCard'
import { ChatSchedules } from './ChatSchedules'
import {
  EMPTY_CHAT,
  formatChatError,
  getChatStore,
  isChatTurnBusy,
  isConversationBusy,
  partitionApprovals,
  type ApprovalActionState,
  type ChatStore
} from './state'

const SOURCE_BADGE: Record<Exclude<ChatSource, 'user'>, { label: string; cls: string }> = {
  schedule: { label: 'Scheduled', cls: 'border-accent-2/35 bg-accent-2/10 text-accent-2' },
  follow_up: { label: 'Follow-up', cls: 'border-accent/35 bg-accent/15 text-accent' },
  watch: { label: 'Watch', cls: 'border-waiting/35 bg-waiting/15 text-waiting' }
}

const CHANGE_BADGE: Record<ChatChange['status'], { code: string; label: string; undoVerb: string; cls: string }> = {
  added: { code: 'A', label: 'Added', undoVerb: 'Remove added file', cls: 'border-success/35 bg-success/10 text-success' },
  modified: { code: 'M', label: 'Modified', undoVerb: 'Restore previous version', cls: 'border-waiting/35 bg-waiting/10 text-waiting' },
  deleted: { code: 'D', label: 'Deleted', undoVerb: 'Recreate deleted file', cls: 'border-failed/35 bg-failed/10 text-failed' }
}

export function formatChangePath(change: ChatChange): string {
  if (change.repo === '.' || change.repo === '@workspace') return change.path
  return `${change.repo}/${change.path}`
}

export function ChatView({ project, chatStore }: { project: Project; chatStore?: ChatStore }) {
  const chat = chatStore ?? getChatStore()
  const state = useZustandStore(chat.store, (s) => s.projects[project.id] ?? EMPTY_CHAT)
  const focusApproval = useZustandStore(chat.store, (s) => s.focusApproval)
  const [retry, setRetry] = useState(0)
  const [savingModel, setSavingModel] = useState(false)
  const [savingMode, setSavingMode] = useState(false)
  const [schedulesOpen, setSchedulesOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [agentConfirmOpen, setAgentConfirmOpen] = useState(false)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [deleteConfirmConversation, setDeleteConfirmConversation] = useState<ChatConversation | null>(null)
  const [undoConfirmMessageId, setUndoConfirmMessageId] = useState<string | null>(null)
  const [highlightedApprovalId, setHighlightedApprovalId] = useState<string | null>(null)
  const savingModelRef = useRef(false)
  const savingModeRef = useRef(false)
  const scroll = useRef<HTMLDivElement>(null)
  const nearBottom = useRef(true)
  const composing = useRef(false)
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const approvalNodes = useRef(new Map<string, HTMLElement>())
  const mountConnectEpoch = useRef<number | null>(null)

  const models = useStore((s) => s.models)
  const tasks = useStore((s) => s.tasks)
  const updateProject = useStore((s) => s.updateProject)

  const agent = project.settings.chatAgent ?? project.settings.agents.orchestrator
  const chatMode: ChatMode = project.settings.chatMode ?? 'consult'
  const watchEnabled = chatMode === 'agent' && project.settings.agentWatch !== false
  const agentAvailability = useAgentAvailability(project, chatMode === 'agent')
  const running = state.messages.find((m) => m.status === 'running')
  const turnBusy = isChatTurnBusy(state)
  const currentConversationBusy = isConversationBusy(state, state.activeConversationId)
  const runningInOtherConversation =
    !!state.runningConversationId && state.runningConversationId !== state.activeConversationId
  const runningConversation = useMemo(
    () => (state.runningConversationId ? state.conversations.find((c) => c.id === state.runningConversationId) ?? null : null),
    [state.conversations, state.runningConversationId]
  )
  const hasRunningApproval = state.approvals.some((a) => a.status === 'running')

  const { byMessageId, orphans, pending: pendingApprovals, active: activeApprovals } = useMemo(
    () => partitionApprovals(state.messages, state.approvals, state.activeConversationId),
    [state.messages, state.approvals, state.activeConversationId]
  )

  const pendingCountByConversation = useMemo(() => {
    const counts = new Map<string, number>()
    for (const approval of pendingApprovals) {
      if (approval.conversationId) {
        counts.set(approval.conversationId, (counts.get(approval.conversationId) ?? 0) + 1)
      }
    }
    return counts
  }, [pendingApprovals])

  const activeScheduleCount = useMemo(
    () => state.schedules.filter((s) => s.status !== 'finished').length,
    [state.schedules]
  )

  const undoTarget = useMemo(
    () => (undoConfirmMessageId ? state.messages.find((m) => m.id === undoConfirmMessageId) ?? null : null),
    [state.messages, undoConfirmMessageId]
  )

  useEffect(() => {
    const disconnect = chat.connect(project.id)
    mountConnectEpoch.current = chat.store.getState().projects[project.id]?.connectEpoch ?? null
    return () => {
      mountConnectEpoch.current = null
      disconnect()
    }
  }, [chat, project.id, retry])

  // Each conversation opens at its latest message, regardless of where the previous one was scrolled.
  useEffect(() => {
    nearBottom.current = true
  }, [state.activeConversationId])

  useEffect(() => {
    if (nearBottom.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [state.messages])

  useEffect(() => () => {
    if (highlightTimer.current) clearTimeout(highlightTimer.current)
  }, [])

  const registerApprovalRef = useCallback((id: string, node: HTMLElement | null) => {
    if (node) approvalNodes.current.set(id, node)
    else approvalNodes.current.delete(id)
  }, [])

  const scrollToApproval = useCallback((approvalId: string) => {
    setSchedulesOpen(false)
    nearBottom.current = false
    const scrollNow = () => {
      const node = approvalNodes.current.get(approvalId)
      if (!node) return false
      node.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setHighlightedApprovalId(approvalId)
      if (highlightTimer.current) clearTimeout(highlightTimer.current)
      highlightTimer.current = setTimeout(() => setHighlightedApprovalId((cur) => (cur === approvalId ? null : cur)), 2500)
      return true
    }
    if (!scrollNow()) requestAnimationFrame(() => { scrollNow() })
  }, [])

  const jumpToApproval = useCallback((approvalId: string) => {
    setSchedulesOpen(false)
    const current = chat.store.getState().projects[project.id] ?? EMPTY_CHAT
    const target = current.approvals.find((a) => a.id === approvalId)
    if (target?.conversationId && target.conversationId !== current.activeConversationId) {
      chat.focusApproval(project.id, approvalId, target.conversationId)
      return
    }
    scrollToApproval(approvalId)
  }, [chat, project.id, scrollToApproval])

  useEffect(() => {
    if (!focusApproval || focusApproval.projectId !== project.id) return
    const requiredEpoch = mountConnectEpoch.current
    const current = chat.store.getState().projects[project.id] ?? EMPTY_CHAT
    const synced =
      requiredEpoch !== null &&
      !current.loading &&
      !current.approvalsLoading &&
      !current.switchingConversation &&
      current.historySyncedEpoch >= requiredEpoch &&
      current.approvalsSyncedEpoch >= requiredEpoch
    if (!synced) return
    const targetApproval = current.approvals.find((a) => a.id === focusApproval.approvalId)
    const targetConvId = focusApproval.conversationId ?? targetApproval?.conversationId ?? null
    if (
      targetConvId &&
      targetConvId !== current.activeConversationId &&
      current.conversations.some((c) => c.id === targetConvId)
    ) {
      void chat.selectConversation(project.id, targetConvId)
      return
    }
    if (targetApproval) {
      scrollToApproval(focusApproval.approvalId)
    }
    chat.clearFocusApproval(focusApproval.nonce)
  }, [
    chat,
    focusApproval,
    project.id,
    scrollToApproval,
    state.activeConversationId,
    state.approvals,
    state.conversations,
    state.loading,
    state.switchingConversation,
    state.approvalsLoading,
    state.historySyncedEpoch,
    state.approvalsSyncedEpoch
  ])

  function openTask(id: string) {
    const store = useStore.getState()
    store.setProjectTab(project.id, 'tasks')
    store.selectTask(id)
  }

  async function selectModel(selected: AgentConfig) {
    if (savingModelRef.current) return
    savingModelRef.current = true
    setSavingModel(true)
    try {
      await updateProject({ ...project, settings: { ...project.settings, chatAgent: selected } })
    } catch (error) {
      toast.error('Could not change chat model', { description: formatChatError(error) })
    } finally {
      savingModelRef.current = false
      setSavingModel(false)
    }
  }

  async function applyChatMode(nextMode: ChatMode) {
    if (savingModeRef.current || turnBusy) return
    savingModeRef.current = true
    setSavingMode(true)
    try {
      await updateProject({ ...project, settings: { ...project.settings, chatMode: nextMode } })
      setAgentConfirmOpen(false)
      if (nextMode === 'consult') {
        toast('Switched to Consult mode', {
          description: 'New autonomous agent turns are stopped and agent follow-ups are paused. Pending approvals are kept.'
        })
      } else {
        toast.success('Agent mode enabled', {
          description: `Scoped to ${project.path}. Irreversible actions still require desktop approval.`
        })
      }
    } catch (error) {
      toast.error('Could not change chat mode', { description: formatChatError(error) })
    } finally {
      savingModeRef.current = false
      setSavingMode(false)
    }
  }

  function requestModeChange(nextMode: ChatMode) {
    if (nextMode === chatMode || turnBusy || savingMode || savingModel) return
    if (nextMode === 'agent') setAgentConfirmOpen(true)
    else void applyChatMode('consult')
  }

  async function confirmUndo() {
    if (!undoTarget) return
    const targetId = undoTarget.id
    setUndoConfirmMessageId(null)
    const ok = await chat.undoTurn(project.id, targetId)
    if (ok) {
      toast.success('Turn changes restored')
    } else {
      const err = chat.store.getState().projects[project.id]?.undoErrors[targetId]
      toast.error('Undo failed', { description: err || 'Could not restore files from checkpoint.' })
    }
  }

  const pending = usePendingAttachments()
  const drop = useAttachmentDropHandlers(pending.add)
  const canSend = !!state.draft.trim() || pending.items.length > 0

  async function send() {
    if (savingModelRef.current || savingModeRef.current || turnBusy || state.sending || !canSend) return
    let uploads
    try { uploads = await pending.toUploads() } catch (error) {
      toast.error('Could not read the attached files', { description: error instanceof Error ? error.message : String(error) })
      return
    }
    if (await chat.send(project.id, uploads)) pending.clear()
  }

  const modeDisabled = turnBusy || savingMode || savingModel

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button
            variant={sidebarOpen ? 'secondary' : 'ghost'}
            size="icon"
            aria-label={sidebarOpen ? 'Hide conversations' : 'Show conversations'}
            aria-expanded={sidebarOpen}
            title={sidebarOpen ? 'Hide conversations' : 'Show conversations'}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <PanelLeft size={14} />
          </Button>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-[14px] font-medium">Project chat</h1>
              {chatMode === 'agent' && (
                <button
                  type="button"
                  onClick={() => useStore.getState().set({ settingsOpen: true })}
                  title="Configure failure Watch in Project settings"
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors',
                    watchEnabled
                      ? 'border-accent/35 bg-accent/15 text-accent hover:bg-accent/20'
                      : 'border-line bg-white/[0.04] text-muted hover:text-fg'
                  )}
                >
                  <Eye size={10} /> {watchEnabled ? 'Watch failures on' : 'Watch failures off'}
                </button>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-muted">
              {chatMode === 'agent'
                ? 'Autonomous inside project checkpoints; irreversible actions require your approval.'
                : 'Read project files, research the web, and turn ideas into tasks.'}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <ChatModeToggle
            mode={chatMode}
            disabled={modeDisabled}
            busyReason={turnBusy ? 'Wait for the running or finalizing turn to finish before switching mode' : undefined}
            onSelect={requestModeChange}
          />
          <Button
            variant={schedulesOpen ? 'primary' : 'secondary'}
            size="sm"
            aria-pressed={schedulesOpen}
            onClick={() => setSchedulesOpen((v) => !v)}
          >
            <CalendarClock size={13} />
            Schedules
            {activeScheduleCount > 0 && (
              <span className={cn(
                'rounded-full px-1.5 text-[10px] leading-4',
                schedulesOpen ? 'bg-canvas/20 text-canvas' : 'bg-accent/20 text-accent'
              )}>
                {activeScheduleCount}
              </span>
            )}
          </Button>
          <div className="flex w-56">
            <ModelPicker
              models={models}
              value={agent}
              label="Chat model"
              requires={{ structuredOutput: true }}
              disabled={savingModel || savingMode || turnBusy}
              onChange={(selected) => void selectModel(selected)}
            />
          </div>
          <Button
            variant="ghost"
            size="sm"
            title="Clear conversation messages"
            aria-label="Clear chat history"
            disabled={!state.loaded || state.loading || state.switchingConversation || currentConversationBusy || state.messages.length === 0}
            onClick={() => setClearConfirmOpen(true)}
          >
            <Trash2 size={13} /> {state.clearing ? 'Clearing…' : 'Clear'}
          </Button>
        </div>
      </div>

      {activeApprovals.length > 0 && (
        <PendingApprovalsBar
          pending={pendingApprovals}
          active={activeApprovals}
          onJump={jumpToApproval}
        />
      )}

      <div className="flex min-h-0 flex-1">
        {sidebarOpen && (
          <ConversationsSidebar
            conversations={state.conversations}
            activeConversationId={state.activeConversationId}
            runningConversationId={state.runningConversationId}
            pendingCountByConversation={pendingCountByConversation}
            loading={state.loading}
            creating={state.creatingConversation}
            isBusy={(conversationId) => isConversationBusy(state, conversationId)}
            onSelect={(conversationId) => void chat.selectConversation(project.id, conversationId)}
            onCreate={() => void chat.createConversation(project.id)}
            onRequestDelete={(conversation) => setDeleteConfirmConversation(conversation)}
          />
        )}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            ref={scroll}
            onScroll={() => {
              const el = scroll.current
              if (el) nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100
            }}
            className="min-h-0 flex-1 overflow-y-auto px-6 py-5"
          >
            <div className="mx-auto max-w-3xl space-y-5" role="log" aria-label="Project conversation">
              {state.approvalsError && (
                <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-failed/30 bg-failed/10 px-3 py-2 text-[12px] text-failed">
                  <span>Approvals failed to load: {state.approvalsError}</span>
                  <button type="button" className="underline" onClick={() => void chat.refreshApprovals(project.id)}>
                    Retry
                  </button>
                </div>
              )}

              {!state.loading && !state.switchingConversation && state.loaded && orphans.length > 0 && (
                <OrphanApprovalsSection
                  approvals={orphans}
                  approvalActions={state.approvalActions}
                  reloadingApprovals={state.reloadingApprovals}
                  highlightedApprovalId={highlightedApprovalId}
                  registerApprovalRef={registerApprovalRef}
                  onApprove={(id, input) => void chat.approve(project.id, id, input)}
                  onReject={(id, note) => void chat.reject(project.id, id, note)}
                  onReload={(id) => void chat.refreshApprovals(project.id, id)}
                />
              )}

              {(state.loading || state.switchingConversation) && <p className="text-[12px] text-muted">Loading conversation…</p>}
              {!state.loading && !state.switchingConversation && state.messages.length === 0 && (
                <div className="mx-auto max-w-md py-10 text-center">
                  <MessageSquare size={28} className="mx-auto mb-4 text-accent" />
                  <h2 className="text-[16px] font-medium">
                    {chatMode === 'agent' ? 'Work autonomously with approvals' : 'Think it through with AI'}
                  </h2>
                  <p className="mt-2 text-[13px] leading-relaxed text-muted">
                    {chatMode === 'agent'
                      ? `In Agent mode, chat can edit checkpointed files in ${project.name}, run allowed commands, manage guarded board tasks, and queue follow-ups. Irreversible steps always wait for your approval.`
                      : `Ask about ${project.name}. Your agent can read files in this project, use its CLAUDE.md and AGENTS.md instructions, and search the web. Ask it to create tasks when you’re ready to put ideas on the board.`}
                  </p>
                </div>
              )}

              {!state.switchingConversation && state.messages.map((message) => (
                <ChatMessageCard
                  key={message.id}
                  message={message}
                  tasks={tasks}
                  approvals={byMessageId.get(message.id) ?? []}
                  approvalActions={state.approvalActions}
                  reloadingApprovals={state.reloadingApprovals}
                  highlightedApprovalId={highlightedApprovalId}
                  undoBusy={turnBusy || hasRunningApproval}
                  undoing={state.undoingMessageId === message.id}
                  undoError={state.undoErrors[message.id] ?? null}
                  registerApprovalRef={registerApprovalRef}
                  onOpenTask={openTask}
                  onJumpApproval={jumpToApproval}
                  onOpenSchedules={() => setSchedulesOpen(true)}
                  onRequestUndo={() => setUndoConfirmMessageId(message.id)}
                  onApprove={(id, input) => void chat.approve(project.id, id, input)}
                  onReject={(id, note) => void chat.reject(project.id, id, note)}
                  onReloadApproval={(id) => void chat.refreshApprovals(project.id, id)}
                />
              ))}
            </div>
          </div>

          <div className="shrink-0 border-t border-line px-6 py-3">
            <div className="mx-auto max-w-3xl">
              {state.error && (
                <div role="alert" className="mb-2 text-[12px] text-failed">
                  {state.error}
                  {!state.loaded && (
                    <button type="button" className="ml-2 underline" onClick={() => setRetry((v) => v + 1)}>
                      Retry
                    </button>
                  )}
                </div>
              )}
              {runningInOtherConversation && state.runningConversationId && (
                <div
                  role="status"
                  className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-running/30 bg-running/10 px-3 py-2 text-[12px] text-fg"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <LoaderCircle size={12} className="shrink-0 animate-spin text-running" />
                    <span className="truncate">
                      Another conversation is running: {runningConversation?.title || 'New conversation'}
                    </span>
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void chat.selectConversation(project.id, state.runningConversationId!)}
                  >
                    Switch to running
                  </Button>
                </div>
              )}
              {chatMode === 'agent' && agentAvailability && !agentAvailability.available && (
                <AgentUnavailableNotice reason={agentAvailability.reason} className="mb-2" />
              )}
              <div onDragOver={drop.onDragOver} onDrop={drop.onDrop}>
              <ThumbStrip items={pending.items} onRemove={pending.remove} className="mb-2" />
              <FileMentionTextarea
                projectId={project.id}
                onPaste={drop.onPaste}
                aria-label="Message"
                placeholder={chatMode === 'agent' ? `Give an Agent instruction for ${project.name}…` : `Ask about ${project.name}…`}
                rows={3}
                maxLength={32_000}
                value={state.draft}
                onValueChange={(v) => chat.draft(project.id, v)}
                onCompositionStart={() => { composing.current = true }}
                onCompositionEnd={() => { composing.current = false }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !composing.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault()
                    void send()
                  }
                }}
              />
              </div>
              <div className="mt-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AttachButton disabled={turnBusy || state.sending} onFiles={pending.add} title="Attach images or documents (or paste images / drop files)" />
                  <ComposerStatus
                    running={running}
                    stopping={!!running && state.stoppingMessageId === running.id}
                    undoing={state.undoingMessageId !== null}
                    runningInOtherConversation={runningInOtherConversation}
                  />
                </div>
                {running ? (
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={state.stoppingMessageId === running.id}
                    onClick={() => void chat.stop(project.id, running.id)}
                  >
                    <Square size={12} /> {state.stoppingMessageId === running.id ? 'Stopping…' : 'Stop'}
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void send()}
                    disabled={!state.loaded || state.loading || state.switchingConversation || turnBusy || savingModel || savingMode || state.sending || !canSend}
                  >
                    <ArrowUp size={13} /> {state.sending ? 'Sending…' : 'Send'}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>

        {schedulesOpen && (
          <div className="w-[420px] max-w-[50vw] shrink-0 border-l border-line">
            <ChatSchedules
              projectId={project.id}
              projectChatMode={chatMode}
              schedules={state.schedules}
              loading={state.schedulesLoading}
              error={state.schedulesError}
              creating={state.creatingSchedule}
              pendingIds={state.pendingScheduleIds}
              chatBusy={turnBusy}
              tasks={tasks}
              onCreate={(input) => chat.createSchedule(input)}
              onUpdate={(scheduleId, patch) => chat.updateSchedule(project.id, scheduleId, patch)}
              onRemove={(scheduleId) => chat.removeSchedule(project.id, scheduleId)}
              onRunNow={(scheduleId) => chat.runScheduleNow(project.id, scheduleId)}
              onOpenApproval={jumpToApproval}
              onOpenTask={openTask}
              onClose={() => setSchedulesOpen(false)}
            />
          </div>
        )}
      </div>

      <AgentModeConfirmDialog
        open={agentConfirmOpen}
        project={project}
        saving={savingMode}
        onCancel={() => setAgentConfirmOpen(false)}
        onConfirm={() => void applyChatMode('agent')}
      />

      <ClearConfirmDialog
        open={clearConfirmOpen}
        pendingApprovalCount={pendingApprovals.length}
        scheduleCount={activeScheduleCount}
        onCancel={() => setClearConfirmOpen(false)}
        onConfirm={() => {
          setClearConfirmOpen(false)
          void chat.clear(project.id)
        }}
      />

      <DeleteConversationConfirmDialog
        open={!!deleteConfirmConversation}
        conversation={deleteConfirmConversation}
        deleting={!!deleteConfirmConversation && state.deletingConversationId === deleteConfirmConversation.id}
        onCancel={() => setDeleteConfirmConversation(null)}
        onConfirm={() => {
          if (!deleteConfirmConversation) return
          const targetId = deleteConfirmConversation.id
          setDeleteConfirmConversation(null)
          void chat.deleteConversation(project.id, targetId)
        }}
      />

      <UndoConfirmDialog
        open={!!undoTarget}
        message={undoTarget}
        undoing={state.undoingMessageId !== null}
        onCancel={() => setUndoConfirmMessageId(null)}
        onConfirm={() => void confirmUndo()}
      />
    </div>
  )
}

export function ChatModeToggle({
  mode,
  disabled,
  busyReason,
  onSelect
}: {
  mode: ChatMode
  disabled: boolean
  busyReason?: string
  onSelect: (mode: ChatMode) => void
}) {
  return (
    <div
      role="group"
      aria-label="Chat mode"
      title={busyReason}
      className="inline-flex rounded-lg border border-line bg-black/25 p-0.5"
    >
      {(['consult', 'agent'] as const).map((option) => {
        const active = mode === option
        return (
          <button
            key={option}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            onClick={() => onSelect(option)}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded-md px-2.5 text-[11.5px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-45',
              active
                ? option === 'agent'
                  ? 'bg-accent/25 text-fg shadow-xs'
                  : 'bg-white/10 text-fg'
                : 'text-muted hover:text-fg'
            )}
          >
            {option === 'agent' && <Bot size={11} className={active ? 'text-accent' : undefined} />}
            {option === 'consult' ? 'Consult' : 'Agent'}
          </button>
        )
      })}
    </div>
  )
}

export function ConversationsSidebar({
  conversations,
  activeConversationId,
  runningConversationId,
  pendingCountByConversation,
  loading,
  creating,
  isBusy,
  onSelect,
  onCreate,
  onRequestDelete
}: {
  conversations: ChatConversation[]
  activeConversationId: string | null
  runningConversationId: string | null
  pendingCountByConversation: Map<string, number>
  loading: boolean
  creating: boolean
  isBusy: (conversationId: string) => boolean
  onSelect: (conversationId: string) => void
  onCreate: () => void
  onRequestDelete: (conversation: ChatConversation) => void
}) {
  return (
    <aside aria-label="Conversations" className="flex w-60 shrink-0 flex-col border-r border-line">
      <div className="flex items-center justify-between border-b border-line p-3">
        <span className="text-[12px] font-medium text-muted">Conversations</span>
        <Button size="sm" variant="secondary" disabled={creating} onClick={onCreate}>
          <Plus size={13} /> New
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {loading && conversations.length === 0 ? (
          <p className="p-3 text-[12px] text-muted">Loading conversations…</p>
        ) : conversations.length === 0 ? (
          <p className="p-3 text-[12px] leading-relaxed text-muted">
            No conversations yet. Send a message or start a new conversation.
          </p>
        ) : (
          <ul className="space-y-1">
            {conversations.map((conv) => {
              const active = conv.id === activeConversationId
              const isRunning = conv.id === runningConversationId
              const pendingCount = pendingCountByConversation.get(conv.id) ?? 0
              const busy = isBusy(conv.id)
              const label = conv.title || 'New conversation'
              return (
                <li
                  key={conv.id}
                  className={cn(
                    'group flex items-start gap-1 rounded-lg transition-colors hover:bg-white/5',
                    active && 'bg-white/[0.08]'
                  )}
                >
                  <button
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => onSelect(conv.id)}
                    className="min-w-0 flex-1 p-2.5 text-left"
                  >
                    <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-fg">
                      {isRunning && <LoaderCircle size={12} className="shrink-0 animate-spin text-running" />}
                      <span className="min-w-0 flex-1 truncate" title={label}>
                        {label}
                      </span>
                      {pendingCount > 0 && (
                        <span
                          title={`${pendingCount} pending ${pendingCount === 1 ? 'approval' : 'approvals'}`}
                          className="shrink-0 rounded-full bg-waiting/20 px-1.5 text-[10px] leading-4 text-waiting"
                        >
                          {pendingCount}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[10.5px] text-muted">
                      {timeAgo(conv.updatedAt)} · {conv.messageCount} {conv.messageCount === 1 ? 'msg' : 'msgs'}
                    </p>
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${label}`}
                    title={busy ? 'Stop the running reply before deleting this conversation' : 'Delete conversation'}
                    disabled={busy}
                    onClick={() => onRequestDelete(conv)}
                    className={cn(
                      'mt-2 mr-1.5 shrink-0 rounded-md p-1 text-muted transition-opacity hover:bg-white/10 hover:text-failed disabled:pointer-events-none disabled:opacity-35',
                      active ? 'opacity-70 hover:opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                    )}
                  >
                    <Trash2 size={12} />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </aside>
  )
}

function ComposerStatus({
  running,
  stopping,
  undoing,
  runningInOtherConversation
}: {
  running?: ChatMessage
  stopping: boolean
  undoing: boolean
  runningInOtherConversation?: boolean
}) {
  if (undoing) {
    return (
      <span role="status" className="inline-flex items-center gap-1.5 text-[11.5px] text-muted">
        <LoaderCircle size={12} className="animate-spin text-accent" /> Restoring checkpoint files…
      </span>
    )
  }
  if (running) {
    const sourceLabel = running.source !== 'user' ? SOURCE_BADGE[running.source].label : null
    return (
      <span role="status" className="inline-flex items-center gap-1.5 text-[11.5px] text-muted">
        <LoaderCircle size={12} className="animate-spin text-running" />
        {stopping
          ? 'Stopping turn and finalizing checkpoint…'
          : sourceLabel
            ? `Autonomous ${sourceLabel} turn is running… Stop is available.`
            : running.mode === 'agent'
              ? 'Agent turn is running…'
              : 'Assistant is replying…'}
      </span>
    )
  }
  if (runningInOtherConversation) {
    return (
      <span className="text-[11px] text-muted">
        Wait for the running conversation to finish before sending a new message.
      </span>
    )
  }
  return <span className="text-[11px] text-faint">Enter to send · Shift+Enter for a new line</span>
}

export function PendingApprovalsBar({
  pending,
  active,
  onJump
}: {
  pending: ChatApproval[]
  active: ChatApproval[]
  onJump: (approvalId: string) => void
}) {
  const executingCount = active.length - pending.length
  return (
    <div
      role="region"
      aria-label="Pending approvals"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-waiting/30 bg-waiting/[0.08] px-6 py-2 text-[12px]"
    >
      <ShieldAlert size={14} className="shrink-0 text-waiting" />
      <span className="font-medium text-fg">
        {pending.length > 0
          ? `${pending.length} ${pending.length === 1 ? 'approval' : 'approvals'} waiting for your decision`
          : `${executingCount} ${executingCount === 1 ? 'approved action' : 'approved actions'} in progress`}
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        {(pending.length > 0 ? pending : active).map((approval) => (
          <button
            key={approval.id}
            type="button"
            onClick={() => onJump(approval.id)}
            className="inline-flex max-w-60 items-center gap-1 rounded-md border border-waiting/35 bg-black/30 px-2 py-0.5 text-[11px] text-fg transition-colors hover:border-waiting hover:bg-black/45"
          >
            <span className="truncate">{approval.title}</span>
            <ArrowUpRight size={11} className="shrink-0 text-waiting" />
          </button>
        ))}
      </div>
    </div>
  )
}

export function OrphanApprovalsSection({
  approvals,
  approvalActions,
  reloadingApprovals,
  highlightedApprovalId,
  registerApprovalRef,
  onApprove,
  onReject,
  onReload
}: {
  approvals: ChatApproval[]
  approvalActions: Record<string, ApprovalActionState>
  reloadingApprovals: boolean
  highlightedApprovalId: string | null
  registerApprovalRef?: (id: string, node: HTMLElement | null) => void
  onApprove: (id: string, input?: { secret?: string }) => void
  onReject: (id: string, note?: string) => void
  onReload: (id: string) => void
}) {
  return (
    <section
      aria-label="Unanchored approvals"
      className="space-y-2.5 rounded-xl border border-waiting/25 bg-waiting/[0.03] p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-[12.5px] font-semibold text-fg">Approvals ({approvals.length})</h2>
          <p className="text-[11px] text-muted">
            Kept after clearing conversation history so pending decisions and execution results remain accessible.
          </p>
        </div>
      </div>
      <div className="space-y-2.5">
        {approvals.map((approval) => (
          <div key={approval.id} ref={(node) => registerApprovalRef?.(approval.id, node)}>
            <ChatApprovalCard
              approval={approval}
              orphaned
              pendingAction={approvalActions[approval.id]}
              reloading={reloadingApprovals}
              highlighted={highlightedApprovalId === approval.id}
              onApprove={onApprove}
              onReject={onReject}
              onReload={onReload}
            />
          </div>
        ))}
      </div>
    </section>
  )
}

export function ChatMessageCard({
  message,
  tasks,
  approvals,
  approvalActions,
  reloadingApprovals,
  highlightedApprovalId,
  undoBusy,
  undoing,
  undoError,
  registerApprovalRef,
  onOpenTask,
  onJumpApproval,
  onOpenSchedules,
  onRequestUndo,
  onApprove,
  onReject,
  onReloadApproval
}: {
  message: ChatMessage
  tasks: Record<string, Task>
  approvals: ChatApproval[]
  approvalActions: Record<string, ApprovalActionState>
  reloadingApprovals: boolean
  highlightedApprovalId: string | null
  undoBusy: boolean
  undoing: boolean
  undoError: string | null
  registerApprovalRef?: (id: string, node: HTMLElement | null) => void
  onOpenTask: (id: string) => void
  onJumpApproval: (id: string) => void
  onOpenSchedules: () => void
  onRequestUndo: () => void
  onApprove: (id: string, input?: { secret?: string }) => void
  onReject: (id: string, note?: string) => void
  onReloadApproval: (id: string) => void
}) {
  const user = message.role === 'user'
  const sourceBadge = message.source !== 'user' ? SOURCE_BADGE[message.source] : null
  const speakerLabel = !user
    ? 'Assistant'
    : message.source === 'user'
      ? 'You'
      : message.source === 'schedule'
        ? 'Schedule trigger'
        : message.source === 'follow_up'
          ? 'Follow-up trigger'
          : 'Watch trigger'

  const showChanges = !user && (message.changes.length > 0 || message.changesTruncated || message.undoneAt !== null)

  return (
    <article className={cn('rounded-xl border px-4 py-3', user ? 'ml-12 border-line bg-white/[0.04]' : 'mr-4 border-line bg-black/10')}>
      <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
        <span className="font-medium text-fg">{speakerLabel}</span>
        {!user && (
          <span
            className={cn(
              'rounded-md border px-1.5 py-0.5 text-[10px] font-medium',
              message.mode === 'agent'
                ? 'border-accent/35 bg-accent/15 text-accent'
                : 'border-line bg-white/[0.04] text-muted'
            )}
          >
            {message.mode === 'agent' ? 'Agent' : 'Consult'}
          </span>
        )}
        {sourceBadge && (
          <span className={cn('rounded-md border px-1.5 py-0.5 text-[10px] font-medium', sourceBadge.cls)}>
            {sourceBadge.label}
          </span>
        )}
        {message.source === 'user' && message.scheduleId && (
          <span className="rounded-md border border-accent-2/30 bg-accent-2/10 px-1.5 py-0.5 text-[10px] font-medium text-accent-2">
            Manual schedule run
          </span>
        )}
        {message.approvalId && (
          <button
            type="button"
            onClick={() => onJumpApproval(message.approvalId!)}
            className="inline-flex items-center gap-0.5 rounded-md border border-waiting/35 bg-waiting/10 px-1.5 py-0.5 text-[10px] font-medium text-waiting hover:bg-waiting/20"
          >
            After approval <ArrowUpRight size={10} />
          </button>
        )}
        {!user && <span>{message.provider} · {message.model}</span>}
        <time className="ml-auto" dateTime={new Date(message.createdAt).toISOString()}>
          {new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
        </time>
      </div>

      {message.content && (user ? (
        <div className="selectable whitespace-pre-wrap break-words text-[13px] leading-relaxed">{message.content}</div>
      ) : (
        <Markdown className="markdown-compact selectable break-words">{message.content}</Markdown>
      ))}

      {user && message.attachments?.length > 0 && <MessageAttachments message={message} />}

      {!user && message.status === 'running' && (
        <div role="status" className="mt-2 flex items-center gap-2 text-[12px] text-muted">
          <LoaderCircle size={13} className="shrink-0 animate-spin" />
          <span className="min-w-0 break-words">{message.activity.at(-1)?.text || 'Starting agent…'}</span>
        </div>
      )}

      {!user && message.actions.length > 0 && (
        <div data-section="chat-actions" className="mt-3 space-y-1.5 border-t border-line pt-2.5">
          <p className="text-[11px] font-medium text-muted">Actions ({message.actions.length})</p>
          <ul className="space-y-1">
            {message.actions.map((action, index) => (
              <li
                key={`${action.ts}-${action.tool}-${index}`}
                className="flex flex-wrap items-start gap-1.5 rounded-lg border border-line/70 bg-white/[0.02] px-2.5 py-1.5 text-[11.5px]"
              >
                {action.ok ? (
                  <CheckCircle2 size={13} className="mt-0.5 shrink-0 text-success" />
                ) : (
                  <XCircle size={13} className="mt-0.5 shrink-0 text-failed" />
                )}
                <code className="shrink-0 rounded bg-white/[0.06] px-1 py-0.5 font-mono text-[10.5px] text-fg">
                  {action.tool}
                </code>
                <span className={cn('min-w-0 flex-1 break-words', action.ok ? 'text-muted' : 'text-failed')}>
                  {action.summary}
                </span>
                {action.taskId && (
                  <button
                    type="button"
                    disabled={!tasks[action.taskId]}
                    onClick={() => onOpenTask(action.taskId!)}
                    className="inline-flex items-center gap-0.5 text-[11px] text-accent hover:underline disabled:text-faint"
                  >
                    <ArrowUpRight size={11} /> {tasks[action.taskId]?.title || 'Task'}
                  </button>
                )}
                {action.approvalId && (
                  <button
                    type="button"
                    onClick={() => onJumpApproval(action.approvalId!)}
                    className="inline-flex items-center gap-0.5 text-[11px] text-waiting hover:underline"
                  >
                    <ArrowUpRight size={11} /> Approval
                  </button>
                )}
                {action.scheduleId && (
                  <button
                    type="button"
                    onClick={onOpenSchedules}
                    className="inline-flex items-center gap-0.5 text-[11px] text-accent-2 hover:underline"
                  >
                    <ArrowUpRight size={11} /> Schedule
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {showChanges && (
        <div data-section="changed-files" className="mt-3 space-y-2 border-t border-line pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted">
              <FileDiff size={12} />
              Changed files ({message.changes.length}{message.changesTruncated ? '+' : ''})
            </span>
            {message.undoneAt !== null ? (
              <span className="rounded-full border border-line bg-white/[0.04] px-2 py-0.5 text-[10.5px] text-muted">
                Undone {new Date(message.undoneAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </span>
            ) : message.undoable ? (
              <Button size="sm" variant="secondary" disabled={undoBusy || undoing} onClick={onRequestUndo}>
                <RotateCcw size={11} /> {undoing ? 'Undoing…' : 'Undo'}
              </Button>
            ) : message.status !== 'running' ? (
              <span className="text-[10.5px] text-faint">Undo unavailable</span>
            ) : null}
          </div>

          {message.changesTruncated && (
            <p className="flex items-start gap-1.5 rounded-lg border border-waiting/25 bg-waiting/10 px-2.5 py-1.5 text-[11px] text-waiting">
              <AlertTriangle size={12} className="mt-0.5 shrink-0" />
              <span>
                Showing the first {message.changes.length} changed files (list truncated). Additional files changed in this turn remain covered by the checkpoint for Undo.
              </span>
            </p>
          )}

          {message.changes.length > 0 && (
            <ul className="max-h-44 space-y-1 overflow-auto font-mono text-[11px]">
              {message.changes.map((change, index) => {
                const badge = CHANGE_BADGE[change.status]
                return (
                  <li key={`${change.repo}:${change.path}:${index}`} className="flex items-center gap-2">
                    <span
                      title={badge.label}
                      className={cn('inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] font-semibold', badge.cls)}
                    >
                      {badge.code}
                    </span>
                    <span className="min-w-0 truncate text-fg/90">{formatChangePath(change)}</span>
                    {change.repo === '@workspace' && (
                      <span className="shrink-0 text-[10px] text-faint">workspace</span>
                    )}
                  </li>
                )
              })}
            </ul>
          )}

          {undoError && (
            <p role="alert" className="rounded-lg border border-failed/30 bg-failed/10 px-2.5 py-1.5 text-[11.5px] text-failed">
              Undo failed: {undoError}
            </p>
          )}
        </div>
      )}

      {!user && message.activity.length > 0 && (
        <details className="mt-2 text-[11px] text-muted">
          <summary className="cursor-pointer">Activity ({message.activity.length})</summary>
          <ul className="mt-1 max-h-48 space-y-1 overflow-auto">
            {message.activity.map((item, i) => (
              <li key={i} className={cn('break-words whitespace-pre-wrap', item.kind === 'error' && 'text-failed')}>
                {item.text}
              </li>
            ))}
          </ul>
        </details>
      )}

      {message.error && (
        <p role="status" className={cn('mt-2 text-[12px] whitespace-pre-wrap', message.status === 'failed' ? 'text-failed' : 'text-muted')}>
          {message.status === 'failed' ? 'Failed: ' : ''}{message.error}
        </p>
      )}

      {message.createdTaskIds.length > 0 && (
        <div className="mt-3 space-y-1 border-t border-line pt-2">
          <p className="text-[11px] text-muted">Created tasks</p>
          {message.createdTaskIds.map((id) => (
            <button
              key={id}
              type="button"
              disabled={!tasks[id]}
              onClick={() => onOpenTask(id)}
              className="flex items-center gap-1 text-left text-[12px] text-accent hover:underline disabled:text-faint"
            >
              <ArrowUpRight size={12} /> {tasks[id]?.title || 'Task removed'}
            </button>
          ))}
        </div>
      )}

      {approvals.length > 0 && (
        <div className="mt-3 space-y-2.5 border-t border-line pt-3">
          {approvals.map((approval) => (
            <div key={approval.id} ref={(node) => registerApprovalRef?.(approval.id, node)}>
              <ChatApprovalCard
                approval={approval}
                pendingAction={approvalActions[approval.id]}
                reloading={reloadingApprovals}
                highlighted={highlightedApprovalId === approval.id}
                onApprove={onApprove}
                onReject={onReject}
                onReload={onReloadApproval}
              />
            </div>
          ))}
        </div>
      )}
    </article>
  )
}

type AgentAvailabilityState = { available: boolean; reason?: string }

/** Re-checks when the dialog/mode is active or the configured agents change. The main process caches the probe. */
export function useAgentAvailability(project: Project, active: boolean): AgentAvailabilityState | null {
  const [value, setValue] = useState<AgentAvailabilityState | null>(null)
  const agentsKey = JSON.stringify([project.settings.chatAgent ?? null, project.settings.agents])
  useEffect(() => {
    if (!active) return
    let cancelled = false
    let request = 0
    const refresh = () => {
      const mine = ++request
      window.aide.chat.agentAvailability(project.id)
        .then((result) => { if (!cancelled && mine === request) setValue(result) })
        .catch(() => { if (!cancelled && mine === request) setValue(null) })
    }
    refresh()
    // Global OpenRouter and worker settings change the candidate chain while this view stays mounted.
    const offs = [window.aide.openrouter.onChanged(refresh), window.aide.workers.onChanged(refresh)]
    return () => { cancelled = true; offs.forEach((off) => off()) }
  }, [active, project.id, agentsKey])
  return active ? value : null
}

export function AgentUnavailableNotice({ reason, className = '' }: { reason?: string; className?: string }) {
  return (
    <div role="alert" className={`rounded-lg border border-waiting/25 bg-waiting/10 px-2.5 py-1.5 text-[11.5px] text-waiting ${className}`}>
      <p className="flex items-start gap-1.5">
        <AlertTriangle size={12} className="mt-0.5 shrink-0" />
        <span>Agent mode is unavailable — none of the configured agents is installed or available. Watch and scheduled Agent runs are paused.</span>
      </p>
      <p className="mt-1 pl-[18px] text-[11px] text-waiting/80">
        Install or sign in to at least one agent CLI (Claude Code, Codex, Gemini or Cursor), or use an OpenRouter model as the chat agent (macOS).
      </p>
      {reason && (
        <details className="mt-1 pl-[18px] text-[11px] text-waiting/80">
          <summary className="cursor-pointer">Reason</summary>
          <p className="mt-1 break-words whitespace-pre-wrap">{reason}</p>
        </details>
      )}
    </div>
  )
}

export function AgentModeConfirmDialog({
  open,
  project,
  saving,
  onCancel,
  onConfirm
}: {
  open: boolean
  project: Project
  saving: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const repos = project.settings.repos ?? []
  const availability = useAgentAvailability(project, open)
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title="Enable Agent mode for this project?"
      description="Review the exact project scope and real protection limits before opting in."
      className="w-[580px]"
    >
      <div className="space-y-3 text-[12.5px] leading-relaxed text-muted">
        {availability && !availability.available && <AgentUnavailableNotice reason={availability.reason} />}
        <div className="rounded-xl border border-line bg-black/25 p-3">
          <p className="text-[11px] font-semibold tracking-wide text-fg uppercase">Authorized scope</p>
          <p className="mt-1 font-mono text-[11.5px] break-all text-fg">{project.path}</p>
          {repos.length > 0 && (
            <p className="mt-1 text-[11.5px] text-muted">
              Registered repositories: <span className="font-mono text-fg">{repos.join(', ')}</span>
            </p>
          )}
          <ul className="mt-2 list-disc space-y-1 pl-4 text-[12px]">
            <li>
              <span className="text-fg">Reversible work runs automatically:</span> editing files covered by aIDE checkpoints, running allowed project commands, creating/starting/steering guarded board tasks, and queuing follow-ups.
            </li>
            <li>
              <span className="text-fg">Irreversible actions wait for desktop approval:</span> main-checkout commits, git push, deploy, apply/copy to main, task discard/remove, arbitrary guarded commands, and agent-proposed recurring schedules.
            </li>
            <li>
              <span className="text-fg">Background Watch defaults to on in Agent mode</span> (configurable in Project settings) and investigates failed tasks only — normal board review and needs-input flows are ignored. Schedules, follow-ups, and Watch run only while aIDE is open and awake.
            </li>
          </ul>
        </div>

        <div className="rounded-xl border border-waiting/30 bg-waiting/[0.06] p-3">
          <p className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-waiting uppercase">
            <AlertTriangle size={12} /> Real limits of protection
          </p>
          <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[12px] text-fg/85">
            <li>
              Command rules and sandboxing are not a complete barrier against intentionally malicious code in the project. Commands such as test runners, build/install scripts, or Python/Node programs can perform actions beyond their command name, and denylists cannot detect every indirect network write or local database mutation.
            </li>
            <li>
              Every installed provider can run in Agent mode. Claude Code, Codex and OpenRouter run with the guard (command checks and sandbox); Gemini and Cursor have no guard, so their Agent runs can commit, push or deploy without approval.
            </li>
            <li>
              Undo restores checkpointed files from a turn and can overwrite later manual edits to those same paths.
            </li>
          </ul>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onCancel} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onConfirm} disabled={saving}>
            <Bot size={13} /> {saving ? 'Enabling…' : 'Enable Agent mode'}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

export function ClearConfirmDialog({
  open,
  pendingApprovalCount,
  scheduleCount,
  onCancel,
  onConfirm
}: {
  open: boolean
  pendingApprovalCount: number
  scheduleCount: number
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title="Clear chat conversation?"
      description="This removes saved messages and attachments in this conversation, while keeping other conversations and automation state intact."
    >
      <div className="space-y-3 text-[12.5px] leading-relaxed text-muted">
        <ul className="list-disc space-y-1 pl-4">
          <li>Other conversations in this project are kept.</li>
          <li>Tasks created from chat are kept on the board.</li>
          <li>
            Saved schedules and upcoming follow-ups are kept
            {scheduleCount > 0 ? ` (${scheduleCount} active)` : ''}.
          </li>
          <li>
            Approval requests and execution history are kept
            {pendingApprovalCount > 0 ? ` (${pendingApprovalCount} pending)` : ''}. Approvals whose message is cleared remain accessible in the standalone Approvals list.
          </li>
        </ul>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm}>
            <Trash2 size={12} /> Clear conversation
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

export function DeleteConversationConfirmDialog({
  open,
  conversation,
  deleting,
  onCancel,
  onConfirm
}: {
  open: boolean
  conversation: ChatConversation | null
  deleting: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const title = conversation?.title || 'New conversation'
  return (
    <Dialog
      open={open}
      onClose={() => !deleting && onCancel()}
      title="Delete conversation?"
      description={`Delete “${title}” and its messages and attachments?`}
    >
      <div className="space-y-3 text-[12.5px] leading-relaxed text-muted">
        <ul className="list-disc space-y-1 pl-4">
          <li>Messages and attachment files in this conversation will be permanently removed.</li>
          <li>Other conversations, tasks on the board, and saved schedules remain intact.</li>
          <li>Approval requests and execution history are kept in the standalone Approvals list.</li>
        </ul>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" disabled={deleting} onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="danger" disabled={deleting} onClick={onConfirm}>
            <Trash2 size={12} /> {deleting ? 'Deleting…' : 'Delete conversation'}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

export function UndoConfirmDialog({
  open,
  message,
  undoing,
  onCancel,
  onConfirm
}: {
  open: boolean
  message: ChatMessage | null
  undoing: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const changes = message?.changes ?? []
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title="Undo file changes from this turn?"
      description="Restoring the checkpoint overwrites any later manual edits to these paths."
      className="w-[560px]"
    >
      <div className="space-y-3 text-[12.5px] text-muted">
        <p>
          aIDE will restore modified/deleted files to their pre-turn checkpoint and remove files added by this turn. Git index state is preserved, and Undo will refuse to run if repository history changed.
        </p>

        {message?.changesTruncated && (
          <p className="rounded-lg border border-waiting/30 bg-waiting/10 px-2.5 py-1.5 text-[11.5px] text-waiting">
            Only the first {changes.length} paths are listed below; additional files recorded in this turn&apos;s checkpoint will also be restored.
          </p>
        )}

        <div className="rounded-xl border border-line bg-black/30 p-2.5">
          <p className="mb-1.5 text-[11px] font-medium text-fg">
            Paths to overwrite or remove ({changes.length}{message?.changesTruncated ? '+' : ''})
          </p>
          <ul className="max-h-56 space-y-1 overflow-auto font-mono text-[11px]">
            {changes.map((change, index) => {
              const badge = CHANGE_BADGE[change.status]
              return (
                <li key={`${change.repo}:${change.path}:${index}`} className="flex items-center gap-2">
                  <span className={cn('inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] font-semibold', badge.cls)}>
                    {badge.code}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-fg">{formatChangePath(change)}</span>
                  <span className="shrink-0 font-sans text-[10.5px] text-faint">{badge.undoVerb}</span>
                </li>
              )
            })}
          </ul>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onCancel} disabled={undoing}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm} disabled={undoing}>
            <RotateCcw size={12} /> {undoing ? 'Restoring…' : 'Restore files'}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

/** Attachments of a user message: image thumbnails load lazily; documents download on click. */
function MessageAttachments({ message }: { message: ChatMessage }) {
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    for (const a of message.attachments) {
      if (!isImageAttachment(a) || thumbs[a.id] !== undefined) continue
      window.aide.chat.attachmentData(message.id, a.id).then(
        (url) => live && setThumbs((t) => ({ ...t, [a.id]: url })),
        () => live && setThumbs((t) => ({ ...t, [a.id]: '' }))
      )
    }
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message.id, message.attachments])
  const download = async (att: TaskAttachment) => {
    setDownloadingId(att.id)
    try {
      downloadDataUrl(await window.aide.chat.attachmentData(message.id, att.id), att.name, att.mimeType)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setDownloadingId((cur) => (cur === att.id ? null : cur))
    }
  }
  const find = (id: string) => message.attachments.find((a) => a.id === id)
  return (
    <ThumbStrip
      className="mt-2"
      items={message.attachments.map((a) => ({ id: a.id, name: a.name, mimeType: a.mimeType, url: thumbs[a.id] ?? '' }))}
      onDownload={(id) => { const a = find(id); if (a) void download(a) }}
      onOpen={(id) => { const a = find(id); if (a) void download(a) }}
      downloadingId={downloadingId}
    />
  )
}
