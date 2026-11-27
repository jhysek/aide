import type { AideApi } from '@shared/api'
import { validateScheduleSpec, type PublicChatScheduleSpec } from '@shared/chatSchedule'
import type { AttachmentUpload, ChatMode, ChatSchedule, ChatScheduleSpec } from '@shared/types'
import type { Service } from './types'
import { ServiceError } from './errors'
import * as repo from '../repo'
import { cancelChat, chatAttachmentData, chatHistory, clearChat, createConversation, deleteConversation, listConversations, sendChat, undoChatTurn } from '../chat/service'
import { agentModeAvailability } from '../chat/agentAvailability'
import { createSchedule, listSchedules, pauseSchedule, removeSchedule, resumeSchedule, updateSchedule } from '../chat/schedules'
import { runScheduleNow } from '../chat/scheduler'
import { approve, invalidateScheduleApproval, listApprovals, reject } from '../chat/approvals'

function requireId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || value.includes('\0')) {
    throw new ServiceError('invalid_request', `Invalid ${name}.`)
  }
  return value
}

function requirePlainObject(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new ServiceError('invalid_request', `Invalid ${name}.`)
  }
  return value as Record<string, unknown>
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], name: string): void {
  if (Reflect.ownKeys(record).some((key) => typeof key !== 'string' || !allowed.includes(key))) {
    throw new ServiceError('invalid_request', `Unknown ${name} parameter.`)
  }
}

function requireText(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    throw new ServiceError('invalid_request', `${name} must contain 1 to ${max} characters.`)
  }
  return value.trim()
}

function requireMode(value: unknown): ChatMode {
  if (value !== 'consult' && value !== 'agent') {
    throw new ServiceError('invalid_request', 'Invalid schedule mode.')
  }
  return value
}

function requirePublicSpec(value: unknown, now: number): PublicChatScheduleSpec {
  const raw = requirePlainObject(value, 'schedule spec')
  let spec: PublicChatScheduleSpec
  switch (raw.kind) {
    case 'once':
      assertAllowedKeys(raw, ['kind', 'at'], 'schedule spec')
      spec = { kind: 'once', at: raw.at as number }
      break
    case 'interval':
      assertAllowedKeys(raw, ['kind', 'everyMinutes'], 'schedule spec')
      spec = { kind: 'interval', everyMinutes: raw.everyMinutes as number }
      break
    case 'daily':
      assertAllowedKeys(raw, ['kind', 'time', 'weekdays'], 'schedule spec')
      spec = raw.weekdays === undefined
        ? { kind: 'daily', time: raw.time as string }
        : { kind: 'daily', time: raw.time as string, weekdays: raw.weekdays as number[] }
      break
    case 'onTaskSettled':
      throw new ServiceError('invalid_request', 'Task settlement is an internal schedule.')
    default:
      throw new ServiceError('invalid_request', 'Unknown schedule kind.')
  }
  try {
    validateScheduleSpec(spec)
  } catch (error) {
    throw new ServiceError('invalid_request', error instanceof Error ? error.message : 'Invalid schedule specification.')
  }
  if (spec.kind === 'once' && spec.at <= now) {
    throw new ServiceError('invalid_request', 'Schedule must be in the future.')
  }
  return spec
}

function sameSpec(a: PublicChatScheduleSpec, b: ChatScheduleSpec): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'once':
      return b.kind === 'once' && a.at === b.at
    case 'interval':
      return b.kind === 'interval' && a.everyMinutes === b.everyMinutes
    case 'daily':
      return b.kind === 'daily' && a.time === b.time &&
        (a.weekdays?.length ?? 0) === (b.weekdays?.length ?? 0) &&
        (a.weekdays ?? []).every((day, idx) => day === b.weekdays?.[idx])
  }
}

function requireSchedule(id: string): ChatSchedule {
  const schedule = repo.getChatSchedule(requireId(id, 'schedule id'))
  if (!schedule) throw new ServiceError('not_found', 'Schedule not found.')
  return schedule
}

function optionalId(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : requireId(value, name)
}

