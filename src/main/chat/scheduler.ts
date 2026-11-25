import type { ChatMessage, ChatSchedule } from '@shared/types'
import { computeNextRun } from '@shared/chatSchedule'
import { MAX_AUTONOMOUS_TURNS_PER_DAY } from '@shared/agentTools'
import type { Project } from '@shared/types'
import { agentModeAvailability, type AgentAvailability } from './agentAvailability'
import * as repo from '../repo'
import { expireApprovals } from './approvals'
import { chatBusy, startChatTurn } from './service'
import { prepareRunNow } from './schedules'
import { taskFollowUpReady, startTaskTransitions, stopTaskTransitions } from './taskTransitions'
import { runWatch, type TurnStarter } from './watch'
import { readChatState, writeChatState } from './state'
import { operationsStopping } from '../services/operationContext'

export const SCHEDULER_TICK_MS = 30_000
const DAY = 24 * 3_600_000
type BudgetKind = 'day' | 'watchHour' | 'watchTask'

export class ChatScheduler {
  private timer?: ReturnType<typeof setInterval>
  private ticking = false
  private stopped = true

  constructor(private readonly runtime: {
    start?: TurnStarter
    busy?: (projectId: string) => boolean
    notifyBudget?: (projectId: string, kind: BudgetKind) => void
    notifyAgentUnavailable?: (projectId: string, reason: string) => void
    agentAvailability?: (project: Project) => AgentAvailability
  } = {}) {}

  start(): void {
    if (this.timer || operationsStopping()) return
    this.stopped = false
    startTaskTransitions()
    this.timer = setInterval(() => this.tick(), SCHEDULER_TICK_MS)
    this.timer.unref()
    this.tick()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    stopTaskTransitions()
  }

  private budgetLimited = (projectId: string, kind: BudgetKind): void => {
    if (!this.runtime.notifyBudget) return
    const key = `budgetNotice:${projectId}:${kind}`
    const last = readChatState<number>(key)
    if (last !== undefined && Date.now() - last < (kind === 'watchHour' ? 3_600_000 : DAY)) return
    writeChatState(key, Date.now())
    this.runtime.notifyBudget(projectId, kind)
  }

  private agentUnavailable = (projectId: string, reason: string): void => {
    if (!this.runtime.notifyAgentUnavailable) return
    const key = `agentUnavailableNotice:${projectId}`
    const last = readChatState<number>(key)
    if (last !== undefined && Date.now() - last < DAY) return
    writeChatState(key, Date.now())
    this.runtime.notifyAgentUnavailable(projectId, reason)
  }

  private availability(project: Project): AgentAvailability {
    return (this.runtime.agentAvailability ?? agentModeAvailability)(project)
  }

  tick(): void {
    if (this.stopped || this.ticking || operationsStopping()) return
    this.ticking = true
    try {
      const now = Date.now()
      expireApprovals(now)
      for (const purpose of ['follow_up', 'recurring'] as const) {
        for (const project of repo.listProjects()) {
          const plans = repo.listChatSchedules(project.id).filter((plan) => plan.purpose === purpose)
            .sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity))
          for (const plan of plans) {
            if (this.stopped || operationsStopping()) return
            try { this.runPlan(plan, now) } catch (error) { this.report(error) }
          }
        }
      }
      for (const project of repo.listProjects()) {
        if (this.stopped || operationsStopping()) return
        try {
          runWatch(project.id, now, { busy: this.runtime.busy ?? chatBusy, start: this.runtime.start ?? startChatTurn, budgetLimited: this.budgetLimited,
            agentAvailability: (p) => this.availability(p), agentUnavailable: this.agentUnavailable })
        } catch (error) { this.report(error) }
      }
    } finally { this.ticking = false }
  }

  private runPlan(candidate: ChatSchedule, now: number): void {
    const plan = repo.getChatSchedule(candidate.id)
    if (!plan || plan.status !== 'active' || plan.nextRunAt === null || plan.nextRunAt > now) return
    if (plan.spec.kind === 'onTaskSettled' && !taskFollowUpReady(plan)) return
    if (now - plan.nextRunAt > DAY) {
      const nextRunAt = computeNextRun(plan.spec, now)
      repo.updateChatSchedule(plan.id, { nextRunAt, ...(nextRunAt === null ? { status: 'finished' as const } : {}), lastStatus: 'interrupted' })
      return
    }
    const project = repo.getProject(plan.projectId)
    if (plan.mode === 'agent' && project.settings.chatMode !== 'agent') return
    if ((this.runtime.busy ?? chatBusy)(project.id)) return
    if (repo.getChatAutonomousBudget(project.id, now).turns >= MAX_AUTONOMOUS_TURNS_PER_DAY) { this.budgetLimited(project.id, 'day'); return }
    if (plan.mode === 'agent') {
      // Skipped, not failed: the plan keeps its schedule and runs once a configured provider is available.
      const availability = this.availability(project)
      if (!availability.available) { this.agentUnavailable(project.id, availability.reason); return }
    }
    const nextRunAt = computeNextRun(plan.spec, now)
    const start = this.runtime.start ?? startChatTurn
    start(project.id, plan.prompt, {
      source: plan.purpose === 'follow_up' ? 'follow_up' : 'schedule', mode: plan.mode,
      ...(plan.conversationId ? { conversationId: plan.conversationId } : {}),
      scheduleId: plan.id, approvalId: plan.approvalId ?? undefined, depth: plan.depth,
      triggerKey: `schedule:${plan.id}:${plan.nextRunAt}`,
      triggerTaskIds: plan.spec.kind === 'onTaskSettled' ? [plan.spec.taskId] : []
    }, { revision: plan.revision, patch: { nextRunAt, lastRunAt: now, status: nextRunAt === null ? 'finished' : 'active' } })
  }

  private report(error: unknown): void {
    if (!['busy', 'conflict', 'forbidden'].includes((error as { code?: string })?.code ?? '')) console.error('Chat scheduler failed', error)
  }
}

export function runScheduleNow(projectId: string, scheduleId: string, conversationId?: string) {
  const { prompt, ...meta } = prepareRunNow(projectId, scheduleId)
  const targetConversationId = conversationId ?? meta.conversationId
  return startChatTurn(projectId, prompt, { ...meta, ...(targetConversationId ? { conversationId: targetConversationId } : {}) })
}

export function settleScheduledTurn(message: ChatMessage): void {
  if (!message.scheduleId || message.source === 'user') return
  const plan = repo.getChatSchedule(message.scheduleId)
  if (plan?.lastMessageId === message.id && plan.lastStatus !== message.status) repo.updateChatSchedule(plan.id, { lastStatus: message.status })
}

/** Recovery can finalize a message without invoking its executor's settled callback. */
export function recoverScheduledTurns(): void {
  for (const project of repo.listProjects()) for (const plan of repo.listChatSchedules(project.id)) {
    const message = plan.lastMessageId ? repo.getChatMessage(plan.lastMessageId) : undefined
    if (message?.projectId === project.id && message.status !== 'running') settleScheduledTurn(message)
  }
}
