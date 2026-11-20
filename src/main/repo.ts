import { and, asc, desc, eq, sql } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import { getGlobalRoleDefaults } from './agents/workers'
import { getDb, schema } from './db'
import { emit } from './events'
import {
  DEFAULT_SETTINGS,
  type AgentConfig,
  type AgentEvent,
  type ChatActivity,
  type ChatMessage,
  type ChatStatus,
  type Column,
  type DispatchPlan,
  type Project,
  type ProjectSettings,
  type Run,
  type RunEvent,
  type Task,
  type TaskMode
} from '@shared/types'

const { projects, tasks, runs, runEvents, chatMessages } = schema

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
function nanoid(size: number): string {
  const bytes = randomBytes(size)
  let id = ''
  for (let i = 0; i < size; i++) id += ALPHABET[bytes[i] % ALPHABET.length]
  return id
}

function hasAgentRole(value: unknown): value is AgentConfig {
  return !!value && typeof value === 'object' && typeof (value as AgentConfig).provider === 'string' && typeof (value as AgentConfig).model === 'string' && !!(value as AgentConfig).model
}

/** Fills in fields added to settings after a project was created. */
function withDefaults(settings: Partial<ProjectSettings>): ProjectSettings {
  const savedAgents = settings.agents as Partial<ProjectSettings['agents']> | undefined
  const missingRole = !hasAgentRole(savedAgents?.orchestrator) || !hasAgentRole(savedAgents?.reviewer)
  const roleDefaults = missingRole ? getGlobalRoleDefaults() : null
  return {
    ...DEFAULT_SETTINGS,
    ...settings,
    agents: {
      ...DEFAULT_SETTINGS.agents,
      ...(savedAgents ?? {}),
      orchestrator: hasAgentRole(savedAgents?.orchestrator) ? savedAgents.orchestrator : roleDefaults!.orchestrator,
      reviewer: hasAgentRole(savedAgents?.reviewer) ? savedAgents.reviewer : roleDefaults!.reviewer
    }
  }
}

// ---------- projects ----------

export function listProjects(): Project[] {
  return getDb()
    .select()
    .from(projects)
    .orderBy(asc(projects.createdAt))
    .all()
    .map((p) => ({ ...p, settings: withDefaults(p.settings) }))
}

export function getProject(id: string): Project {
  const p = getDb().select().from(projects).where(eq(projects.id, id)).get()
  if (!p) throw new Error(`Project ${id} not found`)
  return { ...p, settings: withDefaults(p.settings) }
}

export function createProject(name: string, path: string): Project {
  const defaults = getGlobalRoleDefaults()
  const base = structuredClone(DEFAULT_SETTINGS)
  const project: Project = {
    id: nanoid(10),
    name,
    path,
    settings: {
      ...base,
      codexApps: false,
      agents: {
        ...base.agents,
        orchestrator: defaults.orchestrator,
        reviewer: defaults.reviewer
      }
    },
    createdAt: Date.now()
  }
  getDb().insert(projects).values(project).run()
  emit.projectChanged?.(project)
  return project
}

export function updateProject(id: string, patch: { name?: string; settings?: ProjectSettings }): Project {
  getDb().update(projects).set(patch).where(eq(projects.id, id)).run()
  const project = getProject(id)
  emit.projectChanged?.(project)
  return project
}

export function removeProject(id: string): void {
  getDb().delete(projects).where(eq(projects.id, id)).run()
  emit.projectRemoved?.(id)
}

// ---------- tasks ----------

/** The JSON column may be null or garbage in old/damaged rows; always expose an array. */
function normalizeTask(t: Task): Task {
  return { ...t, skipReview: !!t.skipReview, direct: !!t.direct, attachments: Array.isArray(t.attachments) ? t.attachments : [] }
}

export function listTasks(projectId: string): Task[] {
  return getDb()
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .orderBy(asc(tasks.order), asc(tasks.createdAt))
    .all()
    .map(normalizeTask)
}