export const chat: Service<Omit<AideApi['chat'], 'setViewState'>> = {
  conversations: (projectId: string) => listConversations(requireId(projectId, 'projectId')),
  createConversation: (projectId: string, title?: string) => {
    const pid = requireId(projectId, 'projectId')
    if (title !== undefined) {
      if (typeof title !== 'string' || title.includes('\0') || title.trim().length > 120) {
        throw new ServiceError('invalid_request', 'Title must contain at most 120 characters.')
      }
      return createConversation(pid, title.trim())
    }
    return createConversation(pid)
  },
  deleteConversation: (projectId: string, conversationId: string) =>
    deleteConversation(requireId(projectId, 'projectId'), requireId(conversationId, 'conversationId')),
  history: (projectId: string, conversationId?: string) =>
    chatHistory(requireId(projectId, 'projectId'), optionalId(conversationId, 'conversationId')),
  send: (projectId: string, content: string, images?: AttachmentUpload[], conversationId?: string) =>
    sendChat(requireId(projectId, 'projectId'), content, images, optionalId(conversationId, 'conversationId')),
  attachmentData: (messageId: string, attachmentId: string) => chatAttachmentData(messageId, attachmentId),
  cancel: (projectId: string, messageId: string) => cancelChat(projectId, messageId),
  clear: (projectId: string, conversationId?: string) =>
    clearChat(requireId(projectId, 'projectId'), optionalId(conversationId, 'conversationId')),
  agentAvailability: (projectId: string) => {
    const result = agentModeAvailability(repo.getProject(requireId(projectId, 'projectId')))
    return result.available ? { available: true } : { available: false, reason: result.reason }
  },
  schedules: (projectId: string) => listSchedules(requireId(projectId, 'projectId')),
  createSchedule: (input) => {
    const raw = requirePlainObject(input, 'schedule input')
    assertAllowedKeys(raw, ['projectId', 'title', 'prompt', 'spec', 'mode'], 'schedule')
    const projectId = requireId(raw.projectId, 'projectId')
    const title = requireText(raw.title, 'Title', 120)
    const prompt = requireText(raw.prompt, 'Prompt', 8000)
    const spec = requirePublicSpec(raw.spec, Date.now())
    const mode = requireMode(raw.mode)
    return createSchedule(projectId, { title, prompt, spec, mode }, 'user')
  },
  updateSchedule: (id, patch) => {
    const schedule = requireSchedule(id)
    const raw = requirePlainObject(patch, 'schedule patch')
    assertAllowedKeys(raw, ['title', 'prompt', 'spec', 'mode', 'status'], 'schedule')
    if (raw.status !== undefined && raw.status !== 'active' && raw.status !== 'paused') {
      throw new ServiceError('invalid_request', 'Invalid schedule status.')
    }
    const contentPatch: Partial<{ title: string; prompt: string; spec: PublicChatScheduleSpec; mode: ChatMode }> = {}
    if (raw.title !== undefined) contentPatch.title = requireText(raw.title, 'Title', 120)
    if (raw.prompt !== undefined) contentPatch.prompt = requireText(raw.prompt, 'Prompt', 8000)
    if (raw.spec !== undefined) contentPatch.spec = requirePublicSpec(raw.spec, Date.now())
    if (raw.mode !== undefined) contentPatch.mode = requireMode(raw.mode)
    const hasContentPatch = Object.keys(contentPatch).length > 0
    if (hasContentPatch && (schedule.purpose !== 'recurring' || schedule.status === 'finished')) {
      throw new ServiceError('conflict', 'Schedule cannot be edited.')
    }
    if (raw.status === 'paused' && schedule.status !== 'active' && schedule.status !== 'paused') {
      throw new ServiceError('conflict', 'Only active schedules can be paused.')
    }
    if (raw.status === 'active' && schedule.status !== 'paused' && schedule.status !== 'active') {
      throw new ServiceError('conflict', 'Only paused schedules can be resumed.')
    }
    if (raw.status !== undefined && schedule.createdBy === 'agent' && hasContentPatch) {
      const contentChanged =
        (contentPatch.title !== undefined && contentPatch.title !== schedule.title) ||
        (contentPatch.prompt !== undefined && contentPatch.prompt !== schedule.prompt) ||
        (contentPatch.mode !== undefined && contentPatch.mode !== schedule.mode) ||
        (contentPatch.spec !== undefined && !sameSpec(contentPatch.spec, schedule.spec))
      if (contentChanged) {
        throw new ServiceError('conflict', 'Edited agent schedules require approval before changing status.')
      }
    }
    const current = hasContentPatch
      ? updateSchedule(schedule.projectId, schedule.id, contentPatch, { invalidateApproval: invalidateScheduleApproval })
      : schedule
    if (raw.status === 'paused') return pauseSchedule(current.projectId, current.id)
    if (raw.status === 'active') return current.status === 'active' ? current : resumeSchedule(current.projectId, current.id)
    return current
  },
  removeSchedule: (id: string) => {
    const schedule = requireSchedule(id)
    removeSchedule(schedule.projectId, schedule.id, { invalidateApproval: invalidateScheduleApproval })
  },
  runScheduleNow: (id: string, conversationId?: string) => {
    const schedule = requireSchedule(id)
    return runScheduleNow(schedule.projectId, schedule.id, optionalId(conversationId, 'conversationId'))
  },
  approvals: (projectId: string) => listApprovals(requireId(projectId, 'projectId')),
  approve: (id: string, input?: { secret?: string }) => {
    const approvalId = requireId(id, 'approval id')
    if (input !== undefined) {
      const raw = requirePlainObject(input, 'approval input')
      assertAllowedKeys(raw, ['secret'], 'approval input')
      if (raw.secret !== undefined && (typeof raw.secret !== 'string' || raw.secret.length > 8192 || /[\r\n\0]/.test(raw.secret))) {
        throw new ServiceError('invalid_request', 'Invalid approval secret.')
      }
    }
    return approve(approvalId, input)
  },
  reject: (id: string, note?: string) => {
    const approvalId = requireId(id, 'approval id')
    if (note !== undefined && (typeof note !== 'string' || note.length > 4000 || note.includes('\0'))) {
      throw new ServiceError('invalid_request', 'Invalid rejection note.')
    }
    return reject(approvalId, note)
  },
  undoTurn: async (messageId: string) => undoChatTurn(requireId(messageId, 'message id'))
}
