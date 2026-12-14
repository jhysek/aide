import type { AideApi } from '@shared/api'
import type { GrillSaveRequest } from '@shared/grill'
import type { TaskStartResult } from '@shared/remote'
import { reserveTaskRepair } from '../chat/failures'
import { relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Service } from './types'
import { fallbackTitle, generateTitle } from '../orchestration/titles'
import { isBlankTitle } from '../orchestration/titleText'
import { isImageAttachment, MAX_ATTACHMENTS_PER_TASK, WORKSPACE_TARGET, type AttachmentUpload, type Column, type Task, type TaskAttachment } from '@shared/types'
import * as repo from '../repo'
import { finishTaskFollowUps } from '../chat/schedules'
import { copyAttachments, readAsDataUrl, removeAttachmentFile, removeTaskAttachments, saveAttachments, validateAttachments } from '../attachments'
import { cancelTask, hasTaskStarted, isGuardedTaskRunning, isRunning, startTask, steerTask } from '../orchestration/pipeline'
import { appliedDiff, applyToMain, assertWorktree, checkConflicts, ConflictMarkersError, copyToMain, diffSummary, fullDiff, mergeMainIntoWorktree, parseNumstat, removeWorktree, withWorktreeLock } from '../git/worktrees'
import { projectPath } from '../git/paths'
import { authorizeOperation, checkpointOperation, operationContext } from './operationContext'
import { withRepositoryLock, withTaskLock } from './taskLock'
import { ServiceError } from './errors'
import { killTerminal } from '../terminal/ptyManager'
import { repoRoot } from '../git/repos'
import type { ChatApprovalAction } from '@shared/types'

/** The git repo a task works in (its project folder for tasks that never ran). */
function taskRepo(task: Pick<Task, 'projectId' | 'repo'>): string {
  return repoRoot(repo.getProject(task.projectId).path, task.repo)
}

async function validateTaskWorktree(task: Task): Promise<void> {
  if (!task.worktreePath) return
  const project = repo.getProject(task.projectId)
  projectPath(project.path, relative(project.path, task.worktreePath))
  await assertWorktree(taskRepo(task), task.worktreePath, task.branch)
}

function updateTask(id: string, patch: { title?: string; description?: string; agentGuard?: true }): Task {
  const updatedPatch = { ...patch }
  if (typeof updatedPatch.title === 'string') {
    updatedPatch.title = updatedPatch.title.trim()
    if (isBlankTitle(updatedPatch.title)) delete updatedPatch.title
  }
  return repo.updateTask(id, updatedPatch)
}

