import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import * as pty from 'node-pty'

interface FakePty {
  data(data: string): void
  exit(code: number): void
  write: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
}
const fake = vi.hoisted(() => ({ processes: [] as FakePty[] }))
vi.mock('node-pty', () => ({ spawn: vi.fn(() => {
  let onData: (data: string) => void, onExit: (event: { exitCode: number }) => void
  const proc = {
    data: (data: string) => onData(data), exit: (code: number) => onExit({ exitCode: code }),
    write: vi.fn(), resize: vi.fn(), kill: vi.fn(() => proc.exit(0)),
    onData: (listener: typeof onData) => { onData = listener }, onExit: (listener: typeof onExit) => { onExit = listener }
  }
  fake.processes.push(proc)
  return proc
}) }))
vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), cancelTask: vi.fn(), isRunning: vi.fn(() => false) }))
vi.mock('../src/main/orchestration/titles', () => ({ fallbackTitle: (s: string) => s, generateTitle: vi.fn() }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))

import { initDb, getDb, schema } from '../src/main/db'
import * as repo from '../src/main/repo'
import { emit, currentSeq, eventsSince } from '../src/main/events'
import { dispatch } from '../src/main/remote/dispatcher'
import { registerDevice, revokeDevice } from '../src/main/remote/devices'
import { getSettings, relayUrl, saveSettings, validateSettings } from '../src/main/remote/relay/settings'
import { RemoteBridge } from '../src/main/remote/relay/bridge'
import { localRevoke } from '../src/main/remote/relay/store'
import { discardRemoteTerminalOutput, killRemoteTerminals, remoteTerminalId, setRemoteTerminalSender } from '../src/main/remote/terminal'
import { hasTerminal, killAllTerminals } from '../src/main/terminal/ptyManager'

let dir: string, project: ReturnType<typeof repo.createProject>, other: ReturnType<typeof repo.createProject>
let stopSender: () => void
const online = new Set<string>()
const event = vi.fn().mockResolvedValue(true)
const settings = { enabled: true, terminal: true, relay: 'default' as const, customUrl: null }
const id = () => remoteTerminalId('phone', project.id)
const call = (method: string, params: unknown, deviceId = 'phone', commandId?: string) => dispatch({ deviceId, op: `terminal.${method}`, params, ...(commandId ? { commandId } : {}) })
const open = (deviceId = 'phone') => call('open', { projectId: project.id, cols: 80, rows: 24 }, deviceId)
const owned = () => ({ projectId: project.id, terminalId: id() })

beforeEach(() => {
  vi.clearAllMocks(); fake.processes = []
  dir = mkdtempSync(join(tmpdir(), 'aide-remote-terminal-')); initDb(dir)
  project = repo.createProject('Project', join(dir, 'project')); other = repo.createProject('Other', join(dir, 'other'))
  registerDevice({ id: 'phone', name: 'Phone', canRead: true, canControl: true, projectIds: [project.id] })
  registerDevice({ id: 'phone2', name: 'Phone 2', canRead: true, canControl: true, projectIds: [project.id] })
  registerDevice({ id: 'reader', name: 'Reader', canRead: true, canControl: false })
  saveSettings(settings)
  online.clear(); online.add('phone'); online.add('phone2')
  event.mockResolvedValue(true)
  stopSender = setRemoteTerminalSender({ hasSession: (deviceId) => online.has(deviceId), event })
})
afterEach(() => {
  stopSender(); killRemoteTerminals(); killAllTerminals(); vi.useRealTimers()
  getDb().$client.close(); rmSync(dir, { recursive: true, force: true })
})

