import { isAbsolute } from 'node:path'
import { AGENT_TOOL_LIMITS, MAX_FOLLOW_UP_DEPTH, type AgentToolName } from '@shared/agentTools'
import type { ChatAction, TaskAttachment } from '@shared/types'
import * as repo from '../repo'
import { tasks, assertTaskInProject, createGuardedTask, executeGuardedTask, updateGuardedTask } from '../services/tasks'
import { isGuardedTaskRunning, isRunning } from '../orchestration/pipeline'
import { withTaskLock } from '../services/taskLock'
import { operationContext } from '../services/operationContext'
import { watchChatTask } from '../remote/watches'
import { resolveRepo, assertRepoFile } from '../services/repos'
import { projectPath } from '../git/paths'
import { createSchedule, enqueueFollowUp, enqueueTaskFollowUp, listSchedules, pauseSchedule, removeSchedule } from '../chat/schedules'
import { listApprovals, requestApproval, requestScheduleApproval, validateMcpAction, redactMcpUrl } from '../chat/approvals'
import { listServerViews } from '../mcp/registry'
import { inputSchemas, READ_ONLY_TOOLS } from './definitions'
import { AgentToolError, type AgentToolHandler, type BridgeSession } from './types'

export const DEFAULT_TASK_FOLLOW_UP = 'Inspect the task outcome using get_task (and get_task_diff if relevant). If the task failed, investigate why and propose a solution. Leave normal board review, needs_input, and apply flows to the board UI unless the user explicitly asked otherwise.'

const MAX_RUN_ERROR_EXCERPT = 2000

function runFailureExcerpt(runId: string): string | undefined {
  const parts = repo.listRunEvents(runId).flatMap(({ event }) =>
    (event.type === 'result' && event.isError) || event.type === 'stderr' || event.type === 'system'
      ? [event.text.trim()]
      : []
  ).filter(Boolean)
  if (!parts.length) return undefined
  const joined = parts.join('\n')
  return joined.length > MAX_RUN_ERROR_EXCERPT ? joined.slice(-MAX_RUN_ERROR_EXCERPT) : joined
}

// Shared across turns, leases and fallback attempts, rather than per stdio process.
const lastNotification = new Map<string, number>()

export interface AgentActionDependencies {
  notify(projectId: string, message: string): boolean | Promise<boolean>
  /** Attachments of the triggering user message, copied onto tasks this turn creates. */
  inheritedAttachments?(): TaskAttachment[]
  /** Non-fatal problems (e.g. attachment copy failures) shown as chat warnings. */
  warn?(text: string): void
}

function reserve(session: BridgeSession, name: AgentToolName): void {
  const limit = AGENT_TOOL_LIMITS[name]
  if (limit === undefined) return
  const used = session.counters[name] ?? 0
  if (used >= limit) throw new AgentToolError('limit', `${name} reached its per-turn limit of ${limit}`)
  session.counters[name] = used + 1
}

function followUpDepth(session: BridgeSession): number {
  if (!Number.isInteger(session.depth) || session.depth < 0 || session.depth >= MAX_FOLLOW_UP_DEPTH) {
    throw new AgentToolError('limit', 'Maximum follow-up depth reached')
  }
  return session.depth + 1
}