export function getTask(id: string): Task {
  const t = getDb().select().from(tasks).where(eq(tasks.id, id)).get()
  if (!t) throw new Error(`Task ${id} not found`)
  return normalizeTask(t)
}

export interface NewTask {
  mode?: TaskMode
  projectId: string
  title: string
  description: string
  column?: Column
  repo?: string | null
  parentId?: string | null
  skipReview?: boolean
  direct?: boolean
  dispatchPlan?: DispatchPlan | null
}

type DbOrTx = Pick<ReturnType<typeof getDb>, 'select' | 'update' | 'insert'>

/** Order that places a task above every existing task in the column. */
function topOrder(db: DbOrTx, projectId: string, column: Column): number {
  const siblings = db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.column, column)))
    .all()
  return siblings.reduce((m, t) => Math.min(m, t.order), 0) - 1
}

function insertTask(input: NewTask, db: DbOrTx = getDb()): Task {
  const now = Date.now()
  const column = input.column ?? 'backlog'
  const task: Task = {
    id: nanoid(10),
    projectId: input.projectId,
    title: input.title,
    description: input.description,
    mode: input.mode ?? 'implement',
    documentPath: null,
    column,
    runState: 'idle',
    statusText: null,
    order: topOrder(db, input.projectId, column), // new tasks go to the top
    repo: input.repo ?? null,
    dispatchPlan: input.dispatchPlan ?? null,
    parentId: input.parentId ?? null,
    skipReview: input.skipReview ?? false,
    direct: input.direct ?? false,
    branch: null,
    worktreePath: null,
    appliedCommit: null,
    attachments: [],
    createdAt: now,
    updatedAt: now
  }
  db.insert(tasks).values(task).run()
  return task
}

export function createTask(input: NewTask): Task {
  const task = insertTask(input)
  emit.taskChanged(task)
  return task
}

/** Creates several tasks atomically. */
export function createTasks(inputs: NewTask[]): Task[] {
  const created = getDb().transaction((tx) => inputs.map((input) => insertTask(input, tx)))
  for (const t of created) emit.taskChanged(t)
  return created
}

/** Child creation and closing their parent must survive a process exit as one operation. */
export function splitTask(parentId: string, inputs: NewTask[], statusText: string): Task[] {
  const children = getDb().transaction((tx) => {
    const children = inputs.map((input) => insertTask(input, tx))
    const parent = tx.select().from(tasks).where(eq(tasks.id, parentId)).get()
    const order = parent && parent.column !== 'done' ? topOrder(tx, parent.projectId, 'done') : parent?.order
    tx.update(tasks).set({ column: 'done', ...(order === undefined ? {} : { order }), runState: 'idle', statusText, dispatchPlan: null, updatedAt: Date.now() }).where(eq(tasks.id, parentId)).run()
    return children
  })
  for (const child of children) emit.taskChanged(child)
  emit.taskChanged(getTask(parentId))
  return children
}

export function updateTask(id: string, patch: Partial<Omit<Task, 'id' | 'projectId' | 'createdAt'>>): Task {
  getDb().transaction((tx) => {
    const next = { ...patch, updatedAt: Date.now() }
    if (patch.column === 'done' && patch.order === undefined) {
      const current = tx.select().from(tasks).where(eq(tasks.id, id)).get()
      // Newly finished tasks go to the top of Done; tasks already there keep their place.
      if (current && current.column !== 'done') next.order = topOrder(tx, current.projectId, 'done')
    }
    tx.update(tasks).set(next).where(eq(tasks.id, id)).run()
  })
  const task = getTask(id)
  emit.taskChanged(task)
  return task
}

export function reorderColumn(column: Column, orderedIds: string[]): void {
  const db = getDb()
  db.transaction((tx) => {
    orderedIds.forEach((id, index) => {
      tx.update(tasks).set({ column, order: index }).where(eq(tasks.id, id)).run()
    })
  })
}

export function removeTask(id: string): void {
  const task = getTask(id)
  getDb().delete(tasks).where(eq(tasks.id, id)).run()
  emit.taskRemoved(id, task.projectId)
}