const operations: Service<Omit<AideApi['tasks'], 'start' | 'requestChanges' | 'steer'>> & {
  start(...args: Parameters<AideApi['tasks']['start']>): TaskStartResult
  requestChanges(...args: Parameters<AideApi['tasks']['requestChanges']>): TaskStartResult
  steer(...args: Parameters<AideApi['tasks']['steer']>): TaskStartResult
} = {
  list: (projectId: string) => repo.listTasks(projectId),
  create: (input) => {
    const { images, ...fields } = input
    if (fields.mode !== undefined && fields.mode !== 'implement' && fields.mode !== 'plan') {
      throw new ServiceError('invalid_request', 'Invalid task mode')
    }
    repo.getProject(fields.projectId)
    const hasTitle = !!fields.title?.trim()
    if (!hasTitle && !fields.description?.trim()) throw new ServiceError('invalid_request', 'A task needs a title or a description')
    if (images?.length) validateAttachments(images) // before creating, so a bad attachment leaves no half-made task
    let task = repo.createTask(hasTitle ? fields : { ...fields, title: fallbackTitle(fields.description) })
    checkpointOperation({ taskId: task.id })
    if (images?.length) task = repo.updateTask(task.id, { attachments: saveAttachments(task.id, images, 'task') })
    if (!hasTitle) generateTitle(task.id)
    return task
  },
  addAttachments: (id: string, images: AttachmentUpload[]) => {
    const task = repo.getTask(id)
    if (task.attachments.length + images.length > MAX_ATTACHMENTS_PER_TASK) {
      throw new Error(`A task can have at most ${MAX_ATTACHMENTS_PER_TASK} attachments.`)
    }
    return repo.updateTask(id, { attachments: [...task.attachments, ...saveAttachments(id, images, 'task')] })
  },
  removeAttachment: (id: string, attachmentId: string) => {
    const task = repo.getTask(id)
    const att = task.attachments.find((a) => a.id === attachmentId)
    if (!att) return task
    const updated = repo.updateTask(id, { attachments: task.attachments.filter((a) => a.id !== attachmentId) })
    removeAttachmentFile(att.path)
    return updated
  },
  attachmentData: (id: string, attachmentId: string) => {
    const att = repo.getTask(id).attachments.find((a) => a.id === attachmentId)
    if (!att) throw new Error('Attachment not found.')
    return readAsDataUrl(att)
  },
  update: updateTask,
  remove: async (id: string) => {
    cancelTask(id)
    const task = repo.getTask(id)
    if (task.mode !== 'plan' && task.repo !== WORKSPACE_TARGET && (task.worktreePath || task.branch)) {
      try {
        await validateTaskWorktree(task)
        await removeWorktree(taskRepo(task), task.worktreePath, task.branch, true)
      } catch { /* Keep files and branches when an older task has an invalid binding. */ }
    }
    killTerminal(`worktree:${id}`)
    repo.removeTask(id)
    finishTaskFollowUps(task.projectId, id)
    removeTaskAttachments(id)
  },
  move: (id: string, column: Column, orderedIds: string[]) => {
    const before = repo.getTask(id)
    if (!orderedIds.includes(id) || new Set(orderedIds).size !== orderedIds.length) {
      throw new ServiceError('invalid_request', 'Invalid task order.')
    }
    for (const orderedId of orderedIds) {
      const task = assertTaskInProject(orderedId, before.projectId)
      if (orderedId !== id && task.column !== column) throw new ServiceError('conflict', 'Task order contains a task from another column.')
    }
    const expectedIds = new Set(repo.listTasks(before.projectId).filter((t) => t.column === column || t.id === id).map((t) => t.id))
    if (expectedIds.size !== orderedIds.length || orderedIds.some((taskId) => !expectedIds.has(taskId))) {
      throw new ServiceError('conflict', 'Column has changed. Refresh the task order.')
    }
    // Done is newest first: a task arriving from another column goes on top wherever it was dropped.
    const finalIds = column === 'done' && before.column !== 'done' ? [id, ...orderedIds.filter((x) => x !== id)] : orderedIds
    repo.reorderColumn(column, finalIds)
    // All reordered cards must reach other clients as well.
    for (const orderedId of finalIds) if (orderedId !== id) repo.updateTask(orderedId, {})
    const running = isRunning(id)
    if (column === before.column) return repo.updateTask(id, {})

    switch (column) {
      case 'in_progress': {
        const project = repo.getProject(before.projectId)
        if (project.settings.autoStart && !running) {
          startTask(id)
          return repo.getTask(id)
        }
        return repo.updateTask(id, {})
      }
      case 'backlog':
        if (running) cancelTask(id)
        return repo.updateTask(id, { runState: 'idle', statusText: running ? 'Stopped' : before.statusText })
      case 'review':
        if (running) cancelTask(id)
        return repo.updateTask(id, { runState: 'waiting', statusText: running ? 'Stopped, waiting for you' : before.statusText })
      case 'done':
        if (running) cancelTask(id)
        return repo.updateTask(id, { runState: 'idle' })
    }
  },
  start: (id: string, opts?: { workerIndex?: number }) => {
    assertIdle(id)
    const startedAt = Date.now()
    startTask(id, opts)
    const result = { taskId: id, startedAt, runState: repo.getTask(id).runState }
    checkpointOperation(result)
    return result
  },
  cancel: (id: string) => cancelTask(id),
  requestChanges: (id: string, comment: string, images?: AttachmentUpload[]) => {
    assertIdle(id)
    if (images) validateAttachments(images)
    const task = repo.getTask(id)
    const saved = images?.length ? saveAttachments(id, images, 'followup') : []
    const feedbackImages = saved.filter(isImageAttachment).map((a) => a.path)
    const feedbackDocuments = saved.filter((a) => !isImageAttachment(a)).map((a) => a.path)
    const startedAt = Date.now()
    const answer = comment?.trim() || 'See the attached file(s).'
    startTask(id, {
      // When the agent asked a question, let it see its own question next to the answer.
      feedback: task.runState === 'needs_input' ? `You asked:\n${task.statusText ?? ''}\n\nThe user answered:\n${answer}` : answer,
      feedbackImages,
      ...(feedbackDocuments.length ? { feedbackDocuments } : {}),
      ...(saved.length ? { feedbackAttachments: saved } : {})
    })
    const result = { taskId: id, startedAt, runState: repo.getTask(id).runState }
    checkpointOperation(result)
    return result
  },
  steer: (id: string, comment: string, images?: AttachmentUpload[]) => {
    if (!isRunning(id)) return operations.requestChanges(id, comment, images)
    if (images) validateAttachments(images)
    const saved: TaskAttachment[] = images?.length ? saveAttachments(id, images, 'followup') : []
    const imagePaths = saved.filter(isImageAttachment).map((a) => a.path)
    const docPaths = saved.filter((a) => !isImageAttachment(a)).map((a) => a.path)
    const startedAt = Date.now()
    const text = comment?.trim() || 'See the attached file(s).'
    if (!steerTask(id, text, imagePaths, docPaths, saved)) return operations.requestChanges(id, comment, images)
    const result = { taskId: id, startedAt, runState: repo.getTask(id).runState }
    checkpointOperation(result)
    return result
  },
  diffSummary: async (id: string) => {
    const task = repo.getTask(id)
    if (task.mode === 'plan' || task.repo === WORKSPACE_TARGET) return { files: [], insertions: 0, deletions: 0, hasChanges: false }
    if (!task.worktreePath) {
      if (task.appliedCommit) {
        return parseNumstat(await appliedDiff(taskRepo(task), task.appliedCommit, true))
      }
      return { files: [], insertions: 0, deletions: 0, hasChanges: false }
    }
    await validateTaskWorktree(task)
    return diffSummary(taskRepo(task), task.worktreePath)
  },
  diff: async (id: string) => {
    const task = repo.getTask(id)
    if (task.mode === 'plan' || task.repo === WORKSPACE_TARGET) return ''
    if (!task.worktreePath) {
      return task.appliedCommit ? appliedDiff(taskRepo(task), task.appliedCommit) : ''
    }
    await validateTaskWorktree(task)
    return fullDiff(taskRepo(task), task.worktreePath)
  },
  apply: async (id: string, opts?: { stash?: boolean }) => {
    if (isRunning(id)) return { ok: false, reason: 'error', message: 'Agents are still working on this task. Stop them first.' }
    const task = repo.getTask(id)
    if (task.mode === 'plan') return { ok: false, reason: 'error', message: 'Plan tasks have no code changes to apply.' }
    if (task.repo === WORKSPACE_TARGET) {
      repo.updateTask(id, { column: 'done', runState: 'idle', statusText: 'Changes are already in the workspace.' })
      return { ok: true, commit: '' }
    }
    const project = repo.getProject(task.projectId)
    if (!task.worktreePath || !task.branch) return { ok: false, reason: 'error', message: 'This task has no worktree.' }
    await validateTaskWorktree(task)
    const result = await applyToMain({
      repo: taskRepo(task),
      worktree: task.worktreePath,
      branch: task.branch,
      title: isBlankTitle(task.title) ? fallbackTitle(task.description) : task.title,
      taskId: task.id,
      strategy: project.settings.applyStrategy,
      stash: !!opts?.stash
    })
    if (result.ok) {
      checkpointOperation(result)
      killTerminal(`worktree:${id}`)
      await removeWorktree(taskRepo(task), task.worktreePath, task.branch, true)
      repo.updateTask(id, {
        column: 'done',
        runState: 'idle',
        appliedCommit: result.commit,
        statusText: `Applied to main as ${result.commit}`,
        worktreePath: null,
        branch: null
      })
    } else if (result.reason === 'conflict') {
      repo.updateTask(id, { runState: 'waiting', statusText: `Conflicts with main in ${result.files.length} file(s)` })
    }
    return result
  },
  conflicts: async (id: string) => {
    const empty = { withMain: [] as string[], inWorktree: [] as string[] }
    try {
      const task = repo.getTask(id)
      if (task.mode === 'plan' || task.repo === WORKSPACE_TARGET) return empty
      if (!task.worktreePath || !task.branch) return empty
      await validateTaskWorktree(task)
      return await checkConflicts(taskRepo(task), task.worktreePath, task.branch)
    } catch {
      return empty
    }
  },
  copyToMain: async (id: string, opts?: { stash?: boolean }) => {
    if (isRunning(id)) return { ok: false, reason: 'error', message: 'Agents are still working on this task. Stop them first.' }
    const task = repo.getTask(id)
    if (task.mode === 'plan') return { ok: false, reason: 'error', message: 'Plan tasks have no code changes to copy.' }
    if (task.repo === WORKSPACE_TARGET) return { ok: true, conflicts: [], warning: 'Changes are already in the workspace.' }
    if (!task.worktreePath || !task.branch) return { ok: false, reason: 'error', message: 'This task has no worktree.' }
    await validateTaskWorktree(task)
    const result = await copyToMain({
      repo: taskRepo(task),
      worktree: task.worktreePath,
      branch: task.branch,
      title: task.title,
      stash: !!opts?.stash
    })
    if (result.ok) {
      const n = result.conflicts.length
      repo.updateTask(id, {
        runState: 'waiting',
        statusText: n
          ? `Copied to main checkout (uncommitted) with ${n} conflict(s) — resolve and commit in your main repo`
          : 'Copied to main checkout (uncommitted) — review and commit in your main repo'
      })
    }
    return result
  },
  resolveConflicts: async (id: string, mode: 'agent' | 'manual') => {
    assertIdle(id)
    const current = repo.getTask(id)
    if (current.mode === 'plan' || current.repo === WORKSPACE_TARGET) return { conflicts: [] }
    if (mode === 'agent') {
      startTask(id, { resolveConflicts: true })
      return { conflicts: [] }
    }
    const task = repo.getTask(id)
    if (!task.worktreePath) return { conflicts: [] }
    await validateTaskWorktree(task)
    const worktreePath = task.worktreePath
    const conflicts = await withWorktreeLock(worktreePath, async () => {
      try {
        return await mergeMainIntoWorktree(taskRepo(task), worktreePath)
      } catch (e) {
        if (e instanceof ConflictMarkersError) return e.files
        throw e
      }
    })
    repo.updateTask(id, {
      runState: 'waiting',
      statusText: conflicts.length
        ? `Resolve ${conflicts.length} conflict(s) in the worktree terminal, run \`git add\` on the resolved files, then Apply again`
        : 'Main merged cleanly. Ready to apply.'
    })
    return { conflicts }
  },
  discard: async (id: string) => {
    cancelTask(id)
    const task = repo.getTask(id)
    killTerminal(`worktree:${id}`)
    if (task.mode !== 'plan' && task.repo !== WORKSPACE_TARGET && (task.worktreePath || task.branch)) {
      await validateTaskWorktree(task)
      await removeWorktree(taskRepo(task), task.worktreePath, task.branch, true)
    }
    repo.updateTask(id, { worktreePath: null, branch: null, runState: 'idle', statusText: task.mode === 'plan' ? 'Stopped. Plan document was kept.' : task.repo === WORKSPACE_TARGET ? 'Stopped. Workspace files were kept; edits are made in place.' : 'Changes discarded' })
  },
  runs: (id: string) => repo.listRuns(id),
  events: (runId: string) => repo.listRunEvents(runId)
}