export function createAgentToolActions(deps: AgentActionDependencies): AgentToolHandler {
  return async (session, name, input) => {
    const parsed = inputSchemas[name].safeParse(input)
    if (!parsed.success) throw new AgentToolError('invalid_request', 'Arguments do not match the strict tool schema')
    const args = parsed.data
    // This callback also runs inside service locks and immediately before approval inserts.
    const authorize = () => {
      session.authorize()
      if (session.mode !== 'agent') throw new AgentToolError('forbidden', 'Agent mode is required')
      repo.getProject(session.projectId)
      const message = repo.getChatMessage(session.messageId)
      if (!message || message.projectId !== session.projectId || message.role !== 'assistant' || message.status !== 'running') {
        throw new AgentToolError('revoked', 'Agent turn is no longer active in this project')
      }
      if ('taskId' in args) assertTaskInProject(args.taskId, session.projectId)
      if ('scheduleId' in args) {
        const schedule = repo.getChatSchedule(args.scheduleId)
        if (!schedule || schedule.projectId !== session.projectId) throw new AgentToolError('not_found', 'Schedule not found in this project')
      }
      if ('action' in args) {
        const action = args.action
        if ('taskId' in action) assertTaskInProject(action.taskId, session.projectId)
        if ('repo' in action) {
          resolveRepo(session.projectId, action.repo)
          if (action.kind === 'repo_commit') for (const file of action.files) assertRepoFile(session.projectId, action.repo, file)
        }
        if (action.kind === 'command') {
          if (isAbsolute(action.cwd)) throw new AgentToolError('forbidden', 'Command cwd must be relative to this project')
          projectPath(repo.getProject(session.projectId).path, action.cwd || '.')
        }
        if (action.kind === 'mcp_add' || action.kind === 'mcp_enable' || action.kind === 'mcp_disable') {
          try { validateMcpAction(session.projectId, action) } catch (error) {
            const msg = error instanceof Error ? error.message : 'Invalid MCP approval action'
            throw new AgentToolError(msg === 'MCP server not found.' ? 'not_found' : 'invalid_request', msg)
          }
        }
      }
    }
    authorize()
    const mutation = !READ_ONLY_TOOLS.has(name)
    if (mutation) reserve(session, name)
    const ids: Pick<ChatAction, 'taskId' | 'scheduleId' | 'approvalId'> = {}
    if ('taskId' in args) ids.taskId = args.taskId
    if ('scheduleId' in args) ids.scheduleId = args.scheduleId

    const followUp = (taskId: string, options: { followUp: boolean; followUpPrompt?: string }, result: Awaited<ReturnType<typeof executeGuardedTask>>) => {
      let followUpScheduleId: string | undefined
      if (options.followUp) {
        authorize()
        assertTaskInProject(taskId, session.projectId)
        const schedule = enqueueTaskFollowUp(session.projectId, options.followUpPrompt ?? DEFAULT_TASK_FOLLOW_UP, result, { depth: followUpDepth(session), parentMessageId: session.messageId })
        ids.scheduleId = followUpScheduleId = schedule.id
      }
      return { taskId, runState: result.runState, ...(followUpScheduleId ? { followUpScheduleId } : {}) }
    }

    const start = async (taskId: string, options: { comment?: string; followUp: boolean; followUpPrompt?: string }, steering = false) => {
      if (options.followUp) followUpDepth(session)
      const validate = () => {
        authorize()
        const task = assertTaskInProject(taskId, session.projectId)
        if (isRunning(taskId) && (!task.agentGuard || !isGuardedTaskRunning(taskId))) throw new AgentToolError('busy', 'Stop the active unguarded task before restarting it with protection')
        if (!steering && task.runState === 'needs_input' && !options.comment) throw new AgentToolError('invalid_request', 'Answer the task question with comment')
      }
      validate()
      const task = assertTaskInProject(taskId, session.projectId)
      const result = await executeGuardedTask({
        projectId: session.projectId, taskId, messageId: session.messageId,
        operation: task.runState === 'needs_input' ? 'requestChanges' : steering ? 'steer' : options.comment ? 'requestChanges' : 'start', comment: options.comment
      }, validate)
      if (result.taskId !== taskId) throw new AgentToolError('internal', 'Protected executor returned a different task')
      return followUp(taskId, options, result)
    }

    const perform = async (): Promise<unknown> => {
      switch (name) {
        case 'list_tasks': {
          const a = inputSchemas.list_tasks.parse(input)
          const query = a.query?.toLowerCase()
          return { tasks: repo.listTasks(session.projectId).filter((t) => (!a.column || t.column === a.column) &&
            (!query || `${t.title}\n${t.description}`.toLowerCase().includes(query))).slice(0, a.limit)
            .map(({ id, title, column, runState, statusText, mode }) => ({ id, title, column, runState, statusText, mode })) }
        }
        case 'get_task': {
          const { taskId } = inputSchemas.get_task.parse(input)
          const { id, title, description, column, runState, statusText, mode, repo: repository, branch } = assertTaskInProject(taskId, session.projectId)
          return { task: { id, title, description: description.slice(0, 8000), column, runState, statusText, mode, repo: repository, branch },
            runs: repo.listRuns(taskId).slice(-5).map(({ id: runId, role, provider, status, model, startedAt, endedAt, exitCode }) => {
              const errors = runId && status === 'failed' ? runFailureExcerpt(runId) : undefined
              return { role, provider, status, model, startedAt, endedAt, exitCode, ...(errors ? { errors } : {}) }
            }) }
        }
        case 'get_task_diff': {
          const { taskId } = inputSchemas.get_task_diff.parse(input)
          return withTaskLock(taskId, async () => {
            authorize()
            const summary = await tasks.diffSummary(taskId)
            authorize()
            const diff = await tasks.diff(taskId)
            authorize()
            return { summary, diff: diff.slice(0, 60000), truncated: diff.length > 60000 }
          })
        }
        case 'create_task': {
          const a = inputSchemas.create_task.parse(input)
          if (a.start) {
            if (a.followUp) followUpDepth(session)
            reserve(session, 'start_task')
          }
          authorize()
          const { task, started } = await createGuardedTask(
            { projectId: session.projectId, title: a.title, description: a.description, mode: a.mode },
            a.start, authorize, (task) => { ids.taskId = task.id; watchChatTask(session.messageId, task.id) },
            { attachments: deps.inheritedAttachments?.() ?? [], warn: deps.warn }
          )
          const result = started ? followUp(task.id, a, started) : { taskId: task.id, runState: task.runState }
          return { ...result, column: assertTaskInProject(task.id, session.projectId).column }
        }
        case 'update_task': {
          const { taskId, ...patch } = inputSchemas.update_task.parse(input)
          await updateGuardedTask({ projectId: session.projectId, taskId, patch }, authorize)
          return { taskId }
        }
        case 'start_task': {
          const a = inputSchemas.start_task.parse(input)
          return start(a.taskId, a)
        }
        case 'steer_task': {
          const a = inputSchemas.steer_task.parse(input)
          return start(a.taskId, { comment: a.comment, followUp: false }, true)
        }
        case 'list_schedules': return { schedules: listSchedules(session.projectId) }
        case 'create_schedule': {
          const a = inputSchemas.create_schedule.parse(input)
          const schedule = createSchedule(session.projectId, { ...a, parentMessageId: session.messageId }, 'agent')
          ids.scheduleId = schedule.id
          try {
            const approval = await requestScheduleApproval(session.projectId, session.messageId, {
              title: a.title, reason: 'Activate the proposed schedule.', action: { kind: 'schedule_activate', scheduleId: schedule.id }
            })
            ids.approvalId = approval.id
            return { scheduleId: schedule.id, status: 'pending_approval', approvalId: approval.id }
          } catch (error) {
            // The approval transaction links both records atomically. Compensate only
            // an unlinked insert; an uncertain result must preserve a committed pair.
            const current = repo.getChatSchedule(schedule.id)
            if (current?.projectId === session.projectId && current.status === 'pending_approval' && current.approvalId === null) {
              removeSchedule(session.projectId, schedule.id)
              delete ids.scheduleId
            }
            throw error
          }
        }
        case 'pause_schedule': {
          const a = inputSchemas.pause_schedule.parse(input)
          const schedule = pauseSchedule(session.projectId, a.scheduleId)
          return { scheduleId: schedule.id, status: schedule.status }
        }
        case 'schedule_follow_up': {
          const a = inputSchemas.schedule_follow_up.parse(input)
          const runAt = Date.now() + a.inMinutes * 60_000
          const schedule = enqueueFollowUp(session.projectId, a.prompt, { depth: followUpDepth(session), at: runAt, parentMessageId: session.messageId })
          ids.scheduleId = schedule.id
          return { scheduleId: schedule.id, runAt }
        }
        case 'request_approval': {
          const a = inputSchemas.request_approval.parse(input)
          const approval = await requestApproval(session.projectId, session.messageId, a)
          ids.approvalId = approval.id
          return { approvalId: approval.id, status: approval.status, preview: approval.preview }
        }
        case 'list_approvals': {
          const a = inputSchemas.list_approvals.parse(input)
          return { approvals: listApprovals(session.projectId).filter((approval) => !a.status || approval.status === a.status).slice(-50) }
        }
        case 'list_mcp_servers': {
          inputSchemas.list_mcp_servers.parse(input)
          const overrides = repo.getProject(session.projectId).settings.mcpOverrides ?? {}
          return {
            servers: listServerViews().map((s) => ({
              id: s.id,
              name: s.name,
              transport: s.transport,
              ...(s.transport === 'stdio'
                ? { command: s.command, argCount: s.args?.length ?? 0 }
                : { url: s.url && redactMcpUrl(s.url) }),
              authKind: s.auth.kind,
              ...(s.auth.kind === 'header' ? { headerName: s.auth.headerName } : {}),
              authStatus: s.authStatus,
              enabledForProject: overrides[s.id] ?? s.enabledByDefault,
              allowAgent: s.allowAgent
            }))
          }
        }
        case 'notify_user': {
          const a = inputSchemas.notify_user.parse(input)
          const now = Date.now()
          if (now - (lastNotification.get(session.projectId) ?? -Infinity) < 60_000) throw new AgentToolError('limit', 'Only one notification per minute per project is allowed')
          lastNotification.set(session.projectId, now)
          return { delivered: await deps.notify(session.projectId, a.message) }
        }
      }
    }

    return operationContext.run({ authorize }, async () => {
      try {
        const result = await perform()
        if (mutation) repo.addChatAction(session.messageId, { ts: Date.now(), tool: name, ok: true, summary: `${name} completed`, ...ids })
        return result
      } catch (error) {
        if (mutation) repo.addChatAction(session.messageId, { ts: Date.now(), tool: name, ok: false, summary: `${name} failed; inspect current state before retrying`, ...ids })
        throw error
      }
    })
  }
}
