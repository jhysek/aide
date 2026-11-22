import { useMemo, useState } from 'react'
import { ArrowUpRight, CalendarClock, Clock, Pause, Pencil, Play, Plus, ShieldAlert, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { describeSchedule, validateScheduleSpec, type PublicChatScheduleSpec } from '@shared/chatSchedule'
import type { ChatMode, ChatSchedule, ChatScheduleStatus, Task } from '@shared/types'
import { Button, Input, Label, Select } from '@/components/ui'
import { FileMentionTextarea } from '@/components/FileMentionTextarea'
import { cn } from '@/lib/cn'
import { formatChatError } from './state'

const WEEKDAYS = [
  { id: 1, label: 'Mon' },
  { id: 2, label: 'Tue' },
  { id: 3, label: 'Wed' },
  { id: 4, label: 'Thu' },
  { id: 5, label: 'Fri' },
  { id: 6, label: 'Sat' },
  { id: 0, label: 'Sun' }
] as const

const STATUS_BADGE: Record<ChatScheduleStatus, { label: string; cls: string }> = {
  active: { label: 'Active', cls: 'border-success/35 bg-success/10 text-success' },
  pending_approval: { label: 'Pending approval', cls: 'border-waiting/40 bg-waiting/15 text-waiting' },
  paused: { label: 'Paused', cls: 'border-line bg-white/[0.04] text-muted' },
  finished: { label: 'Finished', cls: 'border-line bg-white/[0.03] text-faint' }
}

export function localTimeZoneLabel(now = new Date()): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    const offsetMin = -now.getTimezoneOffset()
    const sign = offsetMin >= 0 ? '+' : '-'
    const abs = Math.abs(offsetMin)
    const hh = String(Math.floor(abs / 60)).padStart(2, '0')
    const mm = String(abs % 60).padStart(2, '0')
    const utc = `UTC${sign}${hh}:${mm}`
    return tz ? `${tz} (${utc})` : utc
  } catch {
    return 'local time'
  }
}

export function formatScheduleSummary(schedule: ChatSchedule, tzLabel: string, tasks?: Record<string, Task>): string {
  const { spec } = schedule
  if (spec.kind === 'daily') {
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const prefix = spec.weekdays ? spec.weekdays.map((d) => days[d]).join(', ') : 'Daily'
    return `${prefix} at ${spec.time} · ${tzLabel}`
  }
  if (spec.kind === 'onTaskSettled') {
    const title = tasks?.[spec.taskId]?.title
    return title ? `After task “${title}” settles` : `After task ${spec.taskId} settles`
  }
  return describeSchedule(spec)
}

