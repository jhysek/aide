import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', async (orig) => ({ ...(await orig<typeof import('node:child_process')>()), spawn: vi.fn() }))
vi.mock('electron', () => ({ powerSaveBlocker: { start: vi.fn(() => 7), stop: vi.fn() } }))

import { spawn } from 'node:child_process'
import { powerSaveBlocker } from 'electron'
import { getKeepAwake, onKeepAwakeChange, setKeepAwake, setKeepAwakeUntilFinished, setTasksRunning, stopKeepAwake } from '../src/main/power/keepAwake'
import { operations } from '../src/main/remote/operations'

const child = () => Object.assign(new EventEmitter(), { kill: vi.fn() })
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value, configurable: true })

beforeEach(() => {
  setPlatform('darwin')
  vi.mocked(spawn).mockReset()
  vi.mocked(powerSaveBlocker.start).mockClear()
  vi.mocked(powerSaveBlocker.stop).mockClear()
})
afterEach(() => {
  stopKeepAwake()
  Object.defineProperty(process, 'platform', platform)
})

describe('keep awake service', () => {
  it('spawns caffeinate once and kills it when disabled', () => {
    const c = child()
    vi.mocked(spawn).mockReturnValue(c as never)
    expect(setKeepAwake(true)).toEqual({ enabled: true, supported: true, untilFinished: false })
    setKeepAwake(true)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledWith('/usr/bin/caffeinate', ['-dis', '-w', String(process.pid)], { stdio: 'ignore' })
    expect(setKeepAwake(false).enabled).toBe(false)
    expect(c.kill).toHaveBeenCalledTimes(1)
  })

  it('resets and notifies on unexpected exit, ignoring stale children', () => {
    const a = child()
    const b = child()
    vi.mocked(spawn).mockReturnValueOnce(a as never).mockReturnValueOnce(b as never)
    const listener = vi.fn()
    const off = onKeepAwakeChange(listener)
    setKeepAwake(true)
    a.emit('exit')
    expect(getKeepAwake().enabled).toBe(false)
    expect(listener).toHaveBeenLastCalledWith({ enabled: false, supported: true, untilFinished: false })
    setKeepAwake(true)
    a.emit('exit')
    expect(getKeepAwake().enabled).toBe(true)
    off()
  })

  it('uses powerSaveBlocker off macOS and as a spawn fallback', () => {
    setPlatform('linux')
    setKeepAwake(true)
    expect(powerSaveBlocker.start).toHaveBeenCalledWith('prevent-display-sleep')
    setKeepAwake(false)
    expect(powerSaveBlocker.stop).toHaveBeenCalledWith(7)

    setPlatform('darwin')
    vi.mocked(spawn).mockImplementation(() => { throw new Error('ENOENT') })
    expect(setKeepAwake(true).enabled).toBe(true)
    expect(powerSaveBlocker.start).toHaveBeenCalledTimes(2)
  })
})

describe('keep awake until finished', () => {
  it('holds only while tasks run, without duplicate spawns', () => {
    const a = child()
    const b = child()
    vi.mocked(spawn).mockReturnValueOnce(a as never).mockReturnValueOnce(b as never)
    expect(setKeepAwakeUntilFinished(true)).toEqual({ enabled: false, supported: true, untilFinished: true })
    expect(spawn).not.toHaveBeenCalled()
    setTasksRunning(true)
    setTasksRunning(true)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledWith('/usr/bin/caffeinate', ['-dis', '-w', String(process.pid)], { stdio: 'ignore' })
    setTasksRunning(false)
    expect(a.kill).toHaveBeenCalledTimes(1)
    expect(getKeepAwake().untilFinished).toBe(true)
    setTasksRunning(true)
    expect(spawn).toHaveBeenCalledTimes(2)
    setKeepAwakeUntilFinished(false)
    expect(b.kill).toHaveBeenCalledTimes(1)
  })

  it('does not release while the manual switch is on', () => {
    const c = child()
    vi.mocked(spawn).mockReturnValue(c as never)
    setKeepAwake(true)
    setKeepAwakeUntilFinished(true)
    setTasksRunning(true)
    setTasksRunning(false)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(c.kill).not.toHaveBeenCalled()
  })

  it('resets both flags and notifies on unexpected exit', () => {
    const c = child()
    vi.mocked(spawn).mockReturnValue(c as never)
    const listener = vi.fn()
    const off = onKeepAwakeChange(listener)
    setKeepAwakeUntilFinished(true)
    setTasksRunning(true)
    listener.mockClear()
    c.emit('exit')
    expect(listener).toHaveBeenLastCalledWith({ enabled: false, supported: true, untilFinished: false })
    off()
  })

  it('setTasksRunning never throws when acquiring fails', () => {
    vi.mocked(spawn).mockImplementation(() => { throw new Error('ENOENT') })
    vi.mocked(powerSaveBlocker.start).mockImplementationOnce(() => { throw new Error('no') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setKeepAwakeUntilFinished(true)
    expect(() => setTasksRunning(true)).not.toThrow()
    warn.mockRestore()
  })
})

describe('keep awake operations', () => {
  it('are allowlisted with the right kinds', () => {
    expect(operations['keepAwake.get']).toMatchObject({ kind: 'query', permission: 'read' })
    expect(operations['keepAwake.set']).toMatchObject({ kind: 'mutation', permission: 'control' })
    expect(operations['keepAwake.setUntilFinished']).toMatchObject({ kind: 'mutation', permission: 'control' })
  })

  it('validates enabled as a boolean', () => {
    const { validate } = operations['keepAwake.set']
    expect(validate({ enabled: true })).toEqual({ enabled: true })
    expect(() => validate({ enabled: 'yes' })).toThrow()
    expect(() => validate({})).toThrow()
    const until = operations['keepAwake.setUntilFinished'].validate
    expect(until({ enabled: false })).toEqual({ enabled: false })
    expect(() => until({ enabled: 1 })).toThrow()
    expect(() => operations['keepAwake.get'].validate({})).not.toThrow()
  })
})
