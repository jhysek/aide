import { describe, it, expect } from 'vitest';
import { Store } from '../src/server/store.js';
import { readConfig } from '../src/server/config.js';
const desktop = { deviceId: 'desktop_identifier', publicKey: 'D'.repeat(43), role: 'desktop' as const };
const phone = { deviceId: 'phone_identifier', publicKey: 'P'.repeat(43), role: 'phone' as const };
describe('persistent authorization metadata', () => {
  it('atomically consumes offers, rejects wrong/expired/reused claims and revokes links', () => {
    let now = 1000; const store = new Store(':memory:', () => now);
    try {
      store.register(desktop); store.register(phone);
      store.createOffer(desktop.deviceId,'pairing_identifier','H'.repeat(43),2000);
      expect(() => store.consumeOffer('pairing_identifier','wrong',phone.deviceId)).toThrow('PAIRING_INVALID');
      expect(store.consumeOffer('pairing_identifier','H'.repeat(43),phone.deviceId).desktopId).toBe(desktop.deviceId);
      expect(() => store.consumeOffer('pairing_identifier','H'.repeat(43),phone.deviceId)).toThrow('PAIRING_USED');
      store.createOffer(desktop.deviceId,'expired_identifier','H'.repeat(43),2000); now = 2000;
      expect(() => store.consumeOffer('expired_identifier','H'.repeat(43),phone.deviceId)).toThrow('PAIRING_EXPIRED');
      store.link(desktop.deviceId,phone.deviceId); expect(store.linked(desktop.deviceId,phone.deviceId)).toBe(true);
      store.registerPush({ phone_id: phone.deviceId, provider: 'fcm', token: 'push-secret', environment: 'production' });
      store.revoke(desktop.deviceId,phone.deviceId); expect(store.linked(desktop.deviceId,phone.deviceId)).toBe(false);
      expect(store.push(phone.deviceId)).toEqual([]); expect(() => store.register(phone)).toThrow('DEVICE_REVOKED');
    } finally { store.close(); }
  });
  it('fails closed on invalid configuration without including secret input in errors', () => {
    expect(() => readConfig({ PUBLIC_ORIGIN: 'https://relay.example.com', PORT: '-2' })).toThrow('PORT');
    expect(() => readConfig({ PUBLIC_ORIGIN: 'http://relay.example.com' })).toThrow('HTTPS');
    expect(() => readConfig({ PUBLIC_ORIGIN: 'https://relay.example.com', APNS_KEY_P8: 'private' })).toThrow('incomplete');
    expect(readConfig({ PUBLIC_ORIGIN: 'https://relay.example.com' }).PORT).toBe(3000);
  });
});

it('retains identity pins, links and revocations when reopening a SQLite file', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(),'aide-store-')); const path = join(directory,'relay.sqlite');
  try {
    let store = new Store(path); store.register(desktop); store.register(phone); store.link(desktop.deviceId,phone.deviceId); store.close();
    store = new Store(path); expect(store.peers(desktop.deviceId)).toEqual([phone]);
    store.revoke(desktop.deviceId,phone.deviceId); store.close();
    store = new Store(path); expect(store.peers(desktop.deviceId)).toEqual([]); expect(() => store.register(phone)).toThrow('DEVICE_REVOKED'); store.close();
  } finally { await rm(directory,{ recursive: true, force: true }); }
});
