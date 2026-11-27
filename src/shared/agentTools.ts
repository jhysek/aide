export const AGENT_TOOLS_SERVER = 'aide_agent'
export const AGENT_TOOLS_CONTEXT_ENV = 'AIDE_AGENT_TOOLS_CONTEXT'

export const AGENT_TOOL_NAMES = [
  'list_tasks',
  'get_task',
  'get_task_diff',
  'create_task',
  'update_task',
  'start_task',
  'steer_task',
  'list_schedules',
  'create_schedule',
  'pause_schedule',
  'schedule_follow_up',
  'request_approval',
  'list_approvals',
  'list_mcp_servers',
  'notify_user'
] as const

export type AgentToolName = typeof AGENT_TOOL_NAMES[number]

export const AGENT_TOOL_LIMITS: Partial<Record<AgentToolName, number>> = {
  create_task: 20,
  update_task: 20,
  start_task: 5,
  steer_task: 10,
  create_schedule: 3,
  pause_schedule: 10,
  schedule_follow_up: 3,
  request_approval: 5,
  notify_user: 3
}

export const MAX_FOLLOW_UP_DEPTH = 5
export const MAX_AUTONOMOUS_TURNS_PER_DAY = 50
export const WATCH_TURNS_PER_HOUR = 6
export const WATCH_MAX_PER_TASK_PER_DAY = 3
export const MAX_PENDING_APPROVALS_PER_PROJECT = 20
export const MAX_SCHEDULES_PER_PROJECT = 20
export const APPROVAL_TTL_MS = 72 * 3_600_000
export const AGENT_TURN_TIMEOUT_MS = 30 * 60_000

export interface AgentToolsContext {
  url: string
  token: string
  projectName: string
  tools: AgentToolName[]
}

export type AgentBridgeResponse =
  | { ok: true; result: unknown }
  | {
      ok: false
      error: {
        code:
          | 'unauthorized'
          | 'revoked'
          | 'invalid_request'
          | 'not_found'
          | 'forbidden'
          | 'busy'
          | 'limit'
          | 'conflict'
          | 'internal'
        message: string
      }
    }
