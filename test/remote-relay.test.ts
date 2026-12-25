import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { RemoteResponse } from '../src/shared/remote'
import { MAX_ATTACHMENT_BYTES } from '../src/shared/types'

vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), cancelTask: vi.fn(), isRunning: vi.fn(() => false) }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/orchestration/titles', () => ({ fallbackTitle: (s: string) => s, generateTitle: vi.fn() }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))

import { initDb, getDb, schema } from '../src/main/db'
import * as repo from '../src/main/repo'
import { initAttachments } from '../src/main/attachments'
import { emit } from '../src/main/events'
import { registerDevice, lookupDevice } from '../src/main/remote/devices'
import { dispatch } from '../src/main/remote/dispatcher'
import { validateRelayUrl, saveSettings, relayUrl } from '../src/main/remote/relay/settings'
import { IdentityStore, type SecureStorage } from '../src/main/remote/relay/identity'
import { PairingClient } from '../src/main/remote/relay/pairing'
import { RemoteAccess } from '../src/main/remote/relay/connection'
import { RemoteBridge } from '../src/main/remote/relay/bridge'
import { UploadInbox } from '../src/main/remote/relay/uploads'
import { PushQueue, RemotePush } from '../src/main/remote/relay/push'
import { setChatOrigin, watchChatTask, clearChatOrigin, watchTask } from '../src/main/remote/watches'
import { isPhoneBackgrounded, setPhoneForeground } from '../src/main/remote/presence'
import { tasks } from '../src/main/services/tasks'
import { chat } from '../src/main/services/chat'
import { cleanStalePins, completePin, localRevoke, persistPin, nextEventSeq } from '../src/main/remote/relay/store'
import { createCrypto, parsePairingQr, PairingInitiator, type CryptoSuite, type Identity } from '../src/main/remote/relay/vendor/crypto'
import { PhoneRelayClient, type ClientOptions } from '../src/main/remote/relay/vendor/client'
import { ClientMessage, ServerMessage, authTranscript, type AppMessage, type Peer } from '../src/main/remote/relay/vendor/protocol'
import type { PairingResult } from '../src/shared/remoteAccess'
import { startTask } from '../src/main/orchestration/pipeline'

const URL = 'wss://relay.example.com/v1/ws'
const tick = async () => { for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve)) }
let crypto: CryptoSuite, desktop: Identity, phone: Identity, phone2: Identity
let dir: string, project: ReturnType<typeof repo.createProject>, other: ReturnType<typeof repo.createProject>
let cleanup: (() => void)[]
const secureStorage: SecureStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => { const cipher = createCipheriv('aes-256-gcm', Buffer.alloc(32, 5), Buffer.alloc(12, 6)); const bytes = Buffer.concat([cipher.update(text), cipher.final()]); return Buffer.concat([cipher.getAuthTag(), bytes]) },
  decryptString: (bytes) => { const decipher = createDecipheriv('aes-256-gcm', Buffer.alloc(32, 5), Buffer.alloc(12, 6)); decipher.setAuthTag(bytes.subarray(0, 16)); return Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]).toString() }
}
class FakeClient extends PairingClient {
  online = false
  sessions = new Set<string>()
  messages: { to: string; message: AppMessage }[] = []
  transfers: { to: string; data: Uint8Array }[] = []
  requests: Record<string, unknown>[] = []
  relayPeers: Peer[]
  failRevoke = false
  failList = false
  qrText = ''
  constructor(options: ClientOptions, result = (_r: PairingResult, _id?: string) => {}, cancel = (_id: string) => {}) {
    super(options, result, cancel, async (text) => { this.qrText = text; return 'data:image/png;base64,TEST' })
    this.relayPeers = [...options.pinnedPeers]
  }
  override get connected() { return this.online }
  override start() { this.online = true; this.emit('connected', undefined) }
  override stop() { super.stop(); this.online = false; this.sessions.clear(); this.emit('disconnected', 1000) }
  override hasSession(id: string) { return this.sessions.has(id) }
  override async sendApp(to: string, message: AppMessage) { this.messages.push({ to, message }) }
  transfer(from: string, mime: string, data: Uint8Array) { this.emit('transfer', { from, transferId: crypto.randomId(), mime, data }) }
  override async sendTransfer(to: string, data: Uint8Array) { this.transfers.push({ to, data }) }
  override async request(input: Record<string, unknown>): Promise<ServerMessage> {
    this.requests.push(input)
    if ((input.type === 'revoke_device' && this.failRevoke) || (input.type === 'list_devices' && this.failList)) throw Error('DISCONNECTED')
    if (input.type === 'list_devices') return { v: 1, type: 'devices', replyTo: crypto.randomId(), devices: this.relayPeers }
    return { v: 1, type: 'ack', replyTo: crypto.randomId(), status: 'ok' }
  }
  session(id: string) { this.sessions.add(id); this.emit('session', id) }
  message(from: string, message: AppMessage) { this.emit('message', { from, message }) }
  reconnect() { this.emit('connected', undefined) }
  error(error: Error) { this.emit('error', error) }
  disconnected(code: number) { this.online = false; this.sessions.clear(); this.emit('disconnected', code) }
  pairing(message: ServerMessage) { return this.pairMessage(message) }
}
function client(result?: (value: PairingResult, id?: string) => void) {
  const c = new FakeClient({ url: URL, identity: desktop, crypto, WebSocket: class {} as ClientOptions['WebSocket'], pinnedPeers: [phone, phone2].map((p) => ({ deviceId: p.deviceId, publicKey: p.publicKey, role: 'phone' })), onPin: (p) => persistPin(p, URL) }, result)
  c.start(); cleanup.push(() => c.stop()); return c
}
function paired(identity: Identity, projectIds: string[] | null = null) {
  registerDevice({ id: identity.deviceId, name: 'Phone', canRead: true, canControl: true, projectIds })
  getDb().update(schema.remoteDevices).set({ publicKey: identity.publicKey, relayUrl: URL, pairedAt: Date.now() }).where(eq(schema.remoteDevices.id, identity.deviceId)).run()
}
function bridge(c: FakeClient, execute?: (req: unknown) => Promise<RemoteResponse>) {
  const b = new RemoteBridge(c, URL, () => {}, execute); cleanup.push(() => b.stop()); return b
}
function managedAccess() {
  const clients: FakeClient[] = []
  const access = new RemoteAccess(new IdentityStore(dir, secureStorage), class {} as ClientOptions['WebSocket'], { status: vi.fn(), pairing: vi.fn(), devices: vi.fn() }, (options, result, cancel) => {
    const c = new FakeClient(options, result, cancel); clients.push(c); return c
  })
  cleanup.push(() => access.shutdown())
  return { access, clients, current: () => clients.at(-1)! }
}
/** Simulate relay forwarding while verifying the actual fresh QR proof exchange. */
async function confirmPairing(c: FakeClient, identity: Identity) {
  await c.startPairing()
  const qr = parsePairingQr(c.qrText, crypto)
  const peer: Peer = { deviceId: identity.deviceId, publicKey: identity.publicKey, role: 'phone' }
  const initiator = new PairingInitiator(crypto, identity, qr)
  await c.pairing({ v: 1, type: 'pair_forward', pairingId: qr.pairingId, phone: peer, payload: initiator.start() })
  const reply = c.requests.findLast((r) => r.type === 'pair_reply' && r.pairingId === qr.pairingId)!
  await c.pairing({ v: 1, type: 'pair_confirm', pairingId: qr.pairingId, payload: initiator.accept(reply.payload as string) })
  cleanStalePins()
  expect(lookupDevice(identity.deviceId)).toMatchObject({ revokedAt: null, pairedAt: null, relayUrl: c.options.url, relayRevokePending: false })
  expect(c.requests).toContainEqual({ type: 'pair_complete', pairingId: qr.pairingId, phoneId: identity.deviceId })
  c.relayPeers.push(peer)
  await c.pairing({ v: 1, type: 'pair_complete', pairingId: qr.pairingId, peer })
}
beforeAll(async () => { crypto = await createCrypto(); desktop = crypto.identity(); phone = crypto.identity(); phone2 = crypto.identity() })
beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-relay-')); initDb(dir); initAttachments(join(dir, 'attachments'))
  project = repo.createProject('Project', join(dir, 'project')); other = repo.createProject('Other', join(dir, 'other'))
  mkdirSync(project.path); mkdirSync(other.path); cleanup = []
})
afterEach(() => { cleanup.reverse().forEach((stop) => stop()); vi.useRealTimers(); getDb().$client.close(); rmSync(dir, { recursive: true, force: true }) })

