import type { ChatApproval, ChatConversation, ChatSchedule, ChatMessage, ChatSnapshot, Project, Run, RunEvent, Task } from './types'

/** Transport-neutral contract. A transport authenticates deviceId before dispatch. */
export interface RemoteRequest {
  deviceId: string
  requestId?: string
  commandId?: string
  op: string
  params: unknown
}
export type RemoteErrorCode = 'invalid_request' | 'unauthorized' | 'forbidden' | 'not_found' | 'conflict' | 'busy' | 'internal' | 'pending' | 'interrupted' | 'terminal_disabled' | 'upload_missing'
export interface RemoteError { code: RemoteErrorCode; message: string }
/** A redelivered pending/interrupted mutation returns ok: false, its status as
 * error.code, and the saved state (including any checkpoint) in state. It is not
 * an operation result. Query commands.status to reconcile; never retry it with
 * a new commandId to resolve an uncertain outcome. That query returns CommandState
 * as its normal result. Completed mutations replay their original response.
 */
export type RemoteResponse = { ok: true; result: unknown } | { ok: false; error: RemoteError; state?: CommandState }
export type CommandStatus = 'pending' | 'succeeded' | 'failed' | 'interrupted'
export interface CommandState {
  commandId: string
  op: string
  status: CommandStatus
  result: unknown
  error: RemoteError | null
  createdAt: number
  completedAt: number | null
}
/** tasks.start/requestChanges acknowledge pipeline registration, not an agent
 * run. startedAt is the registration time and runState is observed immediately
 * after registration. Agent runs are created asynchronously; use tasks.runs and
 * runChanged/runEvent to follow them, and tasks.get for the current task state.
 */
export interface TaskStartResult {
  taskId: string
  startedAt: number
  runState: Task['runState']
}
export interface EventPayloads {
  projectChanged: Project
  projectRemoved: { id: string }
  chatChanged: ChatMessage
  chatConversationChanged: ChatConversation
  chatConversationRemoved: { projectId: string; conversationId: string }
  chatScheduleChanged: ChatSchedule
  chatScheduleRemoved: { id: string; projectId: string }
  chatApprovalChanged: ChatApproval
  openChat: { projectId: string; conversationId?: string; approvalId?: string }
  chatCleared: { projectId: string; conversationId?: string | null }
  taskChanged: Task
  taskRemoved: { id: string; projectId: string }
  runEvent: RunEvent & { taskId: string }
  runChanged: Run
  terminalData: { id: string; data: string }
  terminalExit: { id: string; code: number }
  deployOutput: { projectId: string; repoPath: string; data: string }
  keepAwakeChanged: { enabled: boolean; supported: boolean; untilFinished: boolean }
}
export type AideEvent = {
  [K in keyof EventPayloads]: { seq: number; type: K; payload: EventPayloads[K]; projectId?: string; localOnly?: boolean }
}[keyof EventPayloads]
export type EventReplay = { epoch: string; seq: number; gap: true } | { epoch: string; seq: number; gap: false; events: AideEvent[] }
/** Remote epoch is opaque and binds the server session and device scope. On gap,
 * replace cached state with a snapshot. Subscribe/buffer before requesting it,
 * then apply only buffered events with seq > snapshot.seq. Sequence holes are
 * expected. The transport must authenticate deviceId and reauthorize delivery.
 */
export interface RemoteSnapshot {
  epoch: string
  seq: number
  projects: Project[]
  tasks: Record<string, Task[]>
  chat: Record<string, ChatSnapshot>
}