// ---------- runs ----------

export function createRun(input: Omit<Run, 'id' | 'status' | 'startedAt' | 'endedAt' | 'exitCode' | 'cliSessionId'>): Run {
  const run: Run = {
    ...input,
    id: nanoid(12),
    cliSessionId: null,
    status: 'running',
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null
  }
  getDb().insert(runs).values(run).run()
  emit.runChanged(run)
  return run
}

export function updateRun(id: string, patch: Partial<Omit<Run, 'id' | 'taskId'>>): Run {
  getDb().update(runs).set(patch).where(eq(runs.id, id)).run()
  const run = getDb().select().from(runs).where(eq(runs.id, id)).get()!
  emit.runChanged(run)
  return run
}

/** Records which subscription account a run used (null for OpenRouter). */
export function setRunAccount(runId: string, accountId: string | null): void {
  getDb().$client.prepare('UPDATE runs SET account_id = ? WHERE id = ?').run(accountId, runId)
}

/**
 * Account that created a CLI session: `undefined` when no run of this task has the session,
 * null for runs from before accounts existed (they used the default login).
 */
export function sessionAccount(taskId: string, provider: Run['provider'], cliSessionId: string): string | null | undefined {
  const row = getDb().$client
    .prepare('SELECT account_id FROM runs WHERE task_id = ? AND provider = ? AND cli_session_id = ? ORDER BY started_at DESC LIMIT 1')
    .get(taskId, provider, cliSessionId) as { account_id: string | null } | undefined
  return row ? row.account_id : undefined
}

export function listRuns(taskId: string): Run[] {
  return getDb().select().from(runs).where(eq(runs.taskId, taskId)).orderBy(asc(runs.startedAt)).all()
}

/** Marks runs left in `running` state by a previous app session as failed. */
export function recoverStaleRuns(): void {
  const db = getDb()
  db.update(runs).set({ status: 'failed', endedAt: Date.now() }).where(eq(runs.status, 'running')).run()
  db.update(tasks)
    .set({ runState: 'failed', statusText: 'Interrupted: the app was closed while agents were running' })
    .where(eq(tasks.runState, 'running'))
    .run()
}

export function addRunEvent(runId: string, taskId: string, event: AgentEvent): RunEvent {
  const ts = Date.now()
  const res = getDb().insert(runEvents).values({ runId, ts, event }).returning({ id: runEvents.id }).get()
  const ev: RunEvent = { id: res.id, runId, ts, event }
  emit.runEvent({ ...ev, taskId })
  return ev
}

export function listRunEvents(runId: string): RunEvent[] {
  return getDb().select().from(runEvents).where(eq(runEvents.runId, runId)).orderBy(asc(runEvents.id)).all()
}

/**
 * Focused lookup of the latest persisted attempt metrics for a specific task/role/provider/model/session.
 * Survives app restarts via existing `runs` and `run_events.event` JSON without a new table.
 */
