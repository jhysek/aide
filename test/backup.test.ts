import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { create as tarCreate, extract as tarExtract, list as tarList } from 'tar'
import { getDb, initDb } from '../src/main/db'
import { DDL } from '../src/main/db/schema'
import { SUBSCRIPTIONS_KEY } from '../src/main/subscriptions/store'
import {
  applyPendingRestore,
  backupPath,
  cancelRestore,
  compareVersions,
  configureBackup,
  createBackup,
  entryProblem,
  inspectAndStage,
  requestRestore,
  sweepBackupLeftovers,
  type BackupDeps
} from '../src/main/backup'

const quiet = { error: () => {}, info: () => {} }
const IDENTITY_JSON = JSON.stringify({ deviceId: 'device-1', publicKey: 'public-key', privateKey: 'private-key' })
const encrypt = (text: string) => Buffer.from(`enc:${text}`)
const decrypt = (data: Buffer) => {
  const text = data.toString()
  if (!text.startsWith('enc:')) throw Error('Decryption failed')
  return text.slice(4)
}

let root: string
let ud: string

function configure(dir: string, extra: Partial<BackupDeps> = {}): void {
  configureBackup({ userDataDir: dir, appVersion: '1.0.0', client: () => getDb().$client, decrypt, machineHint: 'machine-a', platform: 'darwin', ...extra })
}

function seed(dir: string): void {
  initDb(dir)
  const db = getDb().$client
  const now = Date.now()
  db.prepare("INSERT INTO projects (id, name, path, settings, created_at) VALUES ('p1', 'Project', '/tmp/project', '{}', ?)").run(now)
  const attachment = { id: 'a1', name: 'shot.png', path: join(dir, 'attachments', 'a1.png'), mimeType: 'image/png', size: 3, createdAt: now }
  db.prepare("INSERT INTO tasks (id, project_id, title, \"column\", attachments, created_at, updated_at) VALUES ('t1', 'p1', 'Task one', 'todo', ?, ?, ?)").run(JSON.stringify([attachment]), now, now)
  db.prepare(`INSERT INTO chat_messages (id, project_id, sequence, role, content, status, provider, model, created_at, updated_at, activity, created_task_ids)
    VALUES ('m1', 'p1', 1, 'user', 'hello', 'done', 'claude', 'm', ?, ?, '[]', '[]')`).run(now, now)
  db.prepare("INSERT INTO remote_devices (id, name, can_read, can_control, public_key, paired_at, created_at) VALUES ('d1', 'Phone', 1, 0, 'pk', ?, ?)").run(now, now)
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(SUBSCRIPTIONS_KEY, JSON.stringify({
    accounts: [{ id: 'acc1', provider: 'claude', label: 'Work', configDir: join(dir, 'subscriptions', 'claude', 'acc1'), addedAt: now }],
    active: { claude: 'acc1' }
  }))
  mkdirSync(join(dir, 'attachments'), { recursive: true })
  writeFileSync(join(dir, 'attachments', 'a1.png'), 'png')
  mkdirSync(join(dir, 'subscriptions', 'claude', 'acc1'), { recursive: true })
  writeFileSync(join(dir, 'subscriptions', 'claude', 'acc1', '.credentials.json'), '{"token":"secret"}', { mode: 0o600 })
  writeFileSync(join(dir, 'remote-identity.enc'), encrypt(IDENTITY_JSON))
}

function closeDb(): void {
  getDb().$client.close()
}

async function entriesOf(archive: string): Promise<{ path: string; type: string }[]> {
  const out: { path: string; type: string }[] = []
  await tarList({ file: archive, onReadEntry: (e) => { out.push({ path: e.path, type: e.type }) } })
  return out
}

function stagingDirs(dir: string): string[] {
  return readdirSync(dir).filter((n) => n.startsWith('.restore-staging-'))
}

/** A minimal valid aIDE database file. */
function writeValidDb(path: string): void {
  const db = new Database(path)
  db.exec(DDL)
  db.close()
}

