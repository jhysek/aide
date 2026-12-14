import { useEffect, useRef } from 'react'
import { useStore as useZustandStore } from 'zustand'
import { Toaster } from 'sonner'
import { FileText, FolderPlus, GitBranch, KanbanSquare, MessageSquare } from 'lucide-react'
import { cn } from '@/lib/cn'
import { Button } from '@/components/ui'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { useActiveProject, useStore, type ProjectTab } from '@/store/useStore'
import { ChatView } from '@/features/chat/ChatView'
import { bindChatViewState, getChatStore } from '@/features/chat/state'
import { DocumentsView } from '@/features/documents/DocumentsView'
import { Board } from '@/features/board/Board'
import { NewTaskDialog, PendingMoveDialog } from '@/features/board/Dialogs'
import { Sidebar } from '@/features/projects/Sidebar'
import { ProjectSettings } from '@/features/projects/ProjectSettings'
import { GlobalSettings } from '@/features/settings/GlobalSettings'
import { ReposView, needsAttention } from '@/features/repos/ReposView'
import type { RepoStatus } from '@shared/types'
import { TaskDrawer } from '@/features/task/TaskDrawer'
import { ApplyDialog } from '@/features/task/ApplyDialog'
import { GrillTaskDialog } from '@/features/grill/GrillTaskDialog'
import { TerminalPanel } from '@/features/terminal/TerminalPanel'
import { TitleBar } from './TitleBar'
import { CommandPalette } from './CommandPalette'

function useShortcuts() {
  useEffect(() => {
    const onTerminalKey = (e: KeyboardEvent) => {
      if (e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') {
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) useStore.getState().toggleTerminal()
      }
    }
    const onKey = (e: KeyboardEvent) => {
      const s = useStore.getState()
      const meta = e.metaKey || e.ctrlKey
      if (meta && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        s.set({ paletteOpen: !s.paletteOpen })
      } else if (e.ctrlKey && e.key === '`') {
        e.preventDefault()
        s.toggleTerminal()
      } else if (e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && s.activeProjectId) {
        const target = e.target as HTMLElement | null
        const tag = target?.tagName
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !target?.isContentEditable && !target?.closest('.xterm')) {
          const tabs: ProjectTab[] = ['tasks', 'chat', 'repos', 'documents']
          const current = s.projectTab[s.activeProjectId] ?? 'tasks'
          const direction = e.key === 'ArrowRight' ? 1 : -1
          const next = tabs[(tabs.indexOf(current) + direction + tabs.length) % tabs.length]
          e.preventDefault()
          s.setProjectTab(s.activeProjectId, next)
        }
      } else if (meta && e.shiftKey && e.key.toLowerCase() === 'e' && s.selectedTaskId) {
        e.preventDefault()
        s.toggleDrawerExpanded()
      } else if (meta && e.key.toLowerCase() === 'n' && s.activeProjectId) {
        e.preventDefault()
        s.set({ newTaskOpen: true })
      } else if (meta && e.key === ',' && s.activeProjectId) {
        e.preventDefault()
        s.set({ settingsOpen: true })
      } else if (meta && /^[1-9]$/.test(e.key)) {
        const p = s.projects[Number(e.key) - 1]
        if (p) {
          e.preventDefault()
          s.setActiveProject(p.id)
        }
      } else if (e.key === 'Escape' && s.selectedTaskId && !s.applyTaskId && !s.grillTaskId && !s.newTaskOpen && !s.paletteOpen) {
        const tag = (e.target as HTMLElement)?.tagName
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && !(e.target as HTMLElement)?.closest('.xterm')) s.selectTask(null)
      }
    }
    window.addEventListener('keydown', onTerminalKey, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onTerminalKey, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [])
}

