import { create } from 'zustand'
import { toast } from 'sonner'
import { DEFAULT_SETTINGS, type AgentConfig, type Column, type ModelOption, type Project, type RoleDefaults, type Task, type TaskMode } from '@shared/types'
import { needsInputPreview } from '../features/task/needsInput'

const api = window.aide

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`aide:${key}`)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}
function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(`aide:${key}`, JSON.stringify(value))
  } catch {
    // storage unavailable: preferences just are not remembered
  }
}

export interface TerminalTab {
  id: string
  title: string
  cwd: string
  kind: 'project' | 'worktree'
}

/** A drag that needs confirmation before it is applied. */
export interface PendingMove {
  task: Task
  column: Column
  orderedIds: string[]
  reason: 'running' | 'unapplied'
}

export type GlobalSettingsTab = 'subscriptions' | 'workers' | 'openrouter' | 'remote' | 'mcpAccess' | 'mcp' | 'backup'
export type ProjectTab = 'tasks' | 'repos' | 'chat' | 'documents'

interface State {
  ready: boolean
  projects: Project[]
  activeProjectId: string | null
  tasks: Record<string, Task>
  models: ModelOption[]
  workers: AgentConfig[]
  setWorkers(workers: AgentConfig[]): Promise<void>
  roleDefaults: RoleDefaults
  setRoleDefaults(defaults: RoleDefaults): Promise<void>
  selectedTaskId: string | null
  drawerExpanded: boolean
  settingsOpen: boolean
  globalSettingsOpen: boolean
  globalSettingsTab: GlobalSettingsTab
  newTaskOpen: boolean
  newTaskPrefill: { title?: string; description?: string; mode?: TaskMode } | null
  selectedDocument: Record<string, string | null>
  paletteOpen: boolean
  applyTaskId: string | null
  grillTaskId: string | null
  /** The New task dialog holds an interview that must not be dropped without asking. */
  newTaskGrillDirty: boolean
  pendingMove: PendingMove | null

  projectTab: Record<string, ProjectTab>
  /** Repos needing attention (dirty or unpushed) per project, for the tab badge. */
  repoAttention: Record<string, number>

  terminalOpen: boolean
  terminalHeight: number
  /** Extra terminal tabs (worktrees) per project, in addition to the project root tab. */
  extraTerminals: Record<string, TerminalTab[]>
  activeTerminalId: Record<string, string>

  keepAwake: { enabled: boolean; supported: boolean; untilFinished: boolean }
  setKeepAwake(enabled: boolean): Promise<void>
  setKeepAwakeUntilFinished(enabled: boolean): Promise<void>

  init(): Promise<void>
  setActiveProject(id: string): void
  setProjectTab(projectId: string, tab: ProjectTab): void
  createProject(): Promise<void>
  updateProject(p: Project): Promise<void>
  removeProject(id: string): Promise<void>
  selectTask(id: string | null): void
  toggleDrawerExpanded(expanded?: boolean): void
  set(patch: Partial<State>): void
  moveTask(id: string, column: Column, orderedIds: string[]): Promise<void>
  toggleTerminal(open?: boolean): void
  setTerminalHeight(h: number): void
  openWorktreeTerminal(task: Task): void
  closeTerminal(projectId: string, id: string): void
}

export const projectTerminalId = (projectId: string) => `project:${projectId}`
export const worktreeTerminalId = (taskId: string) => `worktree:${taskId}`

function notify(task: Task, title: string): void {
  if (document.hasFocus()) return
  try {
    new Notification(title, { body: task.title, silent: false })
  } catch {
    // notifications not permitted
  }
}

