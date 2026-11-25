import type { ChatMode, ChatSchedule, ChatScheduleSpec } from '@shared/types'
import type { TaskStartResult } from '@shared/remote'
import { MAX_FOLLOW_UP_DEPTH, MAX_SCHEDULES_PER_PROJECT } from '@shared/agentTools'
import { computeNextRun, validateScheduleSpec, type PublicChatScheduleSpec } from '@shared/chatSchedule'
import * as repo from '../repo'
import { authorizeOperation } from '../services/operationContext'

export interface ScheduleInput {
  title: string
  prompt: string
  spec: PublicChatScheduleSpec
  mode?: ChatMode
  conversationId?: string | null
  parentMessageId?: string
}

/** The caller owns approvals. Invalidation must finish before the plan changes. */
export interface ScheduleEditOptions {
  invalidateApproval?: (approvalId: string) => void
}

function text(value: string, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error(`${name} must contain 1 to ${max} characters`)
  return value.trim()
}

function validateMode(mode: ChatMode): void {
  if (mode !== 'consult' && mode !== 'agent') throw new Error('Invalid schedule mode')
}

function validatePublicSpec(spec: PublicChatScheduleSpec, now: number): void {
  validateScheduleSpec(spec)
  if ((spec as ChatScheduleSpec).kind === 'onTaskSettled') throw new Error('Task settlement is an internal schedule')
  if (spec.kind === 'once' && spec.at <= now) throw new Error('Schedule must be in the future')
}

function requireSchedule(projectId: string, id: string): ChatSchedule {
  const schedule = repo.getChatSchedule(id)
  if (!schedule || schedule.projectId !== projectId) throw new Error('Schedule not found')
  return schedule
}

function invalidate(schedule: ChatSchedule, options: ScheduleEditOptions): void {
  if (!schedule.approvalId) return
  if (!options.invalidateApproval) throw new Error('The caller must invalidate the original schedule approval')
  options.invalidateApproval(schedule.approvalId)
}

export function listSchedules(projectId: string): ChatSchedule[] {
  repo.getProject(projectId)
  return repo.listChatSchedules(projectId)
}

export function createSchedule(projectId: string, input: ScheduleInput, createdBy: 'user' | 'agent' = 'user'): ChatSchedule {
  const now = Date.now()
  const project = repo.getProject(projectId)
  const title = text(input.title, 'Title', 120)
  const prompt = text(input.prompt, 'Prompt', 8000)
  validatePublicSpec(input.spec, now)
  const mode = input.mode === undefined ? project.settings.chatMode ?? 'consult' : input.mode
  validateMode(mode)
  if (createdBy !== 'user' && createdBy !== 'agent') throw new Error('Invalid schedule author')
  if (repo.listChatSchedules(projectId).filter((plan) => plan.purpose === 'recurring' && plan.status !== 'finished').length >= MAX_SCHEDULES_PER_PROJECT) {
    throw new Error(`At most ${MAX_SCHEDULES_PER_PROJECT} unfinished schedules are allowed per project`)
  }
  return repo.createChatSchedule({
    projectId, title, prompt, spec: input.spec, mode, createdBy, purpose: 'recurring',
    conversationId: input.conversationId, parentMessageId: input.parentMessageId,
    status: createdBy === 'agent' ? 'pending_approval' : 'active',
    nextRunAt: computeNextRun(input.spec, now)
  })
}

export function updateSchedule(projectId: string, id: string, patch: Partial<ScheduleInput>, options: ScheduleEditOptions = {}): ChatSchedule {
  const now = Date.now()
  const schedule = requireSchedule(projectId, id)
  if (schedule.purpose !== 'recurring' || schedule.status === 'finished') throw new Error('Schedule cannot be edited')
  const title = text(patch.title === undefined ? schedule.title : patch.title, 'Title', 120)
  const prompt = text(patch.prompt === undefined ? schedule.prompt : patch.prompt, 'Prompt', 8000)
  const spec = patch.spec ?? (schedule.spec as PublicChatScheduleSpec)
  // An unchanged once deadline may already be due while another turn is busy.
  if (patch.spec !== undefined) validatePublicSpec(patch.spec, now)
  const mode = patch.mode === undefined ? schedule.mode : patch.mode
  validateMode(mode)
  const changed = title !== schedule.title || prompt !== schedule.prompt || mode !== schedule.mode || JSON.stringify(spec) !== JSON.stringify(schedule.spec)
  if (!changed) return schedule
  const needsApproval = schedule.createdBy === 'agent'
  if (needsApproval && schedule.status === 'pending_approval') invalidate(schedule, options)
  return repo.updateChatSchedule(id, {
    title, prompt, spec, mode,
    ...(patch.spec === undefined ? {} : { nextRunAt: computeNextRun(spec, now) }),
    ...(needsApproval ? { status: 'pending_approval', approvalId: null } : {})
  })!
}

/** Called only after approval by the higher layer; revision binds it to reviewed content. */
export function activateSchedule(projectId: string, id: string, expectedRevision: number): ChatSchedule {
  const schedule = requireSchedule(projectId, id)
  if (schedule.status !== 'pending_approval' || schedule.revision !== expectedRevision) throw new Error('Schedule approval is stale')
  return repo.updateChatSchedule(id, { status: 'active' })!
}

