import { and, asc, eq } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import { getDb, schema } from './db'
import { emit } from './events'
import {
  DEFAULT_SETTINGS,
  type AgentEvent,
  type Column,
  type Project,
  type ProjectSettings,
  type Run,
  type RunEvent,
  type Task
} from '@shared/types'

const { projects, tasks, runs, runEvents } = schema

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
function nanoid(size: number): string {
  const bytes = randomBytes(size)
  let id = ''
  for (let i = 0; i < size; i++) id += ALPHABET[bytes[i] % ALPHABET.length]
  return id
}

/** Fills in fields added to settings after a project was created. */
function withDefaults(settings: Partial<ProjectSettings>): ProjectSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...settings,
    agents: { ...DEFAULT_SETTINGS.agents, ...(settings.agents ?? {}) }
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
  const project: Project = {
    id: nanoid(10),
    name,
    path,
    settings: structuredClone(DEFAULT_SETTINGS),
    createdAt: Date.now()
  }
  getDb().insert(projects).values(project).run()
  return project
}

export function updateProject(id: string, patch: { name?: string; settings?: ProjectSettings }): Project {
  getDb().update(projects).set(patch).where(eq(projects.id, id)).run()
  return getProject(id)
}

export function removeProject(id: string): void {
  getDb().delete(projects).where(eq(projects.id, id)).run()
}

// ---------- tasks ----------

export function listTasks(projectId: string): Task[] {
  return getDb()
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .orderBy(asc(tasks.order), asc(tasks.createdAt))
    .all()
}

export function getTask(id: string): Task {
  const t = getDb().select().from(tasks).where(eq(tasks.id, id)).get()
  if (!t) throw new Error(`Task ${id} not found`)
  return t
}

export function createTask(input: { projectId: string; title: string; description: string }): Task {
  const now = Date.now()
  const backlog = getDb()
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, input.projectId), eq(tasks.column, 'backlog')))
    .all()
  const minOrder = backlog.reduce((m, t) => Math.min(m, t.order), 0)
  const task: Task = {
    id: nanoid(10),
    projectId: input.projectId,
    title: input.title,
    description: input.description,
    column: 'backlog',
    runState: 'idle',
    statusText: null,
    order: minOrder - 1, // new tasks go to the top
    branch: null,
    worktreePath: null,
    appliedCommit: null,
    createdAt: now,
    updatedAt: now
  }
  getDb().insert(tasks).values(task).run()
  emit.taskChanged(task)
  return task
}

export function updateTask(id: string, patch: Partial<Omit<Task, 'id' | 'projectId' | 'createdAt'>>): Task {
  getDb()
    .update(tasks)
    .set({ ...patch, updatedAt: Date.now() })
    .where(eq(tasks.id, id))
    .run()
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
