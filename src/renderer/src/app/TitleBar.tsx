import { Plus } from 'lucide-react'
import { Button } from '@/components/ui'
import { AppMenu } from './AppMenu'
import { useActiveProject, useStore } from '@/store/useStore'

export function TitleBar() {
  const project = useActiveProject()
  const set = useStore((s) => s.set)

  return (
    <header className="drag-region flex h-[52px] shrink-0 items-center gap-4 pr-4 pl-[88px]">
      <div className="flex items-center gap-2">
        <Logo />
        <span className="text-gradient text-[15px] font-bold tracking-tight">aide</span>
      </div>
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

function Logo() {
  return (
    <svg width="22" height="22" viewBox="0 0 32 32" fill="none" aria-hidden>
      <defs>
        <linearGradient id="aide-g" x1="0" y1="0" x2="32" y2="32">
          <stop stopColor="#8b7bff" />
          <stop offset="1" stopColor="#3cc8f0" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="30" height="30" rx="9" fill="url(#aide-g)" opacity="0.18" stroke="url(#aide-g)" />
      <circle cx="16" cy="9.5" r="3" fill="url(#aide-g)" />
      <circle cx="9" cy="21.5" r="3" fill="url(#aide-g)" />
      <circle cx="23" cy="21.5" r="3" fill="url(#aide-g)" />
      <path d="M16 12.5v3.5m0 0-5 3.6M16 16l5 3.6" stroke="url(#aide-g)" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}
