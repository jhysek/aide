import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { basename, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { create as tarCreate, extract as tarExtract, list as tarList, type ReadEntry } from 'tar'
import type { BackupResult, RestoreSummary } from '@shared/backup'
import { SUBSCRIPTIONS_KEY } from '../subscriptions/store'

/*
 * Backup and restore of aIDE's userData. A backup is a gzip tarball with an explicit allowlist of
 * items (never the whole folder: Chromium caches, chat checkpoints and codex overlays stay out).
 * Restoring is two-phase: the archive is validated and staged while the app runs, and the swap
 * happens at the next startup before the database is opened, so the live db is never touched.
 */

export const BACKUP_FORMAT = 'aide-backup'
export const BACKUP_VERSION = 1
/** Uncompressed size cap for a restored archive. */
export const MAX_RESTORE_BYTES = 20 * 1024 ** 3
const MAX_MANIFEST_BYTES = 1024 * 1024

const DB_FILE = 'aide.db'
const MANIFEST = 'manifest.json'
const IDENTITY = 'remote-identity.enc'
const DATA_DIRS = ['attachments', 'subscriptions'] as const
const MARKER = 'restore-pending.json'
const STAGING_PREFIX = '.restore-staging-'
const TMP_PREFIX = '.backup-tmp-'
const PRE_RESTORE_PREFIX = 'pre-restore-'
const CHECKPOINTS_DIR = 'checkpoints'
const FILE_ITEMS = new Set([MANIFEST, DB_FILE, IDENTITY])
const ALLOWED_ITEMS = new Set<string>([...FILE_ITEMS, ...DATA_DIRS])
const SKIPPED_FILE = /\.(lock|tmp)$/i
const ID_PATTERN = /^[a-f0-9]{16}$/

export interface BackupManifest {
  format: typeof BACKUP_FORMAT
  version: typeof BACKUP_VERSION
  createdAt: number
  appVersion: string
  platform: string
  machineHint: string
  dbUserVersion: number
  counts: RestoreSummary['counts']
  entries: string[]
  /** The userData path the backup was made from; restore rewrites stored absolute paths under it. */
  userDataDir: string
}

export interface BackupDeps {
  userDataDir: string
  appVersion: string
  /** The live database connection; backups snapshot it with SQLite's online backup API. */
  client: () => Database.Database
  /** Decrypts data encrypted with this machine's keychain (Electron safeStorage). */
  decrypt?: (data: Buffer) => string
  /** Overrides the computed machine fingerprint (tests). */
  machineHint?: string
  platform?: string
}

/** A user-facing reason a backup or restore could not proceed. */
export class BackupError extends Error {}

let deps: BackupDeps | null = null
let creating = false

export function configureBackup(next: BackupDeps): void {
  deps = { ...next, userDataDir: resolve(next.userDataDir) }
}

function cfg(): BackupDeps {
  if (!deps) throw Error('Backup is not configured.')
  return deps
}

/** A short, non-reversible fingerprint of this computer and OS user. */
export function machineHint(): string {
  let user = ''
  try { user = userInfo().username } catch { /* no user entry */ }
  return createHash('sha256').update(hostname() + user).digest('hex').slice(0, 16)
}

/** aide-backup-YYYYMMDD-HHmm.tar.gz in local time. */
export function defaultBackupName(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `aide-backup-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}.tar.gz`
}

/** Ensures a backup file name ends in .tar.gz or .tgz ("backup" or "backup.gz" → "backup.tar.gz"). */
export function backupPath(path: string): string {
  return /\.(tar\.gz|tgz)$/i.test(path) ? path : `${path.replace(/\.gz$/i, '')}.tar.gz`
}

// ---------------------------------------------------------------------------------------------
// Backup

export async function createBackup(destPath: string): Promise<BackupResult> {
  const d = cfg()
  if (creating) throw new BackupError('A backup is already being created.')
  creating = true
  const dest = resolve(destPath)
  const partial = `${dest}.partial`
  const tmp = join(d.userDataDir, TMP_PREFIX + randomId())
  try {
    mkdirSync(tmp, { recursive: true, mode: 0o700 })
    const snapshot = join(tmp, DB_FILE)
    // The online backup API reads through the live connection, so pages still in the WAL are included.
    await d.client().backup(snapshot)
    const { counts, userVersion } = finalizeSnapshot(snapshot)
    const entries: string[] = [DB_FILE]
    for (const dir of DATA_DIRS) {
      const src = join(d.userDataDir, dir)
      if (!isDir(src)) continue
      copyTree(src, join(tmp, dir))
      entries.push(dir)
    }
    if (isFile(join(d.userDataDir, IDENTITY))) {
      copyFileSync(join(d.userDataDir, IDENTITY), join(tmp, IDENTITY))
      entries.push(IDENTITY)
    }
    const createdAt = Date.now()
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      createdAt,
      appVersion: d.appVersion,
      platform: d.platform ?? process.platform,
      machineHint: d.machineHint ?? machineHint(),
      dbUserVersion: userVersion,
      counts,
      entries,
      userDataDir: d.userDataDir
    }
    writeFileSync(join(tmp, MANIFEST), JSON.stringify(manifest, null, 2))
    rmSync(partial, { force: true })
    // The archive holds credentials: create it private before any data is written.
    writeFileSync(partial, '', { mode: 0o600 })
    await tarCreate({ gzip: true, file: partial, cwd: tmp, portable: true }, [MANIFEST, ...entries])
    chmodSync(partial, 0o600)
    renameSync(partial, dest)
    return { path: dest, sizeBytes: statSync(dest).size, createdAt }
  } catch (e) {
    rmSync(partial, { force: true })
    throw e instanceof BackupError ? e : new BackupError(`Backup failed: ${errorMessage(e)}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    creating = false
  }
}

/** Makes the snapshot a self-contained file (no WAL) and reads its stats. */
function finalizeSnapshot(path: string): { counts: RestoreSummary['counts']; userVersion: number } {
  const db = new Database(path, { fileMustExist: true })
  try {
    db.pragma('journal_mode = DELETE')
    return { counts: readCounts(db), userVersion: Number(db.pragma('user_version', { simple: true })) || 0 }
  } finally {
    db.close()
  }
}

/** Copies regular files and directories; skips symlinks, sockets, other special files and *.lock / *.tmp. */
function copyTree(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true, mode: 0o700 })
  let names: string[]
  try { names = readdirSync(src) } catch (e) { if (errorCode(e) === 'ENOENT') return; throw e }
  for (const name of names) {
    const from = join(src, name)
    const to = join(dst, name)
    let st
    try { st = lstatSync(from) } catch { continue }
    if (st.isDirectory()) copyTree(from, to)
    else if (st.isFile() && !SKIPPED_FILE.test(name)) {
      try {
        // A copy-on-write clone where the filesystem supports it (APFS), a plain copy elsewhere.
        copyFileSync(from, to, constants.COPYFILE_FICLONE)
      } catch (e) {
        if (errorCode(e) !== 'ENOENT') throw e
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Restore: inspect and stage

export async function inspectAndStage(archivePath: string, opts: { maxBytes?: number } = {}): Promise<RestoreSummary> {
  const d = cfg()
  const id = randomId()
  const staging = join(d.userDataDir, STAGING_PREFIX + id)
  try {
    const file = resolve(archivePath)
    // The user may pick a symlink to an archive, so follow it (stat, not lstat).
    let st
    try { st = statSync(file) } catch { throw new BackupError('The backup file does not exist.') }
    if (!st.isFile()) throw new BackupError('The backup file is not a regular file.')
    const sizeBytes = st.size
    await validateArchive(file, opts.maxBytes ?? MAX_RESTORE_BYTES)
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    try {
      await tarExtract({
        file,
        cwd: staging,
        strict: true,
        preserveOwner: false,
        filter: (path, entry) => !entryProblem(path, (entry as ReadEntry).type)
      })
    } catch (e) {
      throw new BackupError(`The backup archive could not be extracted (${errorMessage(e)}).`)
    }
    for (const dir of DATA_DIRS) {
      if (existsSync(join(staging, dir)) && !isDir(join(staging, dir))) throw new BackupError(`The backup was rejected because ${dir} is not a folder.`)
    }
    const manifest = readManifest(staging)
    const dbPath = join(staging, DB_FILE)
    if (!isFile(dbPath)) throw new BackupError('The backup does not contain a database.')
    const counts = checkDatabase(dbPath)

    let identityValid = false
    let identityDropped = false
    const identity = join(staging, IDENTITY)
    if (isFile(identity)) {
      try {
        if (!d.decrypt) throw Error('No keychain access')
        // Unauthenticated keychain encryption can "decrypt" with the wrong key into garbage.
        if (!isSerializedIdentity(d.decrypt(readFileSync(identity)))) throw Error('Not a relay identity')
        identityValid = true
      } catch {
        // Encrypted for another machine or keychain: unusable here.
        rmSync(identity, { force: true })
        identityDropped = true
      }
    }
    const devicesRemoved = adjustDatabase(dbPath, {
      clearDevices: !identityValid,
      fromUserData: manifest.userDataDir,
      toUserData: d.userDataDir
    })

    const sameMachine = manifest.machineHint === (d.machineHint ?? machineHint())
    const warnings: string[] = []
    if (compareVersions(manifest.appVersion, d.appVersion) > 0) {
      warnings.push(`This backup was made by a newer aIDE (${manifest.appVersion}) than the one running (${d.appVersion}). Some data may not be read correctly.`)
    }
    if (!sameMachine) {
      warnings.push('This backup was made on another computer or by another user. The OpenRouter key and MCP credentials are encrypted for the original computer and may need to be re-entered; subscription logins may need to be repeated.')
    }
    if (identityDropped || devicesRemoved > 0) {
      warnings.push('Remote access pairing cannot be restored on this computer. Paired mobile devices were removed; pair them again after the restore.')
    }
    return {
      stagingId: id,
      createdAt: manifest.createdAt,
      appVersion: manifest.appVersion,
      platform: manifest.platform,
      sameMachine,
      counts,
      sizeBytes,
      warnings
    }
  } catch (e) {
    rmSync(staging, { recursive: true, force: true })
    throw e instanceof BackupError ? e : new BackupError(`This backup cannot be restored: ${errorMessage(e)}`)
  }
}

/** Returns why an archive entry is unacceptable, or null when it may be extracted. */
export function entryProblem(path: string, type: string): string | null {
  if (!path || path.includes('\0')) return 'an entry with an invalid path'
  if (path.startsWith('/') || path.startsWith('\\') || /^[a-zA-Z]:/.test(path)) return `an absolute path (${path})`
  if (path.includes('\\')) return `a path with backslashes (${path})`
  const parts = path.split('/').filter((p) => p !== '' && p !== '.')
  if (parts.includes('..')) return `a path outside the archive (${path})`
  if (type !== 'File' && type !== 'Directory') return `an unsupported entry type ${type} (${path})`
  if (!parts.length) return type === 'Directory' ? null : 'an entry with an empty path'
  const top = parts[0]
  if (!ALLOWED_ITEMS.has(top)) return `an unexpected item (${top})`
  if (FILE_ITEMS.has(top) && (parts.length > 1 || type !== 'File')) return `an unexpected item (${path})`
  if (!FILE_ITEMS.has(top) && parts.length === 1 && type !== 'Directory') return `an unexpected item (${path} is not a folder)`
  return null
}

async function validateArchive(file: string, maxBytes: number): Promise<void> {
  const problems: string[] = []
  let total = 0
  try {
    await tarList({
      file,
      strict: true,
      onReadEntry: (entry) => {
        const problem = entryProblem(entry.path, entry.type)
        if (problem) problems.push(problem)
        total += entry.size ?? 0
      }
    })
  } catch (e) {
    throw new BackupError(`The file is not a valid backup archive (${errorMessage(e)}).`)
  }
  if (problems.length) throw new BackupError(`The backup was rejected because it contains ${problems[0]}.`)
  if (total > maxBytes) throw new BackupError(`The backup is too large to restore (${total} bytes uncompressed).`)
}

function readManifest(staging: string): BackupManifest {
  const path = join(staging, MANIFEST)
  if (!isFile(path)) throw new BackupError('The file is not an aIDE backup (manifest.json is missing).')
  if (statSync(path).size > MAX_MANIFEST_BYTES) throw new BackupError('The backup manifest is too large.')
  let raw: any
  try { raw = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new BackupError('The backup manifest is not valid JSON.') }
  if (!raw || typeof raw !== 'object' || raw.format !== BACKUP_FORMAT) throw new BackupError('The file is not an aIDE backup.')
  if (raw.version !== BACKUP_VERSION) throw new BackupError(`Unsupported backup version ${String(raw.version)}. Update aIDE to restore it.`)
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const str = (v: unknown, fallback: string) => (typeof v === 'string' ? v : fallback)
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: num(raw.createdAt),
    appVersion: str(raw.appVersion, 'unknown'),
    platform: str(raw.platform, 'unknown'),
    machineHint: str(raw.machineHint, ''),
    dbUserVersion: num(raw.dbUserVersion),
    counts: { projects: num(raw.counts?.projects), tasks: num(raw.counts?.tasks), chatMessages: num(raw.counts?.chatMessages) },
    entries: Array.isArray(raw.entries) ? raw.entries.filter((e: unknown) => typeof e === 'string') : [],
    userDataDir: str(raw.userDataDir, '')
  }
}

/** Integrity check of the staged database (read-only); returns its row counts. */
function checkDatabase(path: string): RestoreSummary['counts'] {
  let db: Database.Database | undefined
  try {
    db = new Database(path, { readonly: true, fileMustExist: true })
    const result = db.pragma('integrity_check', { simple: true })
    if (result !== 'ok') throw new BackupError(`The database in the backup is damaged (${String(result)}).`)
    if (!tableExists(db, 'projects') || !tableExists(db, 'tasks')) throw new BackupError('The database in the backup is not an aIDE database.')
    return readCounts(db)
  } catch (e) {
    throw e instanceof BackupError ? e : new BackupError(`The database in the backup is damaged (${errorMessage(e)}).`)
  } finally {
    db?.close()
  }
}

/**
 * Prepares the staged database for this computer: drops remote pairings when the relay identity
 * can't be restored, and rewrites absolute paths into the old userData folder (attachments,
 * subscription config dirs) to this one. Returns the number of removed devices.
 */
function adjustDatabase(path: string, opts: { clearDevices: boolean; fromUserData: string; toUserData: string }): number {
  const db = new Database(path, { fileMustExist: true })
  try {
    db.pragma('journal_mode = DELETE')
    let removed = 0
    db.transaction(() => {
      if (opts.clearDevices && tableExists(db, 'remote_devices')) {
        removed = db.prepare('DELETE FROM remote_devices').run().changes
        if (tableExists(db, 'remote_notifications')) db.prepare('DELETE FROM remote_notifications').run()
        if (tableExists(db, 'remote_task_watches')) db.prepare('DELETE FROM remote_task_watches').run()
      }
      if (opts.fromUserData && opts.fromUserData !== opts.toUserData) rewritePaths(db, opts.fromUserData, opts.toUserData)
    })()
    return removed
  } finally {
    db.close()
  }
}

function rewritePaths(db: Database.Database, from: string, to: string): void {
  // Rebuild the part below the old folder with this platform's separators (a Windows backup on macOS, or back).
  const swap = (p: unknown): unknown => {
    if (typeof p !== 'string' || !(p === from || p.startsWith(`${from}/`) || p.startsWith(`${from}\\`))) return p
    return join(to, ...p.slice(from.length).split(/[\\/]+/).filter(Boolean))
  }
  for (const table of ['tasks', 'chat_messages']) {
    if (!hasColumn(db, table, 'attachments')) continue
    const update = db.prepare(`UPDATE "${table}" SET attachments = ? WHERE rowid = ?`)
    for (const row of db.prepare(`SELECT rowid AS r, attachments AS a FROM "${table}" WHERE instr(attachments, ?) > 0`).all(JSON.stringify(from).slice(1, -1)) as { r: number; a: string }[]) {
      const next = mapJson(row.a, (list) => Array.isArray(list) ? list.map((a) => (a && typeof a === 'object' ? { ...a, path: swap(a.path) } : a)) : list)
      if (next !== null && next !== row.a) update.run(next, row.r)
    }
  }
  if (tableExists(db, 'app_settings')) {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SUBSCRIPTIONS_KEY) as { value: string } | undefined
    if (row) {
      const next = mapJson(row.value, (state) => {
        if (!state || typeof state !== 'object' || !Array.isArray(state.accounts)) return state
        return { ...state, accounts: state.accounts.map((a: any) => (a && typeof a === 'object' ? { ...a, configDir: swap(a.configDir) } : a)) }
      })
      if (next !== null && next !== row.value) db.prepare('UPDATE app_settings SET value = ? WHERE key = ?').run(next, SUBSCRIPTIONS_KEY)
    }
  }
}

function mapJson(text: string, fn: (value: any) => unknown): string | null {
  try { return JSON.stringify(fn(JSON.parse(text))) } catch { return null }
}

// ---------------------------------------------------------------------------------------------
// Restore: cancel, request, apply at startup

/** Deletes a staged backup that was not applied. A staging dir a pending restore points at is kept. */
export function cancelRestore(stagingId: string): void {
  const d = cfg()
  const name = stagingName(stagingId)
  if (pendingStaging(d.userDataDir) === name) return
  rmSync(join(d.userDataDir, name), { recursive: true, force: true })
}

/** Marks a staged backup to be swapped in at the next startup. The caller relaunches the app. */
export function requestRestore(stagingId: string): void {
  const d = cfg()
  const name = stagingName(stagingId)
  const dir = join(d.userDataDir, name)
  if (!isDir(dir) || !isFile(join(dir, DB_FILE))) throw new BackupError('The staged backup is gone. Choose the backup file again.')
  const marker = join(d.userDataDir, MARKER)
  const tmp = `${marker}.${randomId()}.tmp`
  writeFileSync(tmp, JSON.stringify({ stagingDir: name, requestedAt: Date.now() }), { mode: 0o600 })
  renameSync(tmp, marker)
}

export type ApplyRestoreResult =
  | { status: 'none' }
  | { status: 'applied'; preRestoreDir: string }
  | { status: 'failed'; error: string }

export interface ApplyRestoreOptions {
  /** Used for every swap move (tests inject failures). Rollback always uses fs.renameSync. */
  rename?: (from: string, to: string) => void
  log?: Pick<Console, 'error' | 'info'>
  now?: Date
}

/**
 * Swaps a staged backup into place. Must run at startup before the database is opened. The current
 * data is moved to pre-restore-<time>/ (only the newest such folder is kept); any failure moves it
 * back so the app starts on the original data. Never throws.
 */
export function applyPendingRestore(userDataDir: string, opts: ApplyRestoreOptions = {}): ApplyRestoreResult {
  const ud = resolve(userDataDir)
  const log = opts.log ?? console
  const rename = opts.rename ?? renameSync
  const markerPath = join(ud, MARKER)
  if (!existsSync(markerPath)) return { status: 'none' }
  const cleanup = (path: string) => { try { rmSync(path, { recursive: true, force: true }) } catch (e) { log.error(`Restore cleanup failed for ${path}`, e) } }
  const name = pendingStaging(ud)
  const staging = name ? join(ud, name) : null
  if (!staging || !isDir(staging) || !isFile(join(staging, DB_FILE))) {
    cleanup(markerPath)
    if (staging) cleanup(staging)
    log.error('Pending restore skipped: the staged backup is missing.')
    return { status: 'failed', error: 'The staged backup is missing.' }
  }

  const pre = uniquePath(join(ud, PRE_RESTORE_PREFIX + stamp(opts.now ?? new Date())))
  const movedOut: string[] = []
  const movedIn: string[] = []
  try {
    mkdirSync(pre, { recursive: true, mode: 0o700 })
    // Keep the current relay identity when the backup has none (or it was not decryptable here).
    const outgoing = [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`, ...DATA_DIRS, ...(isFile(join(staging, IDENTITY)) ? [IDENTITY] : [])]
    for (const item of outgoing) {
      if (!existsSync(join(ud, item))) continue
      rename(join(ud, item), join(pre, item))
      movedOut.push(item)
    }
    for (const item of [DB_FILE, ...DATA_DIRS, IDENTITY]) {
      if (!existsSync(join(staging, item))) continue
      rename(join(staging, item), join(ud, item))
      movedIn.push(item)
    }
  } catch (e) {
    let rolledBack = true
    for (const item of movedIn.reverse()) {
      try { renameSync(join(ud, item), join(staging, item)) } catch (err) { rolledBack = false; log.error(`Restore rollback: could not remove restored ${item}`, err) }
    }
    for (const item of movedOut.reverse()) {
      try { renameSync(join(pre, item), join(ud, item)) } catch (err) { rolledBack = false; log.error(`Restore rollback: could not put back ${item} from ${pre}`, err) }
    }
    cleanup(markerPath)
    cleanup(staging)
    if (rolledBack) { try { rmdirSync(pre) } catch { /* not empty or missing */ } }
    log.error('Restore failed; aIDE starts with the original data.', e)
    return { status: 'failed', error: errorMessage(e) }
  }

  cleanup(markerPath)
  cleanup(staging)
  // Chat undo snapshots belong to the replaced database's messages.
  cleanup(join(ud, CHECKPOINTS_DIR))
  for (const entry of safeReaddir(ud)) {
    if (entry.startsWith(PRE_RESTORE_PREFIX) && entry !== basename(pre)) cleanup(join(ud, entry))
  }
  log.info(`Restored aIDE data from a backup; previous data kept in ${pre}`)
  return { status: 'applied', preRestoreDir: pre }
}