function assertIdle(id: string): void {
  if (isRunning(id)) throw new ServiceError('busy', 'Agents are already working on this task. Stop them first.')
}

export function assertTaskInProject(taskId: string, projectId: string) {
  repo.getProject(projectId)
  const task = repo.getTask(taskId)
  if (task.projectId !== projectId) throw new ServiceError('forbidden', 'Task does not belong to this project.')
  return task
}

export function assertRunInTask(runId: string, taskId: string) {
  const run = repo.listRuns(taskId).find((r) => r.id === runId)
  if (!run) throw new ServiceError('not_found', 'Run not found in this task.')
  return run
}

function serialized<A extends [string, ...any[]], R>(fn: (...args: A) => R, writesMain = false, validate?: () => Promise<void>) {
  return (...args: A): Promise<Awaited<R>> => withTaskLock(args[0], () => {
    authorizeOperation()
    const run = async () => {
      authorizeOperation()
      // Recheck after every lock: the device, project or task may have changed.
      repo.getProject(repo.getTask(args[0]).projectId)
      if (validate) {
        await validate()
        authorizeOperation()
      }
      return fn(...args)
    }
    const task = repo.getTask(args[0])
    return writesMain && task.mode !== 'plan' && task.repo !== WORKSPACE_TARGET && (task.branch || task.worktreePath)
      ? withRepositoryLock(taskRepo(task), run)
      : run()
  })
}