function manifest(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ format: 'aide-backup', version: 1, createdAt: Date.now(), appVersion: '1.0.0', platform: 'darwin', machineHint: 'machine-a', dbUserVersion: 1, counts: { projects: 0, tasks: 0, chatMessages: 0 }, entries: ['aide.db'], userDataDir: '', ...extra })
}

/** Builds an archive from `files` (relative path → content) plus extra raw entries. */
async function buildArchive(name: string, files: Record<string, string | null>, opts: { extra?: (dir: string) => string[]; preservePaths?: boolean; cwdSub?: string } = {}): Promise<string> {
  const dir = join(root, `src-${name}`)
  mkdirSync(dir, { recursive: true })
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    if (path === 'aide.db' && content === null) writeValidDb(join(dir, path))
    else writeFileSync(join(dir, path), content ?? '')
  }
  // With cwdSub, only `extra` entries are archived (relative to that subfolder).
  const entries = [...(opts.cwdSub ? [] : Object.keys(files)), ...(opts.extra?.(dir) ?? [])]
  const cwd = opts.cwdSub ? join(dir, opts.cwdSub) : dir
  mkdirSync(cwd, { recursive: true })
  const file = join(root, `${name}.tar.gz`)
  await tarCreate({ gzip: true, file, cwd, portable: true, preservePaths: opts.preservePaths }, entries)
  return file
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aide-backup-'))
  ud = join(root, 'userData')
  mkdirSync(ud, { recursive: true })
})

afterEach(() => {
  try { closeDb() } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true })
})

describe('createBackup', () => {
  it('archives only the allowlisted items, private, with a consistent snapshot of un-checkpointed WAL data', async () => {
    seed(ud)
    configure(ud)
    const db = getDb().$client
    db.pragma('wal_autocheckpoint = 0')
    db.prepare("INSERT INTO tasks (id, project_id, title, \"column\", created_at, updated_at) VALUES ('t-wal', 'p1', 'Only in WAL', 'todo', 1, 1)").run()
    expect(statSync(join(ud, 'aide.db-wal')).size).toBeGreaterThan(0)
    for (const dir of ['checkpoints', 'codex-overlays', 'Cache', 'GPUCache']) {
      mkdirSync(join(ud, dir), { recursive: true })
      writeFileSync(join(ud, dir, 'x'), 'x')
    }
    writeFileSync(join(ud, 'Preferences'), '{}')
    writeFileSync(join(ud, 'subscriptions', 'claude', 'acc1', 'session.lock'), '')
    writeFileSync(join(ud, 'attachments', 'upload.tmp'), '')
    symlinkSync('/etc/hosts', join(ud, 'attachments', 'link'))

    const dest = join(root, 'out', 'backup.tar.gz')
    mkdirSync(join(root, 'out'))
    const result = await createBackup(dest)
    expect(result.path).toBe(dest)
    expect(result.sizeBytes).toBe(statSync(dest).size)
    expect(statSync(dest).mode & 0o777).toBe(0o600)
    expect(existsSync(`${dest}.partial`)).toBe(false)
    expect(readdirSync(ud).filter((n) => n.startsWith('.backup-tmp-'))).toEqual([])

    const entries = await entriesOf(dest)
    const paths = entries.map((e) => e.path.replace(/\/$/, ''))
    expect(new Set(paths.map((p) => p.split('/')[0]))).toEqual(new Set(['manifest.json', 'aide.db', 'attachments', 'subscriptions', 'remote-identity.enc']))
    expect(paths).toContain('attachments/a1.png')
    expect(paths).toContain('subscriptions/claude/acc1/.credentials.json')
    expect(paths.some((p) => p.endsWith('.lock') || p.endsWith('.tmp') || p.endsWith('/link'))).toBe(false)
    expect(entries.every((e) => e.type === 'File' || e.type === 'Directory')).toBe(true)

    const out = join(root, 'extracted')
    mkdirSync(out)
    await tarExtract({ file: dest, cwd: out })
    const snapshot = new Database(join(out, 'aide.db'), { readonly: true })
    expect(snapshot.prepare("SELECT title FROM tasks WHERE id = 't-wal'").get()).toEqual({ title: 'Only in WAL' })
    snapshot.close()
    expect(existsSync(join(out, 'aide.db-wal'))).toBe(false)
    const m = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
    expect(m).toMatchObject({ format: 'aide-backup', version: 1, appVersion: '1.0.0', machineHint: 'machine-a', counts: { projects: 1, tasks: 2, chatMessages: 1 }, userDataDir: ud })
    expect(m.entries).toEqual(['aide.db', 'attachments', 'subscriptions', 'remote-identity.enc'])
  })
})

