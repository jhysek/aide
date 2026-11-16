import type { Sodium } from './sodium.js';
export type { Sodium } from './sodium.js';
import { z } from 'zod';
import { AppMessage, LIMITS, VERSION, b64, id, publicKey, signature } from '../protocol/index.js';

export type RandomSource = (bytes: number) => Uint8Array;
export interface Identity { deviceId: string; publicKey: string; privateKey: string }
const IdentitySchema = z.strictObject({ deviceId: id, publicKey, privateKey: b64.length(86) });
export const PairingQr = z.strictObject({ v: z.literal(VERSION), relayUrl: z.string().url(), desktopId: id,
  desktopKey: publicKey, pairingId: id, pairingSecret: publicKey, expiresAt: z.number().int().positive() });
export type PairingQr = z.infer<typeof PairingQr>;
const pairOffer = z.strictObject({ pairingId: id, phoneKey: publicKey, ephemeral: publicKey, challenge: publicKey });
const pairReply = z.strictObject({ pairingId: id, phoneKey: publicKey, desktopKey: publicKey,
  phoneEphemeral: publicKey, desktopEphemeral: publicKey, challenge: publicKey, signature });
const pairConfirm = z.strictObject({ pairingId: id, signature });
const sessionStart = z.strictObject({ kind: z.literal('session_start'), key: publicKey });
const sessionReply = z.strictObject({ kind: z.literal('session_reply'), startKey: publicKey, key: publicKey, signature });
const sessionFinish = z.strictObject({ kind: z.literal('session_finish'), sessionId: publicKey, signature });
const encrypted = z.strictObject({ kind: z.literal('encrypted'), sessionId: publicKey,
  counter: z.number().int().nonnegative().safe(), ciphertext: b64.max(LIMITS.payloadChars) });
export const WireMessage = z.discriminatedUnion('kind', [sessionStart, sessionReply, sessionFinish, encrypted]);
export type WireMessage = z.infer<typeof WireMessage>;
const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const bytes = (value: unknown) => utf8.encode(JSON.stringify(value));

