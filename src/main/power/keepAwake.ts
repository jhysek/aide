import { spawn, type ChildProcess } from 'node:child_process'
import { powerSaveBlocker } from 'electron'
import { emit } from '../events'

export interface KeepAwakeState { enabled: boolean; supported: boolean }

// In-memory only: resets to off on every launch.
let enabled = false
let child: ChildProcess | null = null
let blockerId: number | null = null
const listeners = new Set<(state: KeepAwakeState) => void>()

export function getKeepAwake(): KeepAwakeState {
  return { enabled, supported: true }
}

export function onKeepAwakeChange(listener: (state: KeepAwakeState) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function notify(): void {
  const state = getKeepAwake()
  for (const l of listeners) {
    try { l(state) } catch (error) { console.error('Keep-awake listener failed', error) }
  }
  emit.keepAwakeChanged(state)
}

function startBlocker(): boolean {
  try {
    blockerId = powerSaveBlocker.start('prevent-display-sleep')
    return true
  } catch (error) {
    console.warn('Failed to start power save blocker:', error)
    return false
  }
}

function startCaffeinate(): boolean {
  try {
    const proc = spawn('/usr/bin/caffeinate', ['-dis', '-w', String(process.pid)], { stdio: 'ignore' })
    child = proc
    const died = (error?: unknown): void => {
      if (error) console.warn('caffeinate failed:', error)
      // A stale child must not flip the state of a newer one.
      if (child !== proc) return
      child = null
      if (!enabled) return
      // Failed before ever working (e.g. ENOENT): fall back to the blocker.
      if (error && startBlocker()) return
      enabled = false
      notify()
    }
    proc.on('error', died)
    proc.on('exit', () => died())
    return true
  } catch (error) {
    console.warn('Failed to start caffeinate:', error)
    return false
  }
}

function release(): void {
  const proc = child
  child = null
  proc?.kill()
  if (blockerId !== null) {
    try { powerSaveBlocker.stop(blockerId) } catch { /* already stopped */ }
    blockerId = null
  }
}

export function setKeepAwake(next: boolean): KeepAwakeState {
  if (next === enabled) return getKeepAwake()
  if (next) {
    const ok = process.platform === 'darwin' ? startCaffeinate() || startBlocker() : startBlocker()
    if (!ok) throw new Error('Keeping the computer awake is not supported on this system.')
    enabled = true
  } else {
    enabled = false
    release()
  }
  notify()
  return getKeepAwake()
}

/** For app quit: release without notifying. */
export function stopKeepAwake(): void {
  enabled = false
  release()
}