/** Do not call the serialized public methods from this lock. */
export function executeTaskApproval(action: Extract<ChatApprovalAction, { taskId: string }>, validate: () => Promise<void>) {
  const run = (_id: string) => {
    switch (action.kind) {
      case 'task_apply': return operations.apply(action.taskId, { stash: action.stash })
      case 'task_copy_to_main': return operations.copyToMain(action.taskId, { stash: action.stash })
      case 'task_discard': return operations.discard(action.taskId)
      case 'task_remove': return operations.remove(action.taskId)
    }
  }
  return serialized(run, true, validate)(action.taskId)
}

export interface GuardedTaskInput {
  projectId: string
  taskId: string
  operation: 'start' | 'requestChanges' | 'steer'
  comment?: string
  messageId?: string
}

function authorizeGuardedTask(projectId: string, validate: () => void): void {
  if (!operationContext.getStore()?.authorize) throw new ServiceError('forbidden', 'Agent task execution requires authorization')
  authorizeOperation()
  validate()
  repo.getProject(projectId)
}

function checkGuardedTask(input: { projectId: string; taskId: string }, validate: () => void): Task {
  authorizeGuardedTask(input.projectId, validate)
  const task = assertTaskInProject(input.taskId, input.projectId)
  if (isRunning(task.id) && (!task.agentGuard || !isGuardedTaskRunning(task.id))) throw new ServiceError('busy', 'Stop the active unguarded task before restarting it with protection')
  return task
}

