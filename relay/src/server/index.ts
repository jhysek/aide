import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import pino, { type Logger, type DestinationStream } from 'pino';
import { ClientMessage, LIMITS, CLOSE, metadataBytes, authTranscript, type Peer, type ServerMessage, type ErrorCode } from '../protocol/index.js';
import { createCrypto, type CryptoSuite } from '../crypto/index.js';
import { Store, RelayError } from './store.js';
import { genericNotification, type PushProvider } from './push.js';

export function createLogger(level = 'info', destination?: DestinationStream): Logger {
  const options = { level, base: undefined, redact: { paths: ['payload','token','signature','pairingSecret','qr','secret','authorization','*.payload','*.token','*.signature','*.pairingSecret'], censor: '[REDACTED]' } };
  return destination ? pino(options, destination) : pino(options);
}
export interface ServerOptions {
  databasePath: string; publicOrigin: string; trustProxy?: boolean; logger?: Logger;
  push?: PushProvider; now?: () => number; heartbeatMs?: number; rateLimit?: number; authTimeoutMs?: number;
}
interface Connection { ws: WebSocket; peer?: Peer; hello?: Extract<ClientMessage, { type: 'hello' }>; nonce?: string;
  lastPong: number; windowStart: number; count: number; authTimer: ReturnType<typeof setTimeout>; queue: Promise<void>; queued: number }