describe('remote terminal operations', () => {
  it('defaults terminal access off for missing and non-boolean stored settings', async () => {
    getDb().delete(schema.appSettings).run()
    expect(getSettings()).toEqual({ ...settings, enabled: false, terminal: false })
    for (const terminal of [undefined, null, 'true', 1, {}, false]) {
      const value = { enabled: true, relay: 'default', customUrl: null, ...(terminal === undefined ? {} : { terminal }) }
      expect(validateSettings(value).terminal).toBe(false)
      getDb().insert(schema.appSettings).values({ key: 'remoteAccess', value }).onConflictDoUpdate({ target: schema.appSettings.key, set: { value } }).run()
      expect(await open()).toMatchObject({ ok: false, error: { code: 'terminal_disabled', message: 'Remote terminal is disabled in aIDE settings.' } })
    }
    expect(pty.spawn).not.toHaveBeenCalled()
  })

  it.each(['open', 'write', 'resize', 'close'])('authorizes %s by control permission, project scope, opt-in and terminal owner', async (method) => {
    const params = { ...(method === 'open' ? { projectId: project.id } : owned()), ...(method === 'open' || method === 'resize' ? { cols: 80, rows: 24 } : {}), ...(method === 'write' ? { data: 'ls\r' } : {}) }
    expect(await call(method, params, 'reader')).toMatchObject({ error: { code: 'forbidden' } })
    expect(await call(method, { ...params, projectId: other.id })).toMatchObject({ error: { code: 'forbidden' } })
    saveSettings({ ...settings, terminal: false })
    expect(await call(method, params)).toMatchObject({ error: { code: 'terminal_disabled' } })
    saveSettings(settings)
    if (method !== 'open') {
      expect(await call(method, { ...params, terminalId: remoteTerminalId('phone2', project.id) })).toMatchObject({ error: { code: 'forbidden' } })
      expect(await call(method, { ...params, terminalId: remoteTerminalId('phone', other.id) })).toMatchObject({ error: { code: 'forbidden' } })
    }
    expect(pty.spawn).not.toHaveBeenCalled()
  })

  it.each([
    ['open', { cols: 19, rows: 24 }], ['open', { cols: 401, rows: 24 }],
    ['open', { cols: 80.5, rows: 24 }], ['open', { cols: 80, rows: 4 }],
    ['open', { cols: 80, rows: 201 }], ['open', { cols: 80, rows: '24' }],
    ['open', { cols: 80, rows: 24, extra: 1 }], ['open', { cols: 80 }],
    ['resize', { cols: 0, rows: 24 }], ['write', { data: '' }],
    ['write', { data: 'x'.repeat(8193) }], ['write', { data: 1 }]
  ])('validates %s parameters: %j', async (method, params) => {
    expect(await call(method, { ...(method === 'open' ? { projectId: project.id } : owned()), ...params })).toMatchObject({ error: { code: 'invalid_request' } })
  })

  it('opens at the project path, resizes existing shells and returns only the last 64 KiB of scrollback', async () => {
    expect(await open()).toEqual({ ok: true, result: { terminalId: id(), buffer: '', cwd: project.path, created: true } })
    expect(pty.spawn).toHaveBeenCalledWith(expect.any(String), ['-l'], expect.objectContaining({ cwd: project.path }))
    const proc = fake.processes[0]
    const output = 'old'.repeat(30_000) + 'last'
    proc.data(output)
    expect(await call('open', { projectId: project.id, cols: 400, rows: 200 })).toEqual({ ok: true, result: { terminalId: id(), buffer: output.slice(-64 * 1024), cwd: project.path, created: false } })
    expect(pty.spawn).toHaveBeenCalledOnce()
    expect(proc.resize).toHaveBeenLastCalledWith(400, 200)
  })

  it('executes all terminal operations without durable command receipts or deduplicating input', async () => {
    await open()
    for (let i = 0; i < 2; i++) expect(await call('write', { ...owned(), data: ' \0\r' }, 'phone', 'same-request')).toEqual({ ok: true, result: null })
    expect(fake.processes[0].write.mock.calls).toEqual([[' \0\r'], [' \0\r']])
    expect(await call('resize', { ...owned(), cols: 20, rows: 5 })).toEqual({ ok: true, result: null })
    expect(await call('close', owned())).toEqual({ ok: true, result: null })
    expect(await call('close', owned())).toEqual({ ok: true, result: null })
    expect(getDb().select().from(schema.remoteCommands).all()).toEqual([])
  })

  it.each(['write', 'resize'])('returns not_found for %s on a missing or exited shell', async (method) => {
    const params = { ...owned(), ...(method === 'write' ? { data: 'x' } : { cols: 80, rows: 24 }) }
    expect(await call(method, params)).toMatchObject({ error: { code: 'not_found' } })
    await open(); fake.processes[0].exit(0)
    expect(await call(method, params)).toMatchObject({ error: { code: 'not_found' } })
  })

  it('rechecks authorization and scope after opening', async () => {
    const revoked = open(); revokeDevice('phone')
    expect(await revoked).toMatchObject({ error: { code: 'unauthorized' } })
    expect(hasTerminal(id())).toBe(false)
    const changed = open('phone2')
    getDb().update(schema.remoteDevices).set({ projectIds: [] }).where(eq(schema.remoteDevices.id, 'phone2')).run()
    expect(await changed).toMatchObject({ error: { code: 'forbidden' } })
  })
})