export const useStore = create<State>((set, get) => ({
  ready: false,
  projects: [],
  activeProjectId: load<string | null>('activeProject', null),
  tasks: {},
  models: [],
  workers: [],
  async setWorkers(workers) {
    const saved = await api.workers.set(workers)
    set({ workers: saved })
  },
  roleDefaults: {
    orchestrator: structuredClone(DEFAULT_SETTINGS.agents.orchestrator),
    reviewer: structuredClone(DEFAULT_SETTINGS.agents.reviewer)
  },
  async setRoleDefaults(roleDefaults) {
    const saved = await api.roleDefaults.set(roleDefaults)
    set({ roleDefaults: saved })
  },
  selectedTaskId: null,
  drawerExpanded: load('drawerExpanded', false),
  settingsOpen: false,
  globalSettingsOpen: false,
  globalSettingsTab: 'subscriptions',
  newTaskOpen: false,
  newTaskPrefill: null,
  selectedDocument: {},
  paletteOpen: false,
  applyTaskId: null,
  grillTaskId: null,
  newTaskGrillDirty: false,
  pendingMove: null,
  projectTab: load<Record<string, ProjectTab>>('projectTab', {}),
  repoAttention: {},
  terminalOpen: load('terminalOpen', true),
  terminalHeight: load('terminalHeight', 260),
  extraTerminals: {},
  activeTerminalId: {},

  keepAwake: { enabled: false, supported: true, untilFinished: false },
  async setKeepAwake(enabled) {
    try {
      set({ keepAwake: await api.keepAwake.set(enabled) })
    } catch (e) {
      toast.error('Could not change keep awake', { description: String(e) })
    }
  },
  async setKeepAwakeUntilFinished(enabled) {
    try {
      set({ keepAwake: await api.keepAwake.setUntilFinished(enabled) })
    } catch (e) {
      toast.error('Could not change keep awake', { description: String(e) })
    }
  },

  async init() {
    api.on.keepAwakeChanged((keepAwake) => set({ keepAwake }))
    api.keepAwake.get().then((keepAwake) => set({ keepAwake })).catch(() => {})
    const [projects, models, workers, roleDefaults] = await Promise.all([
      api.projects.list(),
      api.models(),
      api.workers.get(),
      api.roleDefaults.get()
    ])
    const lists = await Promise.all(projects.map((p) => api.tasks.list(p.id)))
    const tasks: Record<string, Task> = {}
    for (const t of lists.flat()) tasks[t.id] = t
    let activeProjectId = get().activeProjectId
    if (!projects.some((p) => p.id === activeProjectId)) activeProjectId = projects[0]?.id ?? null
    set({ projects, models, workers, roleDefaults, tasks, activeProjectId, ready: true })
    api.workers.onChanged((workers) => set({ workers }))
    api.roleDefaults.onChanged((roleDefaults) => set({ roleDefaults }))
    const refreshModels = () => { void api.models().then((models) => set({ models })).catch(() => {}) }
    api.openrouter.onChanged(refreshModels)
    refreshModels() // Catch a catalog refresh that completed while the initial project lists loaded.

    api.on.taskChanged((task) => {
      const prev = get().tasks[task.id]
      set((s) => ({ tasks: { ...s.tasks, [task.id]: task } }))
      if (prev && prev.runState !== task.runState) {
        if (task.runState === 'waiting' && prev.runState === 'running') {
          toast(task.title, { description: task.statusText ?? 'Ready for your review' })
          notify(task, 'Ready for review')
        } else if (task.runState === 'needs_input') {
          toast(task.title, { description: needsInputPreview(task.statusText) || 'The agent needs your input' })
          notify(task, 'Needs your input')
        } else if (task.runState === 'failed') {
          toast.error(task.title, { description: task.statusText ?? 'Failed' })
          notify(task, 'Task failed')
        }
      }
    })
    api.on.taskRemoved(({ id }) =>
      set((s) => {
        const tasks = { ...s.tasks }
        delete tasks[id]
        return { tasks, selectedTaskId: s.selectedTaskId === id ? null : s.selectedTaskId }
      })
    )
  },

  setActiveProject(id) {
    save('activeProject', id)
    set({ activeProjectId: id, selectedTaskId: null, settingsOpen: false })
  },

  setProjectTab(projectId, tab) {
    const next = { ...get().projectTab, [projectId]: tab }
    save('projectTab', next)
    set({ projectTab: next })
  },

  async createProject() {
    const project = await api.projects.create()
    if (!project) return
    set((s) => ({
      projects: s.projects.some((p) => p.id === project.id) ? s.projects : [...s.projects, project]
    }))
    get().setActiveProject(project.id)
    const ctx = await api.projects.context(project.id)
    const found = (ctx.repos ?? []).filter((r) => r !== '.')
    if (!ctx.isGitRepo && !found.length) toast.info('Workspace folder', { description: 'Tasks can edit workspace files directly or create repositories in subfolders.' })
    else if (!ctx.isGitRepo) toast.success(`Found ${found.length} git ${found.length === 1 ? 'repository' : 'repositories'}`, { description: found.length > 1 ? 'The orchestrator picks which ones each task changes.' : found[0] })
  },

  async updateProject(p) {
    const updated = await api.projects.update(p.id, { name: p.name, settings: p.settings })
    set((s) => ({ projects: s.projects.map((x) => (x.id === updated.id ? updated : x)) }))
  },

  async removeProject(id) {
    await api.projects.remove(id)
    set((s) => {
      const projects = s.projects.filter((p) => p.id !== id)
      const tasks = Object.fromEntries(Object.entries(s.tasks).filter(([, t]) => t.projectId !== id))
      return { projects, tasks, activeProjectId: projects[0]?.id ?? null, settingsOpen: false }
    })
  },

  selectTask(id) {
    set({ selectedTaskId: id })
  },

  toggleDrawerExpanded(expanded) {
    const next = expanded ?? !get().drawerExpanded
    save('drawerExpanded', next)
    set({ drawerExpanded: next })
  },

  set(patch) {
    set(patch)
  },

  async moveTask(id, column, orderedIds) {
    const before = get().tasks
    // Optimistic: reflect the new order immediately, the main process confirms via taskChanged.
    const optimistic = { ...before }
    orderedIds.forEach((tid, i) => {
      if (optimistic[tid]) optimistic[tid] = { ...optimistic[tid], column, order: i }
    })
    set({ tasks: optimistic })
    try {
      await api.tasks.move(id, column, orderedIds)
    } catch (e) {
      toast.error('Could not move task', { description: String(e) })
      const projectId = before[id]?.projectId
      if (!projectId) return
      const atRefresh = get().tasks
      try {
        const refreshed = await api.tasks.list(projectId)
        set((s) => {
          const tasks = { ...s.tasks }
          // Replace this project's snapshot, preserving events received during the reload.
          for (const task of Object.values(atRefresh)) {
            if (task.projectId === projectId && tasks[task.id] === task) delete tasks[task.id]
          }
          for (const task of refreshed) {
            if (s.tasks[task.id] === atRefresh[task.id]) tasks[task.id] = task
          }
          return { tasks }
        })
      } catch {
        // If refreshing also fails, undo only this move's optimistic writes.
        set((s) => {
          const tasks = { ...s.tasks }
          for (const tid of orderedIds) {
            if (optimistic[tid] && tasks[tid] === optimistic[tid]) tasks[tid] = before[tid]
          }
          return { tasks }
        })
      }
    }
  },

  toggleTerminal(open) {
    const next = open ?? !get().terminalOpen
    save('terminalOpen', next)
    set({ terminalOpen: next })
  },

  setTerminalHeight(h) {
    const clamped = Math.round(Math.min(Math.max(h, 120), window.innerHeight - 220))
    save('terminalHeight', clamped)
    set({ terminalHeight: clamped })
  },

  openWorktreeTerminal(task) {
    if (!task.worktreePath) return
    const tab: TerminalTab = {
      id: worktreeTerminalId(task.id),
      title: task.branch ?? task.title,
      cwd: task.worktreePath,
      kind: 'worktree'
    }
    set((s) => {
      const list = s.extraTerminals[task.projectId] ?? []
      return {
        terminalOpen: true,
        extraTerminals: {
          ...s.extraTerminals,
          [task.projectId]: list.some((t) => t.id === tab.id) ? list : [...list, tab]
        },
        activeTerminalId: { ...s.activeTerminalId, [task.projectId]: tab.id }
      }
    })
  },

  closeTerminal(projectId, id) {
    void api.terminal.kill(id)
    set((s) => ({
      extraTerminals: { ...s.extraTerminals, [projectId]: (s.extraTerminals[projectId] ?? []).filter((t) => t.id !== id) },
      activeTerminalId: { ...s.activeTerminalId, [projectId]: projectTerminalId(projectId) }
    }))
  }
}))

export const useActiveProject = () =>
  useStore((s) => s.projects.find((p) => p.id === s.activeProjectId) ?? null)
