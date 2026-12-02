import { Command } from 'cmdk'
import { SHOW_MCP_SETTINGS } from '@/lib/features'
import { AnimatePresence, motion } from 'motion/react'
import { FileText, FolderGit2, FolderPlus, ListTodo, Plus, Settings2, SquareTerminal } from 'lucide-react'
import type { ReactNode } from 'react'
import { Kbd } from '@/components/ui'
import { mod } from '@/lib/format'
import { useStore } from '@/store/useStore'

export function CommandPalette() {
  const open = useStore((s) => s.paletteOpen)
  const set = useStore((s) => s.set)
  const projects = useStore((s) => s.projects)
  const activeProjectId = useStore((s) => s.activeProjectId)
  const tasks = useStore((s) => s.tasks)
  const setActiveProject = useStore((s) => s.setActiveProject)
  const createProject = useStore((s) => s.createProject)
  const toggleTerminal = useStore((s) => s.toggleTerminal)
  const selectTask = useStore((s) => s.selectTask)

  const close = () => set({ paletteOpen: false })
  const run = (fn: () => void) => () => {
    close()
    fn()
  }
  const projectTasks = Object.values(tasks).filter((t) => t.projectId === activeProjectId)

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[14vh] backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.12 }}
          onMouseDown={(e) => e.target === e.currentTarget && close()}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.97, y: -8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 500, damping: 34 }}
            className="glass popup w-[580px] overflow-hidden rounded-2xl shadow-2xl shadow-black/60"
          >
            <Command
              loop
              onKeyDown={(e) => e.key === 'Escape' && close()}
              className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[10.5px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-wider [&_[cmdk-group-heading]]:text-faint [&_[cmdk-group-heading]]:uppercase"
            >
              <Command.Input
                autoFocus
                placeholder="Type a command or search…"
                className="h-12 w-full border-b border-line bg-transparent px-4 text-[14px] text-fg outline-none placeholder:text-faint"
              />
              <Command.List className="max-h-[380px] overflow-y-auto p-1.5">
                <Command.Empty className="p-6 text-center text-[12px] text-faint">Nothing found.</Command.Empty>
                <Command.Group heading="Actions">
                  {activeProjectId && (
                    <Item icon={<Plus size={14} />} onSelect={run(() => set({ newTaskOpen: true }))} shortcut={`${mod}N`}>
                      New task
                    </Item>
                  )}
                  {activeProjectId && <>
                    <Item icon={<FileText size={14} />} onSelect={run(() => set({ newTaskOpen: true, newTaskPrefill: { mode: 'plan' } }))}>New plan</Item>
                    <Item icon={<FileText size={14} />} onSelect={run(() => useStore.getState().setProjectTab(activeProjectId, 'documents'))}>Go to Documents</Item>
                  </>}
                  <Item icon={<SquareTerminal size={14} />} onSelect={run(() => toggleTerminal())} shortcut="⌘T">
                    Toggle terminal
                  </Item>
                  {activeProjectId && (
                    <Item icon={<Settings2 size={14} />} onSelect={run(() => set({ settingsOpen: true }))} shortcut={`${mod},`}>
                      Project settings
                    </Item>
                  )}
                  <Item icon={<Settings2 size={14} />} onSelect={run(() => set({ globalSettingsOpen: true, globalSettingsTab: 'subscriptions' }))}>Settings: Subscriptions</Item>
                  <Item icon={<Settings2 size={14} />} onSelect={run(() => set({ globalSettingsOpen: true, globalSettingsTab: 'workers' }))}>Settings: Models &amp; tiers</Item>
                  <Item icon={<Settings2 size={14} />} onSelect={run(() => set({ globalSettingsOpen: true, globalSettingsTab: 'openrouter' }))}>Settings: OpenRouter &amp; spending</Item>
                  <Item icon={<Settings2 size={14} />} onSelect={run(() => set({ globalSettingsOpen: true, globalSettingsTab: 'remote' }))}>Settings: Remote access</Item>
                  <Item icon={<Settings2 size={14} />} onSelect={run(() => set({ globalSettingsOpen: true, globalSettingsTab: 'mcpAccess' }))}>Settings: Marvin / MCP access</Item>
                  {SHOW_MCP_SETTINGS && <Item icon={<Settings2 size={14} />} onSelect={run(() => set({ globalSettingsOpen: true, globalSettingsTab: 'mcp' }))}>Settings: MCP servers</Item>}
                  <Item icon={<FolderPlus size={14} />} onSelect={run(() => void createProject())}>
                    Add project folder
                  </Item>
                </Command.Group>
                {projects.length > 0 && (
                  <Command.Group heading="Projects">
                    {projects.map((p, i) => (
                      <Item
                        key={p.id}
                        value={`project ${p.name} ${p.path}`}
                        icon={<FolderGit2 size={14} />}
                        onSelect={run(() => setActiveProject(p.id))}
                        shortcut={i < 9 ? `${mod}${i + 1}` : undefined}
                      >
                        {p.name}
                      </Item>
                    ))}
                  </Command.Group>
                )}
                {projectTasks.length > 0 && (
                  <Command.Group heading="Tasks">
                    {projectTasks.map((t) => (
                      <Item key={t.id} value={`task ${t.title} ${t.id}`} icon={<ListTodo size={14} />} onSelect={run(() => selectTask(t.id))}>
                        {t.title}
                      </Item>
                    ))}
                  </Command.Group>
                )}
              </Command.List>
            </Command>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function Item({
  children,
  icon,
  onSelect,
  shortcut,
  value
}: {
  children: ReactNode
  icon: ReactNode
  onSelect: () => void
  shortcut?: string
  value?: string
}) {
  return (
    <Command.Item
      value={value}
      onSelect={onSelect}
      className="flex h-9 items-center gap-2.5 rounded-lg px-3 text-[13px] text-fg/90 data-[selected=true]:bg-white/[0.07] data-[selected=true]:text-fg"
    >
      <span className="text-muted">{icon}</span>
      <span className="flex-1 truncate">{children}</span>
      {shortcut && <Kbd>{shortcut}</Kbd>}
    </Command.Item>
  )
}
