import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { AgentEvent, AgentRole, Column, ProjectSettings, Provider, RunState, RunStatus } from '@shared/types'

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
  column: text('column').$type<Column>().notNull(),
  runState: text('run_state').$type<RunState>().notNull().default('idle'),
  statusText: text('status_text'),
  order: integer('order').notNull().default(0),
  branch: text('branch'),
  worktreePath: text('worktree_path'),
  appliedCommit: text('applied_commit'),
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

export const DDL = `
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
  "column" TEXT NOT NULL,
  run_state TEXT NOT NULL DEFAULT 'idle',
  status_text TEXT,
  "order" INTEGER NOT NULL DEFAULT 0,
  branch TEXT,
  worktree_path TEXT,
  applied_commit TEXT,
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
`
