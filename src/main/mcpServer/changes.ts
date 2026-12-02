import type { AideEvent, EventReplay, RemoteResponse, RemoteSnapshot } from '@shared/remote'
import type { NotificationKind } from '@shared/remoteAccess'
import { taskNotificationKinds } from '../remote/notifications'

export type ChangeKind = 'review' | 'done' | 'failed' | 'needs_input' | 'updated'
export interface ChangeEvent { seq: number; type: string; project_id: string; task_id: string | null; kind: ChangeKind }
export type ChangesResult =
  | { resync: false; epoch: string; seq: number; events: ChangeEvent[]; truncated?: true }
  | { resync: true; epoch: string; seq: number; projects: { id: string; name: string }[]; tasks: { project_id: string; task_id: string; column: string; run_state: string; kinds: ChangeKind[] }[] }
export interface ChangesInput { epoch?: string; since_seq?: number; project_id?: string; timeout_s?: number }
export interface ChangesDeps {
  call: (op: string, params: Record<string, unknown>) => Promise<RemoteResponse>
  /** Live, already scope-filtered events for the calling device. */
  subscribe: (listener: (event: AideEvent) => void) => () => void
  signal: AbortSignal
}
export class ChangesError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

export const MAX_LONG_POLL_S = 25
const MAX_EVENTS = 500
/** High-volume output streams; their state transitions arrive as taskChanged/runChanged. */
const NOISE = new Set<AideEvent['type']>(['runEvent', 'deployOutput', 'terminalData', 'terminalExit'])
const KIND: Record<NotificationKind, ChangeKind> = { review_requested: 'review', task_completed: 'done', task_failed: 'failed', input_required: 'needs_input' }
// Most actionable first when a state implies several kinds.
const PRIORITY: ChangeKind[] = ['failed', 'needs_input', 'review', 'done']

export function changeKinds(task: { column: string; runState: string }): ChangeKind[] {
  const kinds = [...taskNotificationKinds(task)].map((kind) => KIND[kind])
  return PRIORITY.filter((kind) => kinds.includes(kind))
}
function taskIdOf(event: AideEvent): string | null {
  switch (event.type) {
    case 'taskChanged': return event.payload.id
    case 'taskRemoved': return event.payload.id
    case 'runChanged': return event.payload.taskId
    case 'runEvent': return event.payload.taskId
    default: return null
  }
}
function kindOf(event: AideEvent): ChangeKind {
  if (event.type === 'taskChanged') return changeKinds(event.payload)[0] ?? 'updated'
  if (event.type === 'runChanged' && event.payload.status === 'failed') return 'failed'
  return 'updated'
}
const relevant = (event: AideEvent, projectId?: string): boolean => !!event.projectId && !NOISE.has(event.type) && (!projectId || event.projectId === projectId)
/** Stable compact shape: no titles, content, chat or paths. */
export function compactEvent(event: AideEvent): ChangeEvent {
  return { seq: event.seq, type: event.type, project_id: event.projectId!, task_id: taskIdOf(event), kind: kindOf(event) }
}

async function unwrap<T>(response: Promise<RemoteResponse>): Promise<T> {
  const r = await response
  if (!r.ok) throw new ChangesError(r.error.code, r.error.message)
  return r.result as T
}
async function resync(deps: ChangesDeps, projectId?: string): Promise<ChangesResult> {
  const s = await unwrap<RemoteSnapshot>(deps.call('sync.snapshot', projectId ? { projectId } : {}))
  return {
    resync: true, epoch: s.epoch, seq: s.seq,
    projects: s.projects.map((p) => ({ id: p.id, name: p.name })),
    tasks: s.projects.flatMap((p) => (s.tasks[p.id] ?? []).map((t) => ({ project_id: p.id, task_id: t.id, column: t.column, run_state: t.runState, kinds: changeKinds(t) })))
  }
}

/** Waits for the next relevant live event, the timeout or an abort; never blocks the event loop. */
function waitFor(ready: () => boolean, onEvent: (wake: () => void) => void, timeoutMs: number, signal: AbortSignal): Promise<void> {
  if (ready() || signal.aborted || timeoutMs <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); onEvent(() => {}); resolve() }
    const timer = setTimeout(done, timeoutMs)
    signal.addEventListener('abort', done, { once: true })
    onEvent(done)
  })
}

export async function getChanges(input: ChangesInput, deps: ChangesDeps): Promise<ChangesResult> {
  const projectId = input.project_id
  if (input.epoch === undefined || input.since_seq === undefined) return resync(deps, projectId)
  const timeoutMs = Math.min(Math.max(input.timeout_s ?? 0, 0), MAX_LONG_POLL_S) * 1000
  // Subscribe before resuming so an event between the two calls still wakes the poll.
  let seen = false
  let wake = () => {}
  const unsubscribe = timeoutMs > 0 ? deps.subscribe((event) => { if (relevant(event, projectId)) { seen = true; wake() } }) : () => {}
  try {
    const resume = () => unwrap<EventReplay>(deps.call('sync.resume', { epoch: input.epoch, sinceSeq: input.since_seq }))
    let replay = await resume()
    if (replay.gap || replay.epoch !== input.epoch) return resync(deps, projectId)
    let events = replay.events.filter((event) => relevant(event, projectId))
    if (!events.length && timeoutMs > 0 && !deps.signal.aborted) {
      await waitFor(() => seen, (fn) => { wake = fn }, timeoutMs, deps.signal)
      if (deps.signal.aborted) throw new ChangesError('aborted', 'The request was cancelled.')
      replay = await resume()
      if (replay.gap || replay.epoch !== input.epoch) return resync(deps, projectId)
      events = replay.events.filter((event) => relevant(event, projectId))
    }
    if (events.length > MAX_EVENTS) {
      // Continue from the last returned event; the rest is delivered by the next call.
      const page = events.slice(0, MAX_EVENTS)
      return { resync: false, epoch: replay.epoch, seq: page[page.length - 1].seq, events: page.map(compactEvent), truncated: true }
    }
    return { resync: false, epoch: replay.epoch, seq: replay.seq, events: events.map(compactEvent) }
  } finally { unsubscribe() }
}
