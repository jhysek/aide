import { ClientMessage, ServerMessage, AppMessage, LIMITS, CLOSE, authTranscript, type Peer } from '../protocol/index.js';
import { CryptoSuite, type Identity, type PairingQr, PairingInitiator, PairingResponder, SessionInitiator, SessionResponder,
  SecureSession, WireMessage, ChunkAssembler, chunkPayload, encodePairingQr, parsePairingQr } from '../crypto/index.js';

export interface WebSocketLike {
  readyState: number; bufferedAmount: number;
  send(data: string): void; close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code: number }) => void): void;
  addEventListener(type: 'error', listener: () => void): void;
}
export interface ClientOptions {
  url: string; identity: Identity; crypto: CryptoSuite; WebSocket: new (url: string) => WebSocketLike;
  /** Persist pins in secure app storage. Never derive trust from auth_ok or devices responses. */
  pinnedPeers: Peer[]; onPin: (peer: Peer) => void | Promise<void>;
  requestTimeoutMs?: number; reconnectBaseMs?: number; now?: () => number;
}
export class ClientError extends Error { constructor(readonly code: string) { super(code); } }
interface Events {
  connected: undefined; disconnected: number; error: Error; presence: { desktopId: string; online: boolean };
  message: { from: string; message: AppMessage }; session: string; paired: Peer;
  transfer: { from: string; transferId: string; mime: string; data: Uint8Array };
}
interface Pending { resolve: (message: ServerMessage) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
interface PendingCommand { peer: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
export class RelayClient {
  protected readonly pins = new Map<string, Peer>();
  private readonly listeners = new Map<keyof Events, Set<(value: never) => void>>();
  private socket?: WebSocketLike;
  private stopped = true;
  private authenticated = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private pending = new Map<string, Pending>();
  private commands = new Map<string, PendingCommand>();
  private sessions = new Map<string, SecureSession>();
  private sendChains = new Map<string, Promise<void>>();
  private initiators = new Map<string, SessionInitiator>();
  private responders = new Map<string, SessionResponder>();
  private assemblers = new Map<string, ChunkAssembler>();
  private lastSeq = new Map<string, number>();
  protected readonly now: () => number;
  constructor(readonly role: 'desktop' | 'phone', readonly options: ClientOptions) {
    const url = new URL(options.url);
    if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) throw Error('WSS required');
    if (url.pathname !== '/v1/ws' || url.username || url.password || url.search || url.hash) throw Error('Invalid relay URL');
    for (const peer of options.pinnedPeers) {
      if (options.crypto.deviceId(peer.publicKey) !== peer.deviceId || peer.role === role) throw Error('Invalid peer pin');
      this.pins.set(peer.deviceId, peer);
    }
    this.now = options.now ?? Date.now;
  }
  get deviceId(): string { return this.options.identity.deviceId; }
  get connected(): boolean { return this.authenticated; }
  hasSession(peerId: string): boolean { return this.sessions.has(peerId); }
  on<K extends keyof Events>(event: K, callback: (value: Events[K]) => void): () => void {
    let callbacks = this.listeners.get(event); if (!callbacks) { callbacks = new Set(); this.listeners.set(event, callbacks); }
    callbacks.add(callback as (value: never) => void); return () => { callbacks.delete(callback as (value: never) => void); };
  }
  protected emit<K extends keyof Events>(event: K, value: Events[K]): void { for (const callback of this.listeners.get(event) ?? []) callback(value as never); }
  protected async pin(peer: Peer): Promise<void> {
    if (this.options.crypto.deviceId(peer.publicKey) !== peer.deviceId || peer.role === this.role) throw Error('Invalid peer identity');
    const prior = this.pins.get(peer.deviceId); if (prior && prior.publicKey !== peer.publicKey) throw Error('Peer identity changed');
    await this.options.onPin(peer); this.pins.set(peer.deviceId, peer);
  }
  start(): void { if (!this.stopped) return; this.stopped = false; this.open(); }
  stop(): void {
    this.stopped = true; clearTimeout(this.reconnectTimer); clearTimeout(this.connectTimer); clearInterval(this.heartbeatTimer);
    this.socket?.close(1000, 'Client stopped'); this.reset(new ClientError('DISCONNECTED'));
  }
  private reset(error: Error): void {
    this.authenticated = false; this.sessions.clear(); this.initiators.clear(); this.responders.clear();
    for (const assembler of this.assemblers.values()) assembler.clear(); this.assemblers.clear();
    for (const value of this.pending.values()) { clearTimeout(value.timer); value.reject(error); } this.pending.clear();
    for (const value of this.commands.values()) { clearTimeout(value.timer); value.reject(error); } this.commands.clear();
  }
  private retry(code: number): void {
    if (this.stopped) return;
    if ([CLOSE.revoked, CLOSE.replaced].includes(code as 4003)) { this.stopped = true; this.emit('error', new ClientError(code === CLOSE.revoked ? 'DEVICE_REVOKED' : 'CONNECTION_REJECTED')); return; }
    const random = this.options.crypto.random(4); const jitter = new DataView(random.buffer, random.byteOffset, 4).getUint32(0) / 0x100000000;
    const delay = code === CLOSE.restart ? 100 + jitter * 200 : Math.min(30_000, (this.options.reconnectBaseMs ?? 500) * 2 ** Math.min(10, this.attempts++)) * (0.5 + jitter * 0.5);
    this.reconnectTimer = setTimeout(() => this.open(), delay);
  }
  private open(): void {
    if (this.stopped) return;
    let socket: WebSocketLike;
    try { socket = new this.options.WebSocket(this.options.url); } catch { this.retry(1006); return; }
    this.socket = socket;
    let queue = Promise.resolve();
    this.connectTimer = setTimeout(() => socket.close(4000, 'Connection timeout'), LIMITS.authTimeoutMs);
    socket.addEventListener('error', () => { /* close event drives retry; never log socket contents */ });
    socket.addEventListener('open', () => {
      if (this.socket !== socket || this.stopped) return;
      this.write({ v: 1, type: 'hello', id: this.options.crypto.randomId(), role: this.role,
        deviceId: this.deviceId, publicKey: this.options.identity.publicKey, versions: [1], clientVersion: 'aide-relay/0.1.0' });
    });
    socket.addEventListener('message', event => {
      let message: ServerMessage;
      try {
        if (typeof event.data !== 'string' || new TextEncoder().encode(event.data).length > LIMITS.frameBytes) throw Error('Invalid relay frame');
        message = ServerMessage.parse(JSON.parse(event.data));
        // Resolve relay RPCs outside the ordered peer-handler queue: handlers await these RPCs.
        if ('replyTo' in message && message.replyTo) {
          const pending = this.pending.get(message.replyTo);
          if (pending) {
            clearTimeout(pending.timer); this.pending.delete(message.replyTo);
            if (message.type === 'error') pending.reject(new ClientError(message.code)); else pending.resolve(message);
            return;
          }
        }
      } catch { this.emit('error', Error('Invalid relay frame')); socket.close(CLOSE.invalid, 'Invalid relay frame'); return; }
      queue = queue.then(async () => {
        if (this.socket !== socket || this.stopped) return;
        await this.receive(message);
      }).catch(error => { this.emit('error', error instanceof Error ? error : Error('Client protocol failure')); });
    });
    socket.addEventListener('close', event => {
      if (this.socket !== socket) return;
      clearTimeout(this.connectTimer); clearInterval(this.heartbeatTimer); this.reset(new ClientError('DISCONNECTED'));
      this.emit('disconnected', event.code); this.retry(event.code);
    });
  }
  private write(message: ClientMessage): void {
    const validated = ClientMessage.parse(message); const frame = JSON.stringify(validated);
    if (!this.socket || this.socket.readyState !== 1) throw new ClientError('DISCONNECTED');
    if (new TextEncoder().encode(frame).length > LIMITS.frameBytes || this.socket.bufferedAmount > LIMITS.frameBytes * 4) throw new ClientError('MESSAGE_TOO_LARGE');
    this.socket.send(frame);
  }
  /** Raw relay request; contains metadata or opaque ciphertext, never application plaintext. */
  request(input: Record<string, unknown>): Promise<ServerMessage> {
    if (!this.authenticated) return Promise.reject(new ClientError('UNAUTHENTICATED'));
    const id = this.options.crypto.randomId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new ClientError('TIMEOUT')); }, this.options.requestTimeoutMs ?? 10_000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write(ClientMessage.parse({ ...input, v: 1, id })); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  private async receive(message: ServerMessage): Promise<void> {
    if ('replyTo' in message && message.replyTo) {
      const pending = this.pending.get(message.replyTo);
      if (pending) { clearTimeout(pending.timer); this.pending.delete(message.replyTo);
        if (message.type === 'error') pending.reject(new ClientError(message.code)); else pending.resolve(message); return; }
    }
    if (message.type === 'challenge') {
      const url = new URL(this.options.url); const origin = `${url.protocol === 'wss:' ? 'https:' : 'http:'}//${url.host}`;
      if (message.origin !== origin) throw Error('Relay origin mismatch');
      this.write({ v: 1, type: 'auth', id: this.options.crypto.randomId(), signature: this.options.crypto.sign(this.options.identity, authTranscript(message.nonce, origin, this.deviceId, this.role)) });
    } else if (message.type === 'auth_ok') {
      clearTimeout(this.connectTimer); this.authenticated = true; this.attempts = 0;
      // Server-provided peers are authorization metadata, never a source of trusted keys.
      this.emit('connected', undefined);
      this.heartbeatTimer = setInterval(() => { void this.request({ type: 'ping' }).catch(() => this.socket?.close(4000, 'Heartbeat timeout')); }, LIMITS.heartbeatMs);
    } else if (message.type === 'error') { this.emit('error', new ClientError(message.code)); }
    else if (message.type === 'presence') {
      if (!this.pins.has(message.desktopId)) return;
      if (!message.online) { this.sessions.delete(message.desktopId); this.initiators.delete(message.desktopId); this.assemblers.delete(message.desktopId); }
      else if (this.role === 'phone') await this.beginSession(message.desktopId);
      this.emit('presence', { desktopId: message.desktopId, online: message.online });
    } else if (message.type === 'deliver') { await this.receiveWire(message.from, message.payload); }
    else await this.pairMessage(message);
  }
  protected async pairMessage(_message: ServerMessage): Promise<void> {}
  protected async beginSession(peerId: string): Promise<void> {
    const peer = this.pins.get(peerId); if (!peer || this.role !== 'phone') throw Error('Untrusted peer');
    this.sessions.delete(peerId); this.assemblers.delete(peerId);
    const initiator = new SessionInitiator(this.options.crypto, this.options.identity, peer.publicKey);
    this.initiators.set(peerId, initiator); await this.sendWire(peerId, initiator.start());
  }
  private async sendWire(to: string, message: WireMessage): Promise<void> {
    const result = await this.request({ type: 'send', to, payload: JSON.stringify(message) });
    if (result.type !== 'ack' || result.status !== 'delivered') throw new ClientError('DEVICE_OFFLINE');
  }
  private async receiveWire(from: string, payload: string): Promise<void> {
    const peer = this.pins.get(from); if (!peer) throw Error('Untrusted peer');
    const wire = WireMessage.parse(JSON.parse(payload));
    if (wire.kind === 'session_start' && this.role === 'desktop') {
      this.sessions.delete(from); this.assemblers.delete(from);
      const responder = new SessionResponder(this.options.crypto, this.options.identity, peer.publicKey, wire);
      this.responders.set(from, responder); await this.sendWire(from, responder.reply);
    } else if (wire.kind === 'session_reply' && this.role === 'phone') {
      const initiator = this.initiators.get(from); if (!initiator) throw Error('Unexpected session reply');
      const { message, session } = initiator.finish(wire); this.initiators.delete(from); this.sessions.set(from, session);
      await this.sendWire(from, message);
      // Desktop processes finish before resume on the ordered WebSocket.
      await this.sendApp(from, { kind: 'resume', lastSeq: this.lastSeq.get(from) ?? 0 }); this.emit('session', from);
    } else if (wire.kind === 'session_finish' && this.role === 'desktop') {
      const responder = this.responders.get(from); if (!responder) throw Error('Unexpected session finish');
      this.sessions.set(from, responder.finish(wire)); this.responders.delete(from); this.emit('session', from);
    } else if (wire.kind === 'encrypted') {
      const session = this.sessions.get(from); if (!session) throw Error('Session not established');
      const message = session.decrypt(wire);
      if (message.kind === 'event') {
        const last = this.lastSeq.get(from) ?? 0;
        if (message.seq <= last) return; this.lastSeq.set(from, message.seq);
      }
      if (message.kind === 'response' || message.kind === 'error') {
        const pending = this.commands.get(message.requestId);
        if (pending?.peer === from) { clearTimeout(pending.timer); this.commands.delete(message.requestId);
          if (message.kind === 'error') pending.reject(new ClientError(message.code)); else pending.resolve(message.result); }
      }
      if (message.kind === 'chunk') {
        let assembler = this.assemblers.get(from); if (!assembler) { assembler = new ChunkAssembler(this.options.crypto); this.assemblers.set(from, assembler); }
        const transfer = assembler.add(message); if (transfer) this.emit('transfer', { from, ...transfer });
      } else this.emit('message', { from, message });
    } else throw Error('Unexpected handshake message');
  }
  sendApp(to: string, message: AppMessage): Promise<void> {
    // Serialize encrypt+send per peer: the receiver requires strictly increasing counters, so a frame
    // refused with BACKPRESSURE must be retried before any later frame takes the next counter.
    const task = (this.sendChains.get(to) ?? Promise.resolve()).then(() => this.sendAppNow(to, message));
    const tail = task.catch(() => undefined); this.sendChains.set(to, tail);
    void tail.then(() => { if (this.sendChains.get(to) === tail) this.sendChains.delete(to); });
    return task;
  }
  private async sendAppNow(to: string, message: AppMessage): Promise<void> {
    const session = this.sessions.get(to); if (!session) throw new ClientError('SESSION_UNAVAILABLE');
    // A failed send burns the counter: reset the session before any further use.
    // BACKPRESSURE means the relay refused the frame before routing it, so the same ciphertext (same counter) is retried.
    const wire = session.encrypt(message);
    try {
      const deadline = Date.now() + (this.options.requestTimeoutMs ?? 10_000) * 6;
      for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
        try { await this.sendWire(to, wire); return; }
        catch (error) {
          if (!(error instanceof ClientError && error.code === 'BACKPRESSURE') || this.stopped || Date.now() > deadline) throw error;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    } catch (error) { this.sessions.delete(to); throw error; }
  }
  async sendTransfer(to: string, data: Uint8Array, mime: string): Promise<void> {
    for (const chunk of chunkPayload(this.options.crypto, data, mime)) await this.sendApp(to, chunk);
  }
  command(to: string, method: string, params: unknown, requestId = this.options.crypto.randomId()): Promise<unknown> {
    if (this.commands.has(requestId)) return Promise.reject(Error('Request already pending'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.commands.delete(requestId); reject(new ClientError('TIMEOUT')); }, this.options.requestTimeoutMs ?? 10_000);
      this.commands.set(requestId, { peer: to, resolve, reject, timer });
      void this.sendApp(to, AppMessage.parse({ kind: 'command', requestId, method, params })).catch(error => {
        clearTimeout(timer); this.commands.delete(requestId); reject(error);
      });
    });
  }
}

