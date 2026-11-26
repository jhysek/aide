import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import type { AgentEvent, AgentRole, ChatAction, ChatChange, ChatMode, ChatSource, ChatSchedule, ChatApproval, ChatActivity, ChatStatus, Column, DispatchPlan, NeedsInputKind, ProjectSettings, Provider, RunState, RunStatus, TaskMode, TaskAttachment } from '@shared/types'

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  path: text('path').notNull(),
  settings: text('settings', { mode: 'json' }).$type<ProjectSettings>().notNull(),
  createdAt: integer('created_at').notNull()
})

export const tasks = sqliteTable('tasks', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  mode: text('mode').$type<TaskMode>().notNull().default('implement'),
  documentPath: text('document_path'),
  column: text('column').$type<Column>().notNull(),
  runState: text('run_state').$type<RunState>().notNull().default('idle'),
  needsInputKind: text('needs_input_kind').$type<NeedsInputKind>(),
  statusText: text('status_text'),
  order: integer('order').notNull().default(0),
  repo: text('repo'),
  dispatchPlan: text('dispatch_plan', { mode: 'json' }).$type<DispatchPlan>(),
  parentId: text('parent_id'),
  skipReview: integer('skip_review', { mode: 'boolean' }).notNull().default(false),
  agentGuard: integer('agent_guard', { mode: 'boolean' }).notNull().default(false),
  direct: integer('direct', { mode: 'boolean' }).notNull().default(false),
  branch: text('branch'),
  worktreePath: text('worktree_path'),
  appliedCommit: text('applied_commit'),
  attachments: text('attachments', { mode: 'json' }).$type<TaskAttachment[]>().notNull().$defaultFn(() => []),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull()
})

export const runs = sqliteTable('runs', {
  id: text('id').primaryKey(),
  taskId: text('task_id').notNull(),
  role: text('role').$type<AgentRole>().notNull(),
  provider: text('provider').$type<Provider>().notNull(),
  model: text('model').notNull(),
  cliSessionId: text('cli_session_id'),
  status: text('status').$type<RunStatus>().notNull(),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
  exitCode: integer('exit_code')
})

export const runEvents = sqliteTable('run_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  runId: text('run_id').notNull(),
  ts: integer('ts').notNull(),
  event: text('event', { mode: 'json' }).$type<AgentEvent>().notNull()
})

export const chatConversations = sqliteTable('chat_conversations', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  title: text('title').notNull().default(''),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  revision: integer('revision').notNull().default(0)
}, (table) => [
  index('chat_conversations_project').on(table.projectId, table.updatedAt)
])

export const chatMessages = sqliteTable('chat_messages', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id').notNull(),
  sequence: integer('sequence').notNull(),
  role: text('role').$type<'user' | 'assistant'>().notNull(),
  content: text('content').notNull(),
  status: text('status').$type<ChatStatus>().notNull(),
  provider: text('provider').$type<Provider>().notNull(),
  model: text('model').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  activity: text('activity', { mode: 'json' }).$type<ChatActivity[]>().notNull(),
  createdTaskIds: text('created_task_ids', { mode: 'json' }).$type<string[]>().notNull(),
  error: text('error'),
  source: text('source').$type<ChatSource>().notNull().default('user'),
  scheduleId: text('schedule_id'),
  approvalId: text('approval_id'),
  mode: text('mode').$type<ChatMode>().notNull().default('consult'),
  attachments: text('attachments', { mode: 'json' }).$type<TaskAttachment[]>().notNull().default([]),
  actions: text('actions', { mode: 'json' }).$type<ChatAction[]>().notNull().default([]),
  changes: text('changes', { mode: 'json' }).$type<ChatChange[]>().notNull().default([]),
  changesTruncated: integer('changes_truncated', { mode: 'boolean' }).notNull().default(false),
  checkpoints: text('checkpoints', { mode: 'json' }).$type<ChatCheckpoint[]>().notNull().default([]),
  undoneAt: integer('undone_at'),
  revision: integer('revision').notNull().default(0)
}, (table) => [
  uniqueIndex('chat_conversation_sequence').on(table.conversationId, table.sequence),
  index('chat_messages_project_conv').on(table.projectId, table.conversationId, table.sequence),
  index('chat_status').on(table.status)
])

/** Main-process-only checkpoint metadata. Changes are stored in full alongside it. */
export interface ChatCheckpoint {
  id: string
  expiresAt: number
  [key: string]: unknown
}

