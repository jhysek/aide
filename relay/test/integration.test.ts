import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCrypto, parsePairingQr, type CryptoSuite } from '../src/crypto/index.js';
import { DesktopRelayClient, PhoneRelayClient, RelayClient, type ClientOptions } from '../src/client/index.js';
import { createRelayServer, createLogger } from '../src/server/index.js';
import { LIMITS, CLOSE, authTranscript, type ServerMessage } from '../src/protocol/index.js';
import type { Notification, PushProvider } from '../src/server/push.js';
import type { PushRegistration } from '../src/server/store.js';

async function until(condition: () => boolean, timeout = 8000): Promise<void> {
  const end = Date.now() + timeout;
  while (!condition()) { if (Date.now() > end) throw Error('Condition timed out'); await new Promise(resolve => setTimeout(resolve,10)); }
}
async function freePort(): Promise<number> {
  const server = createServer(); await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve())); return port;
}
let crypto: CryptoSuite, directory: string, databasePath: string, url: string, origin: string, port: number;
let server: Awaited<ReturnType<typeof createRelayServer>> | undefined;
let clients: RelayClient[], logs: string, now: number;
let pushes: { registration: PushRegistration; notification: Notification }[];
let pushResult: 'sent' | 'invalid' | 'unavailable';
let wirePayloads: string[];
let pushGate: Promise<void> | undefined;
const provider: PushProvider = { async send(registration, notification) { pushes.push({ registration, notification }); await pushGate; return pushResult; } };
async function startServer(heartbeatMs = 1000) {
  server = await createRelayServer({ databasePath, publicOrigin: origin, now: () => now, heartbeatMs,
    logger: createLogger('debug',{ write(chunk: string) { logs += chunk; } }), push: provider });
  await server.listen(port);
}
function makeClient(role: 'desktop', noPong?: boolean): DesktopRelayClient;
function makeClient(role: 'phone', noPong?: boolean): PhoneRelayClient;
function makeClient(role: 'desktop' | 'phone', noPong = false) {
  class RecordingSocket extends WebSocket {
    constructor(url: string) { super(url, { autoPong: !noPong }); }
    override send(data: string) {
      const frame = JSON.parse(data); if (frame.type === 'send') wirePayloads.push(frame.payload); super.send(data);
    }
  }
  const options: ClientOptions = { url, crypto, identity: crypto.identity(), WebSocket: RecordingSocket as unknown as ClientOptions['WebSocket'],
    pinnedPeers: [], onPin() {}, now: () => now, reconnectBaseMs: 20, requestTimeoutMs: 2000 };
  const client = role === 'desktop' ? new DesktopRelayClient(options) : new PhoneRelayClient(options);
  clients.push(client); client.start(); return client;
}
async function pair(desktop: DesktopRelayClient, phone: PhoneRelayClient) {
  await until(() => desktop.connected && phone.connected);
  const qr = await desktop.createPairingOffer(); await phone.pair(qr);
  await until(() => desktop.hasSession(phone.deviceId) && phone.hasSession(desktop.deviceId)); return qr;
}
async function rawAuthenticated(identity = crypto.identity(), role: 'desktop' | 'phone' = 'desktop') {
  const ws = new WebSocket(url), messages: ServerMessage[] = [], closes: number[] = [];
  ws.on('error',() => {}); ws.on('close', code => closes.push(code));
  ws.on('message', data => {
    const message = JSON.parse(data.toString()) as ServerMessage; messages.push(message);
    if (message.type === 'challenge') ws.send(JSON.stringify({ v: 1, type: 'auth', id: crypto.randomId(), signature: crypto.sign(identity, authTranscript(message.nonce,origin,identity.deviceId,role)) }));
  });
  await new Promise<void>(resolve => ws.on('open',resolve));
  ws.send(JSON.stringify({ v: 1, type: 'hello', id: crypto.randomId(), role, deviceId: identity.deviceId, publicKey: identity.publicKey, versions: [1], clientVersion: 'test' }));
  await until(() => messages.some(m => m.type === 'auth_ok' || m.type === 'error'));
  return { ws, messages, closes };
}
beforeEach(async () => {
  crypto = await createCrypto(); directory = await mkdtemp(join(tmpdir(),'aide-relay-')); databasePath = join(directory,'relay.sqlite');
  port = await freePort(); origin = `http://127.0.0.1:${port}`; url = `ws://127.0.0.1:${port}/v1/ws`;
  clients = []; logs = ''; pushes = []; wirePayloads = []; pushResult = 'sent'; pushGate = undefined; now = Date.now(); await startServer();
});
afterEach(async () => {
  for (const client of clients ?? []) client.stop(); await server?.close(); server = undefined;
  if (directory) await rm(directory,{ recursive: true, force: true });
});

