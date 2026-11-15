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
  db = drizzle(sqlite, { schema })
  return db
}

export function getDb(): DB {
  if (!db) throw new Error('Database not initialized')
  return db
}

export { schema }