export function App() {
  const ready = useStore((s) => s.ready)
  const init = useStore((s) => s.init)
  const project = useActiveProject()
  const tab = useStore((s) => (project ? s.projectTab[project.id] ?? 'tasks' : 'tasks'))
  const settingsOpen = useStore((s) => s.settingsOpen)
  const globalSettingsOpen = useStore((s) => s.globalSettingsOpen)
  const visibleChatProjectId = ready && project && tab === 'chat' && !settingsOpen && !globalSettingsOpen ? project.id : null
  const activeConversationId = useZustandStore(
    getChatStore().store,
    (s) => (visibleChatProjectId ? s.projects[visibleChatProjectId]?.activeConversationId ?? null : null)
  )
  useShortcuts()

  useEffect(() => {
    void init()
    if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission()
  }, [init])

  useEffect(() => {
    return getChatStore().bindOpenChat((projectId) => {
      const s = useStore.getState()
      if (s.ready && !s.projects.some((p) => p.id === projectId)) return
      s.setActiveProject(projectId)
      s.setProjectTab(projectId, 'chat')
      // An interview in the New task dialog stays open; closing it asks for confirmation there.
      s.set({ globalSettingsOpen: false, paletteOpen: false, ...(s.newTaskGrillDirty ? {} : { newTaskOpen: false }) })
    })
  }, [])

  useEffect(() => {
    const chat = getChatStore()
    const tracker = bindChatViewState(
      (projectId) => chat.setViewState(projectId, projectId ? activeConversationId : null),
      () => visibleChatProjectId,
      {
        hasFocus: () => document.hasFocus(),
        isVisible: () => document.visibilityState === 'visible',
        onFocus: (cb) => { window.addEventListener('focus', cb); return () => window.removeEventListener('focus', cb) },
        onBlur: (cb) => { window.addEventListener('blur', cb); return () => window.removeEventListener('blur', cb) },
        onVisibilityChange: (cb) => { document.addEventListener('visibilitychange', cb); return () => document.removeEventListener('visibilitychange', cb) }
      }
    )
    return () => tracker.dispose()
  }, [visibleChatProjectId, activeConversationId])

  useEffect(() => () => { void getChatStore().setViewState(null) }, [])

  return (
    <div className="app-backdrop flex h-full flex-col">
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="relative flex min-h-0 flex-1">
            <div className="flex min-w-0 flex-1 flex-col pb-0">
              {ready && project && <ProjectTabs key={project.id} projectId={project.id} tab={tab} />}
              <div className="min-h-0 flex-1">
                <ErrorBoundary key={`${project?.id}:${tab}`} label={tab === 'chat' ? 'Chat' : tab === 'repos' ? 'Repos' : tab === 'documents' ? 'Documents' : 'Board'}>
                  {ready && (project ? tab === 'chat' ? <ChatView key={project.id} project={project} /> : tab === 'repos' ? <ReposView key={project.id} project={project} /> : tab === 'documents' ? <DocumentsView key={project.id} project={project} /> : <Board /> : <Welcome />)}
                </ErrorBoundary>
              </div>
            </div>
            {tab === 'tasks' && (
              <ErrorBoundary label="Task details">
                <TaskDrawer />
              </ErrorBoundary>
            )}
          </div>
          <ErrorBoundary label="Terminal">
            <TerminalPanel />
          </ErrorBoundary>
        </main>
      </div>

      <NewTaskDialog />
      <PendingMoveDialog />
      <ApplyDialog />
      <GrillTaskDialog />
      <ProjectSettings />
      <GlobalSettings />
      <CommandPalette />
      <Toaster
        theme="dark"
        position="bottom-right"
        offset={{ bottom: 64, right: 20 }}
        toastOptions={{
          style: {
            background: 'rgb(35 35 44 / 0.92)',
            border: '1px solid rgb(255 255 255 / 0.1)',
            backdropFilter: 'blur(16px)',
            color: '#ededf2'
          }
        }}
      />
    </div>
  )
}

function ProjectTabs({ projectId, tab }: { projectId: string; tab: ProjectTab }) {
  const setProjectTab = useStore((s) => s.setProjectTab)
  const attention = useStore((s) => s.repoAttention[projectId] ?? 0)
  const hiddenRepos = useStore((s) => s.projects.find((p) => p.id === projectId)?.settings.hiddenRepos)
  const lastStatuses = useRef<RepoStatus[] | null>(null)
  useEffect(() => {
    // Keeps the badge fresh while the Tasks tab is shown (the Repos tab does its own refresh).
    if (tab === 'repos') return
    let active = true
    const apply = (list: RepoStatus[]) => {
      const hidden = useStore.getState().projects.find((p) => p.id === projectId)?.settings.hiddenRepos ?? []
      useStore.setState((s) => ({
        repoAttention: { ...s.repoAttention, [projectId]: list.filter((r) => !hidden.includes(r.path) && needsAttention(r)).length }
      }))
    }
    if (lastStatuses.current) apply(lastStatuses.current)
    const poll = () =>
      window.aide.repos.list(projectId).then(
        (list) => {
          if (!active) return
          lastStatuses.current = list
          apply(list)
        },
        () => {}
      )
    void poll()
    const t = setInterval(poll, 30_000)
    return () => { active = false; clearInterval(t) }
  }, [projectId, tab, hiddenRepos])
  const items = [
    { id: 'tasks' as const, label: 'Tasks', icon: KanbanSquare },
    { id: 'chat' as const, label: 'Chat', icon: MessageSquare },
    { id: 'repos' as const, label: 'Repos', icon: GitBranch },
    { id: 'documents' as const, label: 'Documents', icon: FileText }
  ]
  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-line px-4 pt-1.5">
      {items.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          onClick={() => setProjectTab(projectId, id)}
          className={cn(
            '-mb-px flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-[12.5px] font-medium transition-colors',
            tab === id ? 'border-accent text-fg' : 'border-transparent text-muted hover:text-fg'
          )}
        >
          <Icon size={13} /> {label}
          {id === 'repos' && attention > 0 && (
            <span className="rounded-full bg-waiting/20 px-1.5 text-[10px] leading-4 text-waiting">{attention}</span>
          )}
        </button>
      ))}
    </div>
  )
}

function Welcome() {
  const createProject = useStore((s) => s.createProject)
  return (
    <div className="flex h-full items-center justify-center">
      <div className="max-w-md text-center">
        <div className="text-gradient text-[40px] leading-none font-bold tracking-tighter">Your agent team</div>
        <p className="mt-3 text-[14px] leading-relaxed text-muted">
          Add a project folder, write tasks, and let an orchestrator hand them to Claude, ChatGPT, Gemini and Cursor workers. Each task gets its own git
          worktree, a reviewer, and an <span className="text-fg">Apply to main</span> button when you are happy.
        </p>
        <Button variant="gradient" className="mt-6 h-10 px-5" onClick={() => void createProject()}>
          <FolderPlus size={15} /> Add project folder
        </Button>
      </div>
    </div>
  )
}
