import { Plus } from 'lucide-react'
import { Button } from '@/components/ui'
import { AppMenu } from './AppMenu'
import { useActiveProject, useStore } from '@/store/useStore'

export function TitleBar() {
  const project = useActiveProject()
  const set = useStore((s) => s.set)

  return (
    <header className="drag-region flex h-[52px] shrink-0 items-center gap-4 pr-4 pl-[88px]">
      <span className="text-gradient text-[15px] font-bold tracking-tight">aide</span>
      {project && (
        <>
          <span className="text-faint">/</span>
          <span className="text-[13px] font-medium text-fg/90">{project.name}</span>
        </>
      )}

      <div className="no-drag ml-auto flex items-center gap-2">
        {project && (
          <Button variant="gradient" size="sm" className="h-8 px-3" onClick={() => set({ newTaskOpen: true })}>
            <Plus size={14} /> New task
          </Button>
        )}
        <AppMenu />
      </div>
    </header>
  )
}
