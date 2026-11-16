import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import * as schema from './schema'

export type DB = BetterSQLite3Database<typeof schema>

let db: DB | null = null

export function initDb(userDataDir: string): DB {
  mkdirSync(userDataDir, { recursive: true })
  const sqlite = new Database(join(userDataDir, 'aide.db'))
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  sqlite.exec(schema.DDL)
  const cols = sqlite.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
  if (!cols.some((c) => c.name === 'attachments')) {
    sqlite.exec("ALTER TABLE tasks ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'")
  }
  if (!cols.some((c) => c.name === 'repo')) sqlite.exec('ALTER TABLE tasks ADD COLUMN repo TEXT')
  if (!cols.some((c) => c.name === 'parent_id')) sqlite.exec('ALTER TABLE tasks ADD COLUMN parent_id TEXT')
  db = drizzle(sqlite, { schema })
  return db
}

export function getDb(): DB {
  if (!db) throw new Error('Database not initialized')
  return db
}

export { schema }
