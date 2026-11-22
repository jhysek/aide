import { CircleHelp } from 'lucide-react'
import { cn } from '@/lib/cn'
import { Kbd } from '@/components/ui'
import { Markdown } from '@/components/Markdown'
import type { Run, RunEvent, Task } from '@shared/types'
import { FollowUpComposer } from './FollowUpComposer'
import { resolveNeedsInputQuestion } from './needsInput'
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
  const { question, contextLabel, contextText, askerRole } = resolveNeedsInputQuestion(task, runs, events)
  const isPlan = task.mode === 'plan'
  const roleLabel = !isPlan && (askerRole === 'orchestrator' || askerRole === 'worker') ? ROLE_BADGE[askerRole] : null

  return (
    <section
      aria-label="Agent question"
      className={cn(
        'flex min-h-0 flex-col overflow-hidden rounded-xl border border-waiting/35 bg-waiting/[0.06]',
        layout === 'panel' && 'flex-1'
      )}
    >
      <header className="shrink-0 border-b border-waiting/20 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <CircleHelp size={15} className="shrink-0 text-waiting" />
          <h2 className="text-[13px] font-semibold text-fg">
            {isPlan ? 'The planner needs your answer' : 'The agent needs your answer'}
          </h2>
          {roleLabel && (
            <span className="rounded-md border border-waiting/30 bg-waiting/10 px-1.5 py-0.5 text-[10.5px] font-medium text-waiting">
              {roleLabel}
            </span>
          )}
        </div>
        <p className="mt-0.5 text-[11.5px] text-muted">
          Reply below with your decision or details so the agent can continue.
        </p>
      </header>

      <div
        className={cn(
          'min-h-0 overflow-y-auto',
          layout === 'panel' ? 'flex-1 px-4 py-3.5' : 'px-4 py-3'
        )}
      >
        {question ? (
          <Markdown className="markdown-compact selectable text-[13.5px] leading-relaxed text-fg/95">
            {question}
          </Markdown>
        ) : (
          <p className="text-[13.5px] leading-relaxed text-muted">
            The agent paused and needs your guidance to continue.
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
    </section>
  )
}
