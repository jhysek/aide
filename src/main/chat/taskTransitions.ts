import type { Task, ChatSchedule } from '@shared/types'
import { subscribe } from '../events'
import * as repo from '../repo'
import { finishTaskFollowUps } from './schedules'
import { readChatState, writeChatState, removeChatState } from './state'

export const isSettled = (task: Task): boolean => ['waiting', 'failed', 'needs_input'].includes(task.runState)

export interface TaskTransition {
  state: Task['runState']
  runningAt?: number
  runId?: string
  settledAt?: number
  triggerKey?: string
}

export function getTaskTransition(taskId: string): TaskTransition | undefined {
  return readChatState<TaskTransition>(`task:${taskId}`)
}

/** A registration timestamp precedes asynchronous creation of its agent runs. */
export function taskFollowUpReady(plan: ChatSchedule): boolean {
  if (plan.spec.kind !== 'onTaskSettled') return true
  const { taskId, startedAt } = plan.spec
  let task: Task
  try { task = repo.getTask(taskId) } catch { return false }
  if (task.projectId !== plan.projectId || !isSettled(task)) return false
  const runs = repo.listRuns(taskId)
  const latest = runs.at(-1)
  if (latest && latest.startedAt >= startedAt) return latest.status !== 'running'
  const evidence = getTaskTransition(taskId)
  return !!evidence?.settledAt && (evidence.runningAt ?? -Infinity) >= startedAt
}

function reconcileFollowUp(plan: ChatSchedule): void {
  if (plan.status === 'active' && plan.spec.kind === 'onTaskSettled' && plan.nextRunAt === null && taskFollowUpReady(plan)) {
    repo.updateChatSchedule(plan.id, { nextRunAt: Date.now() })
  }
}

function observe(task: Task, recovering = false): void {
  const previous = getTaskTransition(task.id)
  const latest = repo.listRuns(task.id).at(-1)
  const currentRun = latest && latest.startedAt >= (previous?.runningAt ?? -Infinity) ? latest : undefined
  const transitioned = previous?.state === 'running'
  const retained = previous?.state === task.runState && previous.triggerKey !== undefined
  const recovered = recovering && currentRun && currentRun.status !== 'running'
  const next: TaskTransition = { ...previous, state: task.runState }
  if (task.runState === 'running') {
    if (previous?.state !== 'running') {
      next.runningAt = task.updatedAt
      next.runId = undefined
    }
    next.settledAt = undefined
    next.triggerKey = undefined
  } else if (isSettled(task) && (transitioned || retained || recovered)) {
    const runId = currentRun?.id ?? previous?.runId ?? `registration:${previous?.runningAt}`
    const triggerKey = `watch:${task.id}:${runId}:${task.runState}`
    next.runId = runId
    next.triggerKey = triggerKey
    next.settledAt = previous?.triggerKey === triggerKey ? previous.settledAt : recovering ? currentRun?.endedAt ?? Date.now() : Date.now()
  } else {
    next.settledAt = undefined
    next.triggerKey = undefined
  }
  writeChatState(`task:${task.id}`, next)
  for (const plan of repo.listChatSchedules(task.projectId)) {
    if (plan.spec.kind === 'onTaskSettled' && plan.spec.taskId === task.id) reconcileFollowUp(plan)
  }
}

let unsubscribe: (() => void) | undefined
export function startTaskTransitions(): void {
  if (unsubscribe) return
  unsubscribe = subscribe((event) => {
    if (event.type === 'taskChanged') observe(event.payload)
    else if (event.type === 'runChanged') {
      let task: Task
      try { task = repo.getTask(event.payload.taskId) } catch { return /* Removed task. */ }
      observe(task)
    } else if (event.type === 'taskRemoved') {
      finishTaskFollowUps(event.payload.projectId, event.payload.id)
      removeChatState(`task:${event.payload.id}`)
    } else if (event.type === 'chatScheduleChanged') reconcileFollowUp(event.payload)
  })
  for (const project of repo.listProjects()) {
    for (const task of repo.listTasks(project.id)) observe(task, true)
    for (const plan of repo.listChatSchedules(project.id)) reconcileFollowUp(plan)
  }
}

export function stopTaskTransitions(): void {
  unsubscribe?.()
  unsubscribe = undefined
}
