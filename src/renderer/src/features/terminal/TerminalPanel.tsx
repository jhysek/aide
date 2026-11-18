import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { ChevronDown, ChevronUp, FolderGit2, GitBranch, SquareTerminal, X } from 'lucide-react'
import { cn } from '@/lib/cn'
import { Kbd } from '@/components/ui'
import { projectTerminalId, useActiveProject, useStore, type TerminalTab } from '@/store/useStore'

const BG = '#18181f'
const NO_TABS: TerminalTab[] = []

interface Entry {
  term: Terminal
  fit: FitAddon
  el: HTMLDivElement
  alive: boolean
  cwd: string
}

/** xterm instances live outside React so switching tabs or projects keeps their state. */
const entries = new Map<string, Entry>()

window.aide.on.terminalData(({ id, data }) => entries.get(id)?.term.write(data))
window.aide.on.terminalExit(({ id, code }) => {
  const e = entries.get(id)
  if (!e) return
  e.alive = false
  e.term.write(`\r\n\x1b[2m[process exited with code ${code} — press any key to restart]\x1b[0m\r\n`)
})

function getEntry(tab: TerminalTab): Entry {
  const existing = entries.get(tab.id)
  if (existing) return existing

  const term = new Terminal({
    fontFamily: '"JetBrains Mono Variable", ui-monospace, monospace',
    fontSize: 12.5,
    lineHeight: 1.25,
    cursorBlink: true,
    cursorStyle: 'bar',
    allowProposedApi: true,
    scrollback: 10000,
    macOptionIsMeta: true,
    theme: {
      background: BG,
      foreground: '#e6e6ee',
      cursor: '#b9b0ff',
      cursorAccent: BG,
      selectionBackground: 'rgba(139,123,255,0.35)',
      black: '#1b1b24',
      brightBlack: '#5c5c68',
      red: '#f2555a',
      brightRed: '#ff7b7f',
      green: '#3ddc97',
      brightGreen: '#6ff0b5',
      yellow: '#f5b544',
      brightYellow: '#ffd27a',
      blue: '#7aa2ff',
      brightBlue: '#a5c0ff',
      magenta: '#b48cff',
      brightMagenta: '#d0b5ff',
      cyan: '#3cc8f0',
      brightCyan: '#7fdcf7',
      white: '#d6d6e0',
      brightWhite: '#ffffff'
    }
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  const el = document.createElement('div')
  el.style.height = '100%'
  el.style.width = '100%'

  const entry: Entry = { term, fit, el, alive: true, cwd: tab.cwd }
  entries.set(tab.id, entry)

  term.onData((data) => {
    if (!entry.alive) {
      entry.alive = true
      term.reset()
      void window.aide.terminal.ensure(tab.id, entry.cwd)
      return
    }
    window.aide.terminal.write(tab.id, data)
  })
  term.onResize(({ cols, rows }) => window.aide.terminal.resize(tab.id, cols, rows))

  void window.aide.terminal.ensure(tab.id, tab.cwd).then((buffer) => {
    if (buffer) term.write(buffer)
    window.aide.terminal.resize(tab.id, term.cols, term.rows)
  })
  return entry
}

function mount(entry: Entry, host: HTMLDivElement): void {
  if (entry.el.parentElement !== host) {
    host.replaceChildren(entry.el)
  }
  if (!entry.term.element) {
    entry.term.open(entry.el)
    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => webgl.dispose())
      entry.term.loadAddon(webgl)
    } catch {
      // canvas renderer fallback
    }
  }
  requestAnimationFrame(() => {
    try {
      entry.fit.fit()
    } catch {
      // host not laid out yet
    }
    entry.term.focus()
  })
}

export function TerminalPanel() {
  const project = useActiveProject()
  const open = useStore((s) => s.terminalOpen)
  const height = useStore((s) => s.terminalHeight)
  const toggle = useStore((s) => s.toggleTerminal)
  const setHeight = useStore((s) => s.setTerminalHeight)
  const extra = useStore((s) => (project ? (s.extraTerminals[project.id] ?? NO_TABS) : NO_TABS))
  const activeId = useStore((s) => (project ? s.activeTerminalId[project.id] : undefined))
  const set = useStore((s) => s.set)
  const closeTerminal = useStore((s) => s.closeTerminal)
  const hostRef = useRef<HTMLDivElement>(null)

  const tabs: TerminalTab[] = project
    ? [{ id: projectTerminalId(project.id), title: project.name, cwd: project.path, kind: 'project' }, ...extra]
    : []
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0]

  useEffect(() => {
    if (!open || !active || !hostRef.current) return
    mount(getEntry(active), hostRef.current)
  }, [open, active?.id, height])

  useEffect(() => {
    const host = hostRef.current
    if (!host || !open) return
    const ro = new ResizeObserver(() => {
      if (active)
        try {
          entries.get(active.id)?.fit.fit()
        } catch {
          // ignore
        }
    })
    ro.observe(host)
    return () => ro.disconnect()
  }, [open, active?.id])

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault()
    const startY = e.clientY
    const startH = height
    const onMove = (ev: PointerEvent) => setHeight(startH + (startY - ev.clientY))
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      document.body.style.cursor = ''
    }
    document.body.style.cursor = 'row-resize'
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  if (!project) return null

  return (
    <div
      className="glass relative mx-3 mb-3 flex shrink-0 flex-col overflow-hidden rounded-2xl"
      style={{ height: open ? height : 38, background: open ? BG : undefined }}
    >
      {open && (
        <div
          onPointerDown={startResize}
          className="absolute inset-x-0 -top-0.5 z-10 h-2 cursor-row-resize hover:bg-accent/30"
          title="Drag to resize"
        />
      )}
      <div className="flex h-[38px] shrink-0 items-center gap-1 border-b border-line px-2">
        <SquareTerminal size={14} className="mx-1 text-muted" />
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => {
              set({ activeTerminalId: { ...useStore.getState().activeTerminalId, [project.id]: t.id } })
              if (!open) toggle(true)
            }}
            className={cn(
              'group flex h-7 max-w-56 items-center gap-1.5 rounded-lg px-2.5 text-[12px] transition-colors',
              t.id === active?.id && open ? 'bg-white/[0.07] text-fg' : 'text-muted hover:bg-white/[0.04] hover:text-fg'
            )}
            title={t.cwd}
          >
            {t.kind === 'project' ? <FolderGit2 size={12} /> : <GitBranch size={12} className="text-accent" />}
            <span className="truncate">{t.title}</span>
            {t.kind === 'worktree' && (
              <X
                size={12}
                className="opacity-0 group-hover:opacity-60 hover:opacity-100!"
                onClick={(e) => {
                  e.stopPropagation()
                  entries.get(t.id)?.term.dispose()
                  entries.delete(t.id)
                  closeTerminal(project.id, t.id)
                }}
              />
            )}
          </button>
        ))}
        <span className="ml-2 truncate font-mono text-[11px] text-faint">{active?.cwd}</span>
        <button
          onClick={() => toggle()}
          className="ml-auto flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11px] text-muted hover:bg-white/[0.05] hover:text-fg"
        >
          <Kbd>⌘T</Kbd>
          {open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
      </div>
      {open && <div ref={hostRef} className="min-h-0 flex-1" />}
    </div>
  )
}
