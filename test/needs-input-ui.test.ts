import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Run, RunEvent, Task } from '../src/shared/types'

const { mockUseTaskRuns } = vi.hoisted(() => ({
  mockUseTaskRuns: vi.fn((): { runs: Run[]; events: Record<string, RunEvent[]> } => ({ runs: [], events: {} }))
}))

vi.mock('@/lib/cn', async () => await import('../src/renderer/src/lib/cn'))
vi.mock('@/lib/format', async () => await import('../src/renderer/src/lib/format'))
vi.mock('@/components/ui', async () => await import('../src/renderer/src/components/ui/index'))
vi.mock('@/components/Markdown', async () => await import('../src/renderer/src/components/Markdown'))
vi.mock('@/components/FileMentionTextarea', async () => await import('../src/renderer/src/components/FileMentionTextarea'))
vi.mock('@/components/ImageAttachments', async () => await import('../src/renderer/src/components/ImageAttachments'))
vi.mock('@/features/task/useTaskRuns', () => ({ useTaskRuns: mockUseTaskRuns }))
vi.mock('../src/renderer/src/features/task/useTaskRuns', () => ({ useTaskRuns: mockUseTaskRuns }))
vi.mock('@/store/useStore', () => ({
  useStore: (selector: (s: unknown) => unknown) => selector({ models: [], set: vi.fn(), tasks: {} })
}))
vi.mock('../src/renderer/src/store/useStore', () => ({
  useStore: (selector: (s: unknown) => unknown) => selector({ models: [], set: vi.fn(), tasks: {} })
}))

import {
  isTaskPermissionRequest,
  needsInputPreview,
  parseQuestionSystemEvent,
  resolveNeedsInputQuestion,
  splitNeedsInputText,
  stripNeedsInputTags
} from '../src/renderer/src/features/task/needsInput'
import { NeedsInputPanel } from '../src/renderer/src/features/task/NeedsInputPanel'
import { Timeline } from '../src/renderer/src/features/task/Timeline'
import { RunStateBadge } from '../src/renderer/src/components/ui/index'
import { TaskCardView } from '../src/renderer/src/features/board/TaskCard'

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: 'proj-1',
    title: 'Enable OpenRouter Models',
    description: 'Support OpenRouter in chat and workers',
    column: 'in_progress',
    order: 0,
    mode: 'implement',
    repo: 'application',
    branch: 'aide/openrouter',
    worktreePath: '/tmp/wt',
    appliedCommit: null,
    documentPath: null,
    parentId: null,
    skipReview: false,
    direct: false,
    agentGuard: false,
    dispatchPlan: null,
    attachments: [],
    runState: 'needs_input',
    statusText: 'Which option do you prefer?',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides
  }
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    taskId: 'task-1',
    role: 'orchestrator',
    provider: 'claude',
    model: 'claude-sonnet-4-6',
    startedAt: 1000,
    endedAt: 2000,
    status: 'succeeded',
    ...overrides
  }
}

function makeEvent(id: number, event: RunEvent['event'], runId = 'run-1'): RunEvent {
  return { id, runId, ts: 1000 + id, event }
}

beforeEach(() => {
  mockUseTaskRuns.mockReturnValue({ runs: [], events: {} })
})