export function pauseSchedule(projectId: string, id: string): ChatSchedule {
  const schedule = requireSchedule(projectId, id)
  if (schedule.status === 'paused') return schedule
  if (schedule.status !== 'active') throw new Error('Only active schedules can be paused')
  return repo.updateChatSchedule(id, { status: 'paused' })!
}

export function resumeSchedule(projectId: string, id: string): ChatSchedule {
  const schedule = requireSchedule(projectId, id)
  if (schedule.status !== 'paused') throw new Error('Only paused schedules can be resumed')
  if (schedule.purpose === 'follow_up' && schedule.mode === 'agent' && repo.getProject(projectId).settings.chatMode !== 'agent') {
    throw new Error('Agent follow-ups require Agent mode')
  }
  const nextRunAt = schedule.spec.kind === 'interval' || schedule.spec.kind === 'daily'
    ? computeNextRun(schedule.spec, Date.now()) : schedule.nextRunAt
  return repo.updateChatSchedule(id, { status: 'active', nextRunAt })!
}

export function removeSchedule(projectId: string, id: string, options: ScheduleEditOptions = {}): void {
  const schedule = requireSchedule(projectId, id)
  if (schedule.status === 'pending_approval') invalidate(schedule, options)
  repo.removeChatSchedule(id)
}

/** T10 starts the turn. Preparing a manual run never consumes or reschedules it. */
export function prepareRunNow(projectId: string, id: string) {
  const schedule = requireSchedule(projectId, id)
  if (schedule.status === 'pending_approval' || schedule.status === 'finished') throw new Error('Schedule is not approved for running')
  return {
    projectId, prompt: schedule.prompt, mode: schedule.mode, source: 'user' as const, scheduleId: id, depth: 0,
    ...(schedule.conversationId ? { conversationId: schedule.conversationId } : {})
  }
}

export type FollowUpOptions = {
  approvalId?: string
  parentMessageId?: string
  conversationId?: string | null
  depth: number
  /** Omit for an immediately due continuation. */
  at?: number
} & ({ taskId: string; startedAt: number } | { taskId?: undefined; startedAt?: never })

export function enqueueFollowUp(projectId: string, prompt: string, options: FollowUpOptions): ChatSchedule {
  authorizeOperation()
  const project = repo.getProject(projectId)
  prompt = text(prompt, 'Prompt', 8000)
  if (!Number.isInteger(options.depth) || options.depth < 0 || options.depth > MAX_FOLLOW_UP_DEPTH) {
    throw new Error(`Follow-up depth must be an integer from 0 to ${MAX_FOLLOW_UP_DEPTH}`)
  }
  if (options.approvalId !== undefined) text(options.approvalId, 'Approval ID', 200)
  const spec: ChatScheduleSpec = options.taskId !== undefined
    ? { kind: 'onTaskSettled', taskId: options.taskId, startedAt: options.startedAt! }
    : { kind: 'once', at: options.at ?? Date.now() }
  validateScheduleSpec(spec)
  if (spec.kind === 'onTaskSettled') {
    if (options.at !== undefined) throw new Error('Task follow-ups cannot have a clock deadline')
    if (repo.getTask(spec.taskId).projectId !== projectId) throw new Error('Task belongs to another project')
  }
  const existing = repo.listChatSchedules(projectId).find((plan) => plan.purpose === 'follow_up' && (
    spec.kind === 'onTaskSettled'
      ? plan.spec.kind === 'onTaskSettled' && plan.spec.taskId === spec.taskId && plan.spec.startedAt === spec.startedAt
      : options.approvalId !== undefined && plan.approvalId === options.approvalId && plan.spec.kind === 'once'
  ))
  if (existing) return existing
  return repo.createChatSchedule({
    projectId, title: spec.kind === 'onTaskSettled' ? 'Review task outcome' : 'Follow-up', prompt, spec,
    purpose: 'follow_up', createdBy: 'system', mode: 'agent', depth: options.depth,
    approvalId: options.approvalId ?? null, conversationId: options.conversationId, parentMessageId: options.parentMessageId,
    status: project.settings.chatMode === 'agent' ? 'active' : 'paused',
    nextRunAt: spec.kind === 'once' ? spec.at : null
  })
}

/** Preserve the pipeline registration timestamp, even if storing the plan happens later. */
export function enqueueTaskFollowUp(projectId: string, prompt: string, start: TaskStartResult, options: Pick<FollowUpOptions, 'approvalId' | 'depth' | 'parentMessageId'>): ChatSchedule {
  return enqueueFollowUp(projectId, prompt, { ...options, taskId: start.taskId, startedAt: start.startedAt })
}

export function finishTaskFollowUps(projectId: string, taskId: string): void {
  for (const plan of repo.listChatSchedules(projectId)) {
    if (plan.purpose === 'follow_up' && plan.spec.kind === 'onTaskSettled' && plan.spec.taskId === taskId && plan.status !== 'finished') {
      repo.updateChatSchedule(plan.id, { status: 'finished', nextRunAt: null })
    }
  }
}

export function pauseAgentFollowUps(projectId: string): void {
  for (const plan of repo.listChatSchedules(projectId)) {
    if (plan.purpose === 'follow_up' && plan.mode === 'agent' && plan.status === 'active') {
      repo.updateChatSchedule(plan.id, { status: 'paused' })
    }
  }
}