/** Caller holds the task lock; use only the non-serialized operations here. */
function runGuardedTask(input: GuardedTaskInput, validate: () => void): TaskStartResult {
  const task = checkGuardedTask(input, validate)
  if (input.operation !== 'steer') assertIdle(task.id)
  if ((input.operation !== 'start' || task.runState === 'needs_input') && !input.comment?.trim()) {
    throw new ServiceError('invalid_request', 'A task answer or steering comment is required')
  }
  if (!task.agentGuard) repo.updateTask(task.id, { agentGuard: true })
  // Event listeners may revoke the turn while the guard update is published.
  const current = checkGuardedTask(input, validate)
  if (!current.agentGuard) throw new ServiceError('conflict', 'Task protection changed before execution')
  if (current.runState === 'needs_input' && !input.comment?.trim()) throw new ServiceError('invalid_request', 'A task answer is required')
  if (input.messageId) reserveTaskRepair(current, input.messageId)
  if (input.operation === 'steer' && isRunning(task.id)) return operations.steer(task.id, input.comment!)
  if (input.comment || current.runState === 'needs_input') return operations.requestChanges(task.id, input.comment!)
  return operations.start(task.id)
}

/** Main-only agent entry. Never nest a serialized public task method in this lock. */
export function executeGuardedTask(input: GuardedTaskInput, validate: () => void): Promise<TaskStartResult> {
  return withTaskLock(input.taskId, () => runGuardedTask(input, validate))
}

