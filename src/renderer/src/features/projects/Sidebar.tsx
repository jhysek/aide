import { useState } from 'react'
import { OpenRouterSettings } from './OpenRouterSettings'
import { McpSettings } from './McpSettings'
import { RemoteAccessSettings } from './RemoteAccessSettings'
import { CircleHelp, Coffee, FolderPlus, Settings2, Smartphone, Plug } from 'lucide-react'
import { motion } from 'motion/react'
import { cn } from '@/lib/cn'
import { Button } from '@/components/ui'
import { useStore } from '@/store/useStore'
import { UsagePanel } from './UsagePanel'

function initials(name: string): string {
  const parts = name.replace(/[-_.]/g, ' ').split(/\s+/).filter(Boolean)
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? parts[0]?.[1] ?? '')).toUpperCase()
}

/** Stable gradient per project, derived from its id. */
function hue(id: string): number {
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360
  return h
}

export function Sidebar() {
  const [openrouterOpen, setOpenrouterOpen] = useState(false)
  const [mcpOpen, setMcpOpen] = useState(false)
  const [remoteOpen, setRemoteOpen] = useState(false)
  const projects = useStore((s) => s.projects)
  const activeId = useStore((s) => s.activeProjectId)
  const tasks = useStore((s) => s.tasks)
  const setActive = useStore((s) => s.setActiveProject)
  const createProject = useStore((s) => s.createProject)
  const set = useStore((s) => s.set)
  const keepAwake = useStore((s) => s.keepAwake)
  const setKeepAwake = useStore((s) => s.setKeepAwake)
  const setProjectTab = useStore((s) => s.setProjectTab)
  const asking = Object.values(tasks)
    .filter((t) => t.runState === 'needs_input')
    .sort((a, b) => b.updatedAt - a.updatedAt)

  return (
    <aside className="flex w-[232px] shrink-0 flex-col px-3 pb-3">
      <div className="flex items-center justify-between px-2 pt-1 pb-2">
        <span className="text-[11px] font-medium tracking-wider text-faint uppercase">Projects</span>
        <Button variant="ghost" size="icon" onClick={() => void createProject()} title="Add project folder">
          <FolderPlus size={14} />
        </Button>
      </div>

      <nav className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
        {projects.map((p) => {
          const own = Object.values(tasks).filter((t) => t.projectId === p.id)
          const running = own.filter((t) => t.runState === 'running').length
          const waiting = own.filter((t) => t.runState === 'waiting').length
          const needsInput = own.filter((t) => t.runState === 'needs_input').length
          const failed = own.filter((t) => t.runState === 'failed').length
          const active = p.id === activeId
          const h = hue(p.id)
          return (
            <button
              key={p.id}
              onClick={() => setActive(p.id)}
              className={cn(
                'group relative flex items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-colors',
                active ? 'text-fg' : 'text-muted hover:bg-white/[0.04] hover:text-fg'
              )}
            >
              {active && (
                <motion.span
                  layoutId="project-active"
                  className="absolute inset-0 rounded-xl border border-line bg-white/[0.06]"
                  transition={{ type: 'spring', stiffness: 500, damping: 40 }}
                />
              )}
              <span
                className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[10.5px] font-bold text-white"
                style={{
                  background: `linear-gradient(135deg, hsl(${h} 70% 58%), hsl(${(h + 50) % 360} 75% 45%))`,
                  boxShadow: active ? `0 4px 18px -4px hsl(${h} 80% 55% / .6)` : undefined
                }}
              >
                {initials(p.name)}
              </span>
              <span className="relative min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium">{p.name}</span>
                <span className="block truncate font-mono text-[10px] text-faint">{p.path.replace(/^\/Users\/[^/]+/, '~')}</span>
              </span>
              <span className="relative flex items-center gap-1">
                {running > 0 && (
                  <span className="flex items-center gap-1 rounded-full bg-running/15 px-1.5 text-[10px] font-semibold text-running tabular-nums">
                    <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-running" />
                    {running}
                  </span>
                )}
                {waiting > 0 && (
                  <span className="rounded-full bg-waiting/15 px-1.5 text-[10px] font-semibold text-waiting tabular-nums">{waiting}</span>
                )}
                {needsInput > 0 && (
                  <span className="rounded-full bg-waiting/25 px-1.5 text-[10px] font-semibold text-waiting tabular-nums" title="Needs your input">
                    ?{needsInput}
                  </span>
                )}
                {failed > 0 && (
                  <span className="rounded-full bg-failed/15 px-1.5 text-[10px] font-semibold text-failed tabular-nums">{failed}</span>
                )}
              </span>
            </button>
          )
        })}

        {projects.length === 0 && (
          <button
            onClick={() => void createProject()}
            className="mt-1 rounded-xl border border-dashed border-line p-4 text-center text-[12px] text-muted hover:border-accent/40 hover:text-fg"
          >
            <FolderPlus size={18} className="mx-auto mb-1.5 text-accent" />
            Add your first project folder
          </button>
        )}
      </nav>

      {asking.length > 0 && (
        <div className="mt-2">
          <div className="flex items-center gap-1.5 px-2 pb-1 text-[11px] font-medium tracking-wider text-waiting uppercase">
            <CircleHelp size={12} /> Needs input · {asking.length}
          </div>
          <div className="flex max-h-[148px] flex-col gap-0.5 overflow-y-auto">
            {asking.map((t) => (
              <button
                key={t.id}
                onClick={() => {
                  setActive(t.projectId)
                  setProjectTab(t.projectId, 'tasks')
                  useStore.getState().selectTask(t.id)
                }}
                className="rounded-lg px-2 py-1 text-left hover:bg-white/[0.05]"
                title={t.statusText ?? undefined}
              >
                <span className="block truncate text-[12px] text-fg/90">{t.title}</span>
                <span className="block truncate text-[10px] text-faint">{projects.find((p) => p.id === t.projectId)?.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {keepAwake.supported && (
        <div
          className="mt-2 flex items-center gap-2 px-2 py-1 text-[12px] text-fg/90"
          title="Prevents display and system sleep while on"
        >
          <Coffee size={14} className={keepAwake.enabled ? 'text-accent' : 'text-faint'} />
          <span className="flex-1">Keep computer awake</span>
          <button
            type="button"
            role="switch"
            aria-checked={keepAwake.enabled}
            aria-label="Keep computer awake"
            onClick={() => void setKeepAwake(!keepAwake.enabled)}
            className={cn('relative h-4 w-7 shrink-0 rounded-full transition-colors', keepAwake.enabled ? 'bg-accent' : 'bg-white/15')}
          >
            <span className={cn('absolute left-0.5 top-0.5 h-3 w-3 rounded-full bg-white transition-transform', keepAwake.enabled && 'translate-x-3')} />
          </button>
        </div>
      )}
      <UsagePanel />
      <Button variant="ghost" className="mt-2 justify-start" onClick={() => setOpenrouterOpen(true)}>
        <Settings2 size={14} /> OpenRouter & spending
      </Button>
      {openrouterOpen && <OpenRouterSettings onClose={() => setOpenrouterOpen(false)} />}
      <Button variant="ghost" className="mt-2 justify-start" onClick={() => setRemoteOpen(true)}>
        <Smartphone size={14} /> Remote access
      </Button>
      <Button variant="ghost" className="mt-2 justify-start" onClick={() => setMcpOpen(true)}>
        <Plug size={14} /> MCP servers
      </Button>
      {mcpOpen && <McpSettings onClose={() => setMcpOpen(false)} />}
      {remoteOpen && <RemoteAccessSettings onClose={() => setRemoteOpen(false)} />}

      {activeId && (
        <Button variant="ghost" className="mt-2 justify-start" onClick={() => set({ settingsOpen: true })}>
          <Settings2 size={14} /> Project settings
        </Button>
      )}
    </aside>
  )
}
