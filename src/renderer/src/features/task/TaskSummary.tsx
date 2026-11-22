import { useState, type ReactNode } from 'react'
import { CircleCheck, CircleX, Clock, FileDiff, Loader2, CircleDashed } from 'lucide-react'
import { cn } from '@/lib/cn'
import { duration } from '@/lib/format'
import { AgentChip, Button } from '@/components/ui'
import { Markdown } from '@/components/Markdown'
import { useStore } from '@/store/useStore'
import type { DiffSummary, Run, RunEvent, Task } from '@shared/types'
import { ROLE_TITLE } from './Timeline'
import { useTaskRuns } from './useTaskRuns'

const MAX_FILES = 8
const MAX_ERROR = 600

function lastText(evs: RunEvent[]): string {
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i].event
    if (e.type === 'result' && e.text.trim() && !e.isError) return e.text.trim()
  }
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i].event
    if (e.type === 'text' && e.text.trim()) return e.text.trim()
  }
  return ''
}

/** Turn schema output (review / orchestrator plan JSON) into readable markdown; plain text passes through. */
function readable(text: string): string {
  if (!text.startsWith('{')) return text
  let o: unknown
  try {
    o = JSON.parse(text)
  } catch {
    return text
  }
  if (!o || typeof o !== 'object') return text
  const r = o as Record<string, unknown>
  const summary = typeof r.summary === 'string' ? r.summary.trim() : ''
  if (r.verdict === 'approve' || r.verdict === 'changes') {
    const comments = Array.isArray(r.comments) ? r.comments.filter((c): c is string => typeof c === 'string' && !!c.trim()) : []
    return [
      `**${r.verdict === 'approve' ? 'Approved' : 'Changes requested'}**`,
      summary,
      comments.map((c) => `- ${c.trim()}`).join('\n')
    ]
      .filter(Boolean)
      .join('\n\n')
  }
  return summary || text
}

function lastError(evs: RunEvent[]): string {
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i].event
    if (e.type === 'result' && e.isError && e.text.trim()) return e.text.trim()
  }
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i].event
    if ((e.type === 'stderr' || e.type === 'system') && e.text.trim()) return e.text.trim()
  }
  return ''
}

