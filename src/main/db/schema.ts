import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import type { AgentEvent, AgentRole, ChatActivity, ChatStatus, Column, DispatchPlan, ProjectSettings, Provider, RunState, RunStatus, TaskMode, TaskAttachment } from '@shared/types'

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
  statusText: text('status_text'),
  order: integer('order').notNull().default(0),
  repo: text('repo'),
  dispatchPlan: text('dispatch_plan', { mode: 'json' }).$type<DispatchPlan>(),
  parentId: text('parent_id'),
  skipReview: integer('skip_review', { mode: 'boolean' }).notNull().default(false),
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

export const chatMessages = sqliteTable('chat_messages', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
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
  revision: integer('revision').notNull().default(0)
}, (table) => [
  uniqueIndex('chat_project_sequence').on(table.projectId, table.sequence),
  index('chat_status').on(table.status)
])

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

export const DDL = `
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
  model TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS remote_notifications (
  hint TEXT PRIMARY KEY, device_id TEXT NOT NULL, kind TEXT NOT NULL,
  project_id TEXT NOT NULL, task_id TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS remote_notification_created ON remote_notifications(created_at);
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
  status_text TEXT,
  "order" INTEGER NOT NULL DEFAULT 0,
  repo TEXT,
  dispatch_plan TEXT,
  parent_id TEXT,
  skip_review INTEGER NOT NULL DEFAULT 0,
  direct INTEGER NOT NULL DEFAULT 0,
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
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_project_sequence ON chat_messages(project_id, sequence);
CREATE INDEX IF NOT EXISTS chat_status ON chat_messages(status);
`