interface PendingPair { desktop: Connection; phone: Connection; phoneId: string; expiresAt: number; stage: 'claim' | 'reply' | 'confirm' }
export async function createRelayServer(options: ServerOptions) {
  const crypto: CryptoSuite = await createCrypto();
  const now = options.now ?? Date.now, log = options.logger ?? createLogger();
  const heartbeatNow = () => performance.now();
  const store = new Store(options.databasePath, now);
  const online = new Map<string, Connection>(), connections = new Set<Connection>(), pending = new Map<string, PendingPair>();
  const pushTimes = new Map<string, number>();
  const inFlight = new Set<Promise<void>>();
  let stopping = false;
  const send = (connection: Connection | undefined, message: ServerMessage) => {
    if (!connection || connection.ws.readyState !== WebSocket.OPEN) return false;
    if (connection.ws.bufferedAmount > LIMITS.frameBytes * 4) { connection.ws.close(1013, 'Backpressure'); return false; }
    connection.ws.send(JSON.stringify(message)); return true;
  };
  const error = (connection: Connection, code: ErrorCode, replyTo?: string) => {
    send(connection, { v: 1, type: 'error', code, ...(replyTo ? { replyTo } : {}) });
    log.warn({ event: 'rejected', device: connection.peer?.deviceId.slice(0, 8), code });
  };
  const ack = (connection: Connection, replyTo: string, status: 'ok' | 'delivered' | 'not_delivered' = 'ok') => send(connection, { v: 1, type: 'ack', replyTo, status });
  const presence = (desktopId: string, isOnline: boolean) => {
    for (const phone of store.peers(desktopId)) send(online.get(phone.deviceId), { v: 1, type: 'presence', desktopId, online: isOnline });
  };
  const cancelPair = (pairingId: string, value: PendingPair) => {
    pending.delete(pairingId);
    send(value.phone, { v: 1, type: 'pair_reject', pairingId }); send(value.desktop, { v: 1, type: 'pair_reject', pairingId });
  };
  const http = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/up' && !stopping) {
      try { store.db.prepare('SELECT 1').get(); response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end('{"ok":true}'); }
      catch { response.writeHead(503); response.end(); }
    } else { response.writeHead(404); response.end(); }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.frameBytes, perMessageDeflate: false });
  http.on('upgrade', (request, socket, head) => {
    const origin = request.headers.origin;
    // Native clients can omit Origin. An explicit browser Origin must exactly match.
    const secure = options.publicOrigin.startsWith('https:');
    if (stopping || request.url !== '/v1/ws' || (origin && origin !== options.publicOrigin) ||
      (secure && (!options.trustProxy || request.headers['x-forwarded-proto'] !== 'https')) || connections.size >= 2000) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws));
  });
  function active(connection: Connection): Peer {
    if (!connection.peer || online.get(connection.peer.deviceId) !== connection) throw new RelayError('UNAUTHENTICATED');
    if (store.device(connection.peer.deviceId)?.revoked_at != null) throw new RelayError('DEVICE_REVOKED');
    return connection.peer;
  }
  function desktop(connection: Connection): Peer { const peer = active(connection); if (peer.role !== 'desktop') throw new RelayError('FORBIDDEN'); return peer; }
  function phone(connection: Connection): Peer { const peer = active(connection); if (peer.role !== 'phone' || !store.peers(peer.deviceId).length) throw new RelayError('FORBIDDEN'); return peer; }
  function pair(connection: Connection, pairingId: string, side: 'phone' | 'desktop'): PendingPair {
    const value = pending.get(pairingId);
    if (!value || value[side] !== connection) throw new RelayError('PAIRING_INVALID');
    if (value.expiresAt <= now()) { cancelPair(pairingId, value); throw new RelayError('PAIRING_EXPIRED'); }
    return value;
  }
  async function handle(connection: Connection, message: ClientMessage) {
    if (connection.ws.readyState !== WebSocket.OPEN || stopping) return;
    if (message.type === 'hello') {
      if (connection.hello || connection.peer) throw new RelayError('INVALID_MESSAGE');
      if (!message.versions.includes(1)) throw new RelayError('UNSUPPORTED_VERSION');
      if (crypto.deviceId(message.publicKey) !== message.deviceId) throw new RelayError('FORBIDDEN');
      connection.hello = message; connection.nonce = randomBytes(32).toString('base64url');
      send(connection, { v: 1, type: 'challenge', replyTo: message.id, nonce: connection.nonce, origin: options.publicOrigin }); return;
    }
    if (message.type === 'auth') {
      if (!connection.hello || !connection.nonce || connection.peer) throw new RelayError('UNAUTHENTICATED');
      const hello = connection.hello, nonce = connection.nonce; connection.nonce = undefined;
      try { crypto.verify(hello.publicKey, authTranscript(nonce, options.publicOrigin, hello.deviceId, hello.role), message.signature); }
      catch { throw new RelayError('UNAUTHENTICATED'); }
      const peer: Peer = { deviceId: hello.deviceId, publicKey: hello.publicKey, role: hello.role };
      store.register(peer); clearTimeout(connection.authTimer);
      const previous = online.get(peer.deviceId); online.set(peer.deviceId, connection); connection.peer = peer;
      previous?.ws.close(CLOSE.replaced, 'Connection replaced');
      send(connection, { v: 1, type: 'auth_ok', replyTo: message.id, peers: store.peers(peer.deviceId) });
      if (peer.role === 'desktop') presence(peer.deviceId, true);
      else for (const desktop of store.peers(peer.deviceId)) send(connection, { v: 1, type: 'presence', desktopId: desktop.deviceId, online: online.has(desktop.deviceId) });
      log.info({ event: 'authenticated', device: peer.deviceId.slice(0, 8) }); return;
    }
    const peer = active(connection);
    switch (message.type) {
      case 'desktop_register': desktop(connection); ack(connection, message.id); break;
      case 'pair_offer_create':
        desktop(connection); store.createOffer(peer.deviceId, message.pairingId, message.tokenHash, message.expiresAt); ack(connection, message.id); break;
      case 'pair_claim': {
        if (peer.role !== 'phone') throw new RelayError('FORBIDDEN');
        const offer = store.consumeOffer(message.pairingId, crypto.hash(crypto.decode(message.token)), peer.deviceId);
        const target = online.get(offer.desktopId);
        if (!target) throw new RelayError('DESKTOP_OFFLINE');
        pending.set(message.pairingId, { desktop: target, phone: connection, phoneId: peer.deviceId, expiresAt: offer.expiresAt, stage: 'claim' });
        send(target, { v: 1, type: 'pair_forward', pairingId: message.pairingId, phone: peer, payload: message.payload }); ack(connection, message.id); break;
      }
      case 'pair_reply': {
        desktop(connection); const value = pair(connection, message.pairingId, 'desktop');
        if (value.stage !== 'claim') throw new RelayError('PAIRING_USED'); value.stage = 'reply';
        send(value.phone, { v: 1, type: 'pair_reply', pairingId: message.pairingId, payload: message.payload }); ack(connection, message.id); break;
      }
      case 'pair_confirm': {
        const value = pair(connection, message.pairingId, 'phone');
        if (value.stage !== 'reply') throw new RelayError('PAIRING_INVALID'); value.stage = 'confirm';
        send(value.desktop, { v: 1, type: 'pair_confirm', pairingId: message.pairingId, payload: message.payload }); ack(connection, message.id); break;
      }
      case 'pair_complete': {
        desktop(connection); const value = pair(connection, message.pairingId, 'desktop');
        if (message.phoneId !== value.phoneId || value.stage !== 'confirm' || !value.phone.peer) throw new RelayError('PAIRING_INVALID');
        store.link(peer.deviceId, value.phoneId); pending.delete(message.pairingId);
        send(value.phone, { v: 1, type: 'pair_complete', pairingId: message.pairingId, peer });
        send(connection, { v: 1, type: 'pair_complete', pairingId: message.pairingId, peer: value.phone.peer });
        send(value.phone, { v: 1, type: 'presence', desktopId: peer.deviceId, online: true }); ack(connection, message.id); break;
      }
      case 'pair_reject': { const value = pending.get(message.pairingId); if (value && (value.desktop === connection || value.phone === connection)) cancelPair(message.pairingId, value); else throw new RelayError('PAIRING_INVALID'); ack(connection, message.id); break; }
      case 'send': {
        if (!store.linked(peer.deviceId, message.to)) throw new RelayError('FORBIDDEN');
        const target = online.get(message.to);
        if (!target && peer.role === 'phone') throw new RelayError('DESKTOP_OFFLINE');
        // Flow control: never kill a slow receiver; make the sender retry once its socket drains below the low-water mark.
        if (target && target.ws.bufferedAmount > LIMITS.frameBytes * 2) throw new RelayError('BACKPRESSURE');
        const delivered = send(target, { v: 1, type: 'deliver', from: peer.deviceId, payload: message.payload });
        if (!delivered && peer.role === 'phone') throw new RelayError('DESKTOP_OFFLINE');
        ack(connection, message.id, delivered ? 'delivered' : 'not_delivered');
        log.debug({ event: 'routed', device: peer.deviceId.slice(0, 8), bytes: Buffer.byteLength(message.payload) }); break;
      }
      case 'list_devices': desktop(connection); send(connection, { v: 1, type: 'devices', replyTo: message.id, devices: store.peers(peer.deviceId) }); break;
      case 'revoke_device': {
        desktop(connection); store.revoke(peer.deviceId, message.deviceId);
        const target = online.get(message.deviceId); if (target) { error(target, 'DEVICE_REVOKED'); target.ws.close(CLOSE.revoked, 'Device revoked'); }
        ack(connection, message.id); break;
      }
      case 'unpair': {
        phone(connection); const parent = store.peers(peer.deviceId)[0]; store.revoke(parent.deviceId, peer.deviceId);
        ack(connection, message.id); connection.ws.close(CLOSE.revoked, 'Device revoked'); break;
      }
      case 'push_register': phone(connection); store.registerPush({ phone_id: peer.deviceId, provider: message.provider, token: message.token, environment: message.environment }); ack(connection, message.id); break;
      case 'push_send': {
        desktop(connection); if (!store.linked(peer.deviceId, message.phoneId)) throw new RelayError('FORBIDDEN');
        const lastPush = pushTimes.get(peer.deviceId);
        if (lastPush !== undefined && now() - lastPush < 5000) throw new RelayError('RATE_LIMITED');
        pushTimes.set(peer.deviceId, now());
        if (!options.push) throw new RelayError('PUSH_UNAVAILABLE');
        // Authorization and throttling are done; provider I/O runs outside the per-connection queue so
        // slow APNs/FCM calls cannot delay pings, sends or other requests from this desktop.
        const provider = options.push, phoneId = message.phoneId, desktopId = peer.deviceId, hint = message.hint, id = message.id;
        const job: Promise<void> = (async () => {
          let sent = false, forbidden = false;
          for (const registration of store.push(phoneId)) {
            // Recheck before every provider call; revocation must prevent subsequent sends.
            if (!store.linked(desktopId, phoneId)) { forbidden = true; break; }
            let result: 'sent' | 'invalid' | 'unavailable';
            try { result = await provider.send(registration, genericNotification(hint)); } catch { result = 'unavailable'; }
            if (result === 'invalid') store.dropPush(registration); if (result === 'sent') sent = true;
          }
          if (forbidden) error(connection, 'FORBIDDEN', id);
          else if (!sent) error(connection, 'PUSH_UNAVAILABLE', id);
          else ack(connection, id);
        })().catch(() => { error(connection, 'INTERNAL', id); }).finally(() => { inFlight.delete(job); });
        inFlight.add(job); break;
      }
      case 'ping': send(connection, { v: 1, type: 'pong', replyTo: message.id }); break;
      case 'pong': ack(connection, message.id); break;
    }
  }
  wss.on('connection', ws => {
    const connection: Connection = { ws, lastPong: heartbeatNow(), windowStart: now(), count: 0, queue: Promise.resolve(), queued: 0,
      authTimer: setTimeout(() => ws.close(CLOSE.auth, 'Authentication timeout'), options.authTimeoutMs ?? LIMITS.authTimeoutMs) };
    connections.add(connection);
    ws.on('pong', () => { connection.lastPong = heartbeatNow(); });
    ws.on('message', (data, isBinary) => {
      let requestId: string | undefined;
      try {
        if (isBinary) throw new RelayError('INVALID_MESSAGE');
        const frame = data instanceof ArrayBuffer ? Buffer.from(data) : Array.isArray(data) ? Buffer.concat(data) : data;
        if (frame.length > LIMITS.frameBytes) throw new RelayError('MESSAGE_TOO_LARGE');
        const raw = JSON.parse(frame.toString());
        if (raw?.v !== 1) throw new RelayError('UNSUPPORTED_VERSION');
        // A valid, oversized JSON frame can receive a structured error before closing.
        if (typeof raw?.payload === 'string' && raw.payload.length > LIMITS.payloadChars) throw new RelayError('MESSAGE_TOO_LARGE');
        const message = ClientMessage.parse(raw); requestId = message.id;
        if (metadataBytes(message) > LIMITS.metadataBytes) throw new RelayError('MESSAGE_TOO_LARGE');
        if (now() - connection.windowStart >= 60_000) { connection.windowStart = now(); connection.count = 0; }
        if (++connection.count > (options.rateLimit ?? LIMITS.messagesPerMinute)) throw new RelayError('RATE_LIMITED');
        if (connection.queued >= 32) throw new RelayError('RATE_LIMITED');
        connection.queued++;
        const task = connection.queue.then(() => handle(connection, message)).catch(e => {
          const code = e instanceof RelayError ? e.code : 'INTERNAL'; error(connection, code, message.id);
          if (['UNAUTHENTICATED','DEVICE_REVOKED','UNSUPPORTED_VERSION','INVALID_MESSAGE'].includes(code)) ws.close(code === 'DEVICE_REVOKED' ? CLOSE.revoked : CLOSE.invalid, code);
        }).finally(() => { connection.queued--; inFlight.delete(task); });
        connection.queue = task;
        inFlight.add(task);
      } catch (e) {
        const code = e instanceof RelayError ? e.code : 'INVALID_MESSAGE'; error(connection, code, requestId);
        ws.close(code === 'MESSAGE_TOO_LARGE' ? CLOSE.tooLarge : CLOSE.invalid, code);
      }
    });
    ws.on('error', e => {
      // ws emits this before closing a frame that exceeds maxPayload. No raw error objects.
      if ('code' in e && e.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') error(connection, 'MESSAGE_TOO_LARGE');
      else log.warn({ event: 'socket_error' });
    });
    ws.on('close', () => {
      clearTimeout(connection.authTimer); connections.delete(connection);
      if (connection.peer && online.get(connection.peer.deviceId) === connection) {
        online.delete(connection.peer.deviceId);
        if (connection.peer.role === 'desktop' && !stopping) presence(connection.peer.deviceId, false);
      }
      for (const [id, value] of pending) if (value.phone === connection || value.desktop === connection) cancelPair(id, value);
    });
  });
  const heartbeatMs = options.heartbeatMs ?? LIMITS.heartbeatMs;
  const timer = setInterval(() => {
    for (const connection of connections) {
      if (heartbeatNow() - connection.lastPong >= heartbeatMs * 2) connection.ws.terminate();
      else if (connection.ws.readyState === WebSocket.OPEN) connection.ws.ping();
    }
    for (const [id, value] of pending) if (value.expiresAt <= now()) cancelPair(id, value);
  }, heartbeatMs); timer.unref();
  const purge = setInterval(() => store.purge(), 60_000); purge.unref();
  return {
    http, store,
    async listen(port = 0, host = '127.0.0.1'): Promise<number> {
      await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(port, host, () => { http.off('error', reject); resolve(); }); });
      return (http.address() as { port: number }).port;
    },
    async close(): Promise<void> {
      if (stopping) return; stopping = true; clearInterval(timer); clearInterval(purge);
      const closed = new Promise<void>(resolve => http.close(() => resolve()));
      for (const connection of connections) connection.ws.close(CLOSE.restart, 'Service restart');
      const force = setTimeout(() => { for (const connection of connections) connection.ws.terminate(); }, 250);
      await new Promise<void>(resolve => wss.close(() => resolve())); clearTimeout(force); await closed;
      await Promise.allSettled(inFlight);
      options.push?.close?.();
      store.close(); log.info({ event: 'stopped' });
    },
  };
}
