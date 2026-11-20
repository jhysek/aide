import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import Database from 'better-sqlite3'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn() } }))
import { spawnLines } from '../src/main/agents/process'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { humanFeedbackPrompt, workerPrompt } from '../src/main/orchestration/prompts'
import { imageFingerprints, newImages } from '../src/main/orchestration/runContext'
import { initAttachments, removeTaskAttachments, saveImages } from '../src/main/attachments'
import { getDb, initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { MAX_IMAGE_BYTES, type Task, type TaskAttachment } from '../src/shared/types'

const base = { cwd: '/project', model: 'm', prompt: 'hi' }
const png = (n = 8) => ({ name: 'a.png', mimeType: 'image/png', data: new Uint8Array(n).fill(1) })

beforeEach(() => {
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
})
const argsOf = () => vi.mocked(spawnLines).mock.calls[0][1]

describe('adapter image flags', () => {
  const images = ['/tmp/x/a.png', '/tmp/x/b.png']
  it('claude adds each image dir once', async () => {
    await claudeAdapter.run({ ...base, images }, () => {}).result
    const args = argsOf()
    expect(args.filter((a) => a === '--add-dir')).toHaveLength(1)
    expect(args[args.indexOf('--add-dir') + 1]).toBe('/tmp/x')
  })
  it.each([undefined, 'sess'])('codex passes --image before --json (%s)', async (resumeSessionId) => {
    await codexAdapter.run({ ...base, images, resumeSessionId }, () => {}).result
    const args = argsOf()
    images.forEach((img) => {
      const i = args.indexOf(img)
      expect(args[i - 1]).toBe('--image')
      expect(i).toBeLessThan(args.indexOf('--json'))
    })
    expect(args.at(-1)).toBe('-')
  })
  it('adds nothing without images', async () => {
    await claudeAdapter.run(base, () => {}).result
    expect(argsOf()).not.toContain('--add-dir')
    vi.mocked(spawnLines).mockClear()
    await codexAdapter.run(base, () => {}).result
    expect(argsOf()).not.toContain('--image')
  })
  it('keeps readablePaths and referenceFiles as --add-dir on claude without resending codex --image', async () => {
    await claudeAdapter.run({ ...base, readablePaths: ['/tmp/r/a.png'], referenceFiles: ['/tmp/ref/pkt.txt'] }, () => {}).result
    const cArgs = argsOf()
    expect(cArgs).toContain('/tmp/r')
    expect(cArgs).toContain('/tmp/ref')
    vi.mocked(spawnLines).mockClear()
    await codexAdapter.run({ ...base, readablePaths: ['/tmp/r/a.png'], referenceFiles: ['/tmp/ref/pkt.txt'] }, () => {}).result
    expect(argsOf()).not.toContain('--image')
  })
})

describe('per-session image fingerprinting and delta selection', () => {
  it('deduplicates unchanged images and redelivers changed or newly added images', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aide-img-fp-'))
    try {
      const a = join(dir, 'a.png')
      const b = join(dir, 'b.png')
      writeFileSync(a, 'bytes-a-v1')
      writeFileSync(b, 'bytes-b-v1')
      const attachments: TaskAttachment[] = [
        { id: 'att-a', name: 'a.png', path: a, mimeType: 'image/png', size: 10, createdAt: 0 }
      ]
      const fp1 = imageFingerprints([a], attachments)
      expect(fp1).toHaveLength(1)
      expect(fp1[0].id).toBe('att-a')
      expect(JSON.stringify(fp1)).not.toContain(dir)
      expect(newImages([a], fp1, fp1, attachments)).toEqual([])

      // Adding new image b delivers only b.
      const fp2 = imageFingerprints([a, b], attachments)
      expect(newImages([a, b], fp2, fp1, attachments)).toEqual([b])

      // Changing bytes of a redelivers a.
      writeFileSync(a, 'bytes-a-v2')
      const fp3 = imageFingerprints([a, b], attachments)
      expect(newImages([a, b], fp3, fp2, attachments)).toEqual([a])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

const att = (path: string): TaskAttachment => ({ id: 'i', name: 'n', path, mimeType: 'image/png', size: 1, createdAt: 0 })
const task = (attachments: TaskAttachment[]): Task => ({
  id: 't', projectId: 'p', title: 'T', description: 'D', column: 'backlog', runState: 'idle', statusText: null,
  order: 0, branch: null, worktreePath: null, appliedCommit: null, attachments, createdAt: 0, updatedAt: 0
})

describe('prompts', () => {
  it('worker prompt lists task attachments', () => {
    const p = workerPrompt(task([att('/a/one.png')]), null)
    expect(p).toMatch(/<attachments>[\s\S]*- \/a\/one\.png[\s\S]*<\/attachments>/)
    expect(workerPrompt(task([]), null)).not.toContain('<attachments>')
  })
  it('human feedback prompt lists follow-up images', () => {
    const p = humanFeedbackPrompt(task([]), 'fix it', { applied: false, resumed: true }, ['/f/shot.png'])
    expect(p).toContain('- /f/shot.png')
    expect(p).toContain('follow-up')
  })
})

describe('attachments storage', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aide-att-'))
    initAttachments(root)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('rejects bad mime and oversize', () => {
    expect(() => saveImages('t1', [{ ...png(), mimeType: 'image/svg+xml' }], 'task')).toThrow(/unsupported/)
    expect(() => saveImages('t1', [png(MAX_IMAGE_BYTES + 1)], 'task')).toThrow(/larger/)
    expect(existsSync(join(root, 't1'))).toBe(false)
  })
  it('writes with a safe name inside the root and removes the dir', () => {
    const [a] = saveImages('t1', [{ ...png(), name: '../../evil.png' }], 'followup')
    expect(relative(root, a.path).startsWith('..')).toBe(false)
    expect(a.name).not.toMatch(/[\\/]/)
    expect(readdirSync(join(root, 't1'))).toHaveLength(1)
    removeTaskAttachments('t1')
    expect(existsSync(join(root, 't1'))).toBe(false)
  })
})

describe('db migration', () => {
  it('adds attachments column to old databases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aide-db-'))
    const old = new Database(join(dir, 'aide.db'))
    old.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, settings TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', "column" TEXT NOT NULL, run_state TEXT NOT NULL DEFAULT 'idle', status_text TEXT, "order" INTEGER NOT NULL DEFAULT 0, branch TEXT, worktree_path TEXT, applied_commit TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO tasks (id, project_id, title, "column", created_at, updated_at) VALUES ('old', 'p', 't', 'backlog', 1, 1);`)
    old.close()
    initDb(dir)
    const cols = (getDb().$client as Database.Database).prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
    expect(cols.map((c) => c.name)).toContain('attachments')
    expect(repo.getTask('old').attachments).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })
  it('new tasks have empty attachments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aide-db-'))
    initDb(dir)
    const project = repo.createProject('p', '/tmp/p')
    expect(repo.createTask({ projectId: project.id, title: 't', description: '' }).attachments).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })
})
