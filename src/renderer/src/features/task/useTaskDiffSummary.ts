import { useEffect, useState } from 'react'
import { WORKSPACE_TARGET, type DiffSummary, type Task } from '@shared/types'
import { useStore } from '../../store/useStore'

export type DiffSummaryState =
  | { status: 'idle'; summary: null }
  | { status: 'loading'; summary: null }
  | { status: 'ready'; summary: DiffSummary }
  | { status: 'error'; summary: null }

export type KeyedDiffSummaryState = DiffSummaryState & { key: string | null }
export type ReviewAction = 'mark_done' | 'approve' | 'apply' | null

export const IDLE_DIFF_SUMMARY: DiffSummaryState = { status: 'idle', summary: null }
export const LOADING_DIFF_SUMMARY: DiffSummaryState = { status: 'loading', summary: null }
export const ERROR_DIFF_SUMMARY: DiffSummaryState = { status: 'error', summary: null }

type DiffSummaryTask = Pick<Task, 'id' | 'mode' | 'repo' | 'worktreePath' | 'runState' | 'column' | 'updatedAt'>

/** Build an invalidation key for a task's diff summary, or null when fetching does not apply. */
export function diffSummaryRequestKey(task: DiffSummaryTask, enabled: boolean): string | null {
  if (!enabled || task.mode === 'plan' || task.repo === WORKSPACE_TARGET || !task.worktreePath) return null
  return JSON.stringify([task.id, task.mode, task.repo ?? null, task.worktreePath, task.runState, task.column, task.updatedAt])
}

/** Resolve the current diff summary state synchronously so key changes never leak stale results. */
export function resolveDiffSummaryState(current: KeyedDiffSummaryState, requestKey: string | null): DiffSummaryState {
  if (!requestKey) return IDLE_DIFF_SUMMARY
  if (current.key !== requestKey) return LOADING_DIFF_SUMMARY
  if (current.status === 'ready') return { status: 'ready', summary: current.summary }
  if (current.status === 'error') return ERROR_DIFF_SUMMARY
  if (current.status === 'loading') return LOADING_DIFF_SUMMARY
  return IDLE_DIFF_SUMMARY
}

/** Start loading a task's diff summary and return a cancellation callback for stale runs. */
export function startDiffSummaryRequest(
  taskId: string,
  requestKey: string,
  setState: (state: KeyedDiffSummaryState) => void,
  fetchDiffSummary: (id: string) => Promise<DiffSummary> = (id) => window.aide.tasks.diffSummary(id)
): () => void {
  let active = true
  setState({ key: requestKey, ...LOADING_DIFF_SUMMARY })
  fetchDiffSummary(taskId).then(
    (summary) => {
      if (!active) return
      if (summary && typeof summary.hasChanges === 'boolean') {
        setState({ key: requestKey, status: 'ready', summary })
      } else {
        setState({ key: requestKey, ...ERROR_DIFF_SUMMARY })
      }
    },
    () => {
      if (active) setState({ key: requestKey, ...ERROR_DIFF_SUMMARY })
    }
  )
  return () => {
    active = false
  }
}

/** Determine the primary review action for a task given its resolved diff summary state. */
export function getReviewAction(
  task: Pick<Task, 'mode' | 'repo' | 'worktreePath' | 'runState' | 'column'>,
  diff: DiffSummaryState
): ReviewAction {
  if (task.mode === 'plan' || task.column !== 'review' || task.runState === 'running') return null
  if (task.repo === WORKSPACE_TARGET) return 'mark_done'
  if (!task.worktreePath || diff.status !== 'ready') return null
  return diff.summary.hasChanges ? 'apply' : 'approve'
}

/** Build the target Done column order with the approved task first followed by existing project Done tasks. */
export function buildApproveOrderedIds(tasks: Record<string, Task>, task: Pick<Task, 'id' | 'projectId'>): string[] {
  const existingDoneIds = Object.values(tasks)
    .filter((t) => t.projectId === task.projectId && t.column === 'done' && t.id !== task.id)
    .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)
    .map((t) => t.id)
  return [task.id, ...existingDoneIds]
}

/** Move an unchanged review task directly to the top of its project's Done column. */
export function approveTask(taskId: string, fallbackTask?: Pick<Task, 'id' | 'projectId'>): Promise<void> {
  const { tasks, moveTask } = useStore.getState()
  const current = tasks[taskId] ?? fallbackTask
  if (!current) return Promise.resolve()
  return moveTask(current.id, 'done', buildApproveOrderedIds(tasks, current))
}

/** Load and invalidate a task's diff summary across identity, worktree, run, column, and update changes. */
export function useTaskDiffSummary(task: DiffSummaryTask, enabled = true): DiffSummaryState {
  const requestKey = diffSummaryRequestKey(task, enabled)
  const [state, setState] = useState<KeyedDiffSummaryState>(() =>
    requestKey ? { key: requestKey, ...LOADING_DIFF_SUMMARY } : { key: null, ...IDLE_DIFF_SUMMARY }
  )

  useEffect(() => {
    if (!requestKey) {
      setState({ key: null, ...IDLE_DIFF_SUMMARY })
      return
    }
    return startDiffSummaryRequest(task.id, requestKey, setState)
  }, [requestKey, task.id])

  return resolveDiffSummaryState(state, requestKey)
}
