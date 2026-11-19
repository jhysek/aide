import * as pty from 'node-pty'
import { emit } from '../events'
import { terminalEnv } from '../env'

const MAX_BUFFER = 256 * 1024

interface Session {
  proc: pty.IPty
  buffer: string
  cwd: string
}

const sessions = new Map<string, Session>()

/** Runs a specific command instead of the login shell. */
export interface TerminalLaunch {
  command: string
  args?: string[]
  /** Merged over the normal terminal env. */
  env?: Record<string, string>
  cols?: number
  rows?: number
  /** Called once when the process exits, also when it is killed. */
  onExit?: (code: number) => void
}

/**
 * Terminals are keyed by an id chosen by the renderer (one per project, plus one per
 * worktree when opened). They live in the main process, so switching projects or
 * remounting the panel keeps the shell and its scrollback.
 */
export function ensureTerminal(id: string, cwd: string, launch?: TerminalLaunch): string {
  const existing = sessions.get(id)
  if (existing) return existing.buffer

  const shell = process.env.SHELL || '/bin/zsh'
  const proc = pty.spawn(launch?.command ?? shell, launch ? launch.args ?? [] : ['-l'], {
    name: 'xterm-256color',
    cols: launch?.cols ?? 100,
    rows: launch?.rows ?? 24,
    cwd,
    env: { ...terminalEnv(), ...launch?.env }
  })
  const session: Session = { proc, buffer: '', cwd }
  sessions.set(id, session)

  proc.onData((data) => {
    if (sessions.get(id) !== session) return
    session.buffer += data
    if (session.buffer.length > MAX_BUFFER) session.buffer = session.buffer.slice(-MAX_BUFFER)
    emit.terminalData(id, data)
  })
  proc.onExit(({ exitCode }) => {
    try { launch?.onExit?.(exitCode) } catch { /* listeners must not break terminal cleanup */ }
    // A closed terminal can be reopened before the old process reports its exit.
    if (sessions.has(id) && sessions.get(id) !== session) return
    sessions.delete(id)
    emit.terminalExit(id, exitCode)
  })
  return ''
}

export function hasTerminal(id: string): boolean {
  return sessions.has(id)
}

export function writeTerminal(id: string, data: string): void {
  sessions.get(id)?.proc.write(data)
}

export function resizeTerminal(id: string, cols: number, rows: number): void {
  const s = sessions.get(id)
  if (s && cols > 0 && rows > 0) {
    try {
      s.proc.resize(cols, rows)
    } catch {
      // the pty may have exited between the check and the resize
    }
  }
}

export function killTerminal(id: string): void {
  const s = sessions.get(id)
  if (s) {
    s.proc.kill()
    sessions.delete(id)
  }
}

export function killAllTerminals(): void {
  for (const id of [...sessions.keys()]) killTerminal(id)
}
