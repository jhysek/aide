import { spawn, type ChildProcess } from 'node:child_process'
import { powerSaveBlocker } from 'electron'
import { emit } from '../events'

export interface KeepAwakeState { enabled: boolean; supported: boolean; untilFinished: boolean }

const UNSUPPORTED = 'Keeping the computer awake is not supported on this system.'

// In-memory only: resets to off on every launch.
let enabled = false
let untilFinished = false
let tasksRunning = false
let child: ChildProcess | null = null
let blockerId: number | null = null
const listeners = new Set<(state: KeepAwakeState) => void>()

export function getKeepAwake(): KeepAwakeState {
  return { enabled, supported: true, untilFinished }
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

function wanted(): boolean {
  return enabled || (untilFinished && tasksRunning)
}

function held(): boolean {
  return child !== null || blockerId !== null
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
      if (!wanted()) return
      // Failed before ever working (e.g. ENOENT): fall back to the blocker.
      if (error && startBlocker()) return
      enabled = false
      untilFinished = false
      release()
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

/** Acquires or releases the hold to match the wanted state. Returns false only if acquiring failed. */
function sync(): boolean {
  if (!wanted()) {
    release()
    return true
  }
  if (held()) return true
  return process.platform === 'darwin' ? startCaffeinate() || startBlocker() : startBlocker()
}

export function setKeepAwake(next: boolean): KeepAwakeState {
  if (next === enabled) return getKeepAwake()
  enabled = next
  if (!sync()) {
    enabled = !next
    throw new Error(UNSUPPORTED)
  }
  notify()
  return getKeepAwake()
}

export function setKeepAwakeUntilFinished(next: boolean): KeepAwakeState {
  if (next === untilFinished) return getKeepAwake()
  untilFinished = next
  if (!sync()) {
    untilFinished = !next
    throw new Error(UNSUPPORTED)
  }
  notify()
  return getKeepAwake()
}

/** Fed by the pipeline; never throws and does not notify (not part of the published state). */
export function setTasksRunning(running: boolean): void {
  if (running === tasksRunning) return
  tasksRunning = running
  try {
    if (!sync()) console.warn('Failed to keep the computer awake while tasks are running.')
  } catch (error) {
    console.warn('Failed to sync keep-awake:', error)
  }
}

/** For app quit: release without notifying. */
export function stopKeepAwake(): void {
  enabled = false
  untilFinished = false
  tasksRunning = false
  release()
}