describe('needsInput helpers', () => {
  it('splits trailing follow-up and plan revision requests using the last delimiter', () => {
    expect(splitNeedsInputText(null)).toEqual({ question: '', contextLabel: null, contextText: null })
    expect(splitNeedsInputText('  ')).toEqual({ question: '', contextLabel: null, contextText: null })

    expect(
      splitNeedsInputText('Which option?\n\nFollow-up request: Keep dark mode')
    ).toEqual({
      question: 'Which option?',
      contextLabel: 'Follow-up request',
      contextText: 'Keep dark mode'
    })

    expect(
      splitNeedsInputText('Earlier note\n\nFollow-up request: inline mention\n\nShould we proceed?\n\nPlan revision request: Add tests')
    ).toEqual({
      question: 'Earlier note\n\nFollow-up request: inline mention\n\nShould we proceed?',
      contextLabel: 'Plan revision request',
      contextText: 'Add tests'
    })

    expect(splitNeedsInputText('Only question\n\nFollow-up request:   ')).toEqual({
      question: 'Only question',
      contextLabel: null,
      contextText: null
    })
  })

  it('parses Question for you system events and strips needs_input tags', () => {
    expect(parseQuestionSystemEvent('Plan: do work')).toBeNull()
    expect(parseQuestionSystemEvent('Question for you:   ')).toBeNull()
    expect(parseQuestionSystemEvent('Question for you: ### Title\n\nPick one')).toBe('### Title\n\nPick one')

    expect(stripNeedsInputTags('Intro\n\n<needs_input>\n### Heading\n\n- **A**\n</needs_input>')).toBe(
      'Intro\n\n### Heading\n\n- **A**'
    )
    expect(stripNeedsInputTags('<needs_input>Streaming question')).toBe('Streaming question')
    expect(stripNeedsInputTags('<needs_input kind="permission">Can I install zod?</needs_input>')).toBe(
      'Can I install zod?'
    )
    expect(stripNeedsInputTags('<needs_input kind="permission">Can I install')).toBe('Can I install')
  })

  it('creates clean bounded plain-text previews without raw markdown or suffixes', () => {
    const raw = [
      '### Why OpenRouter fails in `VERIFIED_PROFILES`',
      '',
      '1. **Option 1** — see [the docs](https://example.com) for details.',
      '2. *Option 2* — relaxed mode.',
      '',
      'Follow-up request: Make it work everywhere'
    ].join('\n')

    expect(needsInputPreview(raw, 200)).toBe(
      'Why OpenRouter fails in VERIFIED_PROFILES Option 1 — see the docs for details. Option 2 — relaxed mode.'
    )
    expect(needsInputPreview(raw, 40)).toBe('Why OpenRouter fails in VERIFIED_PROFIL…')
  })

  it('recovers legacy 1,000-char truncated orchestrator questions from latest run system events', () => {
    const fullQuestion = `### Detailed question\n\n${'Segment of explanation. '.repeat(60)}\n\nPlease choose Option 1 or Option 2.`
    const legacyTruncated = fullQuestion.slice(0, 1000)
    const runs = [
      makeRun({ id: 'run-old', role: 'orchestrator' }),
      makeRun({ id: 'run-new', role: 'orchestrator' })
    ]
    const events: Record<string, RunEvent[]> = {
      'run-old': [makeEvent(1, { type: 'system', text: 'Question for you: Stale question' }, 'run-old')],
      'run-new': [makeEvent(2, { type: 'system', text: `Question for you: ${fullQuestion}` }, 'run-new')]
    }

    const resolved = resolveNeedsInputQuestion(
      { runState: 'needs_input', statusText: legacyTruncated },
      runs,
      events
    )
    expect(resolved.question).toBe(fullQuestion)
    expect(resolved.askerRole).toBe('orchestrator')
  })

  it('recovers legacy truncated questions from grouped Gemini <needs_input> deltas and ignores stale earlier runs', () => {
    const fullWorkerQuestion = `### Worker question\n\n${'Chunked reasoning text. '.repeat(55)}\n\nConfirm path?`
    const legacyTruncated = fullWorkerQuestion.slice(0, 1000)
    const runs = [
      makeRun({ id: 'run-1', role: 'orchestrator' }),
      makeRun({ id: 'run-2', role: 'worker', provider: 'gemini' })
    ]
    const splitAt = Math.floor(fullWorkerQuestion.length / 2)
    const events: Record<string, RunEvent[]> = {
      'run-1': [makeEvent(1, { type: 'system', text: 'Question for you: Old orchestrator question' }, 'run-1')],
      'run-2': [
        makeEvent(2, { type: 'text', text: `<needs_input>${fullWorkerQuestion.slice(0, splitAt)}` }, 'run-2'),
        makeEvent(3, { type: 'text', text: `${fullWorkerQuestion.slice(splitAt)}</needs_input>` }, 'run-2')
      ]
    }

    const resolved = resolveNeedsInputQuestion(
      { runState: 'needs_input', statusText: legacyTruncated },
      runs,
      events
    )
    expect(resolved.question).toBe(fullWorkerQuestion)
    expect(resolved.askerRole).toBe('worker')
  })

  it('does not surface stale questions from older runs when latest run has no question event', () => {
    const runs = [
      makeRun({ id: 'run-1', role: 'orchestrator' }),
      makeRun({ id: 'run-2', role: 'worker' })
    ]
    const events: Record<string, RunEvent[]> = {
      'run-1': [makeEvent(1, { type: 'system', text: 'Question for you: Stale question from run 1' }, 'run-1')],
      'run-2': [makeEvent(2, { type: 'text', text: 'Working on it' }, 'run-2')]
    }

    const resolved = resolveNeedsInputQuestion(
      { runState: 'needs_input', statusText: 'Current short question' },
      runs,
      events
    )
    expect(resolved.question).toBe('Current short question')
    expect(resolved.askerRole).toBe('worker')
  })

  it('keeps Q2 clean on multi-turn follow-up and plan-revision clarifications without leaking nested You asked history', () => {
    const q1 = 'Which provider should be default?'
    const q2 = 'Should fallback stay enabled when that provider is rate-limited?'
    const followUpStatus = `${q2}\n\nFollow-up request: You asked:\n${q1}\n\nFollow-up request: Add OpenRouter support\n\nThe user answered:\nOpenRouter`

    const splitFollowUp = splitNeedsInputText(followUpStatus)
    expect(splitFollowUp).toEqual({
      question: q2,
      contextLabel: 'Follow-up request',
      contextText: `You asked:\n${q1}\n\nFollow-up request: Add OpenRouter support\n\nThe user answered:\nOpenRouter`
    })
    expect(needsInputPreview(followUpStatus, 180)).toBe(q2)

    const planRevisionStatus = `${q2}\n\nPlan revision request: You asked:\n${q1}\n\nPlan revision request: Include migration notes\n\nThe user answered:\nAnthropic`
    expect(splitNeedsInputText(planRevisionStatus)).toEqual({
      question: q2,
      contextLabel: 'Plan revision request',
      contextText: `You asked:\n${q1}\n\nPlan revision request: Include migration notes\n\nThe user answered:\nAnthropic`
    })

    const q2WithInlineExample = `${q2}\n\nExample marker:\n\nFollow-up request: inline sample`
    const statusWithInline = `${q2WithInlineExample}\n\nFollow-up request: Custom context without You asked prefix`
    const resolvedFromRun = resolveNeedsInputQuestion(
      { runState: 'needs_input', statusText: statusWithInline },
      [makeRun({ id: 'run-2', role: 'orchestrator' })],
      {
        'run-2': [makeEvent(1, { type: 'system', text: `Question for you: ${q2WithInlineExample}` }, 'run-2')]
      }
    )
    expect(resolvedFromRun).toEqual({
      question: q2WithInlineExample,
      contextLabel: 'Follow-up request',
      contextText: 'Custom context without You asked prefix',
      askerRole: 'orchestrator',
      kind: 'question'
    })
  })

  it('resolves permission kind with explicit precedence, Gemini chunked deltas, and conservative fallback', () => {
    // 1. Explicit needsInputKind wins over text heuristics.
    expect(
      resolveNeedsInputQuestion(
        { runState: 'needs_input', needsInputKind: 'permission', statusText: 'Proceed with deploy?' },
        [],
        {}
      ).kind
    ).toBe('permission')
    expect(
      resolveNeedsInputQuestion(
        { runState: 'needs_input', needsInputKind: 'question', statusText: 'Can I run migrations?' },
        [],
        {}
      ).kind
    ).toBe('question')

    // 2. Legacy/null needsInputKind recovers permission from chunked Gemini <needs_input kind="permission"> deltas.
    const runs = [makeRun({ id: 'r-gem', role: 'worker', provider: 'gemini' })]
    const events: Record<string, RunEvent[]> = {
      'r-gem': [
        makeEvent(1, { type: 'text', text: '<needs_input kind="permission">Can I install ' }, 'r-gem'),
        makeEvent(2, { type: 'text', text: 'the `zod` package?</needs_input>' }, 'r-gem')
      ]
    }
    const recovered = resolveNeedsInputQuestion(
      { runState: 'needs_input', needsInputKind: null, statusText: 'Can I install the `zod` package?' },
      runs,
      events
    )
    expect(recovered.kind).toBe('permission')
    expect(recovered.question).toBe('Can I install the `zod` package?')
    expect(recovered.askerRole).toBe('worker')

    // 3. Fallback heuristic on plain statusText: positive vs negative.
    expect(
      resolveNeedsInputQuestion(
        { runState: 'needs_input', needsInputKind: null, statusText: 'Can I run migrations?' },
        [],
        {}
      ).kind
    ).toBe('permission')
    expect(
      resolveNeedsInputQuestion(
        { runState: 'needs_input', needsInputKind: null, statusText: 'Can I use Postgres or SQLite?' },
        [],
        {}
      ).kind
    ).toBe('question')

    // Lightweight task-only helper matches for TaskCard/TaskDrawer.
    expect(isTaskPermissionRequest({ runState: 'needs_input', needsInputKind: 'permission', statusText: 'Proceed?' })).toBe(true)
    expect(isTaskPermissionRequest({ runState: 'needs_input', needsInputKind: 'question', statusText: 'Can I run?' })).toBe(false)
    expect(isTaskPermissionRequest({ runState: 'idle', needsInputKind: 'permission', statusText: 'Can I run?' })).toBe(false)
  })
})