/** Deletes leftover staging and backup temp dirs that no pending restore points at. */
export function sweepBackupLeftovers(userDataDir: string): void {
  const ud = resolve(userDataDir)
  const keep = pendingStaging(ud)
  for (const entry of safeReaddir(ud)) {
    if ((entry.startsWith(STAGING_PREFIX) && entry !== keep) || entry.startsWith(TMP_PREFIX)) {
      try { rmSync(join(ud, entry), { recursive: true, force: true }) } catch (e) { console.error(`Could not remove ${entry}`, e) }
    }
  }
}

function pendingStaging(ud: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(ud, MARKER), 'utf8'))
    const name = raw?.stagingDir
    return typeof name === 'string' && name.startsWith(STAGING_PREFIX) && ID_PATTERN.test(name.slice(STAGING_PREFIX.length)) ? name : null
  } catch {
    return null
  }
}

function stagingName(stagingId: string): string {
  if (typeof stagingId !== 'string' || !ID_PATTERN.test(stagingId)) throw new BackupError('Invalid restore id.')
  return STAGING_PREFIX + stagingId
}

// ---------------------------------------------------------------------------------------------
// Helpers

/** True for a serialized relay identity ({ deviceId, publicKey, privateKey } strings). */
function isSerializedIdentity(text: string): boolean {
  try {
    const v = JSON.parse(text)
    return !!v && typeof v === 'object' && !Array.isArray(v) && ['deviceId', 'publicKey', 'privateKey'].every((k) => typeof v[k] === 'string' && v[k].length > 0)
  } catch {
    return false
  }
}

function readCounts(db: Database.Database): RestoreSummary['counts'] {
  const count = (table: string) => (tableExists(db, table) ? Number((db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n) : 0)
  return { projects: count('projects'), tasks: count('tasks'), chatMessages: count('chat_messages') }
}

function tableExists(db: Database.Database, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).some((c) => c.name === column)
}

/** Compares dotted numeric versions; pre-release suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => v.split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0)
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0)
    if (diff) return Math.sign(diff)
  }
  return 0
}

function stamp(date: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

function uniquePath(base: string): string {
  let path = base
  for (let i = 1; existsSync(path); i++) path = `${base}-${i}`
  return path
}

function randomId(): string {
  return randomBytes(8).toString('hex')
}

function isFile(path: string): boolean {
  try { return lstatSync(path).isFile() } catch { return false }
}

function isDir(path: string): boolean {
  try { return lstatSync(path).isDirectory() } catch { return false }
}

function safeReaddir(dir: string): string[] {
  try { return readdirSync(dir) } catch { return [] }
}

function errorCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
