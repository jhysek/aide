import { useEffect } from 'react'
import { Toaster } from 'sonner'
import { FolderPlus } from 'lucide-react'
import { Button } from '@/components/ui'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { useActiveProject, useStore } from '@/store/useStore'
import { Board } from '@/features/board/Board'
import { NewTaskDialog, PendingMoveDialog } from '@/features/board/Dialogs'
import { Sidebar } from '@/features/projects/Sidebar'
import { ProjectSettings } from '@/features/projects/ProjectSettings'
import { TaskDrawer } from '@/features/task/TaskDrawer'
import { ApplyDialog } from '@/features/task/ApplyDialog'
import { TerminalPanel } from '@/features/terminal/TerminalPanel'
import { TitleBar } from './TitleBar'
import { CommandPalette } from './CommandPalette'

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useStore.getState()
      const meta = e.metaKey || e.ctrlKey
      if (meta && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        s.set({ paletteOpen: !s.paletteOpen })
      } else if (e.ctrlKey && e.key === '`') {
        e.preventDefault()
        s.toggleTerminal()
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
      } else if (e.key === 'Escape' && s.selectedTaskId && !s.applyTaskId && !s.newTaskOpen && !s.paletteOpen) {
        const tag = (e.target as HTMLElement)?.tagName
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && !(e.target as HTMLElement)?.closest('.xterm')) s.selectTask(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

export function App() {
  const ready = useStore((s) => s.ready)
  const init = useStore((s) => s.init)
  const project = useActiveProject()
  useShortcuts()

  useEffect(() => {
    void init()
    if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission()
  }, [init])

  return (
    <div className="app-backdrop flex h-full flex-col">
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="relative flex min-h-0 flex-1">
            <div className="min-w-0 flex-1 pb-0">
              <ErrorBoundary label="Board">{ready && (project ? <Board /> : <Welcome />)}</ErrorBoundary>
            </div>
            <ErrorBoundary label="Task details">
              <TaskDrawer />
            </ErrorBoundary>
          </div>
          <ErrorBoundary label="Terminal">
            <TerminalPanel />
          </ErrorBoundary>
        </main>
      </div>

      <NewTaskDialog />
      <PendingMoveDialog />
      <ApplyDialog />
      <ProjectSettings />
      <CommandPalette />
      <Toaster
        theme="dark"
        position="bottom-right"
        offset={{ bottom: 64, right: 20 }}
        toastOptions={{
          style: {
            background: 'rgb(20 20 27 / 0.92)',
            border: '1px solid rgb(255 255 255 / 0.1)',
            backdropFilter: 'blur(16px)',
            color: '#ededf2'
          }
        }}
      />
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
          Add a project folder, write tasks, and let an orchestrator hand them to Claude and ChatGPT workers. Each task gets its own git
          worktree, a reviewer, and an <span className="text-fg">Apply to main</span> button when you are happy.
        </p>
        <Button variant="gradient" className="mt-6 h-10 px-5" onClick={() => void createProject()}>
          <FolderPlus size={15} /> Add project folder
        </Button>
      </div>
    </div>
  )
}