describe('NeedsInputPanel', () => {
  it('renders formatted Markdown, separated follow-up context, role badge, and Send answer button', () => {
    const question = [
      '### Why OpenRouter isn’t working',
      '',
      'OpenRouter models **already work** in `Consult` chat.',
      '',
      '1. **Option 1** — strict guard',
      '2. **Option 2** — opt-in toggle',
      '',
      'Follow-up request: Enable OpenRouter for workers'
    ].join('\n')

    const html = renderToStaticMarkup(
      createElement(NeedsInputPanel, {
        task: makeTask({ statusText: question }),
        runs: [makeRun({ role: 'orchestrator' })],
        events: {}
      })
    )

    expect(html).toContain('The agent needs your answer')
    expect(html).toContain('Orchestrator')
    expect(html).toContain('<h3>Why OpenRouter isn’t working</h3>')
    expect(html).toContain('<strong>already work</strong>')
    expect(html).toContain('<code>Consult</code>')
    expect(html).toContain('<ol>')
    expect(html).not.toContain('### Why OpenRouter')
    expect(html).not.toContain('**already work**')
    expect(html).toContain('Follow-up request')
    expect(html).toContain('Enable OpenRouter for workers')
    expect(html).toContain('Your answer')
    expect(html).toContain('Send answer')
  })

  it('recovers legacy truncated questions in the rendered panel and adapts copy for plan tasks', () => {
    const fullQuestion = `### Planner check\n\n${'Long architectural detail. '.repeat(55)}\n\nWhich store?`
    const html = renderToStaticMarkup(
      createElement(NeedsInputPanel, {
        task: makeTask({ mode: 'plan', statusText: fullQuestion.slice(0, 1000) }),
        runs: [makeRun({ id: 'r1', role: 'orchestrator' })],
        events: {
          r1: [makeEvent(1, { type: 'text', text: `<needs_input>${fullQuestion}</needs_input>` }, 'r1')]
        }
      })
    )

    expect(html).toContain('The planner needs your answer')
    expect(html).toContain('<h3>Planner check</h3>')
    expect(html).toContain('Which store?')
    expect(html).not.toContain('>Orchestrator<')

    const dockedHtml = renderToStaticMarkup(
      createElement(NeedsInputPanel, {
        task: makeTask({ mode: 'plan', statusText: 'Short question' }),
        layout: 'docked',
        runs: [],
        events: {}
      })
    )
    expect(dockedHtml).toContain('min-h-0 overflow-y-auto')
    expect(dockedHtml).not.toContain('max-h-[40vh]')
  })

  it('renders permission heading, Yes/No buttons, and hides custom textarea by default', () => {
    const html = renderToStaticMarkup(
      createElement(NeedsInputPanel, {
        task: makeTask({
          needsInputKind: 'permission',
          statusText: 'Can I install `zod`?'
        }),
        runs: [makeRun({ role: 'worker' })],
        events: {}
      })
    )

    expect(html).toContain('The worker is asking for permission')
    expect(html).toContain('Worker')
    expect(html).toContain('Can I install <code>zod</code>?')
    expect(html).toContain('Yes, I allow it')
    expect(html).toContain('>No<')
    expect(html).toContain('Or reply with a custom message')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('Send answer')
    expect(html).not.toContain('The agent needs your answer')
  })
})

