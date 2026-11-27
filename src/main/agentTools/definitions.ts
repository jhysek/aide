import { z } from 'zod'
import { AGENT_TOOL_NAMES, type AgentToolName } from '@shared/agentTools'

const text = (max: number) => z.string().min(1).max(max).refine((s) => !!s.trim())
const id = text(200)
const column = z.enum(['backlog', 'in_progress', 'review', 'done'])
const mode = z.enum(['consult', 'agent'])
const followUp = {
  followUp: z.boolean().default(false), followUpPrompt: text(4000).optional()
}
const spec = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), at: z.number().finite() }),
  z.strictObject({ kind: z.literal('interval'), everyMinutes: z.number().int().min(15).max(10080) }),
  z.strictObject({ kind: z.literal('daily'), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).refine((days) => new Set(days).size === days.length).optional() })
])
const mcpAuth = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('oauth'), clientId: text(500).optional(), scopes: text(1000).optional() }),
  z.strictObject({ kind: z.literal('bearer') }),
  z.strictObject({ kind: z.literal('header'), headerName: text(200) })
])
const action = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('command'), command: text(4000), cwd: z.string().max(4000).default(''), timeoutSec: z.number().int().min(10).max(3600).default(600) }),
  z.strictObject({ kind: z.literal('repo_commit'), repo: id, message: text(2000), files: z.array(text(4000)).min(1).max(500) }),
  z.strictObject({ kind: z.literal('repo_push'), repo: id }),
  z.strictObject({ kind: z.literal('repo_deploy'), repo: id }),
  z.strictObject({ kind: z.literal('task_apply'), taskId: id, stash: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal('task_copy_to_main'), taskId: id, stash: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal('task_discard'), taskId: id }),
  z.strictObject({ kind: z.literal('task_remove'), taskId: id }),
  z.strictObject({
    kind: z.literal('mcp_add'),
    name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
    transport: z.enum(['http', 'sse', 'stdio']),
    url: z.string().url().max(4096).refine((u) => /^https?:\/\//i.test(u), 'URL must use http(s)').optional(),
    command: text(4000).optional(),
    args: z.array(z.string().max(4000)).max(64).optional(),
    env: z.record(z.string().max(200), z.string().max(4000)).refine((r) => Object.keys(r).length <= 32, 'At most 32 env entries').optional(),
    auth: mcpAuth,
    enableForProject: z.boolean().default(true),
    allowAgent: z.boolean().default(false)
  }),
  z.strictObject({ kind: z.literal('mcp_enable'), serverId: id, allowAgent: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal('mcp_disable'), serverId: id })
])

export const inputSchemas = {
  list_tasks: z.strictObject({ column: column.optional(), query: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).default(100) }),
  get_task: z.strictObject({ taskId: id }),
  get_task_diff: z.strictObject({ taskId: id }),
  create_task: z.strictObject({ title: text(200), description: z.string().max(20000), mode: z.enum(['implement', 'plan']).default('implement'), start: z.boolean().default(false), ...followUp }),
  update_task: z.strictObject({ taskId: id, title: text(200).optional(), description: z.string().max(20000).optional() }),
  start_task: z.strictObject({ taskId: id, comment: text(8000).optional(), ...followUp }),
  steer_task: z.strictObject({ taskId: id, comment: text(8000) }),
  list_schedules: z.strictObject({}),
  create_schedule: z.strictObject({ title: text(120), prompt: text(8000), spec, mode: mode.optional() }),
  pause_schedule: z.strictObject({ scheduleId: id }),
  schedule_follow_up: z.strictObject({ inMinutes: z.number().int().min(1).max(1440), prompt: text(4000) }),
  request_approval: z.strictObject({ title: text(120), reason: text(1000), action, continueAfter: z.boolean().default(true) }),
  list_approvals: z.strictObject({ status: z.enum(['pending', 'approved', 'running', 'succeeded', 'failed', 'rejected', 'stale', 'expired']).optional() }),
  list_mcp_servers: z.strictObject({}),
  notify_user: z.strictObject({ message: text(300) })
} satisfies Record<AgentToolName, z.ZodType>

export const READ_ONLY_TOOLS = new Set<AgentToolName>(['list_tasks', 'get_task', 'get_task_diff', 'list_schedules', 'list_approvals', 'list_mcp_servers'])

const descriptions: Record<AgentToolName, string> = {
  list_tasks: 'List tasks in this project.', get_task: 'Read a task, its last five runs, and bounded error output from failed runs.',
  get_task_diff: 'Read task diff and summary (at most 60000 characters).',
  create_task: 'Create a guarded task. Set followUp: true only when you explicitly need to continue after it settles.',
  update_task: 'Update task title or description.', start_task: 'Start a guarded task or answer its question. Set followUp: true only when you explicitly need to continue after it settles.',
  steer_task: 'Guide a guarded task; an active unguarded task must first be stopped.',
  list_schedules: 'List project schedules.', create_schedule: 'Propose a schedule for human approval.',
  pause_schedule: 'Pause an active project schedule.', schedule_follow_up: 'Schedule a durable continuation in 1–1440 minutes.',
  request_approval: 'Request a typed human approval. aIDE executes the approved action; do not execute or retry it yourself. For mcp_add, never include tokens or secrets: aIDE asks the user for bearer/header tokens and runs OAuth login itself. MCP servers are snapshotted per run, so a newly added or enabled server is usable only from the next turn; keep continueAfter true or use schedule_follow_up.',
  list_approvals: 'List the last fifty project approvals.',
  list_mcp_servers: 'List MCP servers configured in aIDE (no secrets): transport, endpoint, auth kind/status, whether enabled for this project and allowed in Agent mode.',
  notify_user: 'Notify the user (at most once a minute per project).'
}

export function listTools(allowed: readonly AgentToolName[]) {
  return AGENT_TOOL_NAMES.filter((name) => allowed.includes(name)).map((name) => ({
    name, description: descriptions[name],
    inputSchema: z.toJSONSchema(inputSchemas[name], { io: 'input' }),
    annotations: { readOnlyHint: READ_ONLY_TOOLS.has(name), idempotentHint: READ_ONLY_TOOLS.has(name), openWorldHint: false }
  }))
}