/** Reserve the id before publishing so creation and optional start share the task lock. */
export function createGuardedTask(input: Pick<repo.NewTask, 'projectId' | 'title' | 'description' | 'mode'>, start: boolean, validate: () => void, onCreated?: (task: Task) => void,
  inherit?: { attachments: TaskAttachment[]; warn?: (text: string) => void }) {
  const taskId = randomUUID()
  return withTaskLock(taskId, () => {
    authorizeGuardedTask(input.projectId, validate)
    const created = repo.createTask({ ...input, agentGuard: true }, taskId)
    onCreated?.(created)
    if (inherit?.attachments.length) {
      // Copy before the worker can start; a failure is a warning, not a failed task creation.
      try {
        const copied = copyAttachments(taskId, inherit.attachments.slice(0, MAX_ATTACHMENTS_PER_TASK))
        if (copied.length) repo.updateTask(taskId, { attachments: copied })
      } catch (error) {
        inherit.warn?.(`Could not copy attachments to task "${created.title.slice(0, 80)}": ${error instanceof Error ? error.message : error}`)
      }
    }
    const scope = { projectId: input.projectId, taskId }
    const current = checkGuardedTask(scope, validate)
    if (!current.agentGuard) throw new ServiceError('conflict', 'Task protection changed before execution')
    const started = start ? runGuardedTask({ ...scope, operation: 'start' }, validate) : undefined
    return { task: repo.getTask(taskId), started }
  })
}

export function updateGuardedTask(input: { projectId: string; taskId: string; patch: { title?: string; description?: string } }, validate: () => void): Promise<Task> {
  return withTaskLock(input.taskId, () => {
    checkGuardedTask(input, validate)
    updateTask(input.taskId, { ...input.patch, agentGuard: true })
    const current = checkGuardedTask(input, validate)
    if (!current.agentGuard) throw new ServiceError('conflict', 'Task protection changed during update')
    return current
  })
}

export function isGrillTaskEligible(task: Task): boolean {
  return task.runState !== 'running' && task.runState !== 'needs_input' && task.column !== 'review' && task.column !== 'done' &&
    !task.worktreePath && !task.documentPath && !task.appliedCommit && !hasTaskStarted(task.id) && repo.listRuns(task.id).length === 0
}

/** Shares the task lock with start so work cannot slip between the eligibility check and the save. */
export function saveTaskSpec(input: GrillSaveRequest): Promise<Task> {
  return withTaskLock(input.taskId, () => {
    authorizeOperation()
    const task = assertTaskInProject(input.taskId, input.projectId)
    if (!isGrillTaskEligible(task)) {
      throw new ServiceError('conflict', 'The task was started or moved on since the interview began, so the specification was not saved.')
    }
    return updateTask(task.id, { ...(input.title ? { title: input.title } : {}), description: input.description })
  })
}

export const tasks = {
  ...operations,
  update: serialized(operations.update),
  addAttachments: serialized(operations.addAttachments),
  removeAttachment: serialized(operations.removeAttachment),
  start: serialized(operations.start),
  cancel: serialized(operations.cancel),
  requestChanges: serialized(operations.requestChanges),
  steer: serialized(operations.steer),
  apply: serialized(operations.apply, true),
  copyToMain: serialized(operations.copyToMain, true),
  resolveConflicts: serialized(operations.resolveConflicts),
  discard: serialized(operations.discard),
  move: serialized(operations.move),
  remove: serialized(operations.remove)
}
