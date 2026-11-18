import { useEffect, useRef, useState } from 'react'
import { AlertCircle, Brain, ChevronRight, CircleCheck, CircleX, Info, Loader2, MessageSquare, Wrench } from 'lucide-react'
import { cn } from '@/lib/cn'
import { duration } from '@/lib/format'
import { AgentChip } from '@/components/ui'
import { useStore } from '@/store/useStore'
import type { AgentEvent, AgentRole, Run, RunEvent } from '@shared/types'

const ROLE_TITLE: Record<AgentRole, string> = {
  orchestrator: 'Orchestrator',
  worker: 'Worker',
  reviewer: 'Reviewer',
  imageGenerator: 'Image generator'
}

/** Live list of runs and their events for one task. */
export function Timeline({ taskId }: { taskId: string }) {
  const [runs, setRuns] = useState<Run[]>([])
  const [events, setEvents] = useState<Record<string, RunEvent[]>>({})
  const models = useStore((s) => s.models)
  const bottomRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let alive = true
    setRuns([])
    setEvents({})
    void (async () => {
      const list = await window.aide.tasks.runs(taskId)
      const evs = await Promise.all(list.map((r) => window.aide.tasks.events(r.id)))
      if (!alive) return
      setRuns(list)
      setEvents(Object.fromEntries(list.map((r, i) => [r.id, evs[i]])))
    })()
    const offRun = window.aide.on.runChanged((run) => {
      if (run.taskId !== taskId) return
      setRuns((prev) => {
        const i = prev.findIndex((r) => r.id === run.id)
        if (i < 0) return [...prev, run]
        const next = [...prev]
        next[i] = run
        return next
      })
    })
    const offEv = window.aide.on.runEvent((ev) => {
      if (ev.taskId !== taskId) return
      setEvents((prev) => {
        const list = prev[ev.runId] ?? []
        if (list.some((e) => e.id === ev.id)) return prev
        return { ...prev, [ev.runId]: [...list, ev] }
      })
    })
    return () => {
      alive = false
      offRun()
      offEv()
    }
  }, [taskId])

  useEffect(() => {
    if (stickToBottom.current) bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [events, runs])

  const labelFor = (r: Run) => models.find((m) => m.model === r.model)?.label ?? r.model

  if (!runs.length) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-2 text-center text-[12px] text-faint">
        <Brain size={20} className="text-faint/70" />
        No agent activity yet.
        <br />
        Drag the card to In Progress or press Run.
      </div>
    )
  }

  return (
    <div
      ref={scrollRef}
      className="h-full overflow-y-auto px-4 pb-6"
      onScroll={(e) => {
        const el = e.currentTarget
        stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
      }}
    >
      <ol className="relative space-y-4 border-l border-line pl-4">
        {runs.map((run) => (
          <li key={run.id} className="relative">
            <span
              className={cn(
                'absolute top-1.5 -left-[21px] flex h-2.5 w-2.5 items-center justify-center rounded-full ring-4 ring-surface',
                run.status === 'running' && 'bg-running animate-pulse-dot',
                run.status === 'succeeded' && 'bg-success',
                run.status === 'failed' && 'bg-failed',
                run.status === 'cancelled' && 'bg-faint'
              )}
            />
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-semibold text-fg">{ROLE_TITLE[run.role]}</span>
              <AgentChip provider={run.provider} label={labelFor(run)} />
              <span className="ml-auto flex items-center gap-1 text-[11px] text-faint tabular-nums">
                {run.status === 'running' && <Loader2 size={11} className="animate-spin text-running" />}
                {run.status === 'succeeded' && <CircleCheck size={11} className="text-success" />}
                {run.status === 'failed' && <CircleX size={11} className="text-failed" />}
                {duration(run.startedAt, run.endedAt)}
              </span>
            </div>
            <div className="mt-2 space-y-1.5">
              {(events[run.id] ?? []).map((ev) => (
                <EventRow key={ev.id} event={ev.event} />
              ))}
            </div>
          </li>
        ))}
      </ol>
      <div ref={bottomRef} />
    </div>
  )
}

/** Minimal inline markdown: `code` and **bold**, enough for agent summaries. */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g)
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('`') && p.endsWith('`') && p.length > 2 ? (
          <code key={i} className="rounded bg-white/[0.07] px-1 py-px font-mono text-[11.5px] text-[#d8d2ff]">
            {p.slice(1, -1)}
          </code>
        ) : p.startsWith('**') && p.endsWith('**') && p.length > 4 ? (
          <strong key={i} className="font-semibold text-fg">
            {p.slice(2, -2)}
          </strong>
        ) : (
          p
        )
      )}
    </>
  )
}

function EventRow({ event }: { event: AgentEvent }) {
  const [open, setOpen] = useState(false)
  switch (event.type) {
    case 'text':
      return (
        <div className="selectable flex gap-2 text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg/90">
          <MessageSquare size={12} className="mt-1 shrink-0 text-muted" />
          <div className="min-w-0">
            <Inline text={event.text} />
          </div>
        </div>
      )
    case 'thinking':
      return (
        <div className="selectable flex gap-2 text-[12px] leading-relaxed whitespace-pre-wrap text-faint italic">
          <Brain size={12} className="mt-0.5 shrink-0" />
          <div className="line-clamp-4 min-w-0">{event.text}</div>
        </div>
      )
    case 'tool':
      return (
        <div className="flex min-w-0 items-center gap-2 rounded-lg border border-line bg-black/25 px-2 py-1 font-mono text-[11px]">
          <Wrench size={11} className="shrink-0 text-accent" />
          <span className="shrink-0 text-accent">{event.name}</span>
          <span className="selectable truncate text-muted">{event.input}</span>
        </div>
      )
    case 'tool_result':
      if (!event.output.trim()) return null
      return (
        <div className="pl-5">
          <button
            onClick={() => setOpen(!open)}
            className={cn('flex items-center gap-1 font-mono text-[10.5px] hover:text-fg', event.isError ? 'text-failed/80' : 'text-faint')}
          >
            <ChevronRight size={10} className={cn('transition-transform', open && 'rotate-90')} />
            {event.isError ? 'error output' : 'output'} · {event.output.split('\n').length} lines
          </button>
          {open && (
            <pre className="selectable mt-1 max-h-60 overflow-auto rounded-lg bg-black/40 p-2 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-muted">
              {event.output}
            </pre>
          )}
        </div>
      )
    case 'stderr':
      return (
        <div className="selectable flex gap-2 font-mono text-[11px] whitespace-pre-wrap text-failed/80">
          <AlertCircle size={11} className="mt-0.5 shrink-0" />
          <div className="line-clamp-6 min-w-0">{event.text}</div>
        </div>
      )
    case 'system':
      return (
        <div className="selectable flex gap-2 rounded-lg border border-accent/20 bg-accent/[0.06] px-2 py-1.5 text-[12px] whitespace-pre-wrap text-[#c9c2ff]">
          <Info size={12} className="mt-0.5 shrink-0" />
          <div className="min-w-0">{event.text}</div>
        </div>
      )
    case 'usage':
      if (!event.outputTokens && !event.costUsd) return null
      return (
        <div className="pl-5 font-mono text-[10px] text-faint">
          {event.inputTokens != null && `${event.inputTokens.toLocaleString()} in · `}
          {event.outputTokens != null && `${event.outputTokens.toLocaleString()} out`}
          {event.costUsd != null && (event.costKind === 'billed' ? ` · $${event.costUsd.toFixed(6)} billed USD` : ` · ≈ $${event.costUsd.toFixed(3)} API-equivalent`)}
        </div>
      )
    default:
      return null
  }
}
