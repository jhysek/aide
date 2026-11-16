import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { LIMITS, type ErrorCode, type Peer } from '../protocol/index.js';

export class RelayError extends Error { constructor(readonly code: ErrorCode) { super(code); } }
export interface Device { id: string; role: 'desktop' | 'phone'; public_key: string; revoked_at: number | null }
export interface PushRegistration { phone_id: string; provider: 'apns' | 'fcm'; token: string; environment: 'production' | 'sandbox' }
export class Store {
  readonly db: Database.Database;
  constructor(path: string, readonly now = Date.now) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL'); this.db.pragma('foreign_keys = ON'); this.db.pragma('busy_timeout = 5000');
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version > 1) { this.db.close(); throw Error('Database version is newer than this service'); }
    if (version < 1) this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
        CREATE TABLE devices (id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('desktop','phone')),
          public_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, revoked_at INTEGER);
        CREATE TABLE links (desktop_id TEXT NOT NULL REFERENCES devices(id), phone_id TEXT PRIMARY KEY REFERENCES devices(id), created_at INTEGER NOT NULL, revoked_at INTEGER);
        CREATE INDEX links_desktop ON links(desktop_id);
        CREATE TABLE pairing_offers (pairing_id TEXT PRIMARY KEY, desktop_id TEXT NOT NULL REFERENCES devices(id), token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER);
        CREATE TABLE push_registrations (phone_id TEXT NOT NULL REFERENCES devices(id), provider TEXT NOT NULL CHECK(provider IN ('apns','fcm')),
          token TEXT NOT NULL, environment TEXT NOT NULL CHECK(environment IN ('production','sandbox')), PRIMARY KEY(phone_id,provider,environment));
        PRAGMA user_version = 1;
      `);
      this.db.prepare('INSERT INTO migrations VALUES (1,?)').run(now());
    })();
  }
  device(id: string): Device | undefined { return this.db.prepare('SELECT * FROM devices WHERE id=?').get(id) as Device | undefined; }
  register(peer: Peer): void {
    const device = this.device(peer.deviceId);
    if (device?.revoked_at != null) throw new RelayError('DEVICE_REVOKED');
    if (device && (device.public_key !== peer.publicKey || device.role !== peer.role)) throw new RelayError('FORBIDDEN');
    this.db.prepare(`INSERT INTO devices(id,role,public_key,created_at,last_seen) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen`).run(peer.deviceId, peer.role, peer.publicKey, this.now(), this.now());
  }
  peers(deviceId: string): Peer[] {
    return this.db.prepare(`SELECT d.id AS deviceId, d.public_key AS publicKey, d.role FROM links l JOIN devices d
      ON d.id=CASE WHEN l.desktop_id=? THEN l.phone_id ELSE l.desktop_id END
      WHERE (l.desktop_id=? OR l.phone_id=?) AND l.revoked_at IS NULL AND d.revoked_at IS NULL`).all(deviceId, deviceId, deviceId) as Peer[];
  }
  linked(a: string, b: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM links l JOIN devices d ON d.id=l.desktop_id JOIN devices p ON p.id=l.phone_id
      WHERE ((l.desktop_id=? AND l.phone_id=?) OR (l.desktop_id=? AND l.phone_id=?))
      AND l.revoked_at IS NULL AND d.revoked_at IS NULL AND p.revoked_at IS NULL`).get(a, b, b, a);
  }
  createOffer(desktopId: string, pairingId: string, tokenHash: string, expiresAt: number): void {
    if (expiresAt <= this.now() || expiresAt > this.now() + LIMITS.pairingTtlMs) throw new RelayError('PAIRING_EXPIRED');
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM pairing_offers WHERE desktop_id=? AND expires_at>? AND consumed_at IS NULL').get(desktopId, this.now()) as { n: number };
    if (count.n >= LIMITS.phones || this.peers(desktopId).length >= LIMITS.phones) throw new RelayError('RATE_LIMITED');
    if (this.db.prepare('SELECT 1 FROM pairing_offers WHERE pairing_id=?').get(pairingId)) throw new RelayError('PAIRING_USED');
    this.db.prepare('INSERT INTO pairing_offers VALUES (?,?,?,?,NULL)').run(pairingId, desktopId, tokenHash, expiresAt);
  }
  consumeOffer(pairingId: string, tokenHash: string, phoneId: string): { desktopId: string; expiresAt: number } {
    return this.db.transaction(() => {
      const offer = this.db.prepare('SELECT * FROM pairing_offers WHERE pairing_id=?').get(pairingId) as { desktop_id: string; token_hash: string; expires_at: number; consumed_at: number | null } | undefined;
      if (!offer) throw new RelayError('PAIRING_INVALID');
      if (offer.consumed_at != null) throw new RelayError('PAIRING_USED');
      if (offer.expires_at <= this.now()) throw new RelayError('PAIRING_EXPIRED');
      const expected = Buffer.from(offer.token_hash), actual = Buffer.from(tokenHash);
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new RelayError('PAIRING_INVALID');
      if (this.db.prepare('SELECT 1 FROM links WHERE phone_id=?').get(phoneId)) throw new RelayError('FORBIDDEN');
      this.db.prepare('UPDATE pairing_offers SET consumed_at=? WHERE pairing_id=?').run(this.now(), pairingId);
      return { desktopId: offer.desktop_id, expiresAt: offer.expires_at };
    })();
  }
  link(desktopId: string, phoneId: string): void {
    this.db.transaction(() => {
      if (this.device(desktopId)?.role !== 'desktop' || this.device(phoneId)?.role !== 'phone' || this.device(phoneId)?.revoked_at != null) throw new RelayError('FORBIDDEN');
      if (this.peers(desktopId).length >= LIMITS.phones) throw new RelayError('RATE_LIMITED');
      if (this.db.prepare('SELECT 1 FROM links WHERE phone_id=?').get(phoneId)) throw new RelayError('FORBIDDEN');
      this.db.prepare('INSERT INTO links VALUES (?,?,?,NULL)').run(desktopId, phoneId, this.now());
    })();
  }
  revoke(desktopId: string, phoneId: string): void {
    if (!this.linked(desktopId, phoneId)) throw new RelayError('FORBIDDEN');
    this.db.transaction(() => {
      this.db.prepare('UPDATE links SET revoked_at=? WHERE desktop_id=? AND phone_id=?').run(this.now(), desktopId, phoneId);
      this.db.prepare('UPDATE devices SET revoked_at=? WHERE id=?').run(this.now(), phoneId);
      this.db.prepare('DELETE FROM push_registrations WHERE phone_id=?').run(phoneId);
    })();
  }
  registerPush(value: PushRegistration): void {
    this.db.prepare(`INSERT INTO push_registrations VALUES (@phone_id,@provider,@token,@environment)
      ON CONFLICT(phone_id,provider,environment) DO UPDATE SET token=excluded.token`).run(value);
  }
  push(phoneId: string): PushRegistration[] { return this.db.prepare('SELECT * FROM push_registrations WHERE phone_id=?').all(phoneId) as PushRegistration[]; }
  dropPush(value: PushRegistration): void { this.db.prepare('DELETE FROM push_registrations WHERE phone_id=? AND provider=? AND environment=? AND token=?').run(value.phone_id, value.provider, value.environment, value.token); }
  purge(): void {
    this.db.prepare('DELETE FROM pairing_offers WHERE expires_at<?').run(this.now() - 24 * 60 * 60_000);
    this.db.prepare(`DELETE FROM devices WHERE role='phone' AND last_seen<? AND revoked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM links WHERE phone_id=devices.id)`).run(this.now() - 24 * 60 * 60_000);
  }
  close(): void { this.db.close(); }
}
