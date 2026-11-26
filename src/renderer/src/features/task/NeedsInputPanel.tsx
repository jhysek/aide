import { useEffect, useRef, useState } from 'react'
import { Check, CircleHelp, ShieldQuestion, X } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/cn'
import { Button, Kbd } from '@/components/ui'
import { Markdown } from '@/components/Markdown'
import type { Run, RunEvent, Task } from '@shared/types'
import { FollowUpComposer, errorText } from './FollowUpComposer'
import { PERMISSION_ALLOW_ANSWER, PERMISSION_DENY_ANSWER, resolveNeedsInputQuestion } from './needsInput'
import { useTaskRuns } from './useTaskRuns'

export interface NeedsInputPanelProps {
  task: Task
  onAnswered?: () => void
  layout?: 'panel' | 'docked'
  runs?: readonly Run[]
  events?: Readonly<Record<string, RunEvent[]>>
}

const ROLE_BADGE: Record<'orchestrator' | 'worker', string> = {
  orchestrator: 'Orchestrator',
  worker: 'Worker'
}

export function NeedsInputPanel({ task, onAnswered, layout = 'panel', runs, events }: NeedsInputPanelProps) {
  if (runs !== undefined && events !== undefined) {
    return (
      <NeedsInputPanelBody
        task={task}
        onAnswered={onAnswered}
        layout={layout}
        runs={runs}
        events={events}
      />
    )
  }
  return <NeedsInputPanelLive task={task} onAnswered={onAnswered} layout={layout} />
}

function NeedsInputPanelLive({
  task,
  onAnswered,
  layout
}: {
  task: Task
  onAnswered?: () => void
  layout: 'panel' | 'docked'
}) {
  const { runs, events } = useTaskRuns(task.id)
  return (
    <NeedsInputPanelBody
      task={task}
      onAnswered={onAnswered}
      layout={layout}
      runs={runs}
      events={events}
    />
  )
}