describe('relay configuration and secure identity', () => {
  it.each(['wss://relay.example.com/v1/ws', 'ws://localhost:3000/v1/ws', 'ws://127.0.0.1/v1/ws', 'ws://[::1]:3000/v1/ws'])('accepts %s', (url) => expect(validateRelayUrl(url)).toBe(url))
  it.each(['https://relay.example.com/v1/ws', 'ws://example.com/v1/ws', 'wss://user:pass@example.com/v1/ws', 'wss://example.com/v1/ws?q=x', 'wss://example.com/v1/ws#x', 'wss://example.com/v1/ws?', 'wss://example.com/', 'invalid'])('rejects %s safely', (url) => expect(() => validateRelayUrl(url)).toThrow('invalid_url'))
  it('encrypts and restores the same identity with owner-only file permissions', () => {
    const store = new IdentityStore(dir, secureStorage), first = store.load(crypto)
    expect(store.load(crypto)).toEqual(first)
    const file = join(dir, 'remote-identity.enc')
    expect(readFileSync(file).toString()).not.toContain(first.privateKey)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(store.reset(crypto).deviceId).not.toBe(first.deviceId)
  })
  it.each([false, true])('refuses unavailable storage / basic_text (%s)', (available) => {
    const encryptString = vi.fn()
    const store = new IdentityStore(dir, { ...secureStorage, isEncryptionAvailable: () => available, getSelectedStorageBackend: () => 'basic_text', encryptString })
    expect(() => store.load(crypto)).toThrow('secure_storage_unavailable'); expect(encryptString).not.toHaveBeenCalled()
  })
})
describe('authenticated command and event bridge', () => {
  it('creates and starts a task once when the same requestId is retried', async () => {
    paired(phone); const c = client(); bridge(c); c.session(phone.deviceId)
    const command: AppMessage = { kind: 'command', requestId: crypto.randomId(), method: 'tasks.create', params: { projectId: project.id, title: 'Remote task', description: 'Description' } }
    c.message(phone.deviceId, command); await tick(); c.message(phone.deviceId, command); await tick()
    const replies = c.messages.filter((r) => r.message.kind === 'response')
    expect(replies).toHaveLength(2); expect(replies[0]).toEqual(replies[1]); expect(repo.listTasks(project.id)).toHaveLength(1)
    const task = repo.listTasks(project.id)[0]
    const start: AppMessage = { kind: 'command', requestId: crypto.randomId(), method: 'tasks.start', params: { projectId: project.id, taskId: task.id } }
    c.message(phone.deviceId, start); await tick(); c.message(phone.deviceId, start); await tick()
    expect(startTask).toHaveBeenCalledOnce()
  })
  it('returns full envelopes including interrupted state, and transfers large JSON responses', async () => {
    paired(phone); const c = client()
    const state = { commandId: 'id', op: 'tasks.start', status: 'interrupted' as const, result: { taskId: 't' }, error: null, createdAt: 1, completedAt: 2 }
    const execute = vi.fn().mockResolvedValueOnce({ ok: false, error: { code: 'interrupted', message: 'Interrupted' }, state }).mockResolvedValueOnce({ ok: true, result: 'x'.repeat(160 * 1024) }).mockResolvedValueOnce({ ok: true, result: 'x'.repeat(26 * 1024 * 1024) })
    bridge(c, execute); c.session(phone.deviceId)
    const command = { kind: 'command' as const, requestId: crypto.randomId(), method: 'sync.snapshot', params: {} }
    for (let i = 0; i < 3; i++) { c.message(phone.deviceId, command); await tick() }
    const replies = c.messages.filter((r) => r.message.kind === 'response').map((r) => r.message)
    expect(replies[0]).toMatchObject({ kind: 'response', result: { ok: false, state } })
    expect(replies[1]).toMatchObject({ result: { transferred: { size: c.transfers[0].data.length, mime: 'application/json' } } })
    expect(JSON.parse(Buffer.from(c.transfers[0].data).toString())).toMatchObject({ ok: true })
    expect(replies[2]).toMatchObject({ result: { ok: false, error: { code: 'busy' } } }); expect(c.transfers).toHaveLength(1)
    expect(execute.mock.calls[0][0]).toMatchObject({ deviceId: phone.deviceId, commandId: command.requestId })
  })
  it('gives two scoped phones independent streams and persists their sequence across restart', async () => {
    paired(phone, [project.id]); paired(phone2, [other.id]); const c = client(); const b = bridge(c)
    c.session(phone.deviceId); c.session(phone2.deviceId)
    const first = repo.createTask({ projectId: project.id, title: 'A', description: '' }), second = repo.createTask({ projectId: other.id, title: 'B', description: '' })
    await tick()
    expect(c.messages.filter((r) => r.to === phone.deviceId)).toHaveLength(1)
    expect(c.messages.filter((r) => r.to === phone2.deviceId)).toHaveLength(1)
    expect(c.messages[0].message).toMatchObject({ kind: 'event', seq: 1, data: { event: { payload: { id: first.id } } } })
    b.stop(); c.stop(); getDb().$client.close(); initDb(dir)
    expect(nextEventSeq(phone.deviceId)).toBe(2); expect(nextEventSeq(phone2.deviceId)).toBe(2)
  })
  it('ignores unknown, incomplete and revoked phones and reports scoped desktop status on resume', async () => {
    paired(phone); const c = client(); bridge(c); c.session(phone.deviceId)
    c.message(phone.deviceId, { kind: 'resume', lastSeq: 0 }); await tick()
    expect(c.messages[0].message).toMatchObject({ kind: 'event', name: 'desktop.status', data: { online: true, epoch: expect.any(String) } })
    localRevoke(phone.deviceId)
    const command: AppMessage = { kind: 'command', requestId: crypto.randomId(), method: 'projects.list', params: {} }
    c.message(phone.deviceId, command); c.message(phone2.deviceId, command); await tick()
    expect(c.messages).toHaveLength(1)
  })
})
describe('pairing, revocation and connection lifecycle', () => {
  it('re-pairs a removed phone only after a fresh verified QR and preserves its event counter', async () => {
    paired(phone, [project.id])
    getDb().update(schema.remoteDevices).set({ name: 'My phone', canRead: false, canControl: false, eventSeq: 7, createdAt: Date.now() - 3600_000 }).where(eq(schema.remoteDevices.id, phone.deviceId)).run()
    saveSettings({ enabled: true, relay: 'custom', customUrl: URL })
    const { access, current } = managedAccess()
    await access.init(); await tick()
    current().failRevoke = true
    access.removeDevice(phone.deviceId); await tick()
    expect(lookupDevice(phone.deviceId)?.relayRevokePending).toBe(true)
    expect(access.listDevices()).toEqual([])
    expect(await dispatch({ deviceId: phone.deviceId, op: 'projects.list', params: {} })).toMatchObject({ error: { code: 'unauthorized' } })
    await confirmPairing(current(), phone)
    expect(lookupDevice(phone.deviceId)).toMatchObject({ name: 'My phone', canRead: true, canControl: true, projectIds: null, revokedAt: null, pairedAt: expect.any(Number), relayRevokePending: false, eventSeq: 7 })
    expect(access.listDevices()).toMatchObject([{ id: phone.deviceId, otherRelay: false }])
    expect(await dispatch({ deviceId: phone.deviceId, op: 'projects.list', params: {} })).toMatchObject({ ok: true })
    expect(nextEventSeq(phone.deviceId)).toBe(8)
  })
  it('re-pairs the same phone after resetting the desktop identity', async () => {
    paired(phone); saveSettings({ enabled: true, relay: 'custom', customUrl: URL })
    const { access, current } = managedAccess()
    await access.init(); await tick()
    const oldIdentity = current().deviceId
    await access.resetIdentity(); await tick()
    expect(current().deviceId).not.toBe(oldIdentity)
    expect(lookupDevice(phone.deviceId)?.revokedAt).not.toBeNull()
    expect(current().options.pinnedPeers).toEqual([])
    await confirmPairing(current(), phone)
    expect(access.listDevices()).toMatchObject([{ id: phone.deviceId, pairedAt: expect.any(Number) }])
    await access.retry(); await tick()
    expect(current().options.pinnedPeers).toContainEqual({ deviceId: phone.deviceId, publicKey: phone.publicKey, role: 'phone' })
  })
  it('pairs an existing phone on a custom relay after switching from the default relay', async () => {
    paired(phone)
    const settings = { enabled: true, relay: 'default' as const, customUrl: null }
    getDb().update(schema.remoteDevices).set({ relayUrl: relayUrl(settings) }).where(eq(schema.remoteDevices.id, phone.deviceId)).run()
    saveSettings(settings)
    const { access, current } = managedAccess()
    await access.init(); await tick()
    await access.setSettings({ enabled: true, relay: 'custom', customUrl: URL }); await tick()
    expect(current().options.pinnedPeers).toEqual([])
    expect(access.listDevices()).toMatchObject([{ id: phone.deviceId, otherRelay: true }])
    await confirmPairing(current(), phone)
    expect(lookupDevice(phone.deviceId)).toMatchObject({ relayUrl: URL, publicKey: phone.publicKey, pairedAt: expect.any(Number) })
    expect(access.listDevices()).toMatchObject([{ id: phone.deviceId, otherRelay: false }])
  })
  it('keeps a revoked phone denied when the new pairing confirmation is invalid', async () => {
    paired(phone); localRevoke(phone.deviceId)
    const before = lookupDevice(phone.deviceId)
    const c = client()
    await c.startPairing()
    const qr = parsePairingQr(c.qrText, crypto), initiator = new PairingInitiator(crypto, phone, qr)
    await c.pairing({ v: 1, type: 'pair_forward', pairingId: qr.pairingId, phone: { deviceId: phone.deviceId, publicKey: phone.publicKey, role: 'phone' }, payload: initiator.start() })
    await c.pairing({ v: 1, type: 'pair_confirm', pairingId: qr.pairingId, payload: crypto.encode(crypto.random(64)) })
    expect(lookupDevice(phone.deviceId)).toEqual(before)
    expect(c.requests.at(-1)).toEqual({ type: 'pair_reject', pairingId: qr.pairingId })
  })
  it.each(['Untrusted peer', 'Session not established', 'Invalid frame counter', 'Unexpected handshake message'])('keeps other phones connected after a peer error: %s', async (message) => {
    paired(phone); paired(phone2); saveSettings({ enabled: true, relay: 'custom', customUrl: URL })
    const { access, current } = managedAccess()
    await access.init(); await tick()
    const c = current(); c.session(phone.deviceId); c.session(phone2.deviceId)
    const stop = vi.spyOn(c, 'stop'), start = vi.spyOn(c, 'start')
    for (let i = 0; i < 5; i++) c.error(Error(message))
    c.message(phone2.deviceId, { kind: 'command', requestId: crypto.randomId(), method: 'projects.list', params: {} })
    const task = repo.createTask({ projectId: project.id, title: 'Still connected', description: '' })
    await tick()
    expect(stop).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled()
    expect(access.getStatus().state).toBe('connected')
    expect(c.hasSession(phone2.deviceId)).toBe(true)
    expect(c.messages).toContainEqual({ to: phone2.deviceId, message: expect.objectContaining({ kind: 'response', result: expect.objectContaining({ ok: true }) }) })
    expect(c.messages).toContainEqual({ to: phone2.deviceId, message: expect.objectContaining({ kind: 'event', data: expect.objectContaining({ event: expect.objectContaining({ payload: expect.objectContaining({ id: task.id }) }) }) }) })
  })
  it('preserves healthy sessions on screen unlock and reconnects an unavailable desktop', async () => {
    paired(phone); saveSettings({ enabled: true, relay: 'custom', customUrl: URL })
    const { access, current, clients } = managedAccess()
    await access.init(); await tick()
    const c = current(); c.session(phone.deviceId)
    const stop = vi.spyOn(c, 'stop'), start = vi.spyOn(c, 'start')
    access.wake(); access.wake(); await tick()
    expect(stop).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled()
    expect(clients).toHaveLength(1); expect(c.hasSession(phone.deviceId)).toBe(true)
    c.disconnected(1006)
    access.wake(); await tick()
    expect(stop).toHaveBeenCalledOnce(); expect(clients).toHaveLength(2)
    expect(access.getStatus().state).toBe('connected')
  })
  it('rejects a cancelled pairing claim and never logs QR text, secrets or identity material', async () => {
    const logs = ['log', 'warn', 'error', 'debug', 'info'].map((name) => vi.spyOn(console, name as 'log').mockImplementation(() => {}))
    try {
      const result = vi.fn(), c = client(result), offer = await c.startPairing()
      const qr = parsePairingQr(c.qrText, crypto)
      expect(offer).toEqual({ handle: expect.any(String), qrDataUrl: 'data:image/png;base64,TEST', expiresAt: qr.expiresAt })
      c.cancelPairing(offer.handle)
      await c.pairing({ v: 1, type: 'pair_forward', pairingId: qr.pairingId, phone: { deviceId: phone.deviceId, publicKey: phone.publicKey, role: 'phone' }, payload: 'invalid' })
      expect(c.requests.at(-1)).toMatchObject({ type: 'pair_reject', pairingId: qr.pairingId })
      expect(result).toHaveBeenCalledWith({ handle: offer.handle, result: 'cancelled' }, undefined)
      expect(logs.flatMap((s) => s.mock.calls)).toEqual([])
      expect(JSON.stringify(offer)).not.toContain(qr.pairingSecret)
    } finally { logs.forEach((s) => s.mockRestore()) }
  })
  it('expires offers and reports connection loss', async () => {
    vi.useFakeTimers(); const result = vi.fn(), c = client(result)
    const first = await c.startPairing(); await vi.advanceTimersByTimeAsync(first.expiresAt - Date.now())
    expect(result).toHaveBeenCalledWith({ handle: first.handle, result: 'expired' }, undefined)
    const second = await c.startPairing(); c.disconnected(1006)
    expect(result).toHaveBeenCalledWith({ handle: second.handle, result: 'connection_lost' }, undefined)
  })
  it('denies a removed active phone immediately, retries relay revoke, and preserves denial after reload', async () => {
    paired(phone); paired(phone2); saveSettings({ enabled: true, relay: 'custom', customUrl: URL })
    let c!: FakeClient
    const makeAccess = () => new RemoteAccess(new IdentityStore(dir, secureStorage), class {} as ClientOptions['WebSocket'], { status: vi.fn(), pairing: vi.fn(), devices: vi.fn() }, (options, result, cancel) => { c = new FakeClient(options, result, cancel); c.failRevoke = true; return c })
    let access = makeAccess()
    cleanup.push(() => access.shutdown()); await access.init(); await tick()
    c.session(phone.deviceId); c.session(phone2.deviceId)
    access.removeDevice(phone.deviceId)
    expect(lookupDevice(phone.deviceId)).toMatchObject({ revokedAt: expect.any(Number), relayRevokePending: true })
    expect(await dispatch({ deviceId: phone.deviceId, op: 'projects.list', params: {} })).toMatchObject({ error: { code: 'unauthorized' } })
    expect(access.listDevices().map((d) => d.id)).toEqual([phone2.deviceId])
    c.failRevoke = false; c.reconnect(); await tick()
    expect(lookupDevice(phone.deviceId)?.relayRevokePending).toBe(false)
    access.shutdown(); getDb().$client.close(); initDb(dir)
    expect(lookupDevice(phone.deviceId)?.revokedAt).not.toBeNull()
    access = makeAccess(); await access.init(); expect(c.options.pinnedPeers.map((p) => p.deviceId)).not.toContain(phone.deviceId)
  })
  it('reconnects on wake/network restoration and surfaces terminal closes', async () => {
    saveSettings({ enabled: true, relay: 'custom', customUrl: URL }); const clients: FakeClient[] = []
    const access = new RemoteAccess(new IdentityStore(dir, secureStorage), class {} as ClientOptions['WebSocket'], { status: vi.fn(), pairing: vi.fn(), devices: vi.fn() }, (o, r, cancel) => { const c = new FakeClient(o, r, cancel); clients.push(c); return c })
    cleanup.push(() => access.shutdown()); await access.init(); expect(access.getStatus().state).toBe('connected')
    const identity = clients[0].deviceId
    access.suspend(); expect(clients[0].connected).toBe(false)
    access.wake(); await tick(); expect(clients.at(-1)?.deviceId).toBe(identity)
    access.networkRestored(); await tick(); expect(clients).toHaveLength(3)
    clients.at(-1)!.disconnected(4003); expect(access.getStatus()).toMatchObject({ state: 'error', errorCode: 'identity_revoked' })
    await access.resetIdentity(); expect(clients.at(-1)?.deviceId).not.toBe(identity)
  })
  it('does not revoke phones on a failed list request; reconciles a successful unpair', async () => {
    paired(phone); saveSettings({ enabled: true, relay: 'custom', customUrl: URL }); let c!: FakeClient
    const access = new RemoteAccess(new IdentityStore(dir, secureStorage), class {} as ClientOptions['WebSocket'], { status: vi.fn(), pairing: vi.fn(), devices: vi.fn() }, (o, r, cancel) => { c = new FakeClient(o, r, cancel); c.failList = true; return c })
    cleanup.push(() => access.shutdown()); await access.init(); await tick(); expect(lookupDevice(phone.deviceId)?.revokedAt).toBeNull()
    c.failList = false; c.relayPeers = []; c.reconnect(); await tick(); expect(lookupDevice(phone.deviceId)?.revokedAt).not.toBeNull()
  })
})
describe('generic push notifications', () => {
  it('spaces requests across phones and coalesces each phone to its latest hint', async () => {
    vi.useFakeTimers(); const send = vi.fn().mockResolvedValue(undefined); const q = new PushQueue(send, () => true); cleanup.push(() => q.stop())
    q.enqueue('a', 'first'); q.enqueue('a', 'latest'); q.enqueue('b', 'b1'); await vi.advanceTimersByTimeAsync(0)
    expect(send.mock.calls).toEqual([['a', 'latest']])
    q.enqueue('b', 'b2'); await vi.advanceTimersByTimeAsync(5199); expect(send).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1); expect(send.mock.calls[1]).toEqual(['b', 'b2'])
    q.enqueue('c', 'gone'); q.stop(); await vi.advanceTimersByTimeAsync(6000); expect(send).toHaveBeenCalledTimes(2)
  })
  it('persists random hints per authorized phone and authorizes notifications.get', async () => {
    paired(phone, [project.id]); paired(phone2, [other.id]); const c = client(), b = bridge(c), push = new RemotePush(c, URL, b, undefined, () => false); cleanup.push(() => push.stop())
    const task = repo.createTask({ projectId: project.id, title: 'Private task title', description: 'Secret description' })
    watchTask(task.id, phone.deviceId); watchTask(task.id, phone2.deviceId)
    const reviewed = repo.updateTask(task.id, { column: 'review', runState: 'waiting' }); emit.taskChanged(reviewed); emit.taskChanged(reviewed)
    await tick()
    const records = getDb().select().from(schema.remoteNotifications).all()
    expect(records).toHaveLength(1); expect(records[0]).toMatchObject({ deviceId: phone.deviceId, kind: 'review_requested' })
    const hint = records[0].hint; expect(hint).toMatch(/^[A-Za-z0-9_-]{22}$/)
    const query = (deviceId: string) => dispatch({ deviceId, op: 'notifications.get', params: { hint } })
    expect(await query(phone.deviceId)).toMatchObject({ ok: true, result: { projectId: project.id, taskId: task.id } })
    expect(await query(phone2.deviceId)).toMatchObject({ error: { code: 'not_found' } })
    getDb().update(schema.remoteDevices).set({ projectIds: [] }).where(eq(schema.remoteDevices.id, phone.deviceId)).run()
    expect(await query(phone.deviceId)).toMatchObject({ error: { code: 'not_found' } })
    expect(JSON.stringify(c.requests.filter((r) => r.type === 'push_send'))).not.toContain(task.title)
  })
})