describe('real WebSocket relay and SQLite persistence', () => {
  it('isolates two pairs and never persists or logs content or credentials', async () => {
    const da = makeClient('desktop'), pa = makeClient('phone'), db = makeClient('desktop'), pb = makeClient('phone');
    const qrText = await pair(da,pa); await pair(db,pb); const qr = parsePairingQr(qrText,crypto,now);
    await expect(pa.request({ type: 'send', to: db.deviceId, payload: 'opaque' })).rejects.toThrow('FORBIDDEN');
    await expect(db.request({ type: 'send', to: pa.deviceId, payload: 'opaque' })).rejects.toThrow('FORBIDDEN');
    await expect(pa.request({ type: 'send', to: pb.deviceId, payload: 'opaque' })).rejects.toThrow('FORBIDDEN');
    const received: string[] = [], cryptoErrors: string[] = [];
    pa.on('error', error => cryptoErrors.push(error.message));
    pa.on('message', ({ message }) => { if (message.kind === 'event') received.push(String(message.data)); });
    const secret = 'private prompt and source code 96c008c8';
    await da.sendApp(pa.deviceId,{ kind: 'event', seq: 1, name: 'task', data: secret }); await until(() => received.length === 1);
    expect(received).toEqual([secret]);
    const payload = wirePayloads.at(-1)!; const ciphertext = JSON.parse(payload).ciphertext as string;
    await da.request({ type: 'send', to: pa.deviceId, payload });
    await until(() => cryptoErrors.some(error => error.includes('Replayed'))); expect(received).toEqual([secret]);
    const wrongPeerErrors: string[] = []; pb.on('error', error => wrongPeerErrors.push(error.message));
    await db.request({ type: 'send', to: pb.deviceId, payload }); await until(() => wrongPeerErrors.length > 0);
    const token = 'push-token-private-0123456789'; await pa.registerPush('fcm',token); await da.push(pa.deviceId);
    const rows = JSON.stringify(server!.store.db.prepare('SELECT * FROM pairing_offers').all());
    const dump = ['devices','links','pairing_offers','push_registrations'].map(t => JSON.stringify(server!.store.db.prepare(`SELECT * FROM ${t}`).all())).join('');
    expect(dump).not.toContain(secret); expect(rows).not.toContain(qr.pairingSecret); expect(rows).not.toContain(crypto.token(qr));
    for (const value of [secret, token, qr.pairingSecret, crypto.token(qr)]) expect(logs).not.toContain(value);
    expect(logs).not.toContain(payload); expect(logs).not.toContain(ciphertext); expect(dump).not.toContain(ciphertext);
    const dbBytes = await readFile(databasePath);
    expect(dbBytes.includes(Buffer.from(secret))).toBe(false);
    const wal = await readFile(`${databasePath}-wal`); expect(wal.includes(Buffer.from(secret))).toBe(false);
  });
  it('rejects wrong tokens, expired offers and repeated pairing', async () => {
    const desktop = makeClient('desktop'), phone = makeClient('phone');
    await until(() => desktop.connected && phone.connected);
    const qrText = await desktop.createPairingOffer(), qr = parsePairingQr(qrText,crypto,now);
    await expect(phone.request({ type: 'pair_claim', pairingId: qr.pairingId, token: crypto.encode(crypto.random(32)), payload: 'opaque' })).rejects.toThrow('PAIRING_INVALID');
    now = qr.expiresAt;
    await expect(phone.request({ type: 'pair_claim', pairingId: qr.pairingId, token: crypto.token(qr), payload: 'opaque' })).rejects.toThrow('PAIRING_EXPIRED');
    const fresh = await pair(desktop,phone), used = parsePairingQr(fresh,crypto,now), another = makeClient('phone'); await until(() => another.connected);
    await expect(another.request({ type: 'pair_claim', pairingId: used.pairingId, token: crypto.token(used), payload: 'opaque' })).rejects.toThrow('PAIRING_USED');
  });
  it('disconnects revoked phones, denies subsequent auth, send and push, and deletes push tokens', async () => {
    const desktop = makeClient('desktop'), phone = makeClient('phone'); await pair(desktop,phone);
    await phone.registerPush('apns','private-apns-token-1234'); let closed = 0; phone.on('disconnected',code => { closed = code; });
    await desktop.revokeDevice(phone.deviceId); await until(() => closed === CLOSE.revoked);
    expect(server!.store.push(phone.deviceId)).toEqual([]);
    await expect(desktop.push(phone.deviceId)).rejects.toThrow('FORBIDDEN');
    await expect(desktop.request({ type: 'send', to: phone.deviceId, payload: 'opaque' })).rejects.toThrow('FORBIDDEN');
    const raw = await rawAuthenticated(phone.options.identity,'phone');
    expect(raw.messages.some(m => m.type === 'error' && m.code === 'DEVICE_REVOKED')).toBe(true);
    raw.ws.close();
  });
  it('preserves registrations across restart and automatically renegotiates encryption and resumes', async () => {
    const desktop = makeClient('desktop'), phone = makeClient('phone'); await pair(desktop,phone);
    const resumes: number[] = [];
    desktop.on('message',({ from,message }) => {
      if (message.kind === 'resume') resumes.push(message.lastSeq);
      if (message.kind === 'command') desktop.sendApp(from,{ kind: 'response', requestId: message.requestId, result: { ok: true } }).catch(() => { /* client may stop mid-send during teardown */ });
    });
    await desktop.sendApp(phone.deviceId,{ kind: 'event', seq: 42, name: 'state', data: null });
    await expect(phone.command(desktop.deviceId,'status',{})).resolves.toEqual({ ok: true });
    await server!.close(); server = undefined; await until(() => !phone.connected && !desktop.connected);
    await startServer(); await until(() => phone.connected && desktop.connected && phone.hasSession(desktop.deviceId) && desktop.hasSession(phone.deviceId));
    await until(() => resumes.includes(42));
    await expect(phone.command(desktop.deviceId,'status',{})).resolves.toEqual({ ok: true });
    expect(server!.store.peers(desktop.deviceId)).toHaveLength(1);
  });
  it('supports multiple phones, offline presence and explicit offline delivery errors', async () => {
    const desktop = makeClient('desktop'), a = makeClient('phone'), b = makeClient('phone'); await pair(desktop,a); await pair(desktop,b);
    const events: string[] = []; a.on('message',() => events.push('a')); b.on('message',() => events.push('b'));
    await Promise.all([desktop.sendApp(a.deviceId,{ kind: 'event', seq: 1, name: 'done', data: null }),desktop.sendApp(b.deviceId,{ kind: 'event', seq: 1, name: 'done', data: null })]);
    await until(() => events.length === 2); let offline = false; a.on('presence',p => { if (!p.online) offline = true; });
    desktop.stop(); await until(() => offline);
    await expect(a.request({ type: 'send', to: desktop.deviceId, payload: 'opaque' })).rejects.toThrow('DESKTOP_OFFLINE');
    desktop.start(); await until(() => desktop.connected); b.stop(); await until(() => !b.connected);
    const ack = await desktop.request({ type: 'send', to: b.deviceId, payload: 'opaque' }); expect(ack).toMatchObject({ status: 'not_delivered' });
  });
  it('detects a desktop that stops answering transport heartbeat', async () => {
    const desktop = makeClient('desktop',true), phone = makeClient('phone'); await pair(desktop,phone);
    let offline = false; phone.on('presence',p => { if (!p.online) offline = true; });
    await until(() => offline);
  });
  it('roundtrips a >1 MiB encrypted transfer with a full SHA-256 check', async () => {
    const desktop = makeClient('desktop'), phone = makeClient('phone'); await pair(desktop,phone);
    const data = crypto.random(1024 * 1024 + 123); let received: Uint8Array | undefined;
    phone.on('transfer',value => { received = value.data; });
    await desktop.sendTransfer(phone.deviceId,data,'image/png'); await until(() => !!received); expect(received).toEqual(data);
  });
  it('applies backpressure to a slow receiver instead of closing it', async () => {
    // Long heartbeat: a deliberately paused socket must not be mistaken for a dead peer here.
    await server!.close(); server = undefined; await startServer(60_000);
    const desktop = makeClient('desktop'), phone = makeClient('phone'); await pair(desktop,phone);
    const closes: number[] = []; phone.on('disconnected',code => closes.push(code));
    const data = crypto.random(8 * 1024 * 1024); let received: Uint8Array | undefined;
    phone.on('transfer',value => { received = value.data; });
    const socket = (phone as unknown as { socket: { _socket: { pause(): void; resume(): void } } }).socket._socket; socket.pause();
    let done = false; const sending = desktop.sendTransfer(phone.deviceId,data,'image/png').then(() => { done = true; });
    await new Promise(resolve => setTimeout(resolve,700));
    expect(done).toBe(false); expect(closes).toEqual([]); expect(phone.connected).toBe(true);
    socket.resume(); await sending; await until(() => !!received); expect(received).toEqual(data); expect(closes).toEqual([]);
  });
  it('keeps frame order when concurrent sends hit backpressure', async () => {
    await server!.close(); server = undefined; await startServer(60_000);
    const desktop = makeClient('desktop'), phone = makeClient('phone'); await pair(desktop,phone);
    phone.on('message',({ from,message }) => { if (message.kind === 'command') void phone.sendApp(from,{ kind: 'response', requestId: message.requestId, result: { ok: true } }); });
    const data = crypto.random(6 * 1024 * 1024); let received: Uint8Array | undefined; const names: string[] = [];
    phone.on('transfer',value => { received = value.data; }); phone.on('message',({ message }) => { if (message.kind === 'event') names.push(message.name); });
    const socket = (phone as unknown as { socket: { _socket: { pause(): void; resume(): void } } }).socket._socket; socket.pause();
    const transfer = desktop.sendTransfer(phone.deviceId,data,'image/png');
    await new Promise(resolve => setTimeout(resolve,300));
    const events = [1,2,3].map(seq => desktop.sendApp(phone.deviceId,{ kind: 'event', seq, name: `e${seq}`, data: null }));
    await new Promise(resolve => setTimeout(resolve,300)); socket.resume();
    await Promise.all([transfer,...events]); await until(() => !!received && names.length === 3);
    expect(received).toEqual(data); expect(names).toEqual(['e1','e2','e3']);
    await expect(desktop.command(phone.deviceId,'status',{})).resolves.toEqual({ ok: true });
  });
  it('does not block the desktop connection while a push provider is slow', async () => {
    const desktop = makeClient('desktop'), phone = makeClient('phone'); await pair(desktop,phone);
    await phone.registerPush('fcm','secret-fcm-registration-012345');
    let release!: () => void; pushGate = new Promise<void>(resolve => { release = resolve; });
    const pushing = desktop.push(phone.deviceId,crypto.randomId());
    await until(() => pushes.length === 1);
    expect((await desktop.request({ type: 'ping' })).type).toBe('pong');
    expect((await desktop.request({ type: 'list_devices' })).type).toBe('devices');
    release(); await expect(pushing).resolves.toBeDefined();
  });
  it('bounds frames, enforces version and origin, and serves database health', async () => {
    expect((await fetch(`${origin}/up`)).status).toBe(200); expect((await fetch(`${origin}/missing`)).status).toBe(404);
    const raw = await rawAuthenticated();
    raw.ws.send(JSON.stringify({ v: 1, type: 'send', id: crypto.randomId(), to: crypto.randomId(), payload: 'x'.repeat(LIMITS.payloadChars + 1) }));
    await until(() => raw.messages.some(m => m.type === 'error' && m.code === 'MESSAGE_TOO_LARGE'));
    await until(() => raw.closes.includes(CLOSE.tooLarge));
    const bad = new WebSocket(url), errors: ServerMessage[] = []; bad.on('error',() => {}); bad.on('message',data => errors.push(JSON.parse(data.toString())));
    await new Promise<void>(resolve => bad.on('open',resolve)); bad.send(JSON.stringify({ v: 99, type: 'hello' }));
    await until(() => errors.some(m => m.type === 'error' && m.code === 'UNSUPPORTED_VERSION')); bad.close();
    const blocked = new WebSocket(url,{ origin: 'https://attacker.example' }); let rejected = false; blocked.on('error',() => { rejected = true; });
    await until(() => rejected);
  });
  it('authorizes only desktop push to its linked phones and drops invalid registrations', async () => {
    const desktop = makeClient('desktop'), phone = makeClient('phone'), other = makeClient('desktop'); await pair(desktop,phone); await until(() => other.connected);
    const token = 'secret-fcm-registration-012345'; await phone.registerPush('fcm',token);
    await expect(phone.request({ type: 'push_send', phoneId: phone.deviceId })).rejects.toThrow('FORBIDDEN');
    await expect(other.push(phone.deviceId)).rejects.toThrow('FORBIDDEN');
    const hint = crypto.randomId(); await desktop.push(phone.deviceId,hint);
    expect(pushes).toHaveLength(1); expect(pushes[0].notification).toEqual({ title: 'Aide', body: 'A task needs your attention', hint });
    await expect(desktop.push(phone.deviceId)).rejects.toThrow('RATE_LIMITED');
    now += 5000; pushResult = 'invalid'; await expect(desktop.push(phone.deviceId)).rejects.toThrow('PUSH_UNAVAILABLE');
    expect(server!.store.push(phone.deviceId)).toEqual([]);
  });
});
