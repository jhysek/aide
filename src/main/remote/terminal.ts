import { subscribe } from '../events'
import { ensureTerminal, hasTerminal, killTerminal, resizeTerminal, writeTerminal } from '../terminal/ptyManager'
import { ServiceError } from '../services/errors'
import { requireDevice, requireProject } from './devices'
import { getSettings } from './relay/settings'

const MAX_PENDING = 256 * 1024
const MAX_OUTPUT = 32 * 1024
const TRUNCATED = '\r\n[… output truncated …]\r\n'
interface Session {
  deviceId: string
  projectId: string
  pending: string
  exitCode?: number
  timer?: ReturnType<typeof setTimeout>
  sending: boolean
}
interface Sender {
  hasSession(deviceId: string): boolean
  event(deviceId: string, name: 'terminal.output' | 'terminal.exit', data: { terminalId: string; data: string } | { terminalId: string; code: number }): Promise<boolean>
}
const sessions = new Map<string, Session>()
let sender: Sender | undefined
let unsubscribe: (() => void) | undefined

export const remoteTerminalId = (deviceId: string, projectId: string): string => `remote:${deviceId}:${projectId}`

export function requireTerminalAccess(): void {
  const settings = getSettings()
  if (!settings.enabled || !settings.terminal) throw new ServiceError('terminal_disabled', 'Remote terminal is disabled in aIDE settings.')
}

function remove(id: string, session: Session): void {
  clearTimeout(session.timer)
  if (sessions.get(id) === session) sessions.delete(id)
  if (!sessions.size) { unsubscribe?.(); unsubscribe = undefined }
}

/** The bridge is replaced on relay reconnect; PTYs outlive the transport. */
export function setRemoteTerminalSender(value: Sender): () => void {
  sender = value
  return () => {
    if (sender !== value) return
    sender = undefined
    discardRemoteTerminalOutput()
  }
}

export function discardRemoteTerminalOutput(deviceId?: string): void {
  for (const [id, session] of sessions) {
    if (deviceId && session.deviceId !== deviceId) continue
    session.pending = ''
    clearTimeout(session.timer); session.timer = undefined
    if (session.exitCode !== undefined) remove(id, session)
  }
}

function schedule(id: string, session: Session): void {
  if (!session.timer && !session.sending) session.timer = setTimeout(() => { void flush(id, session) }, 250)
}

async function flush(id: string, session: Session): Promise<void> {
  session.timer = undefined
  if (sessions.get(id) !== session) return
  const transport = sender
  session.sending = true
  try {
    // Recheck the current scope for every delivery, including buffered output.
    requireTerminalAccess()
    requireProject(requireDevice(session.deviceId, 'control'), session.projectId)
    if (!transport?.hasSession(session.deviceId)) { session.pending = ''; return }
    if (session.pending) {
      const data = session.pending.slice(0, MAX_OUTPUT)
      session.pending = session.pending.slice(data.length)
      if (!await transport.event(session.deviceId, 'terminal.output', { terminalId: id, data })) {
        session.pending = ''; return
      }
    }
    if (sessions.get(id) !== session || sender !== transport) return
    if (!session.pending && session.exitCode !== undefined) {
      await transport.event(session.deviceId, 'terminal.exit', { terminalId: id, code: session.exitCode })
    }
  } catch { session.pending = '' } finally {
    session.sending = false
    if (sessions.get(id) === session) {
      if (session.pending) schedule(id, session)
      else if (session.exitCode !== undefined) remove(id, session)
    }
  }
}

function listen(): void {
  unsubscribe ??= subscribe((event) => {
    if (event.type === 'projectRemoved') { killRemoteTerminals({ projectId: event.payload.id }); return }
    if (event.type !== 'terminalData' && event.type !== 'terminalExit') return
    const { id } = event.payload
    if (!id.startsWith('remote:')) return
    const session = sessions.get(id)
    if (!session) return
    if (event.type === 'terminalExit') {
      session.exitCode = event.payload.code
      // Drain one bounded chunk per tick, then send exit after the last chunk.
      if (!session.timer && !session.sending) void flush(id, session)
    } else {
      if (!sender?.hasSession(session.deviceId)) { session.pending = ''; return }
      session.pending += event.payload.data
      if (session.pending.length > MAX_PENDING) session.pending = TRUNCATED + session.pending.slice(-(MAX_PENDING - TRUNCATED.length))
      schedule(id, session)
    }
  })
}

export function openRemoteTerminal(deviceId: string, projectId: string, cwd: string, cols: number, rows: number): { terminalId: string; buffer: string; cwd: string; created: boolean } {
  const terminalId = remoteTerminalId(deviceId, projectId)
  const created = !hasTerminal(terminalId)
  const previous = sessions.get(terminalId)
  if (created && previous) remove(terminalId, previous)
  if (!sessions.has(terminalId)) sessions.set(terminalId, { deviceId, projectId, pending: '', sending: false })
  listen()
  try {
    const buffer = ensureTerminal(terminalId, cwd).slice(-64 * 1024)
    resizeTerminal(terminalId, cols, rows)
    return { terminalId, buffer, cwd, created }
  } catch (error) {
    if (created) remove(terminalId, sessions.get(terminalId)!)
    throw error
  }
}

function requireRunning(id: string): void {
  if (!hasTerminal(id)) throw new ServiceError('not_found', 'Terminal is not running.')
}
export function writeRemoteTerminal(id: string, data: string): void {
  requireRunning(id)
  writeTerminal(id, data)
}
export function resizeRemoteTerminal(id: string, cols: number, rows: number): void {
  requireRunning(id)
  resizeTerminal(id, cols, rows)
}
export const closeRemoteTerminal = (id: string): void => { killTerminal(id) }

export function killRemoteTerminals(scope: { deviceId?: string; projectId?: string } = {}): void {
  for (const [id, session] of sessions) {
    if (scope.deviceId && scope.deviceId !== session.deviceId || scope.projectId && scope.projectId !== session.projectId) continue
    remove(id, session)
    killTerminal(id)
  }
}