describe('task watches, desktop activity and phone presence', () => {
  const setup = (active: () => boolean = () => false) => {
    paired(phone); paired(phone2)
    const c = client(), b = bridge(c), push = new RemotePush(c, URL, b, undefined, active); cleanup.push(() => push.stop())
    const enqueue = vi.spyOn(push.queue, 'enqueue').mockImplementation(() => {})
    return { c, b, push, enqueue }
  }
  const records = () => getDb().select().from(schema.remoteNotifications).all()
  const watches = () => getDb().select().from(schema.remoteTaskWatches).all()
  const events = (c: FakeClient) => c.messages.filter((m) => m.message.kind === 'event' && m.message.name === 'notification')
  const newTask = (parentId?: string) => repo.createTask({ projectId: project.id, title: 'Task', description: '', ...(parentId ? { parentId } : {}) })
  const review = (id: string) => repo.updateTask(id, { column: 'review', runState: 'waiting' })
  const remote = (op: string, params: Record<string, unknown>, commandId = crypto.randomId()) => dispatch({ deviceId: phone.deviceId, commandId, op, params })

  it('notifies only the phone that created the task remotely; desktop tasks notify nobody', async () => {
    const { enqueue } = setup()
    const commandId = crypto.randomId(), params = { projectId: project.id, title: 'Remote', description: '' }
    const created = await remote('tasks.create', params, commandId)
    expect(await remote('tasks.create', params, commandId)).toEqual(created)
    const task = repo.listTasks(project.id)[0]
    review(tasks.create({ projectId: project.id, title: 'Desktop', description: '' }).id)
    expect(records()).toEqual([])
    review(task.id)
    expect(records()).toMatchObject([{ deviceId: phone.deviceId, taskId: task.id, kind: 'review_requested' }])
    expect(enqueue).toHaveBeenCalledOnce()
  })
  it.each([
    ['tasks.start', {}], ['tasks.requestChanges', { comment: 'Fix' }], ['tasks.steer', { comment: 'Fix' }], ['tasks.resolveConflicts', { mode: 'agent' }]
  ])('watches after a successful remote %s, tolerating an existing watch', async (op, extra) => {
    setup(); const task = newTask()
    for (let i = 0; i < 2; i++) expect(await remote(op, { projectId: project.id, taskId: task.id, ...extra })).toMatchObject({ ok: true })
    expect(watches()).toMatchObject([{ taskId: task.id, deviceId: phone.deviceId }])
  })
  it('does not watch after a failed remote operation', async () => {
    setup(); const task = newTask()
    vi.mocked(startTask).mockImplementationOnce(() => { throw Error('boom') })
    expect(await remote('tasks.start', { projectId: project.id, taskId: task.id })).toMatchObject({ ok: false })
    expect(watches()).toEqual([])
  })
  it('lets nested subtasks inherit watchers', () => {
    setup(); const parent = newTask(); watchTask(parent.id, phone2.deviceId)
    const grandchild = newTask(newTask(parent.id).id)
    review(grandchild.id)
    expect(records()).toMatchObject([{ deviceId: phone2.deviceId, taskId: grandchild.id }])
  })
  it('attributes chat tasks only to the turn started by a remote chat.send', () => {
    setup(); const remoteTask = newTask(), desktopTask = newTask()
    setChatOrigin('remote-turn', phone.deviceId)
    watchChatTask('remote-turn', remoteTask.id); watchChatTask('desktop-turn', desktopTask.id)
    expect(watches()).toMatchObject([{ taskId: remoteTask.id, deviceId: phone.deviceId }])
    clearChatOrigin('remote-turn'); watchChatTask('remote-turn', desktopTask.id)
    expect(watches()).toHaveLength(1)
  })
  it('records the assistant message of a remote chat.send as the turn origin', async () => {
    setup()
    const send = vi.spyOn(chat, 'send').mockReturnValue({ conversationId: 'c', conversations: [], messages: [], activeMessageId: 'turn', activeConversationId: 'c' })
    cleanup.push(() => { send.mockRestore(); clearChatOrigin('turn') })
    expect(await remote('chat.send', { projectId: project.id, content: 'Create a task' })).toMatchObject({ ok: true })
    const task = newTask(); watchChatTask('turn', task.id)
    expect(watches()).toMatchObject([{ taskId: task.id, deviceId: phone.deviceId }])
  })
  it('notifies input_required once on the transition to needs_input', () => {
    setup(); const task = newTask(); watchTask(task.id, phone.deviceId)
    repo.updateTask(task.id, { runState: 'needs_input' }); repo.updateTask(task.id, { statusText: 'Question?' })
    expect(records()).toMatchObject([{ kind: 'input_required' }])
  })
  it('drops transitions while the desktop user is active and never sends them later', async () => {
    let active = true
    const { c, enqueue } = setup(() => active); c.session(phone.deviceId)
    const task = newTask(); watchTask(task.id, phone.deviceId); watchTask(task.id, phone2.deviceId)
    review(task.id); await tick()
    active = false; repo.updateTask(task.id, { statusText: 'Still waiting' }); await tick()
    expect(records()).toEqual([]); expect(events(c)).toEqual([]); expect(enqueue).not.toHaveBeenCalled()
  })
  it.each([undefined, true, false])('routes by phone presence (foreground: %s) with a live session', async (foreground) => {
    const { c, enqueue } = setup(); c.session(phone.deviceId)
    if (foreground !== undefined) {
      expect(await dispatch({ deviceId: phone.deviceId, op: 'notifications.presence', params: { foreground } })).toEqual({ ok: true, result: { foreground } })
    }
    expect(getDb().select().from(schema.remoteCommands).all()).toEqual([])
    const task = newTask(); watchTask(task.id, phone.deviceId); review(task.id); await tick()
    expect(events(c)).toHaveLength(foreground === false ? 0 : 1)
    expect(enqueue).toHaveBeenCalledTimes(foreground === false ? 1 : 0)
  })
  it.each(['drop', 'new session', 'disconnect', 'revoke'])('forgets presence on %s', (how) => {
    const { c, b } = setup(); c.session(phone.deviceId); setPhoneForeground(phone.deviceId, false)
    if (how === 'drop') b.drop(phone.deviceId)
    else if (how === 'new session') c.session(phone.deviceId)
    else if (how === 'disconnect') c.disconnected(1006)
    else localRevoke(phone.deviceId)
    expect(isPhoneBackgrounded(phone.deviceId)).toBe(false)
  })
  it('removes watches with their task, project or revoked device', () => {
    setup(); const task = newTask(), kept = newTask()
    const foreign = repo.createTask({ projectId: other.id, title: 'Other', description: '' })
    for (const id of [task.id, kept.id, foreign.id]) { watchTask(id, phone.deviceId); watchTask(id, phone2.deviceId) }
    watchTask(task.id, phone.deviceId); expect(watches()).toHaveLength(6)
    repo.removeTask(task.id); repo.removeProject(other.id); expect(watches()).toHaveLength(2)
    localRevoke(phone.deviceId); expect(watches()).toMatchObject([{ taskId: kept.id, deviceId: phone2.deviceId }])
    watchTask(kept.id, phone.deviceId); watchTask(task.id, phone2.deviceId)
    expect(watches()).toHaveLength(1)
    emit.taskRemoved(kept.id, project.id); expect(watches()).toEqual([])
  })
})