describe('direct remote terminal output', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('coalesces by terminal every 250 ms, isolates owners and keeps output off replay', async () => {
    await open(); await open('phone2')
    const cursor = currentSeq()
    fake.processes[0].data('one'); fake.processes[0].data('two'); fake.processes[1].data('other')
    emit.terminalData('project:local', 'local only')
    await vi.advanceTimersByTimeAsync(249); expect(event).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(event.mock.calls).toEqual([
      ['phone', 'terminal.output', { terminalId: id(), data: 'onetwo' }],
      ['phone2', 'terminal.output', { terminalId: remoteTerminalId('phone2', project.id), data: 'other' }]
    ])
    fake.processes[0].exit(3)
    await vi.advanceTimersByTimeAsync(0)
    expect(event).toHaveBeenLastCalledWith('phone', 'terminal.exit', { terminalId: id(), code: 3 })
    expect(eventsSince(cursor)).toMatchObject({ gap: false, events: [] })
  })

  it('splits large output across successive ticks with a 32 KiB character limit', async () => {
    await open(); fake.processes[0].data('界'.repeat(70 * 1024))
    await vi.advanceTimersByTimeAsync(250)
    expect(event).toHaveBeenCalledOnce(); expect(event.mock.calls[0][2].data).toHaveLength(32 * 1024)
    await vi.advanceTimersByTimeAsync(249); expect(event).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(251)
    expect(event.mock.calls.map((call) => call[2].data.length)).toEqual([32 * 1024, 32 * 1024, 6 * 1024])
  })

  it('bounds the pending tail at 256 KiB and prefixes truncated output', async () => {
    await open()
    fake.processes[0].data('discard'.repeat(50_000)); fake.processes[0].data('z'.repeat(260 * 1024) + 'TAIL')
    await vi.advanceTimersByTimeAsync(2000)
    const chunks = event.mock.calls.map((call) => call[2].data as string)
    expect(chunks).toHaveLength(8)
    expect(chunks.every((data) => data.length <= 32 * 1024)).toBe(true)
    expect(chunks.join('')).toBe('\r\n[… output truncated …]\r\n' + ('z'.repeat(260 * 1024) + 'TAIL').slice(-(256 * 1024 - '\r\n[… output truncated …]\r\n'.length)))
  })

  it('drains pending output before exit and starts a fresh shell after exit', async () => {
    await open(); fake.processes[0].data('x'.repeat(40 * 1024)); fake.processes[0].exit(7)
    await vi.advanceTimersByTimeAsync(250)
    expect(event.mock.calls.map((call) => call[1])).toEqual(['terminal.output'])
    await vi.advanceTimersByTimeAsync(250)
    expect(event.mock.calls.map((call) => call[1])).toEqual(['terminal.output', 'terminal.output', 'terminal.exit'])
    expect(event).toHaveBeenLastCalledWith('phone', 'terminal.exit', { terminalId: id(), code: 7 })
    expect(await open()).toMatchObject({ result: { created: true, buffer: '' } })
  })

  it('drops pending and offline output while preserving the shell and scrollback across reconnect', async () => {
    await open(); const proc = fake.processes[0]
    proc.data('queued'); online.delete('phone'); discardRemoteTerminalOutput('phone'); proc.data('offline')
    await vi.advanceTimersByTimeAsync(1000); expect(event).not.toHaveBeenCalled()
    stopSender(); proc.data('between bridges')
    online.add('phone'); stopSender = setRemoteTerminalSender({ hasSession: (deviceId) => online.has(deviceId), event })
    expect(await open()).toMatchObject({ result: { created: false, buffer: 'queuedofflinebetween bridges' } })
    proc.data('fresh'); await vi.advanceTimersByTimeAsync(250)
    expect(event).toHaveBeenCalledExactlyOnceWith('phone', 'terminal.output', { terminalId: id(), data: 'fresh' })
    expect(proc.kill).not.toHaveBeenCalled()
  })

  it('drops queued output when the session disappears before a flush', async () => {
    await open(); fake.processes[0].data('queued'); online.delete('phone')
    await vi.advanceTimersByTimeAsync(250)
    online.add('phone'); await vi.advanceTimersByTimeAsync(1000)
    expect(event).not.toHaveBeenCalled()
  })

  it('rechecks the project scope before streaming buffered data', async () => {
    await open(); fake.processes[0].data('secret')
    getDb().update(schema.remoteDevices).set({ projectIds: [] }).where(eq(schema.remoteDevices.id, 'phone')).run()
    await vi.advanceTimersByTimeAsync(250); expect(event).not.toHaveBeenCalled()
  })

  it('sends plain per-device bridge events with persistent sequences, including for control without read permission', async () => {
    getDb().update(schema.remoteDevices).set({ pairedAt: Date.now(), relayUrl: relayUrl(settings), canRead: false }).where(eq(schema.remoteDevices.id, 'phone')).run()
    const client = { on: () => () => {}, hasSession: (deviceId: string) => online.has(deviceId), sendApp: vi.fn().mockResolvedValue(undefined), sendTransfer: vi.fn() }
    const bridge = new RemoteBridge(client, relayUrl(settings), () => {})
    stopSender(); stopSender = setRemoteTerminalSender({ hasSession: client.hasSession, event: (deviceId, name, data) => bridge.event(deviceId, name, data) })
    try {
      await open(); fake.processes[0].data('direct'); fake.processes[0].exit(9)
      await vi.advanceTimersByTimeAsync(250)
      expect(client.sendApp.mock.calls).toEqual([
        ['phone', { kind: 'event', seq: 1, name: 'terminal.output', data: { terminalId: id(), data: 'direct' } }],
        ['phone', { kind: 'event', seq: 2, name: 'terminal.exit', data: { terminalId: id(), code: 9 } }]
      ])
      expect(getDb().select().from(schema.remoteCommands).all()).toEqual([])
    } finally { bridge.stop() }
  })
})

