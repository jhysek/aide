import { Command, Plus } from 'lucide-react'
import { Button, Kbd } from '@/components/ui'
import { AppMenu } from './AppMenu'
import { mod } from '@/lib/format'
import { useActiveProject, useStore } from '@/store/useStore'

function Counter({ n, label, color, pulse }: { n: number; label: string; color: string; pulse?: boolean }) {
  return (
    <span className={`flex items-center gap-1.5 text-[12px] ${n ? 'text-fg/90' : 'text-faint'}`}>
      <span
        className={`h-1.5 w-1.5 rounded-full ${pulse && n ? 'animate-pulse-dot' : ''}`}
        style={{ background: n ? color : 'var(--color-faint)', boxShadow: n ? `0 0 8px ${color}` : undefined }}
      />
      <span className="font-semibold tabular-nums">{n}</span>
      <span className="text-muted">{label}</span>
    </span>
  )
}

export function TitleBar() {
  const project = useActiveProject()
  const tasks = useStore((s) => s.tasks)
  const set = useStore((s) => s.set)
  const all = Object.values(tasks)
  const running = all.filter((t) => t.runState === 'running').length
  const waiting = all.filter((t) => t.runState === 'waiting').length
  const needsInput = all.filter((t) => t.runState === 'needs_input').length
  const failed = all.filter((t) => t.runState === 'failed').length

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

      <div className="no-drag glass ml-auto flex h-8 items-center gap-4 rounded-full px-4">
        <Counter n={running} label="running" color="var(--color-running)" pulse />
        <Counter n={waiting} label="waiting for you" color="var(--color-waiting)" />
        <Counter n={needsInput} label="? needs input" color="var(--color-waiting)" />
        <Counter n={failed} label="failed" color="var(--color-failed)" />
      </div>

      <div className="no-drag flex items-center gap-2">
        <Button variant="secondary" size="sm" onClick={() => set({ paletteOpen: true })} className="h-8 gap-2 text-muted">
          <Command size={13} /> Commands <Kbd>{mod}K</Kbd>
        </Button>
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