// Socket transport fake: use the actual vendored pairing/session/encryption and
// application bridge, while keeping the test independent of listening ports.
function memoryRelay() {
  const sockets = new Map<string, Socket>()
  const links = new Map<string, string>()
  const offers = new Map<string, { desktop: Socket; tokenHash: string; phone?: Socket }>()
  const revoked = new Set<string>()
  class Socket {
    readyState = 0
    bufferedAmount = 0
    peer!: Peer
    nonce = crypto.encode(crypto.random(32))
    private listeners = new Map<string, ((event: any) => void)[]>()
    constructor(_url: string) { queueMicrotask(() => { this.readyState = 1; this.fire('open', {}) }) }
    addEventListener(event: string, listener: (event: any) => void) { this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]) }
    fire(name: string, event: unknown) { for (const fn of this.listeners.get(name) ?? []) fn(event) }
    deliver(message: ServerMessage) { const data = JSON.stringify(ServerMessage.parse(message)); queueMicrotask(() => { if (this.readyState === 1) this.fire('message', { data }) }) }
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      if (sockets.get(this.peer?.deviceId) === this) sockets.delete(this.peer.deviceId)
      queueMicrotask(() => this.fire('close', { code }))
    }
    send(frame: string) {
      const m = ClientMessage.parse(JSON.parse(frame))
      const ack = (status: 'ok' | 'delivered' | 'not_delivered' = 'ok') => this.deliver({ v: 1, type: 'ack', replyTo: m.id, status })
      if (m.type === 'hello') {
        this.peer = { deviceId: m.deviceId, publicKey: m.publicKey, role: m.role }
        this.deliver({ v: 1, type: 'challenge', replyTo: m.id, nonce: this.nonce, origin: 'https://relay.example.com' })
      } else if (m.type === 'auth') {
        crypto.verify(this.peer.publicKey, authTranscript(this.nonce, 'https://relay.example.com', this.peer.deviceId, this.peer.role), m.signature)
        if (revoked.has(this.peer.deviceId)) { this.close(4003); return }
        sockets.get(this.peer.deviceId)?.close(4001); sockets.set(this.peer.deviceId, this)
        this.deliver({ v: 1, type: 'auth_ok', replyTo: m.id, peers: [] })
        for (const [phoneId, desktopId] of links) {
          if (this.peer.deviceId === phoneId || this.peer.deviceId === desktopId) sockets.get(phoneId)?.deliver({ v: 1, type: 'presence', desktopId, online: sockets.has(desktopId) })
        }
      } else if (m.type === 'pair_offer_create') {
        offers.set(m.pairingId, { desktop: this, tokenHash: m.tokenHash }); ack()
      } else if (m.type === 'pair_claim') {
        const offer = offers.get(m.pairingId)!
        expect(crypto.hash(crypto.decode(m.token))).toBe(offer.tokenHash)
        offer.phone = this; offer.desktop.deliver({ v: 1, type: 'pair_forward', pairingId: m.pairingId, phone: this.peer, payload: m.payload }); ack()
      } else if (m.type === 'pair_reply' || m.type === 'pair_confirm') {
        const offer = offers.get(m.pairingId)!
        const target = m.type === 'pair_reply' ? offer.phone! : offer.desktop
        target.deliver({ v: 1, type: m.type, pairingId: m.pairingId, payload: m.payload }); ack()
      } else if (m.type === 'pair_complete') {
        const offer = offers.get(m.pairingId)!, phone = offer.phone!
        links.set(phone.peer.deviceId, this.peer.deviceId)
        this.deliver({ v: 1, type: 'pair_complete', pairingId: m.pairingId, peer: phone.peer })
        phone.deliver({ v: 1, type: 'pair_complete', pairingId: m.pairingId, peer: this.peer })
        phone.deliver({ v: 1, type: 'presence', desktopId: this.peer.deviceId, online: true }); ack()
      } else if (m.type === 'send') {
        const target = sockets.get(m.to)
        if (target && !revoked.has(this.peer.deviceId)) { target.deliver({ v: 1, type: 'deliver', from: this.peer.deviceId, payload: m.payload }); ack('delivered') }
        else ack('not_delivered')
      } else if (m.type === 'revoke_device') {
        revoked.add(m.deviceId); links.delete(m.deviceId); sockets.get(m.deviceId)?.close(4003); ack()
      } else if (m.type === 'list_devices') {
        this.deliver({ v: 1, type: 'devices', replyTo: m.id, devices: [...links].filter(([, d]) => d === this.peer.deviceId).map(([id]) => sockets.get(id)?.peer).filter((p): p is Peer => !!p) })
      } else ack()
    }
  }
  return Socket
}
it('pairs two phones over actual E2E sessions, reconnects after restart, executes commands and revokes active access', async () => {
  const logs = ['log', 'warn', 'error', 'debug', 'info'].map((name) => vi.spyOn(console, name as 'log').mockImplementation(() => {}))
  cleanup.push(() => logs.forEach((s) => s.mockRestore()))
  const WebSocket = memoryRelay()
  let qrText = ''
  const makeDesktop = () => {
    const c = new PairingClient({ url: URL, crypto, identity: desktop, WebSocket,
      pinnedPeers: [phone, phone2].filter((p) => lookupDevice(p.deviceId)?.pairedAt && !lookupDevice(p.deviceId)?.revokedAt).map((p) => ({ deviceId: p.deviceId, publicKey: p.publicKey, role: 'phone' })),
      onPin: (p) => persistPin(p, URL)
    }, (_result, id) => { if (id) completePin(id) }, () => {}, async (text) => { qrText = text; return 'data:image/png;base64,TEST' })
    const b = new RemoteBridge(c, URL, () => {})
    cleanup.push(() => { b.stop(); c.stop() }); c.on('error', () => {}); c.start(); return { c, b }
  }
  const makePhone = (identity: Identity, pinnedPeers: Peer[] = []) => {
    const pins: Peer[] = []
    const c = new PhoneRelayClient({ url: URL, crypto, identity, WebSocket, pinnedPeers, onPin: (p) => { pins.push(p) } })
    c.on('error', () => {}); c.start(); cleanup.push(() => c.stop()); return { c, pins }
  }
  let d = makeDesktop(), p = makePhone(phone)
  await tick(); expect(d.c.connected && p.c.connected).toBe(true)
  await d.c.startPairing(); await p.c.pair(qrText); await tick()
  expect(d.c.hasSession(phone.deviceId)).toBe(true)
  expect(lookupDevice(phone.deviceId)).toMatchObject({ pairedAt: expect.any(Number), publicKey: phone.publicKey })
  const requestId = crypto.randomId(), params = { projectId: project.id, title: 'Encrypted task', description: '' }
  const first = await p.c.command(desktop.deviceId, 'tasks.create', params, requestId)
  expect(first).toMatchObject({ ok: true, result: { title: 'Encrypted task' } })
  expect(await p.c.command(desktop.deviceId, 'tasks.create', params, requestId)).toEqual(first)
  const task = repo.listTasks(project.id)[0]
  await p.c.command(desktop.deviceId, 'tasks.start', { projectId: project.id, taskId: task.id }); expect(startTask).toHaveBeenCalledOnce()
  const pins = p.pins
  p.c.stop(); d.b.stop(); d.c.stop(); await tick(); getDb().$client.close(); initDb(dir)
  d = makeDesktop(); p = makePhone(phone, pins); await tick(); expect(d.c.hasSession(phone.deviceId)).toBe(true)
  const second = makePhone(phone2); await tick(); await d.c.startPairing(); await second.c.pair(qrText); await tick()
  expect(d.c.hasSession(phone2.deviceId)).toBe(true)
  const closed = vi.fn(); p.c.on('disconnected', closed)
  localRevoke(phone.deviceId); d.b.drop(phone.deviceId); d.c.forgetPeer(phone.deviceId); await d.c.revokeDevice(phone.deviceId); await tick()
  expect(closed).toHaveBeenCalledWith(4003)
  expect(await second.c.command(desktop.deviceId, 'tasks.list', { projectId: project.id })).toMatchObject({ ok: true, result: [{ id: task.id }] })
  expect(repo.listTasks(project.id)).toHaveLength(1)
  expect(logs.flatMap((s) => s.mock.calls)).toEqual([])
})