describe('remote terminal cleanup', () => {
  it.each(['revoke', 'unpair'])('kills only the affected device on %s', async (action) => {
    await open(); await open('phone2')
    if (action === 'revoke') revokeDevice('phone')
    else localRevoke('phone')
    expect(fake.processes[0].kill).toHaveBeenCalledOnce()
    expect(fake.processes[1].kill).not.toHaveBeenCalled()
    expect(hasTerminal(id())).toBe(false)
  })

  it.each([{ terminal: false }, { enabled: false }])('kills all remote shells immediately when saving %j', async (patch) => {
    vi.useFakeTimers(); await open(); await open('phone2'); fake.processes[0].data('pending')
    saveSettings({ ...settings, ...patch })
    expect(fake.processes.every((proc) => proc.kill.mock.calls.length === 1)).toBe(true)
    await vi.advanceTimersByTimeAsync(1000); expect(event).not.toHaveBeenCalled()
  })

  it('kills a removed project’s shells and preserves other projects', async () => {
    registerDevice({ id: 'global', name: 'Global', canRead: true, canControl: true })
    await open(); await call('open', { projectId: other.id, cols: 80, rows: 24 }, 'global')
    repo.removeProject(project.id)
    expect(fake.processes[0].kill).toHaveBeenCalledOnce()
    expect(fake.processes[1].kill).not.toHaveBeenCalled()
  })

  it('includes remote shells in app-wide terminal shutdown', async () => {
    await open(); killAllTerminals()
    expect(fake.processes[0].kill).toHaveBeenCalledOnce()
    expect(hasTerminal(id())).toBe(false)
  })

  it('ignores a delayed exit from a killed process after the same terminal is reopened', async () => {
    vi.useFakeTimers()
    await open(); const previous = fake.processes[0]
    previous.kill.mockImplementation(() => {})
    await call('close', owned()); expect(await open()).toMatchObject({ result: { created: true } })
    previous.data('stale output')
    previous.exit(0)
    expect(hasTerminal(id())).toBe(true)
    expect(await open()).toMatchObject({ result: { created: false, buffer: '' } })
    expect(await call('write', { ...owned(), data: 'live' })).toEqual({ ok: true, result: null })
    expect(fake.processes[1].write).toHaveBeenCalledWith('live')
    await vi.advanceTimersByTimeAsync(250); expect(event).not.toHaveBeenCalled()
  })
})
