import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import * as schema from './schema'

export type DB = BetterSQLite3Database<typeof schema> & { $client: Database.Database }

let db: DB | null = null

export function initDb(userDataDir: string): DB {
  mkdirSync(userDataDir, { recursive: true })
  const sqlite = new Database(join(userDataDir, 'aide.db'))
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  sqlite.exec(schema.DDL)
  const billingCols = sqlite.prepare('PRAGMA table_info(openrouter_requests)').all() as { name: string }[]
  if (!billingCols.some((c) => c.name === 'finished_at')) sqlite.exec('ALTER TABLE openrouter_requests ADD COLUMN finished_at INTEGER')
  const orSessionCols = sqlite.prepare('PRAGMA table_info(openrouter_sessions)').all() as { name: string }[]
  if (!orSessionCols.some((c) => c.name === 'messages')) sqlite.exec('ALTER TABLE openrouter_sessions ADD COLUMN messages TEXT')
  if (!orSessionCols.some((c) => c.name === 'updated_at')) sqlite.exec('ALTER TABLE openrouter_sessions ADD COLUMN updated_at INTEGER')
  // A prior process may have stopped mid-stream. Keep its reservation and reconcile only
  // after the provider confirms a final generation; never infer zero from interrupted runs.
  sqlite.prepare('UPDATE openrouter_requests SET finished_at = ? WHERE actual_units IS NULL AND finished_at IS NULL').run(Date.now())
  const cols = sqlite.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
  if (!cols.some((c) => c.name === 'attachments')) {
    sqlite.exec("ALTER TABLE tasks ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'")
  }
  if (!cols.some((c) => c.name === 'repo')) sqlite.exec('ALTER TABLE tasks ADD COLUMN repo TEXT')
  if (!cols.some((c) => c.name === 'dispatch_plan')) sqlite.exec('ALTER TABLE tasks ADD COLUMN dispatch_plan TEXT')
  if (!cols.some((c) => c.name === 'parent_id')) sqlite.exec('ALTER TABLE tasks ADD COLUMN parent_id TEXT')
  if (!cols.some((c) => c.name === 'skip_review')) sqlite.exec('ALTER TABLE tasks ADD COLUMN skip_review INTEGER NOT NULL DEFAULT 0')
  if (!cols.some((c) => c.name === 'direct')) sqlite.exec('ALTER TABLE tasks ADD COLUMN direct INTEGER NOT NULL DEFAULT 0')
  if (!cols.some((c) => c.name === 'mode')) sqlite.exec("ALTER TABLE tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'implement'")
  if (!cols.some((c) => c.name === 'document_path')) sqlite.exec('ALTER TABLE tasks ADD COLUMN document_path TEXT')
  if (!cols.some((c) => c.name === 'agent_guard')) sqlite.exec('ALTER TABLE tasks ADD COLUMN agent_guard INTEGER NOT NULL DEFAULT 0')
  const chatCols = sqlite.prepare('PRAGMA table_info(chat_messages)').all() as { name: string }[]
  for (const [name, type] of Object.entries({
    source: "TEXT NOT NULL DEFAULT 'user'", schedule_id: 'TEXT', approval_id: 'TEXT',
    mode: "TEXT NOT NULL DEFAULT 'consult'", actions: "TEXT NOT NULL DEFAULT '[]'",
    changes: "TEXT NOT NULL DEFAULT '[]'", changes_truncated: 'INTEGER NOT NULL DEFAULT 0',
    checkpoints: "TEXT NOT NULL DEFAULT '[]'", undone_at: 'INTEGER', attachments: "TEXT NOT NULL DEFAULT '[]'"
  })) {
    if (!chatCols.some((c) => c.name === name)) sqlite.exec(`ALTER TABLE chat_messages ADD COLUMN ${name} ${type}`)
  }
  // One-off: Done is sorted newest first by `order`; renumber existing Done tasks that way.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 1) {
    sqlite.transaction(() => {
      const rows = sqlite.prepare("SELECT id, project_id FROM tasks WHERE \"column\" = 'done' ORDER BY updated_at DESC, created_at DESC").all() as { id: string; project_id: string }[]
      const next = new Map<string, number>()
      const update = sqlite.prepare('UPDATE tasks SET "order" = ? WHERE id = ?')
      for (const row of rows) {
        const index = next.get(row.project_id) ?? 0
        update.run(index, row.id)
        next.set(row.project_id, index + 1)
      }
      sqlite.pragma('user_version = 1')
    })()
  }
  // Subscription account a run used (Settings → Subscriptions): sessions live in that account's
  // config dir, so a resume must reuse it. Kept out of the Drizzle schema so Run payloads stay unchanged.
  const runCols = sqlite.prepare('PRAGMA table_info(runs)').all() as { name: string }[]
  if (!runCols.some((c) => c.name === 'account_id')) sqlite.exec('ALTER TABLE runs ADD COLUMN account_id TEXT')
  const deviceCols = sqlite.prepare('PRAGMA table_info(remote_devices)').all() as { name: string }[]
  for (const [name, type] of Object.entries({ public_key: 'TEXT', relay_url: 'TEXT', paired_at: 'INTEGER', last_seen_at: 'INTEGER', relay_revoke_pending: 'INTEGER NOT NULL DEFAULT 0', event_seq: 'INTEGER NOT NULL DEFAULT 0' })) {
    if (!deviceCols.some((c) => c.name === name)) sqlite.exec(`ALTER TABLE remote_devices ADD COLUMN ${name} ${type}`)
  }
  sqlite.prepare('DELETE FROM remote_devices WHERE public_key IS NOT NULL AND paired_at IS NULL AND created_at < ?').run(Date.now() - 600_000)
  sqlite.prepare('DELETE FROM remote_notifications WHERE created_at < ?').run(Date.now() - 7 * 86400_000)
  // Never replay a side effect whose response may have been lost on process exit.
  sqlite.prepare("UPDATE remote_commands SET status = 'interrupted', completed_at = ? WHERE status = 'pending'").run(Date.now())
  // Receipts have no expiry: even a very late redelivery must not repeat a side
  // effect. Compaction requires a protocol-level acknowledgement/tombstone first.
  db = drizzle(sqlite, { schema })
  return db
}

export function getDb(): DB {
  if (!db) throw new Error('Database not initialized')
  return db
}

export { schema }
