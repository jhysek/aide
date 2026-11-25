import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { AideEvent, EventPayloads, EventReplay } from '@shared/remote'
import { getDb, schema } from './db'

export const epoch = randomUUID()
export const EVENT_BUFFER_SIZE = 2000
let seq = 0
// Only evicted replayable events make a cursor incomplete. Local events leave
// intentional holes in the sequence and must not advance this watermark.
let evictedThrough = 0
const buffer: AideEvent[] = []
const listeners = new Set<(event: AideEvent) => void>()
export const currentSeq = (): number => seq

export function subscribe(listener: (event: AideEvent) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function eventsSince(sinceSeq: number, sessionId: string = epoch): EventReplay {
  if (sessionId !== epoch || !Number.isSafeInteger(sinceSeq) || sinceSeq < 0 || sinceSeq > seq || sinceSeq < evictedThrough) {
    return { epoch, seq, gap: true }
  }
  return { epoch, seq, gap: false, events: structuredClone(buffer.filter((event) => event.seq > sinceSeq)) }
}

function projectForTask(taskId: string): string | undefined {
  return getDb().select({ projectId: schema.tasks.projectId }).from(schema.tasks).where(eq(schema.tasks.id, taskId)).get()?.projectId
}

function publish<K extends keyof EventPayloads>(type: K, payload: EventPayloads[K], projectId?: string, localOnly = false): void {
  const event = { seq: ++seq, type, payload, projectId, localOnly } as AideEvent
  if (!localOnly) {
    buffer.push(structuredClone(event))
    if (buffer.length > EVENT_BUFFER_SIZE) evictedThrough = buffer.shift()!.seq
  }
  for (const listener of listeners) {
    // A disconnected transport/window must not turn a committed DB mutation into a failure.
    // Only schedules and approvals have nested local payloads; keep terminal traffic cheap.
    const shallow = localOnly && type !== 'chatScheduleChanged' && type !== 'chatApprovalChanged'
    try { listener(shallow ? { ...event, payload: { ...event.payload } } as AideEvent : structuredClone(event)) } catch (error) { console.error('Event listener failed', error) }
  }
}

export const emit = {
  projectChanged: (project: EventPayloads['projectChanged']) => publish('projectChanged', project, project.id),
  projectRemoved: (id: string) => publish('projectRemoved', { id }, id),
  chatChanged: (message: EventPayloads['chatChanged']) => publish('chatChanged', message, message.projectId),
  chatConversationChanged: (conversation: EventPayloads['chatConversationChanged']) => publish('chatConversationChanged', conversation, conversation.projectId),
  chatConversationRemoved: (projectId: string, conversationId: string) => publish('chatConversationRemoved', { projectId, conversationId }, projectId),
  chatScheduleChanged: (schedule: EventPayloads['chatScheduleChanged']) => publish('chatScheduleChanged', schedule, schedule.projectId, true),
  chatScheduleRemoved: (id: string, projectId: string) => publish('chatScheduleRemoved', { id, projectId }, projectId, true),
  chatApprovalChanged: (approval: EventPayloads['chatApprovalChanged']) => publish('chatApprovalChanged', approval, approval.projectId, true),
  openChat: (payload: EventPayloads['openChat']) => publish('openChat', payload, payload.projectId, true),
  chatCleared: (projectId: string, conversationId?: string | null) =>
    publish('chatCleared', { projectId, ...(conversationId !== undefined ? { conversationId } : {}) }, projectId),
  taskChanged: (task: EventPayloads['taskChanged']) => publish('taskChanged', task, task.projectId),
  taskRemoved: (id: string, projectId: string) => publish('taskRemoved', { id, projectId }, projectId),
  runEvent: (ev: EventPayloads['runEvent']) => publish('runEvent', ev, projectForTask(ev.taskId)),
  runChanged: (run: EventPayloads['runChanged']) => publish('runChanged', run, projectForTask(run.taskId)),
  terminalData: (id: string, data: string) => publish('terminalData', { id, data }, undefined, true),
  deployOutput: (projectId: string, repoPath: string, data: string) => publish('deployOutput', { projectId, repoPath, data }, undefined, true),
  terminalExit: (id: string, code: number) => publish('terminalExit', { id, code }, undefined, true),
  keepAwakeChanged: (state: EventPayloads['keepAwakeChanged']) => publish('keepAwakeChanged', state, undefined, true)
}
