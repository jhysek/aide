import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import * as schema from './schema'

const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
function migrationId(size = 16): string {
  const bytes = randomBytes(size)
  let id = ''
  for (let i = 0; i < size; i++) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length]
  return id
}

function collapseMigrationTitle(content: string): string {
  const collapsed = content.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  if (collapsed.length <= 80) return collapsed
  return `${collapsed.slice(0, 79).trimEnd()}…`
}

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
  if (!cols.some((c) => c.name === 'needs_input_kind')) sqlite.exec('ALTER TABLE tasks ADD COLUMN needs_input_kind TEXT')
  const chatCols = sqlite.prepare('PRAGMA table_info(chat_messages)').all() as { name: string }[]
  for (const [name, type] of Object.entries({
    conversation_id: 'TEXT',
    source: "TEXT NOT NULL DEFAULT 'user'", schedule_id: 'TEXT', approval_id: 'TEXT',
    mode: "TEXT NOT NULL DEFAULT 'consult'", actions: "TEXT NOT NULL DEFAULT '[]'",
    changes: "TEXT NOT NULL DEFAULT '[]'", changes_truncated: 'INTEGER NOT NULL DEFAULT 0',
    checkpoints: "TEXT NOT NULL DEFAULT '[]'", undone_at: 'INTEGER', attachments: "TEXT NOT NULL DEFAULT '[]'"
  })) {
    if (!chatCols.some((c) => c.name === name)) sqlite.exec(`ALTER TABLE chat_messages ADD COLUMN ${name} ${type}`)
  }
  const scheduleCols = sqlite.prepare('PRAGMA table_info(chat_schedules)').all() as { name: string }[]
  if (!scheduleCols.some((c) => c.name === 'conversation_id')) {
    sqlite.exec('ALTER TABLE chat_schedules ADD COLUMN conversation_id TEXT')
  }
  sqlite.transaction(() => {
    sqlite.exec('DROP INDEX IF EXISTS chat_project_sequence')
    const legacyProjects = sqlite
      .prepare("SELECT DISTINCT project_id FROM chat_messages WHERE conversation_id IS NULL OR conversation_id = ''")
      .all() as { project_id: string }[]
    if (legacyProjects.length) {
      const boundsStmt = sqlite.prepare(
        "SELECT MIN(created_at) AS min_created, MAX(updated_at) AS max_updated FROM chat_messages WHERE project_id = ? AND (conversation_id IS NULL OR conversation_id = '')"
      )
      const userMsgsStmt = sqlite.prepare(
        "SELECT content FROM chat_messages WHERE project_id = ? AND (conversation_id IS NULL OR conversation_id = '') AND role = 'user' ORDER BY sequence ASC"
      )
      const insertConv = sqlite.prepare(
        'INSERT INTO chat_conversations (id, project_id, title, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, 0)'
      )
      const backfill = sqlite.prepare(
        "UPDATE chat_messages SET conversation_id = ? WHERE project_id = ? AND (conversation_id IS NULL OR conversation_id = '')"
      )
      const now = Date.now()
      for (const { project_id: projectId } of legacyProjects) {
        const bounds = boundsStmt.get(projectId) as { min_created: number | null; max_updated: number | null } | undefined
        const userMsgs = userMsgsStmt.all(projectId) as { content: string }[]
        let title = ''
        for (const msg of userMsgs) {
          const candidate = collapseMigrationTitle(msg.content)
          if (candidate) {
            title = candidate
            break
          }
        }
        const convId = migrationId(16)
        const createdAt = bounds?.min_created ?? now
        const updatedAt = bounds?.max_updated ?? createdAt
        insertConv.run(convId, projectId, title, createdAt, updatedAt)
        backfill.run(convId, projectId)
      }
    }
    sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS chat_conversation_sequence ON chat_messages(conversation_id, sequence)')
    sqlite.exec('CREATE INDEX IF NOT EXISTS chat_messages_project_conv ON chat_messages(project_id, conversation_id, sequence)')
  })()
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
