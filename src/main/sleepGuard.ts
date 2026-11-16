import { spawn, type ChildProcess } from 'node:child_process'

let caffeinate: ChildProcess | null = null

export function setKeepAwake(on: boolean): void {
  if (process.platform !== 'darwin') return

  if (!on) {
    const child = caffeinate
    caffeinate = null
    child?.kill()
    return
  }
  if (caffeinate) return

  try {
    const child = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' })
    caffeinate = child
    child.on('error', (error) => {
      if (caffeinate === child) caffeinate = null
      console.warn('Failed to start caffeinate:', error)
    })
    child.on('exit', () => {
      if (caffeinate === child) caffeinate = null
    })
  } catch (error) {
    console.warn('Failed to start caffeinate:', error)
  }
}

export function stopKeepAwake(): void {
  setKeepAwake(false)
}
