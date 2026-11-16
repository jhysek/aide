import { describe, it, expect } from 'vitest';
import { ClientMessage, AppMessage, LIMITS, metadataBytes, authTranscript } from '../src/protocol/index.js';
const id = '0123456789abcdef';
describe('protocol v1', () => {
  it('requires version, IDs and strict message shapes', () => {
    const frame = { v: 1, id, type: 'ping' };
    expect(ClientMessage.parse(frame)).toEqual(frame);
    for (const changed of [{ ...frame, v: 2 }, { ...frame, id: 'short' }, { ...frame, payload: 'unexpected' }, { type: 'ping' }]) expect(ClientMessage.safeParse(changed).success).toBe(false);
  });
  it('bounds opaque payloads and metadata separately', () => {
    const message = ClientMessage.parse({ v: 1, id, type: 'send', to: id, payload: 'x'.repeat(100_000) });
    expect(metadataBytes(message)).toBeLessThan(LIMITS.metadataBytes);
    expect(ClientMessage.safeParse({ ...message, payload: 'x'.repeat(LIMITS.payloadChars + 1) }).success).toBe(false);
    expect(ClientMessage.safeParse({ v: 1, id, type: 'push_send', phoneId: id, task: 'private' }).success).toBe(false);
  });
  it('defines command correlation, event sequence and resume contracts', () => {
    expect(AppMessage.parse({ kind: 'command', requestId: id, method: 'task.run', params: {} }).kind).toBe('command');
    expect(AppMessage.safeParse({ kind: 'response', result: {} }).success).toBe(false);
    expect(AppMessage.safeParse({ kind: 'event', seq: -1, name: 'change', data: null }).success).toBe(false);
    expect(AppMessage.parse({ kind: 'resume', lastSeq: 42 })).toEqual({ kind: 'resume', lastSeq: 42 });
  });
  it('domain separates relay signatures by origin, nonce, role and device', () => {
    const values = [authTranscript('n','https://a.test',id,'phone'), authTranscript('n','https://b.test',id,'phone'), authTranscript('m','https://a.test',id,'phone'), authTranscript('n','https://a.test',id,'desktop')];
    expect(new Set(values).size).toBe(4);
  });
});