/** No platform imports. Supply a sodium-compatible adapter and a CSPRNG on native mobile. */
export class CryptoSuite {
  readonly random: RandomSource;
  constructor(readonly sodium: Sodium, random?: RandomSource) { this.random = random ?? (n => sodium.randombytes_buf(n)); }
  encode(value: Uint8Array): string { return this.sodium.to_base64(value, this.sodium.base64_variants.URLSAFE_NO_PADDING); }
  decode(value: string): Uint8Array { return this.sodium.from_base64(value, this.sodium.base64_variants.URLSAFE_NO_PADDING); }
  randomId(): string { return this.encode(this.random(16)); }
  hash(value: Uint8Array | string): string { return this.encode(this.sodium.crypto_generichash(32, value)); }
  deviceId(key: string): string { return this.encode(this.sodium.crypto_generichash(16, this.decode(key))); }
  identity(): Identity {
    const pair = this.sodium.crypto_sign_seed_keypair(this.random(32));
    const publicKey = this.encode(pair.publicKey);
    return { deviceId: this.deviceId(publicKey), publicKey, privateKey: this.encode(pair.privateKey) };
  }
  serializeIdentity(identity: Identity): string { return JSON.stringify(this.restoreIdentity(JSON.stringify(identity))); }
  restoreIdentity(serialized: string): Identity {
    const identity = IdentitySchema.parse(JSON.parse(serialized));
    const pair = this.sodium.crypto_sign_seed_keypair(this.decode(identity.privateKey).slice(0, 32));
    if (this.encode(pair.publicKey) !== identity.publicKey || this.encode(pair.privateKey) !== identity.privateKey || this.deviceId(identity.publicKey) !== identity.deviceId) throw Error('Invalid identity');
    return identity;
  }
  sign(identity: Identity, value: string): string { return this.encode(this.sodium.crypto_sign_detached(value, this.decode(identity.privateKey))); }
  verify(key: string, value: string, signed: string): void {
    if (!this.sodium.crypto_sign_verify_detached(this.decode(signed), value, this.decode(key))) throw Error('Identity verification failed');
  }
  token(qr: PairingQr): string { return this.encode(this.derive(this.decode(qr.pairingSecret), 'aide/relay-token/v1')); }
  derive(key: Uint8Array, context: string): Uint8Array { return this.sodium.crypto_generichash(32, context, key); }
  seal(key: Uint8Array, value: unknown, context: string): string {
    const nonce = this.random(24);
    const ciphertext = this.sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(bytes(value), utf8.encode(context), null, nonce, key);
    const output = new Uint8Array(24 + ciphertext.length); output.set(nonce); output.set(ciphertext, 24);
    return this.encode(output);
  }
  open(key: Uint8Array, value: string, context: string): unknown {
    const input = this.decode(value);
    if (input.length < 40) throw Error('Invalid pairing proof');
    return JSON.parse(decoder.decode(this.sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, input.slice(24), utf8.encode(context), input.slice(0, 24), key)));
  }
  createPairingOffer(identity: Identity, relayUrl: string, now = Date.now()): PairingQr {
    return PairingQr.parse({ v: VERSION, relayUrl, desktopId: identity.deviceId, desktopKey: identity.publicKey,
      pairingId: this.randomId(), pairingSecret: this.encode(this.random(32)), expiresAt: now + LIMITS.pairingTtlMs });
  }
  kx() { return this.sodium.crypto_kx_seed_keypair(this.random(32)); }
}
export async function createCrypto(random?: RandomSource): Promise<CryptoSuite> {
  const { default: sodium } = await import('libsodium-wrappers-sumo');
  await sodium.ready;
  return new CryptoSuite(sodium, random);
}
export function encodePairingQr(qr: PairingQr, crypto: CryptoSuite): string {
  return `aide-pair:1:${crypto.encode(bytes(PairingQr.parse(qr)))}`;
}
export function parsePairingQr(value: string, crypto: CryptoSuite, now = Date.now()): PairingQr {
  if (!value.startsWith('aide-pair:1:') || value.length > 2048) throw Error('Invalid pairing QR');
  const qr = PairingQr.parse(JSON.parse(decoder.decode(crypto.decode(value.slice(12)))));
  const url = new URL(qr.relayUrl);
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw Error('Pairing requires WSS');
  if (url.pathname !== '/v1/ws' || url.username || url.password || url.hash || url.search) throw Error('Invalid relay URL');
  if (qr.expiresAt <= now || qr.expiresAt > now + LIMITS.pairingTtlMs || crypto.deviceId(qr.desktopKey) !== qr.desktopId) throw Error('Expired or invalid desktop identity');
  return qr;
}
function pairTranscript(reply: Omit<z.infer<typeof pairReply>, 'signature'>): string {
  return JSON.stringify(['aide-pair-proof', VERSION, reply.pairingId, reply.phoneKey, reply.desktopKey,
    reply.phoneEphemeral, reply.desktopEphemeral, reply.challenge]);
}
export class PairingInitiator {
  private readonly key: Uint8Array;
  private readonly ephemeral: string;
  private readonly challenge: string;
  private transcript?: string;
  constructor(private readonly crypto: CryptoSuite, readonly identity: Identity, readonly qr: PairingQr) {
    this.key = crypto.derive(crypto.decode(qr.pairingSecret), 'aide/pair-proof/v1');
    this.ephemeral = crypto.encode(crypto.kx().publicKey); this.challenge = crypto.encode(crypto.random(32));
  }
  start(): string {
    return this.crypto.seal(this.key, { pairingId: this.qr.pairingId, phoneKey: this.identity.publicKey, ephemeral: this.ephemeral, challenge: this.challenge }, `claim:${this.qr.pairingId}`);
  }
  accept(payload: string): string {
    const reply = pairReply.parse(this.crypto.open(this.key, payload, `reply:${this.qr.pairingId}`));
    if (reply.pairingId !== this.qr.pairingId || reply.phoneKey !== this.identity.publicKey || reply.desktopKey !== this.qr.desktopKey || reply.phoneEphemeral !== this.ephemeral || reply.challenge !== this.challenge) throw Error('Pairing identity mismatch');
    this.transcript = pairTranscript(reply);
    this.crypto.verify(this.qr.desktopKey, this.transcript, reply.signature);
    return this.crypto.seal(this.key, { pairingId: this.qr.pairingId, signature: this.crypto.sign(this.identity, `confirm:${this.transcript}`) }, `confirm:${this.qr.pairingId}`);
  }
}
export class PairingResponder {
  private readonly key: Uint8Array;
  private transcript?: string;
  constructor(private readonly crypto: CryptoSuite, private readonly identity: Identity, private readonly qr: PairingQr, private readonly phoneKey: string) {
    if (qr.desktopKey !== identity.publicKey) throw Error('Wrong desktop identity');
    this.key = crypto.derive(crypto.decode(qr.pairingSecret), 'aide/pair-proof/v1');
  }
  accept(payload: string): string {
    const offer = pairOffer.parse(this.crypto.open(this.key, payload, `claim:${this.qr.pairingId}`));
    if (offer.pairingId !== this.qr.pairingId || offer.phoneKey !== this.phoneKey) throw Error('Pairing identity mismatch');
    const reply = { pairingId: this.qr.pairingId, phoneKey: this.phoneKey, desktopKey: this.identity.publicKey,
      phoneEphemeral: offer.ephemeral, desktopEphemeral: this.crypto.encode(this.crypto.kx().publicKey), challenge: offer.challenge };
    this.transcript = pairTranscript(reply);
    return this.crypto.seal(this.key, { ...reply, signature: this.crypto.sign(this.identity, this.transcript) }, `reply:${this.qr.pairingId}`);
  }
  confirm(payload: string): void {
    if (!this.transcript) throw Error('Pairing not started');
    const confirm = pairConfirm.parse(this.crypto.open(this.key, payload, `confirm:${this.qr.pairingId}`));
    if (confirm.pairingId !== this.qr.pairingId) throw Error('Wrong pairing');
    this.crypto.verify(this.phoneKey, `confirm:${this.transcript}`, confirm.signature);
    this.transcript = undefined; // one confirmation per responder
  }
}
function sessionTranscript(phoneKey: string, desktopKey: string, start: string, reply: string): string {
  return JSON.stringify(['aide-session', VERSION, phoneKey, desktopKey, start, reply]);
}
export class SessionInitiator {
  private readonly pair;
  constructor(private readonly crypto: CryptoSuite, private readonly identity: Identity, private readonly desktopKey: string) { this.pair = crypto.kx(); }
  start(): z.infer<typeof sessionStart> { return { kind: 'session_start', key: this.crypto.encode(this.pair.publicKey) }; }
  finish(input: unknown): { message: z.infer<typeof sessionFinish>; session: SecureSession } {
    const reply = sessionReply.parse(input);
    if (reply.startKey !== this.crypto.encode(this.pair.publicKey)) throw Error('Wrong session offer');
    const transcript = sessionTranscript(this.identity.publicKey, this.desktopKey, reply.startKey, reply.key);
    this.crypto.verify(this.desktopKey, `desktop:${transcript}`, reply.signature);
    const keys = this.crypto.sodium.crypto_kx_client_session_keys(this.pair.publicKey, this.pair.privateKey, this.crypto.decode(reply.key));
    const session = new SecureSession(this.crypto, this.identity.deviceId, this.crypto.deviceId(this.desktopKey), transcript, keys.sharedTx, keys.sharedRx);
    return { message: { kind: 'session_finish', sessionId: session.id, signature: this.crypto.sign(this.identity, `phone:${transcript}`) }, session };
  }
}
export class SessionResponder {
  private readonly pair;
  private readonly transcript: string;
  readonly reply: z.infer<typeof sessionReply>;
  private used = false;
  constructor(private readonly crypto: CryptoSuite, private readonly identity: Identity, private readonly phoneKey: string, input: unknown) {
    const start = sessionStart.parse(input); this.pair = crypto.kx();
    const key = crypto.encode(this.pair.publicKey);
    this.transcript = sessionTranscript(phoneKey, identity.publicKey, start.key, key);
    this.reply = { kind: 'session_reply', startKey: start.key, key, signature: crypto.sign(identity, `desktop:${this.transcript}`) };
  }
  finish(input: unknown): SecureSession {
    const message = sessionFinish.parse(input);
    if (this.used || message.sessionId !== this.crypto.hash(this.transcript)) throw Error('Wrong session');
    this.crypto.verify(this.phoneKey, `phone:${this.transcript}`, message.signature);
    this.used = true;
    const keys = this.crypto.sodium.crypto_kx_server_session_keys(this.pair.publicKey, this.pair.privateKey, this.crypto.decode(this.reply.startKey));
    return new SecureSession(this.crypto, this.identity.deviceId, this.crypto.deviceId(this.phoneKey), this.transcript, keys.sharedTx, keys.sharedRx);
  }
}
export class SecureSession {
  readonly id: string;
  private txCounter = 0;
  private rxCounter = 0;
  private readonly tx: Uint8Array;
  private readonly rx: Uint8Array;
  constructor(private readonly crypto: CryptoSuite, readonly from: string, readonly to: string, transcript: string, tx: Uint8Array, rx: Uint8Array) {
    this.id = crypto.hash(transcript); this.tx = crypto.derive(tx, transcript); this.rx = crypto.derive(rx, transcript);
  }
  private nonce(counter: number): Uint8Array {
    if (!Number.isSafeInteger(counter)) throw Error('Session exhausted');
    const nonce = new Uint8Array(24); new DataView(nonce.buffer).setBigUint64(16, BigInt(counter), false); return nonce;
  }
  private aad(from: string, to: string, counter: number): Uint8Array { return bytes(['aide-frame', VERSION, from, to, this.id, counter]); }
  encrypt(input: AppMessage): z.infer<typeof encrypted> {
    const message = AppMessage.parse(input); const counter = this.txCounter;
    const plaintext = bytes(message);
    if (plaintext.length > 160 * 1024) throw Error('Chunk payload first');
    const ciphertext = this.crypto.sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, this.aad(this.from, this.to, counter), null, this.nonce(counter), this.tx);
    this.txCounter++;
    return { kind: 'encrypted', sessionId: this.id, counter, ciphertext: this.crypto.encode(ciphertext) };
  }
  decrypt(input: unknown): AppMessage {
    const message = encrypted.parse(input);
    if (message.sessionId !== this.id || message.counter !== this.rxCounter) throw Error('Replayed, out-of-order or stale frame');
    const plaintext = this.crypto.sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, this.crypto.decode(message.ciphertext), this.aad(this.to, this.from, message.counter), this.nonce(message.counter), this.rx);
    const result = AppMessage.parse(JSON.parse(decoder.decode(plaintext))); this.rxCounter++; return result;
  }
}
export function chunkPayload(crypto: CryptoSuite, data: Uint8Array, mime: string): AppMessage[] {
  if (!data.length || data.length > LIMITS.transferBytes) throw Error('Invalid transfer size');
  const transferId = crypto.randomId(), sha256 = crypto.encode(crypto.sodium.crypto_hash_sha256(data));
  const total = Math.ceil(data.length / LIMITS.chunkBytes);
  return Array.from({ length: total }, (_, index) => AppMessage.parse({ kind: 'chunk', transferId, index, total, sha256, mime,
    data: crypto.encode(data.slice(index * LIMITS.chunkBytes, (index + 1) * LIMITS.chunkBytes)) }));
}
export class ChunkAssembler {
  private transfers = new Map<string, { started: number; total: number; sha256: string; mime: string; chunks: Uint8Array[]; size: number }>();
  constructor(private readonly crypto: CryptoSuite, private readonly now = Date.now) {}
  clear(): void { this.transfers.clear(); }
  expire(): void { for (const [id, transfer] of this.transfers) if (this.now() - transfer.started >= LIMITS.transferTimeoutMs) this.transfers.delete(id); }
  add(input: AppMessage): { transferId: string; mime: string; data: Uint8Array } | undefined {
    const chunk = AppMessage.parse(input); if (chunk.kind !== 'chunk') throw Error('Expected chunk');
    this.expire();
    let transfer = this.transfers.get(chunk.transferId);
    if (!transfer) {
      if (this.transfers.size >= LIMITS.concurrentTransfers || chunk.index !== 0) throw Error('Transfer limit or order');
      transfer = { started: this.now(), total: chunk.total, sha256: chunk.sha256, mime: chunk.mime, chunks: [], size: 0 };
      this.transfers.set(chunk.transferId, transfer);
    }
    try {
      if (chunk.index !== transfer.chunks.length || chunk.total !== transfer.total || chunk.sha256 !== transfer.sha256 || chunk.mime !== transfer.mime || chunk.index >= chunk.total) throw Error('Invalid chunk');
      const data = this.crypto.decode(chunk.data);
      if (data.length > LIMITS.chunkBytes || (chunk.index < chunk.total - 1 && data.length !== LIMITS.chunkBytes)) throw Error('Invalid chunk size');
      transfer.size += data.length;
      if (transfer.size > LIMITS.transferBytes) throw Error('Transfer too large');
      transfer.chunks.push(data);
      if (transfer.chunks.length !== transfer.total) return;
      const result = new Uint8Array(transfer.size); let offset = 0;
      for (const part of transfer.chunks) { result.set(part, offset); offset += part.length; }
      this.transfers.delete(chunk.transferId);
      if (this.crypto.encode(this.crypto.sodium.crypto_hash_sha256(result)) !== transfer.sha256) throw Error('Transfer hash mismatch');
      return { transferId: chunk.transferId, mime: chunk.mime, data: result };
    } catch (error) { this.transfers.delete(chunk.transferId); throw error; }
  }
}