describe('restore', () => {
  it('round-trips the database, attachments and subscriptions through a startup swap', async () => {
    seed(ud)
    configure(ud)
    const archive = join(root, 'backup.tar.gz')
    await createBackup(archive)

    // Change the live data after the backup.
    getDb().$client.prepare("DELETE FROM tasks WHERE id = 't1'").run()
    getDb().$client.prepare("INSERT INTO projects (id, name, path, settings, created_at) VALUES ('p2', 'Later', '/tmp/later', '{}', 1)").run()
    writeFileSync(join(ud, 'attachments', 'a1.png'), 'changed')
    rmSync(join(ud, 'subscriptions'), { recursive: true })
    mkdirSync(join(ud, 'checkpoints', 'old'), { recursive: true })

    const summary = await inspectAndStage(archive)
    expect(summary).toMatchObject({ appVersion: '1.0.0', platform: 'darwin', sameMachine: true, counts: { projects: 1, tasks: 1, chatMessages: 1 }, warnings: [] })
    expect(summary.sizeBytes).toBe(statSync(archive).size)
    requestRestore(summary.stagingId)
    expect(existsSync(join(ud, 'restore-pending.json'))).toBe(true)

    closeDb() // the app restarts
    const result = applyPendingRestore(ud, { log: quiet })
    expect(result.status).toBe('applied')
    initDb(ud)
    const db = getDb().$client
    expect(db.prepare('SELECT id FROM projects ORDER BY id').all()).toEqual([{ id: 'p1' }])
    expect(db.prepare('SELECT id, title FROM tasks').all()).toEqual([{ id: 't1', title: 'Task one' }])
    expect(db.prepare('SELECT COUNT(*) AS n FROM remote_devices').get()).toEqual({ n: 1 })
    expect(readFileSync(join(ud, 'attachments', 'a1.png'), 'utf8')).toBe('png')
    expect(readFileSync(join(ud, 'subscriptions', 'claude', 'acc1', '.credentials.json'), 'utf8')).toBe('{"token":"secret"}')
    expect(readFileSync(join(ud, 'remote-identity.enc'), 'utf8')).toBe(`enc:${IDENTITY_JSON}`)
    expect(existsSync(join(ud, 'checkpoints'))).toBe(false)
    expect(existsSync(join(ud, 'restore-pending.json'))).toBe(false)
    expect(stagingDirs(ud)).toEqual([])

    // The replaced data is kept aside.
    const pre = readdirSync(ud).filter((n) => n.startsWith('pre-restore-'))
    expect(pre).toHaveLength(1)
    expect(readFileSync(join(ud, pre[0], 'attachments', 'a1.png'), 'utf8')).toBe('changed')
    const old = new Database(join(ud, pre[0], 'aide.db'), { readonly: true })
    expect(old.prepare('SELECT COUNT(*) AS n FROM projects').get()).toEqual({ n: 2 })
    old.close()
  })

  it('restores onto another computer: warns, drops an undecryptable identity, clears pairings and rewrites data paths', async () => {
    seed(ud)
    configure(ud)
    const archive = join(root, 'backup.tar.gz')
    await createBackup(archive)
    closeDb()

    const other = join(root, 'otherUserData')
    initDb(other)
    writeFileSync(join(other, 'remote-identity.enc'), 'local-identity')
    configure(other, { machineHint: 'machine-b', appVersion: '0.9.0', decrypt: () => { throw Error('Not this keychain') } })
    const summary = await inspectAndStage(archive)
    expect(summary.sameMachine).toBe(false)
    expect(summary.warnings.join('\n')).toMatch(/newer aIDE \(1\.0\.0\)/)
    expect(summary.warnings.join('\n')).toMatch(/OpenRouter key and MCP credentials are encrypted for the original computer/)
    expect(summary.warnings.join('\n')).toMatch(/pairing/)
    const staging = join(other, `.restore-staging-${summary.stagingId}`)
    expect(existsSync(join(staging, 'remote-identity.enc'))).toBe(false)
    const staged = new Database(join(staging, 'aide.db'), { readonly: true })
    expect(staged.prepare('SELECT COUNT(*) AS n FROM remote_devices').get()).toEqual({ n: 0 })
    staged.close()

    requestRestore(summary.stagingId)
    closeDb()
    expect(applyPendingRestore(other, { log: quiet }).status).toBe('applied')
    // The local identity is kept because the backup's could not be used.
    expect(readFileSync(join(other, 'remote-identity.enc'), 'utf8')).toBe('local-identity')
    initDb(other)
    const db = getDb().$client
    const [attachment] = JSON.parse((db.prepare("SELECT attachments FROM tasks WHERE id = 't1'").get() as { attachments: string }).attachments)
    expect(attachment.path).toBe(join(other, 'attachments', 'a1.png'))
    expect(readFileSync(attachment.path, 'utf8')).toBe('png')
    const subs = JSON.parse((db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SUBSCRIPTIONS_KEY) as { value: string }).value)
    expect(subs.accounts[0].configDir).toBe(join(other, 'subscriptions', 'claude', 'acc1'))
    expect(existsSync(join(subs.accounts[0].configDir, '.credentials.json'))).toBe(true)
  })

  describe('rejects unsafe or invalid archives and removes staging', () => {
    const cases: [string, () => Promise<string>, RegExp][] = [
      ['a ../ path', () => buildArchive('dotdot', { 'manifest.json': manifest(), 'aide.db': null, 'sub/x': '' }, { cwdSub: 'sub', preservePaths: true, extra: () => ['../manifest.json', '../aide.db'] }), /outside the archive/],
      ['an absolute path', () => buildArchive('abs', { 'manifest.json': manifest(), 'aide.db': null, 'attachments/x': 'x' }, { preservePaths: true, extra: (dir) => [join(dir, 'attachments', 'x')] }), /absolute path/],
      ['a symlink entry', () => buildArchive('symlink', { 'manifest.json': manifest(), 'aide.db': null }, { extra: (dir) => { mkdirSync(join(dir, 'attachments')); symlinkSync('/etc/hosts', join(dir, 'attachments', 'link')); return ['attachments'] } }), /unsupported entry type SymbolicLink/],
      ['an unknown top-level item', () => buildArchive('unknown', { 'manifest.json': manifest(), 'aide.db': null, 'Preferences': '{}' }), /unexpected item \(Preferences\)/],
      ['a missing manifest', () => buildArchive('nomanifest', { 'aide.db': null }), /manifest\.json is missing/],
      ['an invalid manifest', () => buildArchive('badmanifest', { 'manifest.json': '{not json', 'aide.db': null }), /not valid JSON/],
      ['a foreign manifest', () => buildArchive('foreign', { 'manifest.json': JSON.stringify({ format: 'other', version: 1 }), 'aide.db': null }), /not an aIDE backup/],
      ['an unsupported version', () => buildArchive('version', { 'manifest.json': manifest({ version: 2 }), 'aide.db': null }), /Unsupported backup version 2/],
      ['a corrupt database', () => buildArchive('corrupt', { 'manifest.json': manifest(), 'aide.db': 'this is not sqlite' }), /database in the backup is damaged/],
      ['a database without aIDE tables', () => buildArchive('notaide', { 'manifest.json': manifest() }, { extra: (dir) => { const db = new Database(join(dir, 'aide.db')); db.exec('CREATE TABLE x (y)'); db.close(); return ['aide.db'] } }), /not an aIDE database/],
      ['a top-level file named attachments', () => buildArchive('attfile', { 'manifest.json': manifest(), 'aide.db': null, 'attachments': 'not a folder' }), /attachments is not a folder/],
      ['a top-level file named subscriptions', () => buildArchive('subfile', { 'manifest.json': manifest(), 'aide.db': null, 'subscriptions': 'not a folder' }), /subscriptions is not a folder/],
      ['a file that is not an archive', async () => { const f = join(root, 'plain.tar.gz'); writeFileSync(f, 'hello'); return f }, /not a valid backup archive|not an aIDE backup/]
    ]
    for (const [label, build, error] of cases) {
      it(label, async () => {
        initDb(ud)
        configure(ud)
        const archive = await build()
        await expect(inspectAndStage(archive)).rejects.toThrow(error)
        expect(stagingDirs(ud)).toEqual([])
      })
    }

    it('enforces the size cap', async () => {
      initDb(ud)
      configure(ud)
      const archive = await buildArchive('big', { 'manifest.json': manifest(), 'aide.db': null })
      await expect(inspectAndStage(archive, { maxBytes: 10 })).rejects.toThrow(/too large/)
      expect(stagingDirs(ud)).toEqual([])
    })

    it('the test archives really contain the unsafe entries', async () => {
      const dotdot = await buildArchive('dotdot-check', { 'manifest.json': manifest(), 'aide.db': null, 'sub/x': '' }, { cwdSub: 'sub', preservePaths: true, extra: () => ['../manifest.json', '../aide.db'] })
      expect((await entriesOf(dotdot)).some((e) => e.path.startsWith('../'))).toBe(true)
      const abs = await buildArchive('abs-check', { 'evil.txt': 'x' }, { preservePaths: true, extra: (dir) => [join(dir, 'evil.txt')] })
      expect((await entriesOf(abs)).some((e) => e.path.startsWith('/'))).toBe(true)
    })
  })

  it('entryProblem accepts only allowlisted files and directories', () => {
    expect(entryProblem('manifest.json', 'File')).toBeNull()
    expect(entryProblem('attachments/', 'Directory')).toBeNull()
    expect(entryProblem('subscriptions/claude/x/.credentials.json', 'File')).toBeNull()
    expect(entryProblem('./', 'Directory')).toBeNull()
    expect(entryProblem('attachments/../../x', 'File')).toMatch(/outside/)
    expect(entryProblem('/etc/passwd', 'File')).toMatch(/absolute/)
    expect(entryProblem('C:/x', 'File')).toMatch(/absolute/)
    expect(entryProblem('attachments\\..\\x', 'File')).toMatch(/backslashes/)
    expect(entryProblem('attachments/a', 'Link')).toMatch(/unsupported/)
    expect(entryProblem('aide.db', 'Directory')).toMatch(/unexpected/)
    expect(entryProblem('aide.db/x', 'File')).toMatch(/unexpected/)
    expect(entryProblem('checkpoints/x', 'File')).toMatch(/unexpected/)
    expect(entryProblem('attachments', 'File')).toMatch(/not a folder/)
    expect(entryProblem('subscriptions/', 'File')).toMatch(/not a folder/)
  })

  it('drops an identity that "decrypts" to garbage (wrong key, unauthenticated cipher) and clears pairings', async () => {
    seed(ud)
    configure(ud)
    const archive = join(root, 'backup.tar.gz')
    await createBackup(archive)
    configure(ud, { decrypt: () => '\u0007\u00ff garbage' })
    const summary = await inspectAndStage(archive)
    const staging = join(ud, `.restore-staging-${summary.stagingId}`)
    expect(existsSync(join(staging, 'remote-identity.enc'))).toBe(false)
    const staged = new Database(join(staging, 'aide.db'), { readonly: true })
    expect(staged.prepare('SELECT COUNT(*) AS n FROM remote_devices').get()).toEqual({ n: 0 })
    staged.close()
    expect(summary.warnings.join('\n')).toMatch(/pairing/)
  })

  it('rewrites Windows data paths with this platform\'s separators', async () => {
    const win = 'C:\\Users\\jh\\AppData\\Roaming\\aide'
    const archive = await buildArchive('windows', {
      'manifest.json': manifest({ userDataDir: win, machineHint: 'windows-pc', platform: 'win32' }),
      'attachments/a1.png': 'png'
    }, {
      extra: (dir) => {
        const db = new Database(join(dir, 'aide.db'))
        db.exec(DDL)
        db.prepare("INSERT INTO projects (id, name, path, settings, created_at) VALUES ('p1', 'P', 'C:\\\\p', '{}', 1)").run()
        const attachment = { id: 'a1', name: 'a1.png', path: `${win}\\attachments\\a1.png`, mimeType: 'image/png', size: 3, createdAt: 1 }
        db.prepare("INSERT INTO tasks (id, project_id, title, \"column\", attachments, created_at, updated_at) VALUES ('t1', 'p1', 'T', 'todo', ?, 1, 1)").run(JSON.stringify([attachment]))
        db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(SUBSCRIPTIONS_KEY, JSON.stringify({
          accounts: [{ id: 'acc1', provider: 'codex', label: null, configDir: `${win}\\subscriptions\\codex\\acc1`, addedAt: 1 }], active: {}
        }))
        db.close()
        return ['aide.db']
      }
    })
    initDb(ud)
    configure(ud)
    const summary = await inspectAndStage(archive)
    expect(summary).toMatchObject({ platform: 'win32', sameMachine: false })
    requestRestore(summary.stagingId)
    closeDb()
    expect(applyPendingRestore(ud, { log: quiet }).status).toBe('applied')
    initDb(ud)
    const db = getDb().$client
    const [attachment] = JSON.parse((db.prepare("SELECT attachments FROM tasks WHERE id = 't1'").get() as { attachments: string }).attachments)
    expect(attachment.path).toBe(join(ud, 'attachments', 'a1.png'))
    expect(readFileSync(attachment.path, 'utf8')).toBe('png')
    const subs = JSON.parse((db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SUBSCRIPTIONS_KEY) as { value: string }).value)
    expect(subs.accounts[0].configDir).toBe(join(ud, 'subscriptions', 'codex', 'acc1'))
  })

  it('accepts a symlink to a backup archive', async () => {
    seed(ud)
    configure(ud)
    const archive = join(root, 'backup.tar.gz')
    await createBackup(archive)
    const link = join(root, 'link.tar.gz')
    symlinkSync(archive, link)
    const summary = await inspectAndStage(link)
    expect(summary.counts.projects).toBe(1)
    cancelRestore(summary.stagingId)
    await expect(inspectAndStage(join(root, 'missing.tar.gz'))).rejects.toThrow(/does not exist/)
    await expect(inspectAndStage(root)).rejects.toThrow(/not a regular file/)
  })

  it('rolls back to the original data when the swap fails', async () => {
    seed(ud)
    configure(ud)
    const archive = join(root, 'backup.tar.gz')
    await createBackup(archive)
    getDb().$client.prepare("UPDATE tasks SET title = 'Current' WHERE id = 't1'").run()
    writeFileSync(join(ud, 'attachments', 'a1.png'), 'current')
    const summary = await inspectAndStage(archive)
    requestRestore(summary.stagingId)
    closeDb()

    const staging = join(ud, `.restore-staging-${summary.stagingId}`)
    const result = applyPendingRestore(ud, {
      log: quiet,
      rename: (from, to) => {
        if (from === join(staging, 'attachments')) throw Error('disk full')
        renameSync(from, to)
      }
    })
    expect(result).toEqual({ status: 'failed', error: 'disk full' })
    expect(existsSync(join(ud, 'restore-pending.json'))).toBe(false)
    expect(stagingDirs(ud)).toEqual([])
    expect(readdirSync(ud).filter((n) => n.startsWith('pre-restore-'))).toEqual([])
    expect(readFileSync(join(ud, 'attachments', 'a1.png'), 'utf8')).toBe('current')
    expect(existsSync(join(ud, 'subscriptions', 'claude', 'acc1', '.credentials.json'))).toBe(true)
    initDb(ud)
    expect(getDb().$client.prepare("SELECT title FROM tasks WHERE id = 't1'").get()).toEqual({ title: 'Current' })
  })

  it('keeps only the newest pre-restore folder', async () => {
    seed(ud)
    configure(ud)
    const archive = join(root, 'backup.tar.gz')
    await createBackup(archive)
    mkdirSync(join(ud, 'pre-restore-20000101-000000'))
    mkdirSync(join(ud, 'pre-restore-20000102-000000'))
    requestRestore((await inspectAndStage(archive)).stagingId)
    closeDb()
    const result = applyPendingRestore(ud, { log: quiet, now: new Date(2030, 0, 1, 12, 0, 0) })
    expect(result).toEqual({ status: 'applied', preRestoreDir: join(ud, 'pre-restore-20300101-120000') })
    expect(readdirSync(ud).filter((n) => n.startsWith('pre-restore-'))).toEqual(['pre-restore-20300101-120000'])
  })

  it('does not throw when the marker points at missing staging or is malformed', () => {
    writeFileSync(join(ud, 'restore-pending.json'), JSON.stringify({ stagingDir: '.restore-staging-0123456789abcdef', requestedAt: 1 }))
    writeFileSync(join(ud, 'aide.db'), 'keep')
    expect(applyPendingRestore(ud, { log: quiet }).status).toBe('failed')
    expect(existsSync(join(ud, 'restore-pending.json'))).toBe(false)
    expect(readFileSync(join(ud, 'aide.db'), 'utf8')).toBe('keep')

    writeFileSync(join(ud, 'restore-pending.json'), '{broken')
    expect(applyPendingRestore(ud, { log: quiet }).status).toBe('failed')
    writeFileSync(join(ud, 'restore-pending.json'), JSON.stringify({ stagingDir: '../../etc' }))
    expect(applyPendingRestore(ud, { log: quiet }).status).toBe('failed')
    expect(existsSync(join(ud, 'restore-pending.json'))).toBe(false)
    expect(applyPendingRestore(ud, { log: quiet })).toEqual({ status: 'none' })

    // A marker that is a directory is removed without crashing startup.
    mkdirSync(join(ud, 'restore-pending.json', 'nested'), { recursive: true })
    expect(() => applyPendingRestore(ud, { log: quiet })).not.toThrow()
    expect(existsSync(join(ud, 'restore-pending.json'))).toBe(false)
  })

  it('cancels staged backups and sweeps leftovers not referenced by a pending restore', async () => {
    seed(ud)
    configure(ud)
    const archive = join(root, 'backup.tar.gz')
    await createBackup(archive)
    const a = await inspectAndStage(archive)
    const b = await inspectAndStage(archive)
    cancelRestore(a.stagingId)
    expect(stagingDirs(ud)).toEqual([`.restore-staging-${b.stagingId}`])
    expect(() => cancelRestore('../../x')).toThrow(/Invalid restore id/)
    expect(() => requestRestore(a.stagingId)).toThrow(/staged backup is gone/)

    requestRestore(b.stagingId)
    cancelRestore(b.stagingId) // a pending restore's staging is never cancelled
    mkdirSync(join(ud, '.restore-staging-ffffffffffffffff'))
    mkdirSync(join(ud, '.backup-tmp-1234'))
    sweepBackupLeftovers(ud)
    expect(stagingDirs(ud)).toEqual([`.restore-staging-${b.stagingId}`])
    expect(readdirSync(ud).some((n) => n.startsWith('.backup-tmp-'))).toBe(false)
  })
})

it('backupPath always yields a .tar.gz or .tgz name', () => {
  expect(backupPath('/d/backup')).toBe('/d/backup.tar.gz')
  expect(backupPath('/d/backup.gz')).toBe('/d/backup.tar.gz')
  expect(backupPath('/d/backup.tar.gz')).toBe('/d/backup.tar.gz')
  expect(backupPath('/d/backup.tgz')).toBe('/d/backup.tgz')
})

it('compareVersions orders dotted versions', () => {
  expect(compareVersions('1.2.0', '1.10.0')).toBe(-1)
  expect(compareVersions('2.0.0', '1.9.9')).toBe(1)
  expect(compareVersions('1.0', '1.0.0-beta')).toBe(0)
})