describe('Timeline question rendering', () => {
  it('renders Question for you system events as formatted Markdown in an amber card and unwraps <needs_input> in text events', () => {
    mockUseTaskRuns.mockReturnValue({
      runs: [makeRun({ id: 'r1', role: 'orchestrator', provider: 'claude' })],
      events: {
        r1: [
          makeEvent(1, { type: 'system', text: 'Plan: Inspect files' }, 'r1'),
          makeEvent(2, { type: 'system', text: 'Question for you: ### Choose mode\n\n1. **Fast**\n2. **Safe**' }, 'r1'),
          makeEvent(3, { type: 'text', text: '<needs_input>\n### Worker follow-up\n\nUse `strict` mode?\n</needs_input>' }, 'r1'),
          makeEvent(4, { type: 'text', text: '<needs_input kind="permission">Can I run migrations?</needs_input>' }, 'r1')
        ]
      }
    })

    const html = renderToStaticMarkup(createElement(Timeline, { taskId: 'task-1' }))

    expect(html).toContain('Plan: Inspect files')
    expect(html).toContain('Question for you')
    expect(html).toContain('<h3>Choose mode</h3>')
    expect(html).toContain('<strong>Fast</strong>')
    expect(html).not.toContain('Question for you: ### Choose mode')
    expect(html).toContain('<h3>Worker follow-up</h3>')
    expect(html).toContain('<code>strict</code>')
    expect(html).toContain('Can I run migrations?')
    expect(html).not.toContain('&lt;needs_input')
  })
})