export function toLocalDateTimeInput(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function defaultOnceInput(): string {
  return toLocalDateTimeInput(Date.now() + 60 * 60_000)
}

export interface ScheduleFormState {
  id: string | null
  createdBy: ChatSchedule['createdBy']
  originalSpec: ChatSchedule['spec'] | null
  title: string
  prompt: string
  kind: PublicChatScheduleSpec['kind']
  everyMinutes: string
  dailyTime: string
  weekdays: number[]
  onceAt: string
  mode: ChatMode
}

function emptyForm(defaultMode: ChatMode): ScheduleFormState {
  return {
    id: null,
    createdBy: 'user',
    originalSpec: null,
    title: '',
    prompt: '',
    kind: 'daily',
    everyMinutes: '60',
    dailyTime: '09:00',
    weekdays: [],
    onceAt: defaultOnceInput(),
    mode: defaultMode
  }
}

export function formFromSchedule(schedule: ChatSchedule): ScheduleFormState {
  const spec = schedule.spec
  return {
    id: schedule.id,
    createdBy: schedule.createdBy,
    originalSpec: spec,
    title: schedule.title,
    prompt: schedule.prompt,
    kind: spec.kind === 'onTaskSettled' ? 'once' : spec.kind,
    everyMinutes: spec.kind === 'interval' ? String(spec.everyMinutes) : '60',
    dailyTime: spec.kind === 'daily' ? spec.time : '09:00',
    weekdays: spec.kind === 'daily' && spec.weekdays ? [...spec.weekdays] : [],
    onceAt: spec.kind === 'once' ? toLocalDateTimeInput(spec.at) : defaultOnceInput(),
    mode: schedule.mode
  }
}

function normalizeWeekdays(weekdays?: number[]): string {
  if (!weekdays || weekdays.length === 0 || weekdays.length === 7) return ''
  return [...new Set(weekdays)].sort((a, b) => a - b).join(',')
}

export function buildSpec(form: ScheduleFormState): PublicChatScheduleSpec {
  if (form.kind === 'interval') {
    return { kind: 'interval', everyMinutes: Number(form.everyMinutes) }
  }
  if (form.kind === 'daily') {
    const sorted = [...new Set(form.weekdays)].sort((a, b) => a - b)
    return sorted.length > 0 && sorted.length < 7
      ? { kind: 'daily', time: form.dailyTime.trim(), weekdays: sorted }
      : { kind: 'daily', time: form.dailyTime.trim() }
  }
  const parsed = new Date(form.onceAt).getTime()
  return { kind: 'once', at: parsed }
}

export function isScheduleSpecUnchanged(form: ScheduleFormState, spec: PublicChatScheduleSpec): boolean {
  if (form.id === null || form.originalSpec === null || form.originalSpec.kind !== spec.kind) return false
  switch (spec.kind) {
    case 'once':
      return form.originalSpec.kind === 'once' && form.onceAt === toLocalDateTimeInput(form.originalSpec.at)
    case 'interval':
      return form.originalSpec.kind === 'interval' && spec.everyMinutes === form.originalSpec.everyMinutes
    case 'daily':
      return (
        form.originalSpec.kind === 'daily' &&
        spec.time === form.originalSpec.time &&
        normalizeWeekdays(spec.weekdays) === normalizeWeekdays(form.originalSpec.weekdays)
      )
  }
}

export function prepareScheduleUpdate(
  form: ScheduleFormState,
  now = Date.now()
): { title: string; prompt: string; mode: ChatMode; spec?: PublicChatScheduleSpec } {
  const title = form.title.trim()
  const prompt = form.prompt.trim()
  if (!title || title.length > 120) throw new Error('Title must contain 1 to 120 characters.')
  if (!prompt || prompt.length > 8000) throw new Error('Prompt must contain 1 to 8,000 characters.')
  const spec = buildSpec(form)
  validateScheduleSpec(spec)
  const specUnchanged = isScheduleSpecUnchanged(form, spec)
  if (spec.kind === 'once' && !specUnchanged && spec.at <= now) {
    throw new Error('One-time schedule must be in the future.')
  }
  return {
    title,
    prompt,
    mode: form.mode,
    ...(specUnchanged ? {} : { spec })
  }
}

export interface ChatSchedulesProps {
  projectId: string
  projectChatMode: ChatMode
  schedules: ChatSchedule[]
  loading: boolean
  error: string | null
  creating: boolean
  pendingIds: Record<string, 'save' | 'toggle' | 'delete' | 'run'>
  chatBusy: boolean
  tasks: Record<string, Task>
  initialEditingId?: string | null
  initialFormOpen?: boolean
  onCreate: (input: { projectId: string; title: string; prompt: string; spec: PublicChatScheduleSpec; mode: ChatMode }) => Promise<ChatSchedule>
  onUpdate: (
    scheduleId: string,
    patch: { title?: string; prompt?: string; spec?: PublicChatScheduleSpec; mode?: ChatMode; status?: 'active' | 'paused' }
  ) => Promise<ChatSchedule>
  onRemove: (scheduleId: string) => Promise<void>
  onRunNow: (scheduleId: string) => Promise<void>
  onOpenApproval: (approvalId: string) => void
  onOpenTask: (taskId: string) => void
  onClose?: () => void
}

export function ChatSchedules({
  projectId,
  projectChatMode,
  schedules,
  loading,
  error,
  creating,
  pendingIds,
  chatBusy,
  tasks,
  initialEditingId = null,
  initialFormOpen = false,
  onCreate,
  onUpdate,
  onRemove,
  onRunNow,
  onOpenApproval,
  onOpenTask,
  onClose
}: ChatSchedulesProps) {
  const tzLabel = useMemo(() => localTimeZoneLabel(), [])
  const [form, setForm] = useState<ScheduleFormState | null>(() => {
    if (initialEditingId) {
      const target = schedules.find((s) => s.id === initialEditingId)
      if (target) return formFromSchedule(target)
    }
    return initialFormOpen ? emptyForm(projectChatMode) : null
  })
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const recurring = useMemo(() => schedules.filter((s) => s.purpose === 'recurring'), [schedules])
  const followUps = useMemo(
    () => schedules.filter((s) => s.purpose === 'follow_up' && s.status !== 'finished'),
    [schedules]
  )

  function openCreate() {
    setFormError(null)
    setForm(emptyForm(projectChatMode))
  }

  function openEdit(schedule: ChatSchedule) {
    setFormError(null)
    setForm(formFromSchedule(schedule))
  }

  function toggleWeekday(day: number) {
    setForm((prev) => {
      if (!prev) return prev
      const has = prev.weekdays.includes(day)
      return { ...prev, weekdays: has ? prev.weekdays.filter((d) => d !== day) : [...prev.weekdays, day] }
    })
  }

  async function submitForm() {
    if (!form || saving || creating) return
    setFormError(null)
    let prepared: { title: string; prompt: string; mode: ChatMode; spec?: PublicChatScheduleSpec }
    try {
      prepared = prepareScheduleUpdate(form)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Invalid schedule specification.')
      return
    }

    setSaving(true)
    try {
      if (form.id) {
        await onUpdate(form.id, prepared)
        toast.success('Schedule updated')
      } else {
        await onCreate({
          projectId,
          title: prepared.title,
          prompt: prepared.prompt,
          spec: prepared.spec!,
          mode: prepared.mode
        })
        toast.success('Schedule created')
      }
      setForm(null)
    } catch (err) {
      setFormError(formatChatError(err))
    } finally {
      setSaving(false)
    }
  }

  async function handleToggle(schedule: ChatSchedule) {
    try {
      const nextStatus = schedule.status === 'active' ? 'paused' : 'active'
      await onUpdate(schedule.id, { status: nextStatus })
    } catch (err) {
      toast.error('Could not update schedule', { description: formatChatError(err) })
    }
  }

  async function handleRunNow(schedule: ChatSchedule) {
    try {
      await onRunNow(schedule.id)
      toast.success(`Started “${schedule.title}”`, { description: 'Manual run started without changing the saved schedule.' })
      onClose?.()
    } catch (err) {
      toast.error('Could not run schedule now', { description: formatChatError(err) })
    }
  }

  async function handleRemove(schedule: ChatSchedule) {
    try {
      await onRemove(schedule.id)
      if (form?.id === schedule.id) setForm(null)
    } catch (err) {
      toast.error('Could not remove schedule', { description: formatChatError(err) })
    }
  }

  return (
    <section aria-label="Chat schedules" className="flex h-full min-h-0 flex-col bg-surface/60">
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <CalendarClock size={14} className="text-accent" />
            <h2 className="text-[13.5px] font-semibold tracking-tight">Schedules &amp; follow-ups</h2>
          </div>
          <p className="mt-0.5 text-[11px] text-muted">Runs only while aIDE is open and awake.</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!form && (
            <Button size="sm" variant="primary" onClick={openCreate}>
              <Plus size={12} /> New schedule
            </Button>
          )}
          {onClose && (
            <Button size="icon" variant="ghost" aria-label="Close schedules" onClick={onClose}>
              <X size={14} />
            </Button>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">
        {error && (
          <div role="alert" className="rounded-lg border border-failed/30 bg-failed/10 px-3 py-2 text-[12px] text-failed">
            {error}
          </div>
        )}

        {form && (
          <form
            aria-label={form.id ? 'Edit schedule' : 'Create schedule'}
            className="space-y-3 rounded-xl border border-accent/35 bg-black/25 p-3.5"
            onSubmit={(e) => {
              e.preventDefault()
              void submitForm()
            }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-[12.5px] font-semibold">{form.id ? 'Edit schedule' : 'New schedule'}</h3>
              <button
                type="button"
                aria-label="Cancel schedule form"
                className="rounded p-1 text-faint hover:bg-white/5 hover:text-fg"
                onClick={() => { setForm(null); setFormError(null) }}
              >
                <X size={13} />
              </button>
            </div>

            {form.id && form.createdBy === 'agent' && (
              <p className="rounded-lg border border-waiting/30 bg-waiting/10 px-2.5 py-1.5 text-[11.5px] text-waiting">
                Editing an agent-created schedule invalidates its previous approval and returns it to pending approval.
              </p>
            )}

            <div>
              <Label hint="1–120 chars">Title</Label>
              <Input
                value={form.title}
                maxLength={120}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                placeholder="e.g. Morning dependency & test check"
                aria-label="Schedule title"
              />
            </div>

            <div>
              <Label hint="Supports @file mentions">Prompt</Label>
              <FileMentionTextarea
                projectId={projectId}
                value={form.prompt}
                maxLength={8000}
                rows={4}
                onValueChange={(value) => setForm({ ...form, prompt: value })}
                placeholder="What should the chat assistant check or do when this schedule runs?"
                aria-label="Schedule prompt"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>Cadence</Label>
                <Select
                  aria-label="Schedule cadence"
                  className="w-full"
                  value={form.kind}
                  onChange={(v) => setForm({ ...form, kind: v as PublicChatScheduleSpec['kind'] })}
                >
                  <option value="daily">Daily</option>
                  <option value="interval">Interval (minutes)</option>
                  <option value="once">One-time</option>
                </Select>
              </div>
              <div>
                <Label>Mode</Label>
                <Select
                  aria-label="Schedule mode"
                  className="w-full"
                  value={form.mode}
                  onChange={(v) => setForm({ ...form, mode: v as ChatMode })}
                >
                  <option value="consult">Consult</option>
                  <option value="agent">Agent</option>
                </Select>
              </div>
            </div>

            {form.kind === 'interval' && (
              <div>
                <Label hint="15 to 10,080 minutes">Repeat every (minutes)</Label>
                <Input
                  type="number"
                  min={15}
                  max={10080}
                  step={1}
                  value={form.everyMinutes}
                  onChange={(e) => setForm({ ...form, everyMinutes: e.target.value })}
                  aria-label="Interval minutes"
                />
              </div>
            )}

            {form.kind === 'daily' && (
              <div className="space-y-2">
                <div>
                  <Label hint={tzLabel}>Time (local timezone)</Label>
                  <Input
                    type="time"
                    value={form.dailyTime}
                    onChange={(e) => setForm({ ...form, dailyTime: e.target.value })}
                    aria-label="Daily time"
                  />
                  <p className="mt-1 text-[11px] text-faint">Runs in your local timezone: {tzLabel}.</p>
                </div>
                <div>
                  <Label hint="Leave all unchecked for every day">Weekdays</Label>
                  <div className="flex flex-wrap gap-1">
                    {WEEKDAYS.map((day) => {
                      const active = form.weekdays.includes(day.id)
                      return (
                        <button
                          key={day.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => toggleWeekday(day.id)}
                          className={cn(
                            'rounded-md border px-2 py-1 text-[11px] transition-colors',
                            active
                              ? 'border-accent/60 bg-accent/20 text-fg'
                              : 'border-line bg-white/[0.03] text-muted hover:text-fg'
                          )}
                        >
                          {day.label}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}

            {form.kind === 'once' && (
              <div>
                <Label hint={tzLabel}>Run at</Label>
                <Input
                  type="datetime-local"
                  value={form.onceAt}
                  onChange={(e) => setForm({ ...form, onceAt: e.target.value })}
                  aria-label="Run at date and time"
                />
              </div>
            )}

            {form.mode === 'agent' && projectChatMode !== 'agent' && (
              <p className="text-[11.5px] text-waiting">
                This project is currently in Consult mode. Agent schedules will not execute automatically until Agent mode is enabled.
              </p>
            )}

            {formError && (
              <p role="alert" className="text-[11.5px] text-failed">
                {formError}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" size="sm" variant="ghost" onClick={() => { setForm(null); setFormError(null) }}>
                Cancel
              </Button>
              <Button type="submit" size="sm" variant="primary" disabled={saving || creating}>
                {saving || creating ? 'Saving…' : form.id ? 'Save schedule' : 'Create schedule'}
              </Button>
            </div>
          </form>
        )}

        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
              Recurring schedules ({recurring.length})
            </h3>
            <span className="text-[10.5px] text-faint">Run now keeps saved cadence</span>
          </div>

          {loading && recurring.length === 0 && <p className="text-[12px] text-muted">Loading schedules…</p>}
          {!loading && recurring.length === 0 && (
            <p className="rounded-xl border border-dashed border-line px-3 py-4 text-center text-[12px] text-faint">
              No scheduled runs yet. Create one to run prompts on a cadence while aIDE is open and awake.
            </p>
          )}

          <div className="space-y-2.5">
            {recurring.map((schedule) => {
              const badge = STATUS_BADGE[schedule.status]
              const busyKind = pendingIds[schedule.id]
              const busy = !!busyKind
              const canEdit = schedule.status !== 'finished'
              const canPauseResume = schedule.status === 'active' || schedule.status === 'paused'
              const canRunNow =
                (schedule.status === 'active' || schedule.status === 'paused') &&
                !chatBusy &&
                !busy &&
                (schedule.mode !== 'agent' || projectChatMode === 'agent')
              const runNowReason =
                schedule.mode === 'agent' && projectChatMode !== 'agent'
                  ? 'Enable Agent mode to run an Agent schedule'
                  : chatBusy
                    ? 'Wait for the current chat turn to finish'
                    : 'Run once manually now without changing the saved cadence or next scheduled time'

              return (
                <article
                  key={schedule.id}
                  data-schedule-id={schedule.id}
                  className="rounded-xl border border-line bg-black/20 p-3 text-[12px]"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h4 className="min-w-0 flex-1 truncate font-medium text-fg">{schedule.title}</h4>
                    <span className={cn('rounded-full border px-1.5 py-0.5 text-[10px] font-medium', badge.cls)}>
                      {badge.label}
                    </span>
                    <span className={cn(
                      'rounded-md border px-1.5 py-0.5 text-[10px] font-medium',
                      schedule.mode === 'agent'
                        ? 'border-accent/35 bg-accent/15 text-accent'
                        : 'border-line bg-white/[0.04] text-muted'
                    )}>
                      {schedule.mode === 'agent' ? 'Agent' : 'Consult'}
                    </span>
                  </div>

                  <p className="mt-1 text-[11.5px] text-muted">{formatScheduleSummary(schedule, tzLabel, tasks)}</p>
                  <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-[11.5px] text-faint">{schedule.prompt}</p>

                  <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10.5px] text-faint">
                    {schedule.nextRunAt !== null && schedule.status === 'active' && (
                      <span>Next: {new Date(schedule.nextRunAt).toLocaleString()}</span>
                    )}
                    {schedule.lastRunAt !== null && (
                      <span>
                        Last: {new Date(schedule.lastRunAt).toLocaleString()}
                        {schedule.lastStatus ? ` (${schedule.lastStatus})` : ''}
                      </span>
                    )}
                  </div>

                  {schedule.status === 'pending_approval' && (
                    <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-waiting/30 bg-waiting/10 px-2.5 py-1.5 text-[11px] text-waiting">
                      <span className="inline-flex items-center gap-1.5">
                        <ShieldAlert size={12} /> Proposed by agent — requires approval before running.
                      </span>
                      {schedule.approvalId && (
                        <Button size="sm" variant="primary" onClick={() => onOpenApproval(schedule.approvalId!)}>
                          Review approval
                        </Button>
                      )}
                    </div>
                  )}

                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    {(schedule.status === 'active' || schedule.status === 'paused') && (
                      <Button
                        size="sm"
                        variant="secondary"
                        title={runNowReason}
                        disabled={!canRunNow}
                        onClick={() => void handleRunNow(schedule)}
                      >
                        <Play size={11} /> {busyKind === 'run' ? 'Starting…' : 'Run now'}
                      </Button>
                    )}
                    {canPauseResume && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void handleToggle(schedule)}
                      >
                        {schedule.status === 'active' ? <Pause size={11} /> : <Play size={11} />}
                        {schedule.status === 'active' ? 'Pause' : 'Resume'}
                      </Button>
                    )}
                    {canEdit && (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => openEdit(schedule)}>
                        <Pencil size={11} /> Edit
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="ml-auto text-failed hover:bg-failed/10 hover:text-failed"
                      disabled={busy}
                      aria-label={`Delete schedule ${schedule.title}`}
                      onClick={() => void handleRemove(schedule)}
                    >
                      <Trash2 size={11} /> Delete
                    </Button>
                  </div>
                </article>
              )
            })}
          </div>
        </div>

        <div className="border-t border-line pt-4">
          <h3 className="mb-2 text-[11.5px] font-semibold tracking-wide text-muted uppercase">
            Upcoming follow-ups ({followUps.length})
          </h3>
          {followUps.length === 0 ? (
            <p className="text-[12px] text-faint">No upcoming follow-ups queued.</p>
          ) : (
            <div className="space-y-2">
              {followUps.map((followUp) => {
                const badge = STATUS_BADGE[followUp.status]
                const busy = !!pendingIds[followUp.id]
                const taskId = followUp.spec.kind === 'onTaskSettled' ? followUp.spec.taskId : null
                return (
                  <article
                    key={followUp.id}
                    data-followup-id={followUp.id}
                    className="rounded-xl border border-line bg-black/15 p-3 text-[12px]"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Clock size={12} className="text-accent" />
                      <h4 className="min-w-0 flex-1 truncate font-medium text-fg">{followUp.title}</h4>
                      <span className={cn('rounded-full border px-1.5 py-0.5 text-[10px] font-medium', badge.cls)}>
                        {badge.label}
                      </span>
                    </div>
                    <p className="mt-1 text-[11.5px] text-muted">{formatScheduleSummary(followUp, tzLabel, tasks)}</p>
                    <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-[11px] text-faint">{followUp.prompt}</p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {taskId && tasks[taskId] && (
                        <button
                          type="button"
                          onClick={() => onOpenTask(taskId)}
                          className="inline-flex items-center gap-1 text-[11px] text-accent hover:underline"
                        >
                          <ArrowUpRight size={11} /> Open task
                        </button>
                      )}
                      {followUp.approvalId && (
                        <button
                          type="button"
                          onClick={() => onOpenApproval(followUp.approvalId!)}
                          className="inline-flex items-center gap-1 text-[11px] text-accent hover:underline"
                        >
                          <ArrowUpRight size={11} /> View approval
                        </button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="ml-auto text-failed hover:bg-failed/10 hover:text-failed"
                        disabled={busy}
                        onClick={() => void handleRemove(followUp)}
                      >
                        <X size={11} /> Cancel follow-up
                      </Button>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
