import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

import { spawn } from 'node:child_process'
import { setKeepAwake, stopKeepAwake } from '../src/main/sleepGuard'

function childProcess() {
  return Object.assign(new EventEmitter(), { kill: vi.fn() })
}

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value, configurable: true })

beforeEach(() => {
  setPlatform('darwin')
  vi.mocked(spawn).mockReset()
})

afterEach(() => {
  stopKeepAwake()
  Object.defineProperty(process, 'platform', platform)
  vi.restoreAllMocks()
})

describe('sleep guard', () => {
  it('starts one caffeinate process and kills it when switched off', () => {
    const child = childProcess()
    vi.mocked(spawn).mockReturnValue(child as never)

    setKeepAwake(true)
    setKeepAwake(true)
    expect(spawn).toHaveBeenCalledOnce()
    expect(spawn).toHaveBeenCalledWith('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' })

    setKeepAwake(false)
    setKeepAwake(false)
    expect(child.kill).toHaveBeenCalledOnce()
  })

  it('does nothing on other platforms', () => {
    setPlatform('linux')
    setKeepAwake(true)
    setKeepAwake(false)
    setPlatform('win32')
    setKeepAwake(true)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('logs spawn errors and allows a later attempt', () => {
    const first = childProcess()
    const second = childProcess()
    vi.mocked(spawn).mockReturnValueOnce(first as never).mockReturnValueOnce(second as never)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    setKeepAwake(true)
    const error = new Error('ENOENT')
    expect(() => first.emit('error', error)).not.toThrow()
    expect(warn).toHaveBeenCalledWith('Failed to start caffeinate:', error)
    setKeepAwake(true)
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('restarts after exit and ignores a late exit from an older child', () => {
    const first = childProcess()
    const second = childProcess()
    vi.mocked(spawn).mockReturnValueOnce(first as never).mockReturnValueOnce(second as never)

    setKeepAwake(true)
    first.emit('exit', 0)
    setKeepAwake(true)
    first.emit('exit', 0)
    setKeepAwake(true)
    expect(spawn).toHaveBeenCalledTimes(2)
    stopKeepAwake()
    expect(second.kill).toHaveBeenCalledOnce()
  })
})
