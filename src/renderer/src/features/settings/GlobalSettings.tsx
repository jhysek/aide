import { useEffect, useState } from 'react'
import { Bot, DatabaseBackup, KeyRound, Network, Plug, Settings, Settings2, Smartphone, X, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui'
import { cn } from '@/lib/cn'
import { useStore, type GlobalSettingsTab } from '@/store/useStore'
import { OpenRouterSettingsPanel } from '@/features/projects/OpenRouterSettings'
import { RemoteAccessSettingsPanel } from '@/features/projects/RemoteAccessSettings'
import { McpSettingsPanel } from '@/features/projects/McpSettings'
import { SubscriptionsSettingsPanel } from './SubscriptionsSettings'
import { WorkersSettingsPanel } from './WorkersSettings'
import { BackupSettingsPanel } from './BackupSettings'
import { McpAccessSettingsPanel } from './McpAccessSettings'
import { SHOW_MCP_SETTINGS } from '@/lib/features'

const allTabs: { id: GlobalSettingsTab; label: string; icon: LucideIcon; Panel: () => React.JSX.Element }[] = [
  { id: 'subscriptions', label: 'Subscriptions', icon: KeyRound, Panel: SubscriptionsSettingsPanel },
  { id: 'workers', label: 'Models & tiers', icon: Bot, Panel: WorkersSettingsPanel },
  { id: 'openrouter', label: 'OpenRouter & spending', icon: Settings2, Panel: OpenRouterSettingsPanel },
  { id: 'remote', label: 'Remote access', icon: Smartphone, Panel: RemoteAccessSettingsPanel },
  { id: 'mcpAccess', label: 'Marvin / MCP access', icon: Network, Panel: McpAccessSettingsPanel },
  { id: 'mcp', label: 'MCP servers', icon: Plug, Panel: McpSettingsPanel },
  { id: 'backup', label: 'Backup & restore', icon: DatabaseBackup, Panel: BackupSettingsPanel }
]
const tabs = allTabs.filter((t) => t.id !== 'mcp' || SHOW_MCP_SETTINGS)

export function GlobalSettings() {
  const open = useStore((s) => s.globalSettingsOpen)
  return open ? <GlobalSettingsDialog /> : null
}

function GlobalSettingsDialog() {
  const set = useStore((s) => s.set)
  const storedTab = useStore((s) => s.globalSettingsTab)
  const tab: GlobalSettingsTab = tabs.some((t) => t.id === storedTab) ? storedTab : 'subscriptions'
  const [visited, setVisited] = useState<GlobalSettingsTab[]>([tab])
  const close = () => set({ globalSettingsOpen: false })
  useEffect(() => { setVisited((v) => (v.includes(tab) ? v : [...v, tab])) }, [tab])
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') set({ globalSettingsOpen: false }) }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [set])
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-5 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="Settings" onMouseDown={(e) => { if (e.target === e.currentTarget) close() }}>
      <div className="glass popup flex h-[min(90vh,760px)] w-[960px] max-w-full flex-col overflow-hidden rounded-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-line p-5">
          <h2 className="flex items-center gap-2 text-lg font-semibold"><Settings size={19} /> Settings</h2>
          <Button variant="ghost" size="icon" aria-label="Close settings" onClick={close}><X size={16} /></Button>
        </div>
        <div role="tablist" aria-label="Settings sections" className="flex shrink-0 items-center gap-1 border-b border-line px-4 pt-1.5">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              role="tab"
              id={`settings-tab-${id}`}
              aria-selected={tab === id}
              aria-controls={`settings-panel-${id}`}
              onClick={() => set({ globalSettingsTab: id })}
              className={cn(
                '-mb-px flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-[12.5px] font-medium transition-colors',
                tab === id ? 'border-accent text-fg' : 'border-transparent text-muted hover:text-fg'
              )}
            >
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5 text-[13px]">
          {tabs.map(({ id, Panel }) => (visited.includes(id) || tab === id) && (
            <div key={id} role="tabpanel" id={`settings-panel-${id}`} aria-labelledby={`settings-tab-${id}`} hidden={tab !== id}>
              <Panel />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