function last<T>(list: T[], pred: (x: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (pred(list[i])) return list[i]
  return undefined
}

function StatusIcon({ status, size = 11 }: { status: Run['status']; size?: number }) {
  if (status === 'running') return <Loader2 size={size} className="animate-spin text-running" />
  if (status === 'succeeded') return <CircleCheck size={size} className="text-success" />
  if (status === 'failed') return <CircleX size={size} className="text-failed" />
  return <CircleDashed size={size} className="text-faint" />
}

function Card({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-white/[0.03] p-3">
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-[11px] font-semibold tracking-wide text-muted uppercase">{title}</h3>
        {right && <div className="ml-auto flex items-center gap-1 text-[11px]">{right}</div>}
      </div>
      {children}
    </section>
  )
}

function Collapsible({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const long = text.split('\n').length > 8 || text.length > 700
  return (
    <div className="selectable">
      <div className={cn('relative text-[12.5px] leading-relaxed text-fg/90', long && !open && 'max-h-40 overflow-hidden')}>
        <Markdown>{text}</Markdown>
      </div>
      {long && (
        <button onClick={() => setOpen(!open)} className="mt-1 text-[11px] text-accent hover:underline">
          {open ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  )
}

export function TaskSummary({ task, diff, onShowChanges, onShowQuestion }: { task: Task; diff: DiffSummary | null; onShowChanges: () => void; onShowQuestion?: () => void }) {
  const { runs, events } = useTaskRuns(task.id)
  const models = useStore((s) => s.models)
  const labelFor = (r: Run) => models.find((m) => m.model === r.model)?.label ?? r.model

  const running = task.runState === 'running'
  const finished = !running && (task.column === 'review' || task.column === 'done' || task.runState === 'failed')
  const lastRun = runs[runs.length - 1]
  const failed = task.runState === 'failed' || (finished && lastRun?.status === 'failed')

  if (!finished) {
    const needsInput = task.runState === 'needs_input'
    return (
      <div className="h-full overflow-y-auto px-4 pb-6">
        <div className="flex h-40 flex-col items-center justify-center gap-2 text-center text-[12px] text-faint">
          {running ? <Loader2 size={20} className="animate-spin text-running" /> : <Clock size={20} className="text-faint/70" />}
          {needsInput ? 'Waiting for your answer before continuing.' : 'Summary is available when the task finishes.'}
          {needsInput && onShowQuestion ? (
            <Button size="sm" variant="secondary" className="mt-1" onClick={onShowQuestion}>
              View question
            </Button>
          ) : (
            !needsInput && task.statusText && <span className="text-muted">{task.statusText}</span>
          )}
        </div>
      </div>
    )
  }

  const workers = runs.filter((r) => r.role === 'worker')
  const worker = workers[workers.length - 1] ?? last(runs, (r) => r.status === 'succeeded')
  const workerText = worker ? readable(lastText(events[worker.id] ?? [])) : ''
  const errorText = failed && lastRun?.status === 'failed' ? lastError(events[lastRun.id] ?? []) : ''
  const reviewer = last(runs, (r) => r.role === 'reviewer')
  const reviewText = reviewer ? readable(lastText(events[reviewer.id] ?? [])) : ''

  const ended = runs.every((r) => r.endedAt != null) ? Math.max(...runs.map((r) => r.endedAt ?? 0)) : null
  const total = runs.length ? duration(runs[0].startedAt, ended) : null

  let cost = 0
  let hasCost = false
  for (const evs of Object.values(events))
    for (const e of evs)
      if (e.event.type === 'usage' && typeof e.event.costUsd === 'number') {
        cost += e.event.costUsd
        hasCost = true
      }

  const outcome = failed
    ? { icon: <CircleX size={20} className="text-failed" />, label: 'Failed', detail: task.statusText }
    : task.column === 'done'
      ? { icon: <CircleCheck size={20} className="text-success" />, label: 'Applied', detail: task.appliedCommit ? task.appliedCommit.slice(0, 8) : '' }
      : { icon: <CircleCheck size={20} className="text-success" />, label: 'Ready for review', detail: task.statusText }

  return (
    <div className="h-full space-y-3 overflow-y-auto px-4 pb-6">
      <div className="flex items-start gap-3 rounded-xl border border-line bg-white/[0.03] p-3">
        <div className="mt-0.5 shrink-0">{outcome.icon}</div>
        <div className="min-w-0 flex-1">
          <div className={cn('text-[13px] font-semibold', failed ? 'text-failed' : 'text-fg')}>{outcome.label}</div>
          {outcome.detail && (
            <div className={cn('selectable mt-0.5 text-[12px] break-words', task.column === 'done' && !failed && 'font-mono')} >
              <span className="text-muted">{outcome.detail}</span>
            </div>
          )}
          <div className="mt-1 text-[11px] text-faint tabular-nums">
            {runs.length} {runs.length === 1 ? 'run' : 'runs'}
            {total && ` · ${total}`}
          </div>
        </div>
      </div>

      {!runs.length ? (
        <div className="py-6 text-center text-[12px] text-faint">No agent activity yet.</div>
      ) : (
        <>
          <Card title="What was done">
            {workerText ? (
              <Collapsible text={workerText} />
            ) : (
              <div className="text-[12px] text-faint">No summary reported by the agent.</div>
            )}
            {errorText && (
              <pre className="selectable mt-2 max-h-40 overflow-auto rounded-lg bg-black/40 p-2 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-failed/90">
                {errorText.length > MAX_ERROR ? errorText.slice(0, MAX_ERROR) + '…' : errorText}
              </pre>
            )}
          </Card>

          {reviewer && (
            <Card title="Review" right={<StatusIcon status={reviewer.status} />}>
              {reviewText ? (
                <Collapsible text={reviewText} />
              ) : (
                <div className="text-[12px] text-faint">No review comments reported.</div>
              )}
            </Card>
          )}
        </>
      )}

      <Card
        title="Changes"
        right={
          diff?.hasChanges && (
            <>
              <span className="font-mono text-success">+{diff.insertions}</span>
              <span className="font-mono text-failed">−{diff.deletions}</span>
              <span className="text-faint">· {diff.files.length} {diff.files.length === 1 ? 'file' : 'files'}</span>
            </>
          )
        }
      >
        {diff?.hasChanges ? (
          <>
            <ul className="space-y-1">
              {diff.files.slice(0, MAX_FILES).map((f) => (
                <li key={f.path} className="flex items-center gap-2 font-mono text-[11px]">
                  <span className="min-w-0 flex-1 truncate text-muted" title={f.path}>{f.path}</span>
                  <span className="text-success">+{f.insertions}</span>
                  <span className="text-failed">−{f.deletions}</span>
                </li>
              ))}
            </ul>
            {diff.files.length > MAX_FILES && (
              <div className="mt-1 text-[11px] text-faint">and {diff.files.length - MAX_FILES} more</div>
            )}
            <Button size="sm" variant="ghost" className="mt-2" onClick={onShowChanges}>
              <FileDiff size={12} /> View changes
            </Button>
          </>
        ) : (
          <div className="text-[12px] text-faint">No file changes.</div>
        )}
      </Card>

      {runs.length > 0 && (
        <Card title="Agents" right={hasCost && <span className="font-mono text-muted">${cost.toFixed(cost < 0.1 ? 4 : 2)}</span>}>
          <ul className="space-y-1.5">
            {runs.map((r) => (
              <li key={r.id} className="flex items-center gap-2">
                <span className="text-[12px] font-medium text-fg">{ROLE_TITLE[r.role]}</span>
                <AgentChip provider={r.provider} label={labelFor(r)} />
                <span className="ml-auto flex items-center gap-1 text-[11px] text-faint tabular-nums">
                  <StatusIcon status={r.status} />
                  {duration(r.startedAt, r.endedAt)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}