export function latestSessionAttempt(
  taskId: string,
  role: Run['role'],
  provider: Run['provider'],
  model: string,
  cliSessionId: string,
  excludeRunId?: string
): { run: Run; accountId: string | null; metrics: Extract<AgentEvent, { type: 'attempt_metrics' }> | undefined } | null {
  const row = getDb().$client
    .prepare(
      `SELECT id, task_id, role, provider, model, cli_session_id, status, started_at, ended_at, exit_code, account_id
       FROM runs
       WHERE task_id = ? AND role = ? AND provider = ? AND model = ? AND cli_session_id = ? AND (? IS NULL OR id != ?)
       ORDER BY started_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(taskId, role, provider, model, cliSessionId, excludeRunId ?? null, excludeRunId ?? null) as
    | {
        id: string
        task_id: string
        role: Run['role']
        provider: Run['provider']
        model: string
        cli_session_id: string | null
        status: Run['status']
        started_at: number
        ended_at: number | null
        exit_code: number | null
        account_id: string | null
      }
    | undefined
  if (!row) return null
  const events = listRunEvents(row.id)
  const metrics = events
    .map((e) => e.event)
    .findLast((e): e is Extract<AgentEvent, { type: 'attempt_metrics' }> => e.type === 'attempt_metrics')
  return {
    run: {
      id: row.id,
      taskId: row.task_id,
      role: row.role,
      provider: row.provider,
      model: row.model,
      cliSessionId: row.cli_session_id,
      status: row.status,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      exitCode: row.exit_code
    },
    accountId: row.account_id,
    metrics
  }
}

// ---------- project chat ----------

export function listChatMessages(projectId: string): ChatMessage[] {
  return getDb().select().from(chatMessages).where(eq(chatMessages.projectId, projectId))
    .orderBy(asc(chatMessages.sequence)).all()
}

export function clearChatMessages(projectId: string): void {
  getDb().delete(chatMessages).where(eq(chatMessages.projectId, projectId)).run()
}

export function recordChatTurn(projectId: string, content: string, agent: AgentConfig): ChatMessage[] {
  return getDb().transaction((tx) => {
    const last = tx.select().from(chatMessages).where(eq(chatMessages.projectId, projectId))
      .orderBy(desc(chatMessages.sequence)).limit(1).get()
    const now = Date.now()
    const messages: ChatMessage[] = (['user', 'assistant'] as const).map((role, i) => ({
      id: nanoid(16), projectId, sequence: (last?.sequence ?? 0) + i + 1,
      role, content: role === 'user' ? content : '', status: role === 'user' ? 'completed' : 'running',
      provider: agent.provider, model: agent.model, createdAt: now, updatedAt: now,
      activity: [], createdTaskIds: [], error: null, revision: 0
    }))
    tx.insert(chatMessages).values(messages).run()
    return messages
  })
}

export function addChatActivity(id: string, activity: ChatActivity, allowFinished = false): ChatMessage | undefined {
  const db = getDb()
  const message = db.select().from(chatMessages).where(eq(chatMessages.id, id)).get()
  if (!message || (!allowFinished && message.status !== 'running')) return
  return db.update(chatMessages).set({
    activity: [...message.activity, activity].slice(-100), updatedAt: Date.now(), revision: message.revision + 1
  }).where(and(eq(chatMessages.id, id), ...(allowFinished ? [] : [eq(chatMessages.status, 'running')]))).returning().get()
}

/** Task inserts and the completed reply commit together. Repeated/late completions are no-ops. */
export function completeChatTurn(id: string, reply: string, requests: { title: string; description: string }[]): ChatMessage | undefined {
  const created: Task[] = []
  const message = getDb().transaction((tx) => {
    const before = tx.select().from(chatMessages).where(eq(chatMessages.id, id)).get()
    if (!before || before.status !== 'running' || before.role !== 'assistant') return
    for (const request of requests) created.push(insertTask({ ...request, projectId: before.projectId }, tx))
    return tx.update(chatMessages).set({
      content: reply, status: 'completed', createdTaskIds: created.map((t) => t.id),
      updatedAt: Date.now(), revision: before.revision + 1
    }).where(eq(chatMessages.id, id)).returning().get()
  })
  // Emit only committed tasks, using the board's normal subscription.
  for (const task of created) emit.taskChanged(task)
  return message
}

export function endChatTurn(id: string, status: Exclude<ChatStatus, 'running' | 'completed'>, error: string): ChatMessage | undefined {
  return getDb().update(chatMessages).set({ status, error, updatedAt: Date.now(), revision: sql`${chatMessages.revision} + 1` })
    .where(and(eq(chatMessages.id, id), eq(chatMessages.status, 'running'))).returning().get()
}

export function recoverStaleChatTurns(): void {
  getDb().update(chatMessages).set({
    status: 'interrupted', error: 'Interrupted: the app closed before this reply finished.',
    updatedAt: Date.now(), revision: sql`${chatMessages.revision} + 1`
  }).where(eq(chatMessages.status, 'running')).run()
}