describe('phone image uploads', () => {
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('base64url')
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3])
  const cmd = (images: unknown, method = 'tasks.create') => ({ kind: 'command' as const, requestId: crypto.randomId(), method, params: { prompt: 'x', images } })
  const ref = (b: Uint8Array, size = b.length) => [{ name: 'a.png', mimeType: 'image/png', upload: { sha256: sha(b), size } }]
  const setup = () => {
    paired(phone); const c = client(); const execute = vi.fn(async () => ({ ok: true as const, result: 1 }))
    const b = bridge(c, execute); c.session(phone.deviceId)
    const reply = (id: string) => c.messages.find((m) => m.message.kind === 'response' && (m.message as { requestId: string }).requestId === id)?.message as { result: RemoteResponse } | undefined
    return { c, b, execute, reply }
  }
  it('replaces upload refs with bytes, without mutating input', async () => {
    const { c, execute } = setup(); const m = cmd(ref(png)); const before = JSON.stringify(m.params)
    c.transfer(phone.deviceId, 'image/png', png); c.message(phone.deviceId, m); await tick()
    const params = (execute.mock.calls[0] as unknown as [{ params: { images: Record<string, unknown>[] } }])[0].params
    expect(params.images[0]).toEqual({ name: 'a.png', mimeType: 'image/png', data: png })
    expect(params.images[0].data).toBeInstanceOf(Uint8Array); expect('upload' in params.images[0]).toBe(false)
    expect(JSON.stringify(m.params)).toBe(before)
  })
  it('resolves a JSON params transfer and then its image refs before dispatch', async () => {
    const { c, execute } = setup()
    const round = { questions: [{ question: '字'.repeat(60_000), recommendation: '字'.repeat(10_000) }], answers: ['字'.repeat(10_000)] }
    const draft = { projectId: project.id, sessionId: 'grill-session', title: 'Draft', description: 'draft', rounds: Array(50).fill(round) }
    const json = Buffer.from(JSON.stringify({ ...draft, images: ref(png) }))
    expect(json.length).toBeGreaterThan(8 * 1024 * 1024)
    c.transfer(phone.deviceId, 'application/json', json); c.transfer(phone.deviceId, 'image/png', png)
    c.message(phone.deviceId, { kind: 'command', requestId: crypto.randomId(), method: 'grill.next', params: { transferred: { sha256: sha(json), size: json.length, mime: 'application/json' } } }); await tick()
    const params = (execute.mock.calls[0] as unknown as [{ params: { rounds: (typeof round)[]; images: Record<string, unknown>[] } }])[0].params
    expect(params.rounds).toHaveLength(50)
    expect(params.rounds[49]).toEqual(round)
    expect(params.images[0]).toEqual({ name: 'a.png', mimeType: 'image/png', data: png })
  })
  it('dispatches transferred grill params when their images fill the image cache', async () => {
    const { c, execute, reply } = setup()
    const images = Array.from({ length: 6 }, (_, index) => {
      const data = new Uint8Array(MAX_ATTACHMENT_BYTES)
      data.set(png)
      data[data.length - 1] = index
      c.transfer(phone.deviceId, 'image/png', data)
      return { name: `image-${index}.png`, mimeType: 'image/png', upload: { sha256: sha(data), size: data.length } }
    })
    const draft = { projectId: project.id, sessionId: 'grill-session', title: 'Draft', description: '字'.repeat(100_000), rounds: [] }
    const json = Buffer.from(JSON.stringify({ ...draft, images }))
    const requestId = crypto.randomId()
    c.transfer(phone.deviceId, 'application/json', json)
    vi.useFakeTimers()
    c.message(phone.deviceId, {
      kind: 'command', requestId, method: 'grill.next',
      params: { transferred: { sha256: sha(json), size: json.length, mime: 'application/json' } }
    })
    await vi.advanceTimersByTimeAsync(30_001)
    expect(reply(requestId)?.result).toEqual({ ok: true, result: 1 })
    const { params } = (execute.mock.calls[0] as unknown as [{ params: typeof draft & {
      images: { name: string; mimeType: string; data: Uint8Array }[]
    } }])[0]
    const { images: resolved, ...receivedDraft } = params
    expect(receivedDraft).toEqual(draft)
    expect(resolved.map(({ name, mimeType, data }) => ({ name, mimeType, upload: { sha256: sha(data), size: data.length } }))).toEqual(images)
  })
  it('does not resolve a transfer delivered with a different type', async () => {
    const inbox = new UploadInbox()
    const json = Buffer.from('{"a":1}')
    inbox.accept('d', 'image/png', json)
    await expect(inbox.resolveGrillParams('d', { transferred: { sha256: sha(json), size: json.length, mime: 'application/json' } }, 10)).rejects.toMatchObject({ code: 'upload_missing' })
    const other = Buffer.from('{"a":2}'); inbox.accept('d', 'application/json', other)
    await expect(inbox.resolveParams('d', { images: [{ upload: { sha256: sha(other), size: other.length } }] }, 10)).rejects.toMatchObject({ code: 'upload_missing' })
    const late = Buffer.from('{"a":3}')
    const pending = inbox.resolveGrillParams('d', { transferred: { sha256: sha(late), size: late.length, mime: 'application/json' } }, 50).catch((e) => e)
    inbox.accept('d', 'image/png', late)
    expect(await pending).toMatchObject({ code: 'upload_missing' })
  })
  it('resolves image references inside a transferred grill draft', async () => {
    const { c, execute } = setup()
    const description = '漢'.repeat(60_000)
    const bytes = Buffer.from(JSON.stringify({ projectId: 'project', sessionId: 'session', title: 'Draft', description, rounds: [], images: ref(png) }))
    c.transfer(phone.deviceId, 'image/png', png)
    c.transfer(phone.deviceId, 'application/json', bytes)
    c.message(phone.deviceId, { kind: 'command', requestId: crypto.randomId(), method: 'grill.next', params: { transferred: { sha256: sha(bytes), size: bytes.length, mime: 'application/json' } } })
    await tick()
    expect(execute).toHaveBeenCalledOnce()
    const request = (execute.mock.calls[0] as unknown as [{ op: string; params: { description: string; images: unknown[] } }])[0]
    expect(request.op).toBe('grill.next')
    expect(request.params.description).toBe(description)
    expect(request.params.images).toEqual([{ name: 'a.png', mimeType: 'image/png', data: png }])
  })
  it('waits for a late transfer', async () => {
    const { c, execute } = setup()
    c.message(phone.deviceId, cmd(ref(png))); await tick(); expect(execute).not.toHaveBeenCalled()
    c.transfer(phone.deviceId, 'image/png', png); await tick(); expect(execute).toHaveBeenCalledOnce()
  })
  it('answers upload_missing after 30s', async () => {
    const { c, execute, reply } = setup(); vi.useFakeTimers(); const m = cmd(ref(png))
    c.message(phone.deviceId, m); await vi.advanceTimersByTimeAsync(30_001); vi.useRealTimers(); await tick()
    expect(execute).not.toHaveBeenCalled()
    expect(reply(m.requestId)?.result).toMatchObject({ ok: false, error: { code: 'upload_missing', message: 'Attachment upload did not arrive. Try again.' } })
  })
  it('rejects size mismatch and bad refs as invalid_request', async () => {
    const { c, execute, reply } = setup(); c.transfer(phone.deviceId, 'image/png', png)
    const a = cmd(ref(png, png.length + 1)), b = cmd([{ name: 'a', mimeType: 'image/png', upload: { sha256: 'short', size: 1 } }])
    c.message(phone.deviceId, a); c.message(phone.deviceId, b); await tick()
    expect(reply(a.requestId)?.result).toMatchObject({ error: { code: 'invalid_request' } })
    expect(reply(b.requestId)?.result).toMatchObject({ error: { code: 'invalid_request' } }); expect(execute).not.toHaveBeenCalled()
  })
  it('ignores non-image and oversize transfers', async () => {
    const { c, execute, reply } = setup(); vi.useFakeTimers()
    const big = new Uint8Array(10 * 1024 * 1024 + 1), pdf = new Uint8Array([1, 2])
    c.transfer(phone.deviceId, 'image/png', big); c.transfer(phone.deviceId, 'application/pdf', pdf)
    const a = cmd(ref(pdf)), b = cmd([{ name: 'a', mimeType: 'image/png', upload: { sha256: sha(big), size: 1 } }])
    c.message(phone.deviceId, a); c.message(phone.deviceId, b); await vi.advanceTimersByTimeAsync(30_001); vi.useRealTimers(); await tick()
    expect(reply(a.requestId)?.result).toMatchObject({ error: { code: 'upload_missing' } })
    expect(reply(b.requestId)?.result).toMatchObject({ error: { code: 'upload_missing' } }); expect(execute).not.toHaveBeenCalled()
  })
  it('ignores transfers from unpaired and revoked devices', async () => {
    const { c, execute, reply } = setup()
    // Unpaired device sends transfer, then gets paired without c.session() (no drop()).
    c.transfer(phone2.deviceId, 'image/png', png)
    paired(phone2)
    vi.useFakeTimers()
    const a = cmd(ref(png)); c.message(phone2.deviceId, a)
    await vi.advanceTimersByTimeAsync(30_001); vi.useRealTimers(); await tick()
    expect(reply(a.requestId)?.result).toMatchObject({ ok: false, error: { code: 'upload_missing' } })
    // Revoked device sends transfer, then gets re-allowed without c.session().
    const png2 = new Uint8Array([137, 80, 78, 71, 4, 5, 6])
    localRevoke(phone2.deviceId)
    c.transfer(phone2.deviceId, 'image/png', png2)
    getDb().update(schema.remoteDevices).set({ revokedAt: null }).where(eq(schema.remoteDevices.id, phone2.deviceId)).run()
    vi.useFakeTimers()
    const b = cmd(ref(png2)); c.message(phone2.deviceId, b)
    await vi.advanceTimersByTimeAsync(30_001); vi.useRealTimers(); await tick()
    expect(reply(b.requestId)?.result).toMatchObject({ ok: false, error: { code: 'upload_missing' } })
    expect(execute).not.toHaveBeenCalled()
  })
  it('reuses an upload on retry and clears stored uploads on disconnect', async () => {
    const { c, execute, reply } = setup(); paired(phone2)
    c.transfer(phone.deviceId, 'image/png', png); c.transfer(phone2.deviceId, 'image/png', png)
    const m = cmd(ref(png)); c.message(phone.deviceId, m); await tick(); c.message(phone.deviceId, m); await tick()
    expect(execute).toHaveBeenCalledTimes(2)
    // Disconnect clears uploads without calling c.session() (including phone2 which has no subscription).
    c.disconnected(1006); vi.useFakeTimers()
    const after1 = cmd(ref(png)), after2 = cmd(ref(png))
    c.message(phone.deviceId, after1); c.message(phone2.deviceId, after2)
    await vi.advanceTimersByTimeAsync(30_001); vi.useRealTimers(); await tick()
    expect(reply(after1.requestId)?.result).toMatchObject({ ok: false, error: { code: 'upload_missing' } })
    expect(reply(after2.requestId)?.result).toMatchObject({ ok: false, error: { code: 'upload_missing' } })
    expect(execute).toHaveBeenCalledTimes(2)
  })
  it('rejects pending waiters on disconnect', async () => {
    const { c, reply } = setup(); const m = cmd(ref(png)); c.message(phone.deviceId, m); await tick()
    expect(reply(m.requestId)).toBeUndefined(); c.disconnected(1006); await tick(); expect(reply(m.requestId)?.result).toMatchObject({ error: { code: 'upload_missing' } })
  })
  it('clears pending waiters on stop and skips execution when stopped or revoked mid-resolution', async () => {
    const { c, b, execute, reply } = setup(); vi.useFakeTimers()
    const m = cmd(ref(png)); c.message(phone.deviceId, m)
    expect(vi.getTimerCount()).toBe(1)
    b.stop()
    expect(vi.getTimerCount()).toBe(0)
    c.transfer(phone.deviceId, 'image/png', png); await vi.advanceTimersByTimeAsync(30_001); vi.useRealTimers(); await tick()
    expect(execute).not.toHaveBeenCalled(); expect(reply(m.requestId)).toBeUndefined()
    // Stale-dispatch guard when stop() or revocation races with a resolving transfer microtask.
    const c2 = client(), exec2 = vi.fn(async () => ({ ok: true as const, result: 1 })), b2 = bridge(c2, exec2); c2.session(phone.deviceId)
    c2.message(phone.deviceId, cmd(ref(png))); await tick()
    c2.transfer(phone.deviceId, 'image/png', png); b2.stop(); await tick()
    expect(exec2).not.toHaveBeenCalled(); expect(c2.messages.filter((r) => r.message.kind === 'response')).toEqual([])
  })
  it('returns invalid_request for sibling size mismatch and does not leak waiters past MAX_WAITERS', async () => {
    const { c, execute, reply } = setup()
    const stored = new Uint8Array([9, 8, 7]), missingA = new Uint8Array([4, 5, 6]), lateBad = new Uint8Array([1, 1, 1]), lateGood = new Uint8Array([2, 2, 2])
    c.transfer(phone.deviceId, 'image/png', stored)
    for (let i = 0; i < 11; i++) {
      const badSize = cmd([...ref(missingA), ...ref(stored, stored.length + 1)])
      c.message(phone.deviceId, badSize); await tick()
      expect(reply(badSize.requestId)?.result).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
      const badSha = cmd([...ref(missingA), { name: 'b', mimeType: 'image/png', upload: { sha256: 'bad', size: 1 } }])
      c.message(phone.deviceId, badSha); await tick()
      expect(reply(badSha.requestId)?.result).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    }
    // Async sibling cancellation: earlier image waiting, later sibling arrives late with wrong size.
    const asyncBad = cmd([...ref(missingA), ...ref(lateBad, lateBad.length + 1)])
    c.message(phone.deviceId, asyncBad); await tick()
    c.transfer(phone.deviceId, 'image/png', lateBad); await tick()
    expect(reply(asyncBad.requestId)?.result).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    // Subsequent late-arrival command still succeeds with no exhausted waiter slots.
    const late = cmd([...ref(png), ...ref(lateGood)])
    c.message(phone.deviceId, late); await tick(); expect(execute).not.toHaveBeenCalled()
    c.transfer(phone.deviceId, 'image/png', png); c.transfer(phone.deviceId, 'image/png', lateGood); await tick()
    expect(execute).toHaveBeenCalledOnce()
    expect(reply(late.requestId)?.result).toEqual({ ok: true, result: 1 })
  })
  it('scopes uploads per device and clears them on drop', async () => {
    paired(phone); paired(phone2); const c = client(); const execute = vi.fn(async () => ({ ok: true as const, result: 1 }))
    const b = bridge(c, execute); c.session(phone.deviceId); c.session(phone2.deviceId)
    c.transfer(phone.deviceId, 'image/png', png); vi.useFakeTimers()
    const other = cmd(ref(png)); c.message(phone2.deviceId, other); await vi.advanceTimersByTimeAsync(30_001); vi.useRealTimers(); await tick()
    expect(execute).not.toHaveBeenCalled()
    b.drop(phone.deviceId); vi.useFakeTimers(); c.message(phone.deviceId, cmd(ref(png))); await vi.advanceTimersByTimeAsync(30_001); vi.useRealTimers(); await tick()
    expect(execute).not.toHaveBeenCalled()
  })
  it('passes commands without uploads unchanged', async () => {
    const { c, execute } = setup(); const m = { kind: 'command' as const, requestId: crypto.randomId(), method: 'tasks.create', params: { prompt: 'x', images: [{ name: 'a', mimeType: 'image/png', data: png }] } }
    c.message(phone.deviceId, m); await tick()
    expect((execute.mock.calls[0] as unknown as [{ params: unknown }])[0].params).toBe(m.params)
  })
})