export const chatSchedules = sqliteTable('chat_schedules', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id'),
  purpose: text('purpose').$type<ChatSchedule['purpose']>().notNull(),
  title: text('title').notNull(),
  prompt: text('prompt').notNull(),
  spec: text('spec', { mode: 'json' }).$type<ChatSchedule['spec']>().notNull(),
  mode: text('mode').$type<ChatMode>().notNull(),
  status: text('status').$type<ChatSchedule['status']>().notNull(),
  createdBy: text('created_by').$type<ChatSchedule['createdBy']>().notNull(),
  depth: integer('depth').notNull().default(0),
  approvalId: text('approval_id'),
  nextRunAt: integer('next_run_at'),
  lastRunAt: integer('last_run_at'),
  lastMessageId: text('last_message_id'),
  lastStatus: text('last_status').$type<ChatStatus>(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  revision: integer('revision').notNull().default(0)
}, (table) => [index('chat_schedules_due').on(table.status, table.nextRunAt), index('chat_schedules_project').on(table.projectId)])

export const chatApprovals = sqliteTable('chat_approvals', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  messageId: text('message_id').notNull(),
  title: text('title').notNull(),
  reason: text('reason').notNull(),
  action: text('action', { mode: 'json' }).$type<ChatApproval['action']>().notNull(),
  preview: text('preview').notNull(),
  fingerprint: text('fingerprint').notNull(),
  status: text('status').$type<ChatApproval['status']>().notNull(),
  result: text('result'),
  continueAfter: integer('continue_after', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at').notNull(),
  decidedAt: integer('decided_at'),
  finishedAt: integer('finished_at'),
  expiresAt: integer('expires_at').notNull(),
  revision: integer('revision').notNull().default(0)
}, (table) => [index('chat_approvals_project').on(table.projectId, table.status)])

export const chatAutonomousRuns = sqliteTable('chat_autonomous_runs', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  messageId: text('message_id').notNull(),
  source: text('source').$type<Exclude<ChatSource, 'user'>>().notNull(),
  triggerKey: text('trigger_key').notNull(),
  taskIds: text('task_ids', { mode: 'json' }).$type<string[]>().notNull().default([]),
  createdAt: integer('created_at').notNull()
}, (table) => [uniqueIndex('chat_autonomous_trigger').on(table.projectId, table.triggerKey), index('chat_autonomous_runs_budget').on(table.projectId, table.createdAt)])

export const remoteDevices = sqliteTable('remote_devices', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  canRead: integer('can_read', { mode: 'boolean' }).notNull(),
  canControl: integer('can_control', { mode: 'boolean' }).notNull(),
  projectIds: text('project_ids', { mode: 'json' }).$type<string[] | null>(),
  publicKey: text('public_key'),
  relayUrl: text('relay_url'),
  pairedAt: integer('paired_at'),
  lastSeenAt: integer('last_seen_at'),
  relayRevokePending: integer('relay_revoke_pending', { mode: 'boolean' }).notNull().default(false),
  eventSeq: integer('event_seq').notNull().default(0),
  revokedAt: integer('revoked_at'),
  createdAt: integer('created_at').notNull()
})

export const remoteCommands = sqliteTable('remote_commands', {
  commandId: text('command_id').notNull(),
  deviceId: text('device_id').notNull(),
  op: text('op').notNull(),
  paramsHash: text('params_hash').notNull(),
  projectId: text('project_id'),
  taskId: text('task_id'),
  status: text('status').$type<import('@shared/remote').CommandStatus>().notNull(),
  result: text('result', { mode: 'json' }).$type<unknown>(),
  error: text('error', { mode: 'json' }).$type<import('@shared/remote').RemoteError | null>(),
  createdAt: integer('created_at').notNull(),
  completedAt: integer('completed_at')
}, (table) => [uniqueIndex('remote_device_command').on(table.deviceId, table.commandId)])

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<unknown>().notNull()
})

export const remoteNotifications = sqliteTable('remote_notifications', {
  hint: text('hint').primaryKey(),
  deviceId: text('device_id').notNull(),
  kind: text('kind').$type<import('@shared/remoteAccess').NotificationKind>().notNull(),
  projectId: text('project_id').notNull(),
  taskId: text('task_id').notNull(),
  createdAt: integer('created_at').notNull()
})