function NeedsInputPanelBody({
  task,
  onAnswered,
  layout,
  runs,
  events
}: {
  task: Task
  onAnswered?: () => void
  layout: 'panel' | 'docked'
  runs: readonly Run[]
  events: Readonly<Record<string, RunEvent[]>>
}) {
  const { question, contextLabel, contextText, askerRole, kind } = resolveNeedsInputQuestion(task, runs, events)
  const isPlan = task.mode === 'plan'
  const isPermission = kind === 'permission'
  const roleLabel = !isPlan && (askerRole === 'orchestrator' || askerRole === 'worker') ? ROLE_BADGE[askerRole] : null

  const submitLockRef = useRef(false)
  const [submitting, setSubmitting] = useState<'allow' | 'deny' | null>(null)
  const [customOpen, setCustomOpen] = useState(false)

  useEffect(() => {
    submitLockRef.current = false
    setSubmitting(null)
    setCustomOpen(false)
  }, [task.id, task.statusText])

  const submitPermission = async (decision: 'allow' | 'deny', answer: string) => {
    if (submitLockRef.current) return
    submitLockRef.current = true
    setSubmitting(decision)
    try {
      await window.aide.tasks.requestChanges(task.id, answer)
      onAnswered?.()
    } catch (e) {
      toast.error(errorText(e))
    } finally {
      submitLockRef.current = false
      setSubmitting(null)
    }
  }

  const heading = isPermission
    ? isPlan
      ? 'The planner is asking for permission'
      : askerRole === 'worker'
        ? 'The worker is asking for permission'
        : 'The agent is asking for permission'
    : isPlan
      ? 'The planner needs your answer'
      : 'The agent needs your answer'

  return (
    <section
      aria-label={isPermission ? 'Agent permission request' : 'Agent question'}
      className={cn(
        'flex min-h-0 flex-col overflow-hidden rounded-xl border border-waiting/35 bg-waiting/[0.06]',
        layout === 'panel' && 'flex-1'
      )}
    >
      <header className="shrink-0 border-b border-waiting/20 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          {isPermission ? (
            <ShieldQuestion size={15} className="shrink-0 text-waiting" />
          ) : (
            <CircleHelp size={15} className="shrink-0 text-waiting" />
          )}
          <h2 className="text-[13px] font-semibold text-fg">{heading}</h2>
          {roleLabel && (
            <span className="rounded-md border border-waiting/30 bg-waiting/10 px-1.5 py-0.5 text-[10.5px] font-medium text-waiting">
              {roleLabel}
            </span>
          )}
        </div>
        <p className="mt-0.5 text-[11.5px] text-muted">
          {isPermission
            ? 'Choose whether to allow this action so the agent can continue.'
            : 'Reply below with your decision or details so the agent can continue.'}
        </p>
      </header>

      <div
        className={cn(
          'min-h-0 overflow-y-auto',
          layout === 'panel' ? 'flex-1 px-4 py-3.5' : 'px-4 py-3'
        )}
      >
        {question ? (
          <Markdown
            className={cn(
              'markdown-compact selectable leading-relaxed',
              isPermission ? 'text-[15px] font-medium text-fg' : 'text-[13.5px] text-fg/95'
            )}
          >
            {question}
          </Markdown>
        ) : (
          <p className="text-[13.5px] leading-relaxed text-muted">
            {isPermission
              ? 'The agent paused and is asking for permission to continue.'
              : 'The agent paused and needs your guidance to continue.'}
          </p>
        )}

        {contextText && (
          <div className="mt-4 rounded-lg border border-line bg-black/20 px-3 py-2 text-[12px] text-muted">
            <div className="mb-1 text-[10.5px] font-semibold tracking-wide text-faint uppercase">
              {contextLabel ?? 'Context'}
            </div>
            <div className="selectable leading-relaxed whitespace-pre-wrap">{contextText}</div>
          </div>
        )}
      </div>

      {isPermission ? (
        <div className="shrink-0 border-t border-waiting/20 bg-surface/70 p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              disabled={submitting !== null}
              onClick={() => void submitPermission('allow', PERMISSION_ALLOW_ANSWER)}
            >
              <Check size={14} />
              {submitting === 'allow' ? 'Sending…' : PERMISSION_ALLOW_ANSWER}
            </Button>
            <Button
              variant="secondary"
              disabled={submitting !== null}
              onClick={() => void submitPermission('deny', PERMISSION_DENY_ANSWER)}
            >
              <X size={14} />
              {submitting === 'deny' ? 'Sending…' : PERMISSION_DENY_ANSWER}
            </Button>
          </div>

          <button
            type="button"
            disabled={submitting !== null}
            onClick={() => setCustomOpen((open) => !open)}
            className="mt-2.5 text-[11.5px] text-muted transition-colors hover:text-fg disabled:opacity-50"
          >
            {customOpen ? 'Hide custom message' : 'Or reply with a custom message'}
          </button>

          {customOpen && (
            <div className="mt-2.5 border-t border-waiting/15 pt-2.5">
              <FollowUpComposer
                task={task}
                variant="answer"
                autoFocus
                onSent={onAnswered}
                placeholder={
                  isPlan
                    ? 'Reply to the planner…'
                    : 'Type a custom reply so the agent can continue…'
                }
              />
            </div>
          )}
        </div>
      ) : (
        <div className="shrink-0 border-t border-waiting/20 bg-surface/70 p-3.5">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-medium text-fg/90">Your answer</span>
            <span className="flex items-center gap-1 text-[11px] text-faint">
              <Kbd>⌘</Kbd>
              <Kbd>↵</Kbd>
              <span>to send</span>
            </span>
          </div>
          <FollowUpComposer
            task={task}
            variant="answer"
            autoFocus
            onSent={onAnswered}
            placeholder={
              isPlan
                ? 'Answer the planner’s question…'
                : 'Type your answer so the agent can continue…'
            }
          />
        </div>
      )}
    </section>
  )
}