describe('UploadInbox limits', () => {
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('base64url')
  const img = (n: number, size = 4) => { const b = new Uint8Array(size); new DataView(b.buffer).setUint32(0, n); return b }
  it('expires entries after 5 minutes', async () => {
    let t = 0; const inbox = new UploadInbox(() => t), b = img(1)
    inbox.accept('d', 'image/png', b); t = 4 * 60_000; await expect(inbox.take('d', sha(b), 4, 10)).resolves.toEqual(b)
    t = 5 * 60_000 + 1; await expect(inbox.take('d', sha(b), 4, 10)).rejects.toMatchObject({ code: 'upload_missing' })
  })
  it('evicts oldest beyond 20 entries per device', async () => {
    const inbox = new UploadInbox(); for (let i = 0; i < 21; i++) inbox.accept('d', 'image/png', img(i))
    await expect(inbox.take('d', sha(img(0)), 4, 10)).rejects.toMatchObject({ code: 'upload_missing' })
    await expect(inbox.take('d', sha(img(1)), 4, 10)).resolves.toBeDefined()
    await expect(inbox.take('d', sha(img(20)), 4, 10)).resolves.toBeDefined()
  })
  it('resolves params transferred as application/json and rejects bad references', async () => {
    const inbox = new UploadInbox()
    const body = Buffer.from(JSON.stringify({ title: 't', description: 'x'.repeat(200 * 1024) }))
    const ref = { sha256: sha(body), size: body.length, mime: 'application/json' }
    inbox.accept('d', 'application/json', body)
    await expect(inbox.resolveGrillParams('d', { transferred: ref })).resolves.toEqual({ title: 't', description: 'x'.repeat(200 * 1024) })
    await expect(inbox.resolveGrillParams('d', { transferred: { ...ref, mime: 'image/png' } })).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(inbox.resolveGrillParams('d', { transferred: ref, extra: 1 })).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(inbox.resolveGrillParams('other', { transferred: ref }, 10)).rejects.toMatchObject({ code: 'upload_missing' })
    const bad = Buffer.from('{nope'); inbox.accept('d', 'application/json', bad)
    await expect(inbox.resolveGrillParams('d', { transferred: { sha256: sha(bad), size: bad.length, mime: 'application/json' } })).rejects.toMatchObject({ code: 'invalid_request' })
  })
  it('evicts oldest beyond 60 MB per device', async () => {
    const inbox = new UploadInbox(), mb = 10 * 1024 * 1024
    for (let i = 0; i < 7; i++) inbox.accept('d', 'image/png', img(i, mb))
    await expect(inbox.take('d', sha(img(0, mb)), mb, 10)).rejects.toMatchObject({ code: 'upload_missing' })
    await expect(inbox.take('d', sha(img(6, mb)), mb, 10)).resolves.toBeDefined()
  })
  it('caps pending waiters at 10 per device and clear rejects them across devices', async () => {
    const inbox = new UploadInbox(), pending = Array.from({ length: 10 }, (_, i) => inbox.take('d', sha(img(i)), 4, 60_000).catch((e) => e))
    await expect(inbox.take('d', sha(img(99)), 4, 60_000)).rejects.toMatchObject({ code: 'upload_missing' })
    inbox.clear('d'); expect((await Promise.all(pending)).every((e) => e.code === 'upload_missing')).toBe(true)
    inbox.accept('a', 'image/png', img(1)); inbox.accept('b', 'image/png', img(2))
    const waitB = inbox.take('b', sha(img(3)), 4, 60_000).catch((e) => e)
    inbox.clear()
    expect((await waitB).code).toBe('upload_missing')
    await expect(inbox.take('a', sha(img(1)), 4, 10)).rejects.toMatchObject({ code: 'upload_missing' })
    await expect(inbox.take('b', sha(img(2)), 4, 10)).rejects.toMatchObject({ code: 'upload_missing' })
  })
  it('cancels sibling waiter timers without masking size-mismatch invalid_request', async () => {
    vi.useFakeTimers()
    const inbox = new UploadInbox(), missing = img(1), lateBad = img(2)
    const p = inbox.resolveParams('d', {
      images: [
        { name: 'a.png', mimeType: 'image/png', upload: { sha256: sha(missing), size: 4 } },
        { name: 'b.png', mimeType: 'image/png', upload: { sha256: sha(lateBad), size: 9 } }
      ]
    })
    expect(vi.getTimerCount()).toBe(2)
    inbox.accept('d', 'image/png', lateBad)
    await expect(p).rejects.toMatchObject({ code: 'invalid_request' })
    expect(vi.getTimerCount()).toBe(0)
  })
})
