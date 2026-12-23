import type { AttachmentUpload, Task } from './types'

export interface GrillQuestion {
  question: string
  recommendation: string
  /** Alternative answers besides the recommendation (may be absent/empty = free text only). */
  options?: string[]
}
/** answers[i] belongs to questions[i]; '' = not answered. */
export interface GrillRound { questions: GrillQuestion[]; answers: string[] }

export interface GrillRequest {
  /** Renderer-generated UUID, stable for one interview. */
  sessionId: string
  projectId: string
  /** Existing task: main uses its stored attachments. */
  taskId?: string
  title: string
  /** The original draft text, unchanged across rounds. */
  description: string
  /** Full transcript so far. */
  rounds: GrillRound[]
  /** The user wants the specification now. */
  finish?: boolean
  /** The user accepted an alternative when the orchestrator cannot run this interview. */
  allowFallback?: boolean
  /** Draft attachments (new task only). */
  images?: AttachmentUpload[]
}

export type GrillStep =
  | { kind: 'questions'; questions: GrillQuestion[] }
  | { kind: 'spec'; title: string; description: string }
  | { kind: 'fallback'; message: string }

export interface GrillSaveRequest {
  projectId: string
  taskId: string
  title?: string
  description: string
}

export interface GrillApi {
  eligible(projectId: string, taskId: string): Promise<boolean>
  next(input: GrillRequest): Promise<GrillStep>
  cancel(sessionId: string): Promise<void>
  /** Writes the confirmed specification to an existing task. */
  save(input: GrillSaveRequest): Promise<Task>
}