export const remoteTaskWatches = sqliteTable('remote_task_watches', {
  taskId: text('task_id').notNull(),
  deviceId: text('device_id').notNull(),
  createdAt: integer('created_at').notNull()
}, (table) => [primaryKey({ columns: [table.taskId, table.deviceId] }), index('remote_task_watch_device').on(table.deviceId)])

export const DDL = `
CREATE TABLE IF NOT EXISTS chat_conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS chat_conversations_project ON chat_conversations(project_id, updated_at);

CREATE TABLE IF NOT EXISTS chat_schedules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id TEXT,
  purpose TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  spec TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  created_by TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  approval_id TEXT,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_message_id TEXT,
  last_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS chat_schedules_due
  ON chat_schedules(status, next_run_at);

CREATE INDEX IF NOT EXISTS chat_schedules_project
  ON chat_schedules(project_id);

CREATE TABLE IF NOT EXISTS chat_approvals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  action TEXT NOT NULL,
  preview TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  continue_after INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  finished_at INTEGER,
  expires_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS chat_approvals_project
  ON chat_approvals(project_id, status);

CREATE TABLE IF NOT EXISTS chat_autonomous_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  source TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  task_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, trigger_key)
);

CREATE INDEX IF NOT EXISTS chat_autonomous_runs_budget
  ON chat_autonomous_runs(project_id, created_at);

-- Independent of projects/runs: deletion must never erase billing history.
CREATE TABLE IF NOT EXISTS openrouter_requests (
  id TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL,
  week_start INTEGER NOT NULL,
  model TEXT NOT NULL,
  reserved_units INTEGER NOT NULL CHECK (reserved_units >= 0),
  actual_units INTEGER CHECK (actual_units >= 0),
  generation_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  settled_at INTEGER
);
CREATE INDEX IF NOT EXISTS openrouter_week ON openrouter_requests(week_start);
CREATE TABLE IF NOT EXISTS openrouter_sessions (
  id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  messages TEXT,
  updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS remote_notifications (
  hint TEXT PRIMARY KEY, device_id TEXT NOT NULL, kind TEXT NOT NULL,
  project_id TEXT NOT NULL, task_id TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS remote_notification_created ON remote_notifications(created_at);
CREATE TABLE IF NOT EXISTS remote_task_watches (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, device_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, PRIMARY KEY(task_id, device_id)
);
CREATE INDEX IF NOT EXISTS remote_task_watch_device ON remote_task_watches(device_id);
CREATE TABLE IF NOT EXISTS remote_devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  can_read INTEGER NOT NULL,
  can_control INTEGER NOT NULL,
  project_ids TEXT,
  public_key TEXT,
  relay_url TEXT,
  paired_at INTEGER,
  last_seen_at INTEGER,
  relay_revoke_pending INTEGER NOT NULL DEFAULT 0,
  event_seq INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS remote_commands (
  command_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  op TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  project_id TEXT,
  task_id TEXT,
  status TEXT NOT NULL,
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS remote_device_command ON remote_commands(device_id, command_id);
CREATE INDEX IF NOT EXISTS remote_command_completed ON remote_commands(completed_at);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  settings TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'implement',
  document_path TEXT,
  "column" TEXT NOT NULL,
  run_state TEXT NOT NULL DEFAULT 'idle',
  needs_input_kind TEXT,
  status_text TEXT,
  "order" INTEGER NOT NULL DEFAULT 0,
  repo TEXT,
  dispatch_plan TEXT,
  parent_id TEXT,
  skip_review INTEGER NOT NULL DEFAULT 0,
  direct INTEGER NOT NULL DEFAULT 0,
  agent_guard INTEGER NOT NULL DEFAULT 0,
  branch TEXT,
  worktree_path TEXT,
  applied_commit TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  cli_session_id TEXT,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  exit_code INTEGER
);
CREATE INDEX IF NOT EXISTS runs_task ON runs(task_id);
CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  event TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_events_run ON run_events(run_id);
CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id TEXT,
  sequence INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  activity TEXT NOT NULL,
  created_task_ids TEXT NOT NULL,
  error TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'user', schedule_id TEXT, approval_id TEXT,
  mode TEXT NOT NULL DEFAULT 'consult', actions TEXT NOT NULL DEFAULT '[]',
  changes TEXT NOT NULL DEFAULT '[]', changes_truncated INTEGER NOT NULL DEFAULT 0,
  checkpoints TEXT NOT NULL DEFAULT '[]', undone_at INTEGER,
  attachments TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS chat_status ON chat_messages(status);
`
