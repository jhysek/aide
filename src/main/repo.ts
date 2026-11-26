import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import { getGlobalRoleDefaults } from './agents/workers'
import { MAX_AUTONOMOUS_TURNS_PER_DAY, WATCH_TURNS_PER_HOUR, WATCH_MAX_PER_TASK_PER_DAY, APPROVAL_TTL_MS } from '@shared/agentTools'
import { getDb, schema } from './db'
import { emit } from './events'
import {
  DEFAULT_SETTINGS,
  type AgentConfig,
  type AgentEvent,
  type ChatAction,
  type ChatChange,
  type ChatConversation,
  type ChatMode,
  type ChatSource,
  type ChatSchedule,
  type ChatApproval,
  type ChatApprovalStatus,
  type ChatActivity,
  type ChatMessage,
  type TaskAttachment,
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

const { projects, tasks, runs, runEvents, chatConversations, chatMessages, chatSchedules, chatApprovals, chatAutonomousRuns } = schema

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
  return {
    ...t,
    needsInputKind: t.needsInputKind === 'permission' || t.needsInputKind === 'question' ? t.needsInputKind : null,
    agentGuard: !!t.agentGuard,
    skipReview: !!t.skipReview,
    direct: !!t.direct,
    attachments: Array.isArray(t.attachments) ? t.attachments : []
  }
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
  agentGuard?: boolean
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

function insertTask(input: NewTask, db: DbOrTx = getDb(), id = nanoid(10)): Task {
  const parent = input.parentId ? db.select().from(tasks).where(eq(tasks.id, input.parentId)).get() : undefined
  if (parent && parent.projectId !== input.projectId) throw new Error('Parent task belongs to another project')
  const now = Date.now()
  const column = input.column ?? 'backlog'
  const task: Task = {
    id,
    projectId: input.projectId,
    title: input.title,
    description: input.description,
    mode: input.mode ?? 'implement',
    documentPath: null,
    column,
    runState: 'idle',
    needsInputKind: null,
    statusText: null,
    order: topOrder(db, input.projectId, column), // new tasks go to the top
    repo: input.repo ?? null,
    dispatchPlan: input.dispatchPlan ?? null,
    parentId: input.parentId ?? null,
    skipReview: input.skipReview ?? false,
    agentGuard: !!(input.agentGuard || parent?.agentGuard),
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

export function createTask(input: NewTask, id?: string): Task {
  const task = insertTask(input, getDb(), id)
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
    const parent = tx.select().from(tasks).where(eq(tasks.id, parentId)).get()
    if (!parent) throw new Error('Parent task not found')
    const children = inputs.map((input) => insertTask({ ...input, parentId, agentGuard: !!(input.agentGuard || parent.agentGuard) }, tx))
    const order = parent && parent.column !== 'done' ? topOrder(tx, parent.projectId, 'done') : parent?.order
    tx.update(tasks).set({ column: 'done', ...(order === undefined ? {} : { order }), runState: 'idle', needsInputKind: null, statusText, dispatchPlan: null, updatedAt: Date.now() }).where(eq(tasks.id, parentId)).run()
    return children
  })
  for (const child of children) emit.taskChanged(child)
  emit.taskChanged(getTask(parentId))
  return children
}

export function updateTask(id: string, patch: Partial<Omit<Task, 'id' | 'projectId' | 'createdAt'>>): Task {
  getDb().transaction((tx) => {
    const next = { ...patch, updatedAt: Date.now() }
    if (patch.runState !== undefined && patch.runState !== 'needs_input' && patch.needsInputKind === undefined) {
      next.needsInputKind = null
    }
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
    .set({ runState: 'failed', needsInputKind: null, statusText: 'Interrupted: the app was closed while agents were running' })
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

export interface StartChatTurnMeta {
  source: ChatSource
  conversationId?: string
  scheduleId?: string
  approvalId?: string
  mode?: ChatMode
  depth?: number
  triggerKey?: string
  triggerTaskIds?: string[]
  watchFailureKey?: string
}

type ChatRow = typeof chatMessages.$inferSelect
type ChatConversationRow = typeof chatConversations.$inferSelect

function truncateTitle(raw: string, max = 80): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1).trimEnd()}…`
}

export function deriveConversationTitle(content: string, attachments?: TaskAttachment[]): string {
  const fromContent = truncateTitle(content, 80)
  if (fromContent) return fromContent
  if (attachments?.length === 1) {
    return truncateTitle(attachments[0].name, 80) || '1 attachment'
  }
  if (attachments && attachments.length > 1) return `${attachments.length} attachments`
  return ''
}

function mapChatConversation(row: ChatConversationRow, messageCount: number): ChatConversation {
  return {
    id: row.id,
    projectId: row.projectId,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    messageCount,
    revision: row.revision
  }
}

function touchConversation(db: Pick<DbOrTx, 'update'>, conversationId: string | null | undefined, now: number): void {
  if (!conversationId) return
  db.update(chatConversations)
    .set({ updatedAt: now, revision: sql`${chatConversations.revision} + 1` })
    .where(eq(chatConversations.id, conversationId))
    .run()
}

export function listChatConversations(projectId: string): ChatConversation[] {
  const rows = getDb()
    .select()
    .from(chatConversations)
    .where(eq(chatConversations.projectId, projectId))
    .orderBy(desc(chatConversations.updatedAt), desc(chatConversations.createdAt), asc(chatConversations.id))
    .all()
  if (!rows.length) return []
  const countRows = getDb().$client
    .prepare('SELECT conversation_id, COUNT(*) AS cnt FROM chat_messages WHERE project_id = ? GROUP BY conversation_id')
    .all(projectId) as { conversation_id: string; cnt: number }[]
  const counts = new Map(countRows.map((r) => [r.conversation_id, r.cnt]))
  return rows.map((row) => mapChatConversation(row, counts.get(row.id) ?? 0))
}

export function getChatConversation(id: string): ChatConversation | undefined {
  const row = getDb().select().from(chatConversations).where(eq(chatConversations.id, id)).get()
  if (!row) return undefined
  const cnt = (getDb().$client
    .prepare('SELECT COUNT(*) AS cnt FROM chat_messages WHERE conversation_id = ?')
    .get(id) as { cnt: number } | undefined)?.cnt ?? 0
  return mapChatConversation(row, cnt)
}

export function createChatConversation(projectId: string, title = ''): ChatConversation {
  const now = Date.now()
  const cleanTitle = title ? title.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
  const row = getDb().insert(chatConversations).values({
    id: nanoid(16),
    projectId,
    title: cleanTitle,
    createdAt: now,
    updatedAt: now,
    revision: 0
  }).returning().get()!
  return mapChatConversation(row, 0)
}

/** Private failure identities survive history clearing and continuation registration. */
function failureContext(kind: 'message' | 'schedule', id: string, db: DbOrTx): string[] {
  return (db.select().from(schema.appSettings).where(eq(schema.appSettings.key, `chat:failureContext:${kind}:${id}`)).get()?.value as string[] | undefined) ?? []
}

export function getChatFailureContext(messageId: string): string[] {
  return failureContext('message', messageId, getDb())
}

export function saveChatFailureContext(kind: 'message' | 'schedule', id: string, keys: string[], db: DbOrTx = getDb()): void {
  if (!keys.length) return
  const key = `chat:failureContext:${kind}:${id}`
  const value = [...new Set(keys)]
  db.insert(schema.appSettings).values({ key, value }).onConflictDoUpdate({ target: schema.appSettings.key, set: { value } }).run()
}

export function inheritChatFailureContext(messageId: string, scheduleId: string, db: DbOrTx = getDb()): void {
  saveChatFailureContext('schedule', scheduleId, failureContext('message', messageId, db), db)
}

/** Deliberately enumerate public fields: checkpoint metadata never crosses transports. */
function chatMessage(row: ChatRow): ChatMessage {
  return {
    id: row.id, projectId: row.projectId, conversationId: row.conversationId, sequence: row.sequence, role: row.role,
    content: row.content, attachments: Array.isArray(row.attachments) ? row.attachments : [], status: row.status, provider: row.provider, model: row.model,
    createdAt: row.createdAt, updatedAt: row.updatedAt, activity: row.activity,
    createdTaskIds: row.createdTaskIds, error: row.error, revision: row.revision,
    source: row.source, scheduleId: row.scheduleId, approvalId: row.approvalId, mode: row.mode,
    actions: row.actions, changes: row.changes.slice(0, 200),
    changesTruncated: row.changesTruncated || row.changes.length > 200,
    undoable: row.undoneAt === null && row.changes.length > 0 && row.checkpoints.length > 0 &&
      row.checkpoints.every((checkpoint) => checkpoint.expiresAt > Date.now()),
    undoneAt: row.undoneAt
  }
}

function mappedMessage(row: ChatRow | undefined): ChatMessage | undefined {
  return row && chatMessage(row)
}

export function getChatMessage(id: string): ChatMessage | undefined {
  return mappedMessage(getDb().select().from(chatMessages).where(eq(chatMessages.id, id)).get())
}

/** Main-process-only access to the complete Undo manifest. */
export function getChatTurnState(id: string): Pick<ChatRow, 'changes' | 'checkpoints' | 'undoneAt'> | undefined {
  return getDb().select({ changes: chatMessages.changes, checkpoints: chatMessages.checkpoints, undoneAt: chatMessages.undoneAt })
    .from(chatMessages).where(eq(chatMessages.id, id)).get()
}

export function listChatMessages(projectId: string, conversationId?: string): ChatMessage[] {
  if (conversationId !== undefined) {
    return getDb().select().from(chatMessages)
      .where(and(eq(chatMessages.projectId, projectId), eq(chatMessages.conversationId, conversationId)))
      .orderBy(asc(chatMessages.sequence)).all().map(chatMessage)
  }
  return getDb().select().from(chatMessages).where(eq(chatMessages.projectId, projectId))
    .orderBy(asc(chatMessages.createdAt), asc(chatMessages.sequence)).all().map(chatMessage)
}

export function clearChatMessages(projectId: string, conversationId?: string): { conversation: ChatConversation | null; removedAttachments: TaskAttachment[] } {
  return getDb().transaction((tx) => {
    const now = Date.now()
    const where = conversationId !== undefined
      ? and(eq(chatMessages.projectId, projectId), eq(chatMessages.conversationId, conversationId))
      : eq(chatMessages.projectId, projectId)
    const removedAttachments = tx
      .select({ attachments: chatMessages.attachments })
      .from(chatMessages)
      .where(where)
      .all()
      .flatMap((row) => (Array.isArray(row.attachments) ? row.attachments : []))
    tx.delete(chatMessages).where(where).run()
    if (conversationId !== undefined) {
      const updated = tx.update(chatConversations)
        .set({ title: '', updatedAt: now, revision: sql`${chatConversations.revision} + 1` })
        .where(and(eq(chatConversations.id, conversationId), eq(chatConversations.projectId, projectId)))
        .returning()
        .get()
      return { conversation: updated ? mapChatConversation(updated, 0) : null, removedAttachments }
    }
    const updated = tx.update(chatConversations)
      .set({ title: '', updatedAt: now, revision: sql`${chatConversations.revision} + 1` })
      .where(eq(chatConversations.projectId, projectId))
      .returning()
      .all()
    const first = updated[0]
    return { conversation: first ? mapChatConversation(first, 0) : null, removedAttachments }
  })
}

export function deleteChatConversation(projectId: string, conversationId: string): { deleted: boolean; removedAttachments: TaskAttachment[] } {
  return getDb().transaction((tx) => {
    const existing = tx.select().from(chatConversations)
      .where(and(eq(chatConversations.id, conversationId), eq(chatConversations.projectId, projectId)))
      .get()
    if (!existing) return { deleted: false, removedAttachments: [] }
    const where = and(eq(chatMessages.projectId, projectId), eq(chatMessages.conversationId, conversationId))
    const removedAttachments = tx
      .select({ attachments: chatMessages.attachments })
      .from(chatMessages)
      .where(where)
      .all()
      .flatMap((row) => (Array.isArray(row.attachments) ? row.attachments : []))
    tx.delete(chatMessages).where(where).run()
    tx.update(chatSchedules).set({ conversationId: null }).where(eq(chatSchedules.conversationId, conversationId)).run()
    tx.delete(chatConversations).where(and(eq(chatConversations.id, conversationId), eq(chatConversations.projectId, projectId))).run()
    return { deleted: true, removedAttachments }
  })
}

export function recordChatTurn(projectId: string, content: string, agent: AgentConfig, meta?: StartChatTurnMeta, attachments: TaskAttachment[] = []): ChatMessage[] {
  return getDb().transaction((tx) => {
    const now = Date.now()
    const source = meta?.source ?? 'user'
    let conversation: ChatConversationRow | undefined
    if (meta?.conversationId) {
      conversation = tx.select().from(chatConversations)
        .where(and(eq(chatConversations.id, meta.conversationId), eq(chatConversations.projectId, projectId)))
        .get()
      if (!conversation && source === 'user') throw new Error('Conversation not found.')
    }
    if (!conversation) {
      conversation = tx.select().from(chatConversations)
        .where(eq(chatConversations.projectId, projectId))
        .orderBy(desc(chatConversations.updatedAt), desc(chatConversations.createdAt), asc(chatConversations.id))
        .limit(1)
        .get()
    }
    let conversationId: string
    const derivedTitle = deriveConversationTitle(content, attachments)
    if (!conversation) {
      conversationId = nanoid(16)
      tx.insert(chatConversations).values({
        id: conversationId,
        projectId,
        title: derivedTitle,
        createdAt: now,
        updatedAt: now,
        revision: 0
      }).run()
    } else {
      conversationId = conversation.id
      tx.update(chatConversations).set({
        ...(conversation.title === '' && derivedTitle ? { title: derivedTitle } : {}),
        updatedAt: now,
        revision: sql`${chatConversations.revision} + 1`
      }).where(eq(chatConversations.id, conversationId)).run()
    }
    const last = tx.select().from(chatMessages).where(eq(chatMessages.conversationId, conversationId))
      .orderBy(desc(chatMessages.sequence)).limit(1).get()
    const messages: ChatRow[] = (['user', 'assistant'] as const).map((role, i) => ({
      id: nanoid(16), projectId, conversationId, sequence: (last?.sequence ?? 0) + i + 1,
      role, content: role === 'user' ? content : '', status: role === 'user' ? 'completed' : 'running',
      provider: agent.provider, model: agent.model, createdAt: now, updatedAt: now,
      activity: [], createdTaskIds: [], error: null, revision: 0,
      attachments: role === 'user' ? attachments : [],
      source, mode: meta?.mode ?? 'consult',
      scheduleId: meta?.scheduleId ?? null, approvalId: meta?.approvalId ?? null,
      actions: [], changes: [], changesTruncated: false, checkpoints: [], undoneAt: null
    }))
    if (meta && meta.source !== 'user') {
      if (!meta.triggerKey) throw new Error('Autonomous turns require a stable trigger key')
      const duplicate = tx.select().from(chatAutonomousRuns).where(and(
        eq(chatAutonomousRuns.projectId, projectId), eq(chatAutonomousRuns.triggerKey, meta.triggerKey)
      )).get()
      if (duplicate) throw new AutonomousReservationError('duplicate')
      if (meta.watchFailureKey) {
        const key = `chat:watchFailure:${projectId}:${meta.watchFailureKey}`
        if (tx.select().from(schema.appSettings).where(eq(schema.appSettings.key, key)).get()) throw new AutonomousReservationError('duplicate failure')
        tx.insert(schema.appSettings).values({ key, value: now }).run()
      }
      const budget = autonomousBudget(projectId, now, tx)
      if (budget.turns >= MAX_AUTONOMOUS_TURNS_PER_DAY || (meta.source === 'watch' && (
        budget.watchTurns >= WATCH_TURNS_PER_HOUR || (meta.triggerTaskIds ?? []).some((id) =>
          (budget.watchTaskTurns[id] ?? 0) >= WATCH_MAX_PER_TASK_PER_DAY)
      ))) throw new AutonomousReservationError('budget')
      tx.insert(chatAutonomousRuns).values({
        id: nanoid(16), projectId, messageId: messages[1].id, source: meta.source,
        triggerKey: meta.triggerKey, taskIds: [...new Set(meta.triggerTaskIds ?? [])], createdAt: now
      }).run()
    }
    if (meta?.source !== 'user') {
      const inherited = meta?.scheduleId ? failureContext('schedule', meta.scheduleId, tx) : []
      saveChatFailureContext('message', messages[1].id, [...inherited, ...(meta?.watchFailureKey ? [meta.watchFailureKey] : [])], tx)
    }
    tx.insert(chatMessages).values(messages).run()
    return messages.map(chatMessage)
  }, { behavior: 'immediate' })
}

export function addChatActivity(id: string, activity: ChatActivity, allowFinished = false): ChatMessage | undefined {
  const db = getDb()
  const message = db.select().from(chatMessages).where(eq(chatMessages.id, id)).get()
  if (!message || (!allowFinished && message.status !== 'running')) return
  return mappedMessage(db.update(chatMessages).set({
    activity: [...message.activity, activity].slice(-100), updatedAt: Date.now(), revision: sql`${chatMessages.revision} + 1`
  }).where(and(eq(chatMessages.id, id), ...(allowFinished ? [] : [eq(chatMessages.status, 'running')]))).returning().get())
}

/** Task inserts and the completed reply commit together. Repeated/late completions are no-ops. */
export function completeChatTurn(id: string, reply: string, requests: { title: string; description: string }[],
  inherit?: (task: Task) => TaskAttachment[]): ChatMessage | undefined {
  const created: Task[] = []
  const message = getDb().transaction((tx) => {
    const before = tx.select().from(chatMessages).where(eq(chatMessages.id, id)).get()
    if (!before || before.status !== 'running' || before.role !== 'assistant') return
    const now = Date.now()
    for (const request of requests) created.push(insertTask({ ...request, projectId: before.projectId }, tx))
    const updated = tx.update(chatMessages).set({
      content: reply, status: 'completed', createdTaskIds: created.map((t) => t.id),
      updatedAt: now, revision: before.revision + 1
    }).where(eq(chatMessages.id, id)).returning().get()
    if (updated) touchConversation(tx, before.conversationId, now)
    return updated
  })
  // Emit only committed tasks, using the board's normal subscription.
  for (let i = 0; i < created.length; i++) {
    if (inherit) {
      // File copying is outside the DB transaction; failure must not undo the completed reply.
      try {
        const attachments = inherit(created[i])
        // updateTask emits the final task itself.
        if (attachments.length) { created[i] = updateTask(created[i].id, { attachments }); continue }
      } catch (error) {
        console.error('Could not copy chat attachments to task', error)
        try { addChatActivity(id, { kind: 'error', text: `Could not copy attachments to task "${created[i].title.slice(0, 80)}": ${error instanceof Error ? error.message : error}`.slice(0, 4000), ts: Date.now() }, true) } catch { /* best effort */ }
      }
    }
    emit.taskChanged(created[i])
  }
  return mappedMessage(message && getDb().select().from(chatMessages).where(eq(chatMessages.id, id)).get())
}

export function endChatTurn(id: string, status: Exclude<ChatStatus, 'running' | 'completed'>, error: string): ChatMessage | undefined {
  return mappedMessage(getDb().transaction((tx) => {
    const now = Date.now()
    const updated = tx.update(chatMessages).set({ status, error, updatedAt: now, revision: sql`${chatMessages.revision} + 1` })
      .where(and(eq(chatMessages.id, id), eq(chatMessages.status, 'running'))).returning().get()
    if (updated) touchConversation(tx, updated.conversationId, now)
    return updated
  }))
}

export function recoverStaleChatTurns(): void {
  getDb().transaction((tx) => {
    const now = Date.now()
    const recovered = tx.update(chatMessages).set({
      status: 'interrupted', error: 'Interrupted: the app closed before this reply finished.',
      updatedAt: now, revision: sql`${chatMessages.revision} + 1`
    }).where(eq(chatMessages.status, 'running')).returning({ conversationId: chatMessages.conversationId }).all()
    for (const conversationId of new Set(recovered.map((r) => r.conversationId))) {
      touchConversation(tx, conversationId, now)
    }
  })
}

export function addChatAction(messageId: string, action: ChatAction): ChatMessage | undefined {
  return getDb().transaction((tx) => {
    const row = tx.select().from(chatMessages).where(eq(chatMessages.id, messageId)).get()
    if (!row || row.role !== 'assistant' || row.status !== 'running') return
    // Enumerate fields so callers cannot persist private/transport metadata by accident.
    const saved: ChatAction = {
      ts: action.ts, tool: action.tool, ok: action.ok, summary: action.summary.slice(0, 500),
      ...(action.taskId === undefined ? {} : { taskId: action.taskId }),
      ...(action.scheduleId === undefined ? {} : { scheduleId: action.scheduleId }),
      ...(action.approvalId === undefined ? {} : { approvalId: action.approvalId })
    }
    return mappedMessage(tx.update(chatMessages).set({
      actions: [...row.actions, saved].slice(-100), updatedAt: Date.now(), revision: sql`${chatMessages.revision} + 1`
    }).where(and(eq(chatMessages.id, messageId), eq(chatMessages.status, 'running'))).returning().get())
  })
}

/** Keep the full changes in storage; only the public mapper truncates them. */
export function setChatTurnChanges(messageId: string, changes: ChatChange[], checkpoints: schema.ChatCheckpoint[]): ChatMessage | undefined {
  return mappedMessage(getDb().update(chatMessages).set({
    changes, checkpoints, changesTruncated: changes.length > 200,
    updatedAt: Date.now(), revision: sql`${chatMessages.revision} + 1`
  }).where(and(eq(chatMessages.id, messageId), eq(chatMessages.role, 'assistant'))).returning().get())
}

/** Pruning checkpoints invalidates Undo without destroying the change manifest. */
export function setChatTurnCheckpoints(messageId: string, checkpoints: schema.ChatCheckpoint[]): ChatMessage | undefined {
  return getDb().transaction((tx) => {
    const row = tx.select().from(chatMessages).where(and(eq(chatMessages.id, messageId), eq(chatMessages.role, 'assistant'))).get()
    if (!row) return
    const retainedIds = new Set(checkpoints.map((checkpoint) => checkpoint.id))
    // Keep unavailable entries so a partial or repeated prune cannot offer incomplete Undo.
    const pruned = row.checkpoints.filter((checkpoint) => !retainedIds.has(checkpoint.id))
      .map((checkpoint) => ({ ...checkpoint, expiresAt: 0 }))
    return mappedMessage(tx.update(chatMessages).set({
      checkpoints: [...checkpoints, ...pruned], updatedAt: Date.now(), revision: sql`${chatMessages.revision} + 1`
    }).where(eq(chatMessages.id, messageId)).returning().get())
  }, { behavior: 'immediate' })
}

export function markChatTurnUndone(messageId: string, timestamp: number): ChatMessage | undefined {
  return mappedMessage(getDb().update(chatMessages).set({
    undoneAt: timestamp, updatedAt: Date.now(), revision: sql`${chatMessages.revision} + 1`
  }).where(and(eq(chatMessages.id, messageId), eq(chatMessages.role, 'assistant'), sql`${chatMessages.undoneAt} IS NULL`)).returning().get())
}

export type NewChatSchedule = Pick<ChatSchedule, 'projectId' | 'title' | 'prompt' | 'spec'> &
  Partial<Omit<ChatSchedule, 'id' | 'projectId' | 'title' | 'prompt' | 'spec' | 'createdAt' | 'updatedAt' | 'revision'>> & { parentMessageId?: string }
export type ChatSchedulePatch = Partial<Omit<ChatSchedule, 'id' | 'projectId' | 'createdAt' | 'updatedAt' | 'revision'>>

export function listChatSchedules(projectId: string): ChatSchedule[] {
  return getDb().select().from(chatSchedules).where(eq(chatSchedules.projectId, projectId)).orderBy(asc(chatSchedules.createdAt)).all()
}

export function getChatSchedule(id: string): ChatSchedule | undefined {
  return getDb().select().from(chatSchedules).where(eq(chatSchedules.id, id)).get()
}

export function createChatSchedule(input: NewChatSchedule): ChatSchedule {
  const now = Date.now()
  const row = getDb().transaction((tx) => {
    let conversationId: string | null = input.conversationId ?? null
    if (input.conversationId === undefined && input.parentMessageId) {
      conversationId = tx
        .select({ conversationId: chatMessages.conversationId })
        .from(chatMessages)
        .where(eq(chatMessages.id, input.parentMessageId))
        .get()?.conversationId ?? null
    }
    const schedule = tx.insert(chatSchedules).values({
      id: nanoid(16), projectId: input.projectId, conversationId, title: input.title, prompt: input.prompt, spec: input.spec,
      purpose: input.purpose ?? 'recurring', mode: input.mode ?? 'consult', status: input.status ?? 'active',
      createdBy: input.createdBy ?? 'user', depth: input.depth ?? 0, approvalId: input.approvalId ?? null,
      nextRunAt: input.nextRunAt ?? null, lastRunAt: input.lastRunAt ?? null,
      lastMessageId: input.lastMessageId ?? null, lastStatus: input.lastStatus ?? null,
      createdAt: now, updatedAt: now, revision: 0
    }).returning().get()!
    if (input.parentMessageId) inheritChatFailureContext(input.parentMessageId, schedule.id, tx)
    return schedule
  })
  emit.chatScheduleChanged(row)
  return row
}

function schedulePatch(patch: ChatSchedulePatch): ChatSchedulePatch {
  const { conversationId, purpose, title, prompt, spec, mode, status, createdBy, depth, approvalId, nextRunAt, lastRunAt, lastMessageId, lastStatus } = patch
  return { conversationId, purpose, title, prompt, spec, mode, status, createdBy, depth, approvalId, nextRunAt, lastRunAt, lastMessageId, lastStatus }
}

export function updateChatSchedule(id: string, patch: ChatSchedulePatch): ChatSchedule | undefined {
  const row = getDb().update(chatSchedules).set({ ...schedulePatch(patch), updatedAt: Date.now(), revision: sql`${chatSchedules.revision} + 1` })
    .where(eq(chatSchedules.id, id)).returning().get()
  if (row) emit.chatScheduleChanged(row)
  return row
}

export function removeChatSchedule(id: string): void {
  const row = getDb().delete(chatSchedules).where(eq(chatSchedules.id, id)).returning().get()
  if (row) emit.chatScheduleRemoved(id, row.projectId)
}

function resolveApprovalConversationId(messageId: string, db: Pick<DbOrTx, 'select'> = getDb()): string | null {
  const row = db.select({ conversationId: chatMessages.conversationId }).from(chatMessages).where(eq(chatMessages.id, messageId)).get()
  return row?.conversationId || null
}

function chatApproval(row: typeof chatApprovals.$inferSelect, conversationId: string | null): ChatApproval {
  return {
    id: row.id, projectId: row.projectId, conversationId, messageId: row.messageId, title: row.title, reason: row.reason,
    action: row.action, preview: row.preview, status: row.status, result: row.result, continueAfter: row.continueAfter,
    createdAt: row.createdAt, decidedAt: row.decidedAt, finishedAt: row.finishedAt, expiresAt: row.expiresAt, revision: row.revision
  }
}

export function listChatApprovals(projectId: string): ChatApproval[] {
  const rows = getDb().select().from(chatApprovals).where(eq(chatApprovals.projectId, projectId)).orderBy(asc(chatApprovals.createdAt)).all()
  if (!rows.length) return []
  const messageIds = [...new Set(rows.map((r) => r.messageId))]
  const convMap = new Map(
    getDb().select({ id: chatMessages.id, conversationId: chatMessages.conversationId })
      .from(chatMessages)
      .where(inArray(chatMessages.id, messageIds))
      .all()
      .map((m) => [m.id, m.conversationId])
  )
  return rows.map((row) => chatApproval(row, convMap.get(row.messageId) || null))
}

export function getChatApproval(id: string): ChatApproval | undefined {
  const row = getDb().select().from(chatApprovals).where(eq(chatApprovals.id, id)).get()
  return row && chatApproval(row, resolveApprovalConversationId(row.messageId))
}

/** Fingerprints are only available to the main-process approval executor. */
export function getChatApprovalFingerprint(id: string): string | undefined {
  return getDb().select({ fingerprint: chatApprovals.fingerprint }).from(chatApprovals).where(eq(chatApprovals.id, id)).get()?.fingerprint
}

function approvalPreview(preview: string, action: ChatApproval['action']): string {
  if (action.kind !== 'command') return preview.slice(0, 20_000)
  if (action.command.length > 20_000) throw new Error('Approved command exceeds preview limit')
  // Always retain the complete command, even if the explanatory preview is truncated.
  if (preview.slice(0, 20_000).includes(action.command)) return preview.slice(0, 20_000)
  return `${action.command}\n${preview}`.slice(0, 20_000)
}

function approvalResult(result: string | null | undefined): string | null | undefined {
  if (result == null) return result
  const bytes = Buffer.from(result)
  let start = Math.max(0, bytes.length - 64 * 1024)
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return bytes.subarray(start).toString('utf8')
}

export type NewChatApproval = Pick<ChatApproval, 'projectId' | 'messageId' | 'title' | 'reason' | 'action' | 'preview'> & {
  fingerprint: string
  continueAfter?: boolean
  expiresAt?: number
}

export function createChatApproval(input: NewChatApproval): ChatApproval {
  const now = Date.now()
  const row = getDb().insert(chatApprovals).values({
    id: nanoid(16), projectId: input.projectId, messageId: input.messageId, title: input.title, reason: input.reason,
    action: input.action, preview: approvalPreview(input.preview, input.action), fingerprint: input.fingerprint,
    status: 'pending', result: null, continueAfter: input.continueAfter ?? true,
    createdAt: now, decidedAt: null, finishedAt: null, expiresAt: input.expiresAt ?? now + APPROVAL_TTL_MS, revision: 0
  }).returning().get()!
  const approval = chatApproval(row, resolveApprovalConversationId(row.messageId))
  emit.chatApprovalChanged(approval)
  return approval
}

// Identity, action, fingerprint, status and revision cannot be patched by callers.
function approvalPatch(id: string, patch: Partial<ChatApproval>): Partial<typeof chatApprovals.$inferInsert> {
  const action = patch.preview === undefined ? undefined : getChatApproval(id)?.action
  return { title: patch.title, reason: patch.reason,
    preview: action && patch.preview !== undefined ? approvalPreview(patch.preview, action) : undefined,
    result: approvalResult(patch.result), continueAfter: patch.continueAfter,
    decidedAt: patch.decidedAt, finishedAt: patch.finishedAt, expiresAt: patch.expiresAt }
}

export function updateChatApproval(id: string, patch: Partial<ChatApproval>): ChatApproval | undefined {
  const row = getDb().update(chatApprovals).set({ ...approvalPatch(id, patch), revision: sql`${chatApprovals.revision} + 1` })
    .where(eq(chatApprovals.id, id)).returning().get()
  if (!row) return
  const approval = chatApproval(row, resolveApprovalConversationId(row.messageId))
  emit.chatApprovalChanged(approval)
  return approval
}

/** Compare-and-set: only one click/process can claim a decision or execution. */
export function transitionChatApproval(id: string, from: ChatApprovalStatus, to: ChatApprovalStatus, patch: Partial<ChatApproval> = {}): ChatApproval | undefined {
  const row = getDb().update(chatApprovals).set({ ...approvalPatch(id, patch), status: to, revision: sql`${chatApprovals.revision} + 1` })
    .where(and(eq(chatApprovals.id, id), eq(chatApprovals.status, from))).returning().get()
  if (!row) return
  const approval = chatApproval(row, resolveApprovalConversationId(row.messageId))
  emit.chatApprovalChanged(approval)
  return approval
}

export function removeChatApproval(id: string): void {
  getDb().delete(chatApprovals).where(eq(chatApprovals.id, id)).run()
}

export interface ChatAutonomousBudget {
  turns: number
  watchTurns: number
  watchTaskTurns: Record<string, number>
}

function autonomousBudget(projectId: string, now: number, db: Pick<DbOrTx, 'select'>): ChatAutonomousBudget {
  const rows = db.select().from(chatAutonomousRuns).where(and(
    eq(chatAutonomousRuns.projectId, projectId), sql`${chatAutonomousRuns.createdAt} > ${now - 24 * 3_600_000}`
  )).all()
  const budget: ChatAutonomousBudget = { turns: rows.length, watchTurns: 0, watchTaskTurns: {} }
  for (const row of rows) {
    if (row.source !== 'watch') continue
    if (row.createdAt > now - 3_600_000) budget.watchTurns++
    for (const id of row.taskIds) budget.watchTaskTurns[id] = (budget.watchTaskTurns[id] ?? 0) + 1
  }
  return budget
}

export function getChatAutonomousBudget(projectId: string, now = Date.now()): ChatAutonomousBudget {
  return autonomousBudget(projectId, now, getDb())
}

export function hasChatAutonomousTrigger(projectId: string, triggerKey: string): boolean {
  return !!getDb().select({ id: chatAutonomousRuns.id }).from(chatAutonomousRuns)
    .where(and(eq(chatAutonomousRuns.projectId, projectId), eq(chatAutonomousRuns.triggerKey, triggerKey))).get()
}

class AutonomousReservationError extends Error {}

/** A refusal leaves no messages, budget entry or schedule advancement behind. */
export function reserveAutonomousChatTurn(projectId: string, content: string, agent: AgentConfig,
  meta: StartChatTurnMeta & { source: Exclude<ChatSource, 'user'> },
  schedule?: { revision: number; patch: ChatSchedulePatch }
): ChatMessage[] | undefined {
  let changed: ChatSchedule | undefined
  try {
    const messages = getDb().transaction((tx) => {
      if (schedule) {
        if (!meta.scheduleId) throw new Error('Schedule reservation requires scheduleId')
        changed = tx.update(chatSchedules).set({ ...schedulePatch(schedule.patch), updatedAt: Date.now(), revision: sql`${chatSchedules.revision} + 1` })
          .where(and(eq(chatSchedules.id, meta.scheduleId), eq(chatSchedules.projectId, projectId), eq(chatSchedules.revision, schedule.revision)))
          .returning().get()
        if (!changed) throw new AutonomousReservationError('schedule conflict')
      }
      const messages = recordChatTurn(projectId, content, agent, meta)
      if (changed) {
        changed = tx.update(chatSchedules).set({ lastMessageId: messages[1].id, lastStatus: 'running' })
          .where(eq(chatSchedules.id, changed.id)).returning().get()!
      }
      return messages
    }, { behavior: 'immediate' })
    if (changed) emit.chatScheduleChanged(changed)
    return messages
  } catch (error) {
    if (error instanceof AutonomousReservationError) return
    throw error
  }
}
