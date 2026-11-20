import { useEffect, useRef, useState, type ReactNode } from 'react'
import { SHOW_MCP_SETTINGS } from '@/lib/features'
import { Bot, Coffee, Command, KeyRound, Menu, Plug, Settings2, Smartphone } from 'lucide-react'
import { Button, Kbd } from '@/components/ui'
import { cn } from '@/lib/cn'
import { mod } from '@/lib/format'
import { useStore, type GlobalSettingsTab } from '@/store/useStore'

export function AppMenu() {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const set = useStore((s) => s.set)
  const keepAwake = useStore((s) => s.keepAwake)
  const setKeepAwake = useStore((s) => s.setKeepAwake)
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    window.addEventListener('mousedown', down)
    window.addEventListener('keydown', key)
    return () => { window.removeEventListener('mousedown', down); window.removeEventListener('keydown', key) }
  }, [open])
  const openSettings = (globalSettingsTab: GlobalSettingsTab) => { setOpen(false); set({ globalSettingsOpen: true, globalSettingsTab }) }
  return (
    <div ref={root} className="relative">
      <Button variant="ghost" size="icon" className="h-8 w-8" title="Menu" aria-label="Menu" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Menu size={16} />
      </Button>
      {open && (
        <div role="menu" aria-label="Application menu" className="glass absolute right-0 top-full z-40 mt-2 w-64 rounded-xl bg-surface/95 p-1.5 text-[12.5px] shadow-xl">
          <MenuItem icon={<Command size={14} />} shortcut={`${mod}K`} onClick={() => { setOpen(false); set({ paletteOpen: true }) }}>Commands</MenuItem>
          <div className="my-1.5 border-t border-line" role="separator" />
          <MenuItem icon={<KeyRound size={14} />} onClick={() => openSettings('subscriptions')}>Subscriptions</MenuItem>
          <MenuItem icon={<Bot size={14} />} onClick={() => openSettings('workers')}>Workers &amp; fallback tiers</MenuItem>
          <MenuItem icon={<Settings2 size={14} />} onClick={() => openSettings('openrouter')}>OpenRouter &amp; spending</MenuItem>
          <MenuItem icon={<Smartphone size={14} />} onClick={() => openSettings('remote')}>Remote access</MenuItem>
          {SHOW_MCP_SETTINGS && <MenuItem icon={<Plug size={14} />} onClick={() => openSettings('mcp')}>MCP servers</MenuItem>}
          {keepAwake.supported && <>
            <div className="my-1.5 border-t border-line" role="separator" />
            <div className="flex items-center gap-2 rounded-lg px-2 py-1.5" title="Prevents display and system sleep while on">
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
          </>}
        </div>
      )}
    </div>
  )
}

function MenuItem({ icon, onClick, shortcut, children }: { icon: ReactNode; onClick: () => void; shortcut?: ReactNode; children: ReactNode }) {
  return (
    <button role="menuitem" type="button" onClick={onClick} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-fg/90 transition-colors hover:bg-white/10">
      <span className="text-muted">{icon}</span>
      <span className="flex-1">{children}</span>
      {shortcut && <Kbd>{shortcut}</Kbd>}
    </button>
  )
}