export class DesktopRelayClient extends RelayClient {
  private offers = new Map<string, PairingQr>();
  private pairings = new Map<string, { responder: PairingResponder; peer: Peer }>();
  constructor(options: ClientOptions) {
    super('desktop', options);
    this.on('disconnected', () => { this.offers.clear(); this.pairings.clear(); });
  }
  async createPairingOffer(): Promise<string> {
    for (const [id, qr] of this.offers) if (qr.expiresAt <= this.now()) { this.offers.delete(id); this.pairings.delete(id); }
    const qr = this.options.crypto.createPairingOffer(this.options.identity, this.options.url, this.now());
    this.offers.set(qr.pairingId, qr);
    try { await this.request({ type: 'pair_offer_create', pairingId: qr.pairingId, tokenHash: this.options.crypto.hash(this.options.crypto.decode(this.options.crypto.token(qr))), expiresAt: qr.expiresAt }); }
    catch (error) { this.offers.delete(qr.pairingId); throw error; }
    return encodePairingQr(qr, this.options.crypto);
  }
  protected override async pairMessage(message: ServerMessage): Promise<void> {
    if (!('pairingId' in message)) return;
    try {
      if (message.type === 'pair_forward') {
        const qr = this.offers.get(message.pairingId);
        if (!qr || qr.expiresAt <= this.now() || this.pairings.has(message.pairingId)) throw Error('Invalid pairing offer');
        const responder = new PairingResponder(this.options.crypto, this.options.identity, qr, message.phone.publicKey);
        const payload = responder.accept(message.payload);
        this.pairings.set(message.pairingId, { responder, peer: message.phone });
        await this.request({ type: 'pair_reply', pairingId: message.pairingId, payload });
      } else if (message.type === 'pair_confirm') {
        const pairing = this.pairings.get(message.pairingId), qr = this.offers.get(message.pairingId);
        if (!pairing || !qr || qr.expiresAt <= this.now()) throw Error('Unknown pairing');
        pairing.responder.confirm(message.payload); await this.pin(pairing.peer);
        await this.request({ type: 'pair_complete', pairingId: message.pairingId, phoneId: pairing.peer.deviceId });
      } else if (message.type === 'pair_complete') {
        const pairing = this.pairings.get(message.pairingId);
        if (!pairing || !this.pins.has(message.peer.deviceId) || pairing.peer.publicKey !== message.peer.publicKey) throw Error('Unverified pairing');
        this.pairings.delete(message.pairingId); this.offers.delete(message.pairingId); this.emit('paired', message.peer);
      } else if (message.type === 'pair_reject') { this.pairings.delete(message.pairingId); this.offers.delete(message.pairingId); }
    } catch (error) {
      this.pairings.delete(message.pairingId); this.offers.delete(message.pairingId);
      await this.request({ type: 'pair_reject', pairingId: message.pairingId }).catch(() => {}); throw error;
    }
  }
  listDevices(): Promise<ServerMessage> { return this.request({ type: 'list_devices' }); }
  async revokeDevice(deviceId: string): Promise<void> { await this.request({ type: 'revoke_device', deviceId }); this.pins.delete(deviceId); }
  push(phoneId: string, hint?: string): Promise<ServerMessage> { return this.request({ type: 'push_send', phoneId, ...(hint ? { hint } : {}) }); }
}
export class PhoneRelayClient extends RelayClient {
  private pairing?: { initiator: PairingInitiator; qr: PairingQr; verified: boolean; resolve: (peer: Peer) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
  constructor(options: ClientOptions) {
    super('phone', options);
    this.on('disconnected', () => {
      if (!this.pairing) return;
      clearTimeout(this.pairing.timer); this.pairing.reject(new ClientError('DISCONNECTED')); this.pairing = undefined;
    });
  }
  async pair(qrText: string): Promise<Peer> {
    const qr = parsePairingQr(qrText, this.options.crypto, this.now());
    if (qr.relayUrl !== this.options.url || this.pairing) throw Error('Wrong relay or pairing in progress');
    const initiator = new PairingInitiator(this.options.crypto, this.options.identity, qr);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pairing = undefined; reject(new ClientError('PAIRING_EXPIRED')); }, Math.min(qr.expiresAt - this.now(), this.options.requestTimeoutMs ?? 30_000));
      this.pairing = { initiator, qr, verified: false, resolve, reject, timer };
      void this.request({ type: 'pair_claim', pairingId: qr.pairingId, token: this.options.crypto.token(qr), payload: initiator.start() }).catch(error => { clearTimeout(timer); this.pairing = undefined; reject(error); });
    });
  }
  protected override async pairMessage(message: ServerMessage): Promise<void> {
    const pairing = this.pairing;
    if (!pairing || !('pairingId' in message) || message.pairingId !== pairing.qr.pairingId) return;
    try {
      if (pairing.qr.expiresAt <= this.now()) throw new ClientError('PAIRING_EXPIRED');
      if (message.type === 'pair_reply') {
        const payload = pairing.initiator.accept(message.payload); pairing.verified = true;
        await this.request({ type: 'pair_confirm', pairingId: message.pairingId, payload });
      } else if (message.type === 'pair_complete') {
        if (!pairing.verified || message.peer.publicKey !== pairing.qr.desktopKey || message.peer.deviceId !== pairing.qr.desktopId) throw Error('Unverified desktop');
        await this.pin(message.peer); clearTimeout(pairing.timer); this.pairing = undefined;
        pairing.resolve(message.peer); this.emit('paired', message.peer);
        // Presence immediately follows pair_complete and starts the first session.
      } else if (message.type === 'pair_reject') throw new ClientError('PAIRING_INVALID');
    } catch (error) {
      clearTimeout(pairing.timer); this.pairing = undefined;
      pairing.reject(error instanceof Error ? error : Error('Pairing failed'));
    }
  }
  registerPush(provider: 'apns' | 'fcm', token: string, environment: 'production' | 'sandbox' = 'production'): Promise<ServerMessage> {
    return this.request({ type: 'push_register', provider, token, environment });
  }
  unpair(): Promise<ServerMessage> { return this.request({ type: 'unpair' }); }
}
