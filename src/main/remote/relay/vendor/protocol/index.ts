import { z } from 'zod';

export const VERSION = 1 as const;
export const LIMITS = Object.freeze({ frameBytes: 256 * 1024, metadataBytes: 8 * 1024,
  payloadChars: 240 * 1024, messagesPerMinute: 600, phones: 10, pairingTtlMs: 5 * 60_000,
  chunkBytes: 96 * 1024, transferBytes: 25 * 1024 * 1024, transferTimeoutMs: 60_000,
  concurrentTransfers: 2, heartbeatMs: 20_000, authTimeoutMs: 10_000 });
export const ErrorCode = z.enum(['UNAUTHENTICATED', 'FORBIDDEN', 'DESKTOP_OFFLINE', 'DEVICE_OFFLINE',
  'DEVICE_REVOKED', 'PAIRING_EXPIRED', 'PAIRING_USED', 'PAIRING_INVALID', 'MESSAGE_TOO_LARGE',
  'RATE_LIMITED', 'UNSUPPORTED_VERSION', 'INVALID_MESSAGE', 'INTERNAL', 'PUSH_UNAVAILABLE', 'BACKPRESSURE']);
export type ErrorCode = z.infer<typeof ErrorCode>;
export const CLOSE = { invalid: 1008, tooLarge: 1009, restart: 1012, replaced: 4001, revoked: 4003, auth: 4004 } as const;
export const b64 = z.string().regex(/^[A-Za-z0-9_-]+$/);
export const id = b64.min(16).max(64);
export const publicKey = b64.length(43);
export const signature = b64.length(86);
const request = { v: z.literal(VERSION), id };
const base = { v: z.literal(VERSION) };
const response = { ...base, replyTo: id };
const opaque = z.string().min(1).max(LIMITS.payloadChars);
const pairingBlob = z.string().min(1).max(4096);
export const ClientMessage = z.discriminatedUnion('type', [
  z.strictObject({ ...request, type: z.literal('hello'), role: z.enum(['desktop', 'phone']), deviceId: id,
    publicKey, versions: z.array(z.number().int()).min(1).max(8), clientVersion: z.string().max(64) }),
  z.strictObject({ ...request, type: z.literal('auth'), signature }),
  z.strictObject({ ...request, type: z.literal('desktop_register') }),
  z.strictObject({ ...request, type: z.literal('pair_offer_create'), pairingId: id, tokenHash: publicKey, expiresAt: z.number().int().positive() }),
  z.strictObject({ ...request, type: z.literal('pair_claim'), pairingId: id, token: publicKey, payload: pairingBlob }),
  z.strictObject({ ...request, type: z.literal('pair_reply'), pairingId: id, payload: pairingBlob }),
  z.strictObject({ ...request, type: z.literal('pair_confirm'), pairingId: id, payload: pairingBlob }),
  z.strictObject({ ...request, type: z.literal('pair_complete'), pairingId: id, phoneId: id }),
  z.strictObject({ ...request, type: z.literal('pair_reject'), pairingId: id }),
  z.strictObject({ ...request, type: z.literal('send'), to: id, payload: opaque }),
  z.strictObject({ ...request, type: z.literal('list_devices') }),
  z.strictObject({ ...request, type: z.literal('revoke_device'), deviceId: id }),
  z.strictObject({ ...request, type: z.literal('unpair') }),
  z.strictObject({ ...request, type: z.literal('push_register'), provider: z.enum(['apns', 'fcm']), token: z.string().min(16).max(4096), environment: z.enum(['production', 'sandbox']) }),
  z.strictObject({ ...request, type: z.literal('push_send'), phoneId: id, hint: id.optional() }),
  z.strictObject({ ...request, type: z.literal('ping') }),
  z.strictObject({ ...request, type: z.literal('pong') }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;
export const Peer = z.strictObject({ deviceId: id, publicKey, role: z.enum(['desktop', 'phone']) });
export type Peer = z.infer<typeof Peer>;
export const ServerMessage = z.discriminatedUnion('type', [
  z.strictObject({ ...response, type: z.literal('challenge'), nonce: publicKey, origin: z.string().url() }),
  z.strictObject({ ...response, type: z.literal('auth_ok'), peers: z.array(Peer).max(LIMITS.phones) }),
  z.strictObject({ ...base, type: z.literal('error'), replyTo: id.optional(), code: ErrorCode }),
  z.strictObject({ ...response, type: z.literal('ack'), status: z.enum(['ok', 'delivered', 'not_delivered']) }),
  z.strictObject({ ...response, type: z.literal('devices'), devices: z.array(Peer).max(LIMITS.phones) }),
  z.strictObject({ ...base, type: z.literal('pair_forward'), pairingId: id, phone: Peer, payload: pairingBlob }),
  z.strictObject({ ...base, type: z.literal('pair_reply'), pairingId: id, payload: pairingBlob }),
  z.strictObject({ ...base, type: z.literal('pair_confirm'), pairingId: id, payload: pairingBlob }),
  z.strictObject({ ...base, type: z.literal('pair_complete'), pairingId: id, peer: Peer }),
  z.strictObject({ ...base, type: z.literal('pair_reject'), pairingId: id }),
  z.strictObject({ ...base, type: z.literal('deliver'), from: id, payload: opaque }),
  z.strictObject({ ...base, type: z.literal('presence'), desktopId: id, online: z.boolean() }),
  z.strictObject({ ...response, type: z.literal('pong') }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;
export const AppMessage = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('command'), requestId: id, method: z.string().min(1).max(128), params: z.json() }),
  z.strictObject({ kind: z.literal('response'), requestId: id, result: z.json() }),
  z.strictObject({ kind: z.literal('error'), requestId: id, code: z.string().max(64), message: z.string().max(1024) }),
  z.strictObject({ kind: z.literal('event'), seq: z.number().int().nonnegative().safe(), name: z.string().max(128), data: z.json() }),
  z.strictObject({ kind: z.literal('resume'), lastSeq: z.number().int().nonnegative().safe() }),
  z.strictObject({ kind: z.literal('chunk'), transferId: id, index: z.number().int().nonnegative(), total: z.number().int().min(1).max(Math.ceil(LIMITS.transferBytes / LIMITS.chunkBytes)),
    sha256: publicKey, mime: z.string().min(1).max(128), data: b64.max(Math.ceil(LIMITS.chunkBytes * 4 / 3)) }),
]);
export type AppMessage = z.infer<typeof AppMessage>;
export function authTranscript(nonce: string, origin: string, deviceId: string, role: string): string {
  return JSON.stringify(['aide-relay-auth', VERSION, nonce, origin, deviceId, role]);
}
export function metadataBytes(message: ClientMessage): number {
  return new TextEncoder().encode(JSON.stringify('payload' in message ? { ...message, payload: '' } : message)).length;
}
