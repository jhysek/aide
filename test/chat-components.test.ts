import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ChatApproval, ChatConversation, ChatMessage, ChatSchedule, ChatSnapshot, Project } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/shared/types'

vi.mock('@/lib/cn', async () => await import('../src/renderer/src/lib/cn'))
vi.mock('@/lib/format', () => ({ timeAgo: () => 'just now' }))
vi.mock('@/lib/features', async () => await import('../src/renderer/src/lib/features'))
vi.mock('@/features/chat/state', async () => await import('../src/renderer/src/features/chat/state'))
vi.mock('@/components/ui', async () => await import('../src/renderer/src/components/ui/index'))
vi.mock('@/components/ImageAttachments', async () => await import('../src/renderer/src/components/ImageAttachments'))
vi.mock('@/components/Markdown', async () => await import('../src/renderer/src/components/Markdown'))
vi.mock('@/components/FileMentionTextarea', async () => await import('../src/renderer/src/components/FileMentionTextarea'))
vi.mock('@/components/ModelPicker', () => ({
  ModelPicker: ({ disabled }: { disabled?: boolean }) =>
    createElement('div', { 'data-testid': 'model-picker', 'data-disabled': String(!!disabled) })
}))
vi.mock('@/store/useStore', () => ({
  useStore: (selector: (s: unknown) => unknown) =>
    selector({
      models: [],
      tasks: {},
      roleDefaults: {
        orchestrator: DEFAULT_SETTINGS.agents.orchestrator,
        reviewer: DEFAULT_SETTINGS.agents.reviewer
      },
      updateProject: vi.fn(),
      removeProject: vi.fn(),
      setProjectTab: vi.fn(),
      selectTask: vi.fn(),
      set: vi.fn()
    }),
  useActiveProject: () => null
}))

import { ChatApprovalCard } from '../src/renderer/src/features/chat/ChatApprovalCard'
import {
  ChatSchedules,
  formFromSchedule,
  localTimeZoneLabel,
  prepareScheduleUpdate,
  toLocalDateTimeInput
} from '../src/renderer/src/features/chat/ChatSchedules'
import {
  AgentModeConfirmDialog,
  ChatMessageCard,
  ChatModeToggle,
  ChatView,
  ClearConfirmDialog,
  ConversationsSidebar,
  DeleteConversationConfirmDialog,
  OrphanApprovalsSection,
  PendingApprovalsBar,
  UndoConfirmDialog
} from '../src/renderer/src/features/chat/ChatView'
import { ChatSettingsControls, effectiveAgentWatch } from '../src/renderer/src/features/projects/ProjectSettings'
import { createChatStore, EMPTY_CHAT, type ChatStoreApi } from '../src/renderer/src/features/chat/state'

const PROJECT: Project = {
  id: 'proj-1',
  name: 'Alpha',
  path: '/workspace/alpha',
  settings: { ...DEFAULT_SETTINGS, repos: ['app', 'web'], chatMode: 'agent' },
  createdAt: 1
}

function makeConversation(overrides: Partial<ChatConversation> = {}): ChatConversation {
  return {
    id: 'conv-1',
    projectId: 'proj-1',
    title: 'First conversation',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    messageCount: 2,
    revision: 0,
    ...overrides
  }
}

function makeApproval(overrides: Partial<ChatApproval> = {}): ChatApproval {
  return {
    id: 'appr-1',
    projectId: 'proj-1',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    title: 'Push main to origin',
    reason: 'All tests passed; ready to push.',
    action: { kind: 'repo_push', repo: 'app' },
    preview: 'Push branch: main\nRemote: origin\nRemote URL: git@example.com:org/app.git',
    status: 'pending',
    result: null,
    continueAfter: true,
    createdAt: 1_700_000_000_000,
    decidedAt: null,
    finishedAt: null,
    expiresAt: 1_700_259_200_000,
    revision: 0,
    ...overrides
  }
}

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    attachments: [],
    id: 'msg-1',
    projectId: 'proj-1',
    conversationId: 'conv-1',
    sequence: 1,
    role: 'assistant',
    content: 'Done.',
    status: 'completed',
    provider: 'claude',
    model: 'claude-opus-5-5',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    activity: [],
    createdTaskIds: [],
    error: null,
    revision: 1,
    source: 'user',
    mode: 'agent',
    scheduleId: null,
    approvalId: null,
    actions: [],
    changes: [],
    changesTruncated: false,
    undoable: false,
    undoneAt: null,
    ...overrides
  }
}