describe('RunStateBadge and TaskCardView state styling', () => {
  it('renders green Ready for review for waiting, amber Needs input for needs_input, and red Failed for failed', () => {
    const waitingBadge = renderToStaticMarkup(createElement(RunStateBadge, { state: 'waiting' }))
    expect(waitingBadge).toContain('Ready for review')
    expect(waitingBadge).toContain('text-success')
    expect(waitingBadge).toContain('bg-success')
    expect(waitingBadge).not.toContain('Waiting for you')
    expect(waitingBadge).not.toContain('text-waiting')

    const needsInputBadge = renderToStaticMarkup(createElement(RunStateBadge, { state: 'needs_input' }))
    expect(needsInputBadge).toContain('Needs input')
    expect(needsInputBadge).toContain('text-waiting')
    expect(needsInputBadge).not.toContain('text-success')

    const failedBadge = renderToStaticMarkup(createElement(RunStateBadge, { state: 'failed' }))
    expect(failedBadge).toContain('Failed')
    expect(failedBadge).toContain('text-failed')

    const waitingCard = renderToStaticMarkup(
      createElement(TaskCardView, {
        task: makeTask({ column: 'review', runState: 'waiting', repo: null, worktreePath: null, statusText: 'No changes needed.' })
      })
    )
    expect(waitingCard).toContain('border-success/30')
    expect(waitingCard).toContain('Ready for review')
    expect(waitingCard).not.toContain('border-waiting')

    const needsInputCard = renderToStaticMarkup(
      createElement(TaskCardView, {
        task: makeTask({ column: 'in_progress', runState: 'needs_input', statusText: 'Which option?' })
      })
    )
    expect(needsInputCard).toContain('border-waiting/50')
    expect(needsInputCard).toContain('Needs input')

    const failedCard = renderToStaticMarkup(
      createElement(TaskCardView, {
        task: makeTask({ column: 'in_progress', runState: 'failed', statusText: 'Command failed' })
      })
    )
    expect(failedCard).toContain('border-failed/30')
    expect(failedCard).toContain('Failed')
  })
})
