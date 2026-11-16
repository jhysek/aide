import Database from 'better-sqlite3';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
process.umask(0o077);
const source = process.env.DATABASE_PATH ?? '/data/relay.sqlite';
const destination = process.argv[2] ?? `/data/backups/relay-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`;
mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
const db = new Database(source, { readonly: true, fileMustExist: true });
try { await db.backup(destination); chmodSync(destination, 0o600); process.stdout.write(`${destination}\n`); }
finally { db.close(); }