function makeSchedule(overrides: Partial<ChatSchedule> = {}): ChatSchedule {
  return {
    id: 'sched-1',
    projectId: 'proj-1',
    conversationId: null,
    purpose: 'recurring',
    title: 'Morning check',
    prompt: 'Review @package.json and run checks',
    spec: { kind: 'daily', time: '09:30', weekdays: [1, 3, 5] },
    mode: 'agent',
    status: 'active',
    createdBy: 'user',
    depth: 0,
    approvalId: null,
    nextRunAt: 1_700_050_000_000,
    lastRunAt: null,
    lastMessageId: null,
    lastStatus: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    revision: 0,
    ...overrides
  }
}

describe('ChatApprovalCard', () => {
  const noop = () => {}

  it('visually separates aIDE preview and quoted Agent reason without raw HTML injection', () => {
    const html = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({
          preview: 'git push origin main',
          reason: '<script>alert(1)</script> Ship release'
        }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(html).toContain('data-section="aide-preview"')
    expect(html).toContain('aIDE preview')
    expect(html).toContain('Computed by aIDE')
    expect(html).toContain('git push origin main')
    expect(html).toContain('data-section="agent-reason"')
    expect(html).toContain('Agent&#x27;s reason')
    expect(html).toContain('<blockquote')
    expect(html).not.toContain('<script>')
  })

  it('disables Approve/Reject while submitting and on uncertain request error with Reload status button', () => {
    const submittingHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval(),
        pendingAction: { kind: 'approve', submitting: true, uncertain: false, error: null },
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(submittingHtml).toContain('Approving…')
    expect(submittingHtml).toMatch(/disabled=""[^>]*>.*Approving…/)

    const errorHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval(),
        pendingAction: { kind: 'approve', submitting: false, uncertain: true, error: 'IPC disconnected' },
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(errorHtml).toContain('IPC disconnected')
    expect(errorHtml).toContain('Reload status')
    expect(errorHtml).toContain('Approve and Reject stay disabled')
    expect(errorHtml).toMatch(/disabled=""[^>]*>.*Approve/)
  })

  it('renders approved waiting state, running output, and final/stale/expired explanations', () => {
    const approvedHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({ status: 'approved' }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(approvedHtml).toContain('Waiting for executor')
    expect(approvedHtml).toContain('Waiting for the aIDE executor')

    const runningHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({ status: 'running', result: 'Uploading artifacts...' }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(runningHtml).toContain('Uploading artifacts...')
    expect(runningHtml).toContain('executing this approved action')

    const staleHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({ status: 'stale', result: 'The approved state changed.' }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(staleHtml).toContain('Stale')
    expect(staleHtml).toContain('The approved state changed.')

    const expiredHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({ status: 'expired' }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(expiredHtml).toContain('Expired')
    expect(expiredHtml).toContain('72 hours')

    const failedHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({ status: 'failed', result: 'Interrupted by app restart' }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(failedHtml).toContain('Interrupted by app restart')
    expect(failedHtml).toContain('never retried automatically')

    const succeededHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({ status: 'succeeded', result: 'Pushed 2 commits' }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(succeededHtml).toContain('Executed by aIDE.')
    expect(succeededHtml).toContain('Pushed 2 commits')

    const rejectedHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({ status: 'rejected', result: 'Wait for QA first' }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(rejectedHtml).toContain('Rejected by you.')
    expect(rejectedHtml).toContain('Wait for QA first')
  })

  it('renders MCP approval kinds with required password input for bearer/header and Agent-mode warning', () => {
    const bearerHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({
          title: 'Connect GitHub MCP',
          action: {
            kind: 'mcp_add',
            name: 'github',
            transport: 'http',
            url: 'https://api.githubcopilot.com/mcp/',
            auth: { kind: 'bearer' },
            enableForProject: true,
            allowAgent: true
          },
          preview: 'Add MCP server: github\nAuth: bearer'
        }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(bearerHtml).toContain('Add MCP server')
    expect(bearerHtml).toContain('type="password"')
    expect(bearerHtml).toContain('Token for github')
    expect(bearerHtml).toContain('without aIDE approval')
    expect(bearerHtml).toMatch(/disabled=""[^>]*>.*Approve/)

    const enableHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({
          action: { kind: 'mcp_enable', serverId: 'srv-1', allowAgent: true },
          preview: 'Enable MCP server: github'
        }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(enableHtml).toContain('Enable MCP server')
    expect(enableHtml).not.toContain('type="password"')
    expect(enableHtml).toContain('without aIDE approval')

    const disableHtml = renderToStaticMarkup(
      createElement(ChatApprovalCard, {
        approval: makeApproval({
          action: { kind: 'mcp_disable', serverId: 'srv-1' },
          preview: 'Disable MCP server: github'
        }),
        onApprove: noop,
        onReject: noop,
        onReload: noop
      })
    )
    expect(disableHtml).toContain('Disable MCP server')
    expect(disableHtml).not.toContain('type="password"')
  })
})

describe('ChatSchedules', () => {
  const baseProps = {
    projectId: 'proj-1',
    projectChatMode: 'agent' as const,
    loading: false,
    error: null,
    creating: false,
    pendingIds: {},
    chatBusy: false,
    tasks: {},
    onCreate: vi.fn(async () => makeSchedule()),
    onUpdate: vi.fn(async () => makeSchedule()),
    onRemove: vi.fn(async () => {}),
    onRunNow: vi.fn(async () => {}),
    onOpenApproval: vi.fn(),
    onOpenTask: vi.fn()
  }

  it('renders open-and-awake note, local timezone on daily schedules, pending approval link, follow-ups cancel, and FileMentionTextarea', () => {
    const tz = localTimeZoneLabel()
    const html = renderToStaticMarkup(
      createElement(ChatSchedules, {
        ...baseProps,
        initialFormOpen: true,
        schedules: [
          makeSchedule({ id: 's-active', title: 'Morning check', status: 'active' }),
          makeSchedule({
            id: 's-pending',
            title: 'Agent nightly audit',
            status: 'pending_approval',
            createdBy: 'agent',
            approvalId: 'appr-99'
          }),
          makeSchedule({
            id: 'f-1',
            purpose: 'follow_up',
            title: 'Review task outcome',
            spec: { kind: 'onTaskSettled', taskId: 'task-42', startedAt: 100 },
            status: 'active',
            createdBy: 'system'
          })
        ]
      })
    )

    expect(html).toContain('Runs only while aIDE is open and awake.')
    expect(html).toContain(tz)
    expect(html).toContain('Review approval')
    expect(html).toContain('Run now')
    expect(html).toContain('Run now keeps saved cadence')
    expect(html).toContain('Upcoming follow-ups (1)')
    expect(html).toContain('Cancel follow-up')
    // FileMentionTextarea sets role="combobox" and aria-autocomplete="list" on the prompt textarea.
    expect(html).toContain('role="combobox"')
    expect(html).toContain('aria-autocomplete="list"')
  })

  it('preserves unchanged once specs with non-zero seconds/ms and unsorted daily weekdays when editing schedule text', () => {
    // Past-due once schedule (already due while chat is busy) with non-zero seconds and ms.
    const dueAt = new Date(2026, 10, 22, 10, 15, 42, 345).getTime()
    const nowAfterDue = dueAt + 60_000
    const dueOnce = makeSchedule({
      id: 'once-due',
      title: 'Original once',
      prompt: 'Old prompt',
      spec: { kind: 'once', at: dueAt }
    })
    const editDue = { ...formFromSchedule(dueOnce), title: 'Updated once title', prompt: 'Updated prompt' }
    const duePatch = prepareScheduleUpdate(editDue, nowAfterDue)
    expect(duePatch).toEqual({ title: 'Updated once title', prompt: 'Updated prompt', mode: 'agent' })
    expect('spec' in duePatch).toBe(false)

    // Future once schedule with non-zero seconds/ms omits spec when only title changes.
    const futureAt = new Date(2026, 10, 22, 18, 30, 55, 789).getTime()
    const nowBeforeFuture = futureAt - 3_600_000
    const futureOnce = makeSchedule({ id: 'once-future', spec: { kind: 'once', at: futureAt } })
    const editFutureTitle = { ...formFromSchedule(futureOnce), title: 'Renamed' }
    expect('spec' in prepareScheduleUpdate(editFutureTitle, nowBeforeFuture)).toBe(false)

    // Changing the minute on a once schedule validates future time and sends the new spec.
    const pastMinute = toLocalDateTimeInput(nowBeforeFuture - 120_000)
    expect(() => prepareScheduleUpdate({ ...formFromSchedule(futureOnce), onceAt: pastMinute }, nowBeforeFuture)).toThrow(
      /must be in the future/
    )
    const laterMinute = toLocalDateTimeInput(futureAt + 300_000)
    const changedOncePatch = prepareScheduleUpdate({ ...formFromSchedule(futureOnce), onceAt: laterMinute }, nowBeforeFuture)
    expect(changedOncePatch.spec).toEqual({ kind: 'once', at: new Date(laterMinute).getTime() })

    // Daily schedule with unsorted weekdays omits spec when unchanged, includes sorted spec when edited.
    const dailyUnsorted = makeSchedule({
      id: 'daily-1',
      spec: { kind: 'daily', time: '09:30', weekdays: [5, 1, 3] }
    })
    expect('spec' in prepareScheduleUpdate({ ...formFromSchedule(dailyUnsorted), title: 'Renamed daily' })).toBe(false)
    const editedDaysPatch = prepareScheduleUpdate({ ...formFromSchedule(dailyUnsorted), weekdays: [4, 2] })
    expect(editedDaysPatch.spec).toEqual({ kind: 'daily', time: '09:30', weekdays: [2, 4] })
  })
})

describe('ChatView sections, dialogs, and ProjectSettings controls', () => {
  it('renders mode/source badges, Actions on failed turns, Changed files with truncation, and Undo failure', () => {
    const html = renderToStaticMarkup(
      createElement(ChatMessageCard, {
        message: makeMessage({
          status: 'failed',
          mode: 'agent',
          source: 'watch',
          approvalId: 'appr-2',
          error: 'Build failed after edit',
          actions: [{ ts: 1, tool: 'create_task', ok: true, summary: 'Created fix task', taskId: 't-1' }],
          changes: [{ repo: 'app', path: 'src/index.ts', status: 'modified' }],
          changesTruncated: true,
          undoable: true
        }),
        tasks: {},
        approvals: [],
        approvalActions: {},
        reloadingApprovals: false,
        highlightedApprovalId: null,
        undoBusy: false,
        undoing: false,
        undoError: 'HEAD moved since checkpoint',
        onOpenTask: () => {},
        onJumpApproval: () => {},
        onOpenSchedules: () => {},
        onRequestUndo: () => {},
        onApprove: () => {},
        onReject: () => {},
        onReloadApproval: () => {}
      })
    )

    expect(html).toContain('Agent')
    expect(html).toContain('Watch')
    expect(html).toContain('After approval')
    expect(html).toContain('data-section="chat-actions"')
    expect(html).toContain('create_task')
    expect(html).toContain('Created fix task')
    expect(html).toContain('Changed files (1+)')
    expect(html).toContain('list truncated')
    expect(html).toContain('app/src/index.ts')
    expect(html).toContain('Undo failed: HEAD moved since checkpoint')
  })

  it('renders disabled mode toggle during running/finalizing turn, scope/limits confirmation, Undo paths, Clear notice, and orphan approvals', () => {
    const toggleHtml = renderToStaticMarkup(
      createElement(ChatModeToggle, {
        mode: 'consult',
        disabled: true,
        busyReason: 'Wait for finalizing turn',
        onSelect: () => {}
      })
    )
    expect(toggleHtml).toContain('disabled=""')

    const agentDialogHtml = renderToStaticMarkup(
      createElement(AgentModeConfirmDialog, {
        open: true,
        project: PROJECT,
        saving: false,
        onCancel: () => {},
        onConfirm: () => {}
      })
    )
    expect(agentDialogHtml).toContain('/workspace/alpha')
    expect(agentDialogHtml).toContain('app, web')
    expect(agentDialogHtml).toContain('Real limits of protection')
    expect(agentDialogHtml).toContain('intentionally malicious code')
    expect(agentDialogHtml).toContain('investigates failed tasks only')
    expect(agentDialogHtml).toContain('normal board review and needs-input flows are ignored')

    const clearDialogHtml = renderToStaticMarkup(
      createElement(ClearConfirmDialog, {
        open: true,
        pendingApprovalCount: 2,
        scheduleCount: 1,
        onCancel: () => {},
        onConfirm: () => {}
      })
    )
    expect(clearDialogHtml).toContain('Saved schedules and upcoming follow-ups are kept (1 active)')
    expect(clearDialogHtml).toContain('Approval requests and execution history are kept (2 pending)')

    const undoDialogHtml = renderToStaticMarkup(
      createElement(UndoConfirmDialog, {
        open: true,
        message: makeMessage({
          changesTruncated: true,
          changes: [
            { repo: 'app', path: 'src/a.ts', status: 'modified' },
            { repo: '.', path: 'new.txt', status: 'added' }
          ]
        }),
        undoing: false,
        onCancel: () => {},
        onConfirm: () => {}
      })
    )
    expect(undoDialogHtml).toContain('app/src/a.ts')
    expect(undoDialogHtml).toContain('new.txt')
    expect(undoDialogHtml).toContain('Remove added file')
    expect(undoDialogHtml).toContain('Restore previous version')
    expect(undoDialogHtml).toContain('additional files recorded in this turn')

    const barHtml = renderToStaticMarkup(
      createElement(PendingApprovalsBar, {
        pending: [makeApproval()],
        active: [makeApproval()],
        onJump: () => {}
      })
    )
    expect(barHtml).toContain('1 approval waiting for your decision')
    expect(barHtml).toContain('Push main to origin')

    const orphanHtml = renderToStaticMarkup(
      createElement(OrphanApprovalsSection, {
        approvals: [makeApproval({ id: 'orphan-1', messageId: 'deleted-msg' })],
        approvalActions: {},
        reloadingApprovals: false,
        highlightedApprovalId: null,
        onApprove: () => {},
        onReject: () => {},
        onReload: () => {}
      })
    )
    expect(orphanHtml).toContain('Unanchored approvals')
    expect(orphanHtml).toContain('From cleared chat')
    expect(orphanHtml).toContain('Push main to origin')
  })

  it('keeps Stop available for autonomous running turns and renders orphan approvals in ChatView after clear', () => {
    const emptySnapshot: ChatSnapshot = {
      conversationId: null,
      conversations: [],
      messages: [],
      activeMessageId: null,
      activeConversationId: null
    }
    const api: ChatStoreApi = {
      chat: {
        conversations: vi.fn(async () => []),
        createConversation: vi.fn(async () => makeConversation()),
        deleteConversation: vi.fn(async () => emptySnapshot),
        history: vi.fn(async () => emptySnapshot),
        send: vi.fn(async () => emptySnapshot),
        attachmentData: vi.fn(async () => ''),
        cancel: vi.fn(async () => {}),
        agentAvailability: vi.fn(async () => ({ available: true })),
        clear: vi.fn(async () => emptySnapshot),
        schedules: vi.fn(async () => []),
        createSchedule: vi.fn(async () => makeSchedule()),
        updateSchedule: vi.fn(async () => makeSchedule()),
        removeSchedule: vi.fn(async () => {}),
        runScheduleNow: vi.fn(async () => emptySnapshot),
        approvals: vi.fn(async () => []),
        approve: vi.fn(async () => makeApproval({ status: 'approved' })),
        reject: vi.fn(async () => makeApproval({ status: 'rejected' })),
        undoTurn: vi.fn(async () => makeMessage()),
        setViewState: vi.fn(async () => {})
      },
      on: {
        chatChanged: () => () => {},
        chatCleared: () => () => {},
        chatConversationChanged: () => () => {},
        chatConversationRemoved: () => () => {},
        chatScheduleChanged: () => () => {},
        chatScheduleRemoved: () => () => {},
        chatApprovalChanged: () => () => {},
        openChat: () => () => {}
      }
    }
    const chat = createChatStore(api)
    const conv1 = makeConversation({ id: 'conv-1', title: 'Alpha thread', messageCount: 1 })
    const conv2 = makeConversation({ id: 'conv-2', title: 'Beta thread', messageCount: 2 })
    chat.store.setState({
      projects: {
        [PROJECT.id]: {
          ...EMPTY_CHAT,
          conversations: [conv1, conv2],
          activeConversationId: 'conv-1',
          runningConversationId: 'conv-1',
          messages: [
            makeMessage({ id: 'auto-1', conversationId: 'conv-1', status: 'running', source: 'schedule', mode: 'agent', content: '' })
          ],
          activeMessageId: 'auto-1',
          approvals: [makeApproval({ id: 'orphan-after-clear', conversationId: null, messageId: 'cleared-msg' })],
          loading: false,
          loaded: true,
          connectEpoch: 1,
          historySyncedEpoch: 1,
          schedulesLoading: false,
          schedulesLoaded: true,
          approvalsLoading: false,
          approvalsLoaded: true,
          approvalsSyncedEpoch: 1
        }
      },
      focusApproval: null
    })
    // React's renderToStaticMarkup reads Zustand's getInitialState() as the server snapshot.
    chat.store.getInitialState = chat.store.getState

    const html = renderToStaticMarkup(createElement(ChatView, { project: PROJECT, chatStore: chat }))
    expect(html).toContain('Autonomous Scheduled turn is running')
    expect(html).toContain('Stop')
    expect(html).toMatch(/aria-label="Chat mode"[^>]*>.*disabled=""/)
    expect(html).toContain('Unanchored approvals')
    expect(html).toContain('Push main to origin')
    expect(html).toContain('Conversations')
    expect(html).toContain('Alpha thread')
    expect(html).toContain('Beta thread')

    // Viewing conv-2 while conv-1 is running shows the running-in-other-conversation banner and disables Send.
    chat.store.setState({
      projects: {
        [PROJECT.id]: {
          ...EMPTY_CHAT,
          conversations: [conv1, conv2],
          activeConversationId: 'conv-2',
          runningConversationId: 'conv-1',
          activeMessageId: 'auto-1',
          messages: [makeMessage({ id: 'msg-2', conversationId: 'conv-2', content: 'Older reply' })],
          approvals: [],
          loading: false,
          loaded: true,
          connectEpoch: 1,
          historySyncedEpoch: 1,
          schedulesLoading: false,
          schedulesLoaded: true,
          approvalsLoading: false,
          approvalsLoaded: true,
          approvalsSyncedEpoch: 1
        }
      },
      focusApproval: null
    })
    const otherConvHtml = renderToStaticMarkup(createElement(ChatView, { project: PROJECT, chatStore: chat }))
    expect(otherConvHtml).toContain('Another conversation is running: Alpha thread')
    expect(otherConvHtml).toContain('Switch to running')
    expect(otherConvHtml).toContain('Wait for the running conversation to finish')

    // While history is still loading (approvals arrived first), do not flash anchored approvals as orphans.
    chat.store.setState({
      projects: {
        [PROJECT.id]: {
          ...EMPTY_CHAT,
          messages: [],
          approvals: [makeApproval({ id: 'anchored-pending', conversationId: 'conv-1', messageId: 'msg-not-loaded-yet' })],
          loading: true,
          loaded: false,
          connectEpoch: 2,
          historySyncedEpoch: 1,
          approvalsLoading: false,
          approvalsLoaded: true,
          approvalsSyncedEpoch: 2
        }
      },
      focusApproval: null
    })
    const loadingHtml = renderToStaticMarkup(createElement(ChatView, { project: PROJECT, chatStore: chat }))
    expect(loadingHtml).not.toContain('Unanchored approvals')
    expect(loadingHtml).not.toContain('From cleared chat')
  })

  it('renders ConversationsSidebar badges/busy state and DeleteConversationConfirmDialog copy', () => {
    const sidebarHtml = renderToStaticMarkup(
      createElement(ConversationsSidebar, {
        conversations: [
          makeConversation({ id: 'c1', title: 'Running work', messageCount: 4 }),
          makeConversation({ id: 'c2', title: '', messageCount: 0 })
        ],
        activeConversationId: 'c1',
        runningConversationId: 'c1',
        pendingCountByConversation: new Map([['c1', 2]]),
        loading: false,
        creating: false,
        isBusy: (id) => id === 'c1',
        onSelect: () => {},
        onCreate: () => {},
        onRequestDelete: () => {}
      })
    )
    expect(sidebarHtml).toContain('Conversations')
    expect(sidebarHtml).toContain('New')
    expect(sidebarHtml).toContain('Running work')
    expect(sidebarHtml).toContain('New conversation')
    expect(sidebarHtml).toContain('4 msgs')
    expect(sidebarHtml).toContain('2 pending approvals')
    expect(sidebarHtml).toMatch(/aria-label="Delete Running work"[^>]*disabled=""/)
    expect(sidebarHtml).not.toMatch(/aria-label="Delete New conversation"[^>]*disabled=""/)

    const deleteDialogHtml = renderToStaticMarkup(
      createElement(DeleteConversationConfirmDialog, {
        open: true,
        conversation: makeConversation({ title: 'Release notes' }),
        deleting: false,
        onCancel: () => {},
        onConfirm: () => {}
      })
    )
    expect(deleteDialogHtml).toContain('Delete conversation?')
    expect(deleteDialogHtml).toContain('Release notes')
    expect(deleteDialogHtml).toContain('Other conversations, tasks on the board, and saved schedules remain intact.')
    expect(deleteDialogHtml).toContain('standalone Approvals list')
  })

  it('defaults Watch ON only in Agent mode and disables it in Consult mode in ProjectSettings', () => {
    expect(effectiveAgentWatch(undefined, undefined)).toBe(false)
    expect(effectiveAgentWatch('consult', undefined)).toBe(false)
    expect(effectiveAgentWatch('consult', true)).toBe(false)
    expect(effectiveAgentWatch('agent', undefined)).toBe(true)
    expect(effectiveAgentWatch('agent', true)).toBe(true)
    expect(effectiveAgentWatch('agent', false)).toBe(false)

    const consultHtml = renderToStaticMarkup(
      createElement(ChatSettingsControls, {
        projectPath: '/workspace/alpha',
        savedChatMode: 'consult',
        chatMode: 'consult',
        agentWatch: undefined,
        onChatModeChange: () => {},
        onAgentWatchChange: () => {}
      })
    )
    expect(consultHtml).toMatch(/type="checkbox"[^>]*disabled=""/)
    expect(consultHtml).not.toMatch(/type="checkbox"[^>]*checked=""/)

    const agentHtml = renderToStaticMarkup(
      createElement(ChatSettingsControls, {
        projectPath: '/workspace/alpha',
        savedChatMode: 'agent',
        chatMode: 'agent',
        agentWatch: undefined,
        onChatModeChange: () => {},
        onAgentWatchChange: () => {}
      })
    )
    expect(agentHtml).toMatch(/type="checkbox"[^>]*checked=""/)
    expect(agentHtml).not.toMatch(/type="checkbox"[^>]*disabled=""/)
    expect(agentHtml).toContain('/workspace/alpha')
    expect(agentHtml).toContain('Watch for task failures automatically')
    expect(agentHtml).toContain('Normal review and needs-input flows are ignored.')

    const busySwitchHtml = renderToStaticMarkup(
      createElement(ChatSettingsControls, {
        projectPath: '/workspace/alpha',
        savedChatMode: 'agent',
        chatMode: 'consult',
        agentWatch: undefined,
        modeDisabled: true,
        onChatModeChange: () => {},
        onAgentWatchChange: () => {}
      })
    )
    expect(busySwitchHtml).toMatch(/<select[^>]*disabled=""/)
    expect(busySwitchHtml).toContain('Existing pending approvals are not approved or cancelled.')
  })
})
