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
import { geminiAdapter } from '../src/main/agents/geminiAdapter'
import { validateCapabilities } from '../src/main/openrouter/catalog'
import { dispatchPrompt, humanFeedbackPrompt, orchestratorPrompt, planPrompt, reviewerPrompt, steeringPrompt, workerPrompt } from '../src/main/orchestration/prompts'
import { imageFingerprints, newImages } from '../src/main/orchestration/runContext'
import { copyAttachments, initAttachments, readAsDataUrl, removeAttachmentFile, removeTaskAttachments, saveAttachments, saveImages } from '../src/main/attachments'
import { getDb, initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { IMAGE_MIME_TYPES, isImageAttachment, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_PROMPT, MAX_IMAGE_BYTES, normalizeAttachmentMimeType, type Task, type TaskAttachment } from '../src/shared/types'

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

const att = (path: string, mimeType = 'image/png', name = 'n'): TaskAttachment => ({ id: 'i', name, path, mimeType, size: 1, createdAt: 0 })
const task = (attachments: TaskAttachment[]): Task => ({
  id: 't', projectId: 'p', title: 'T', description: 'D', mode: 'implement', documentPath: null, column: 'backlog', runState: 'idle', statusText: null,
  order: 0, repo: null, dispatchPlan: null, parentId: null, agentGuard: false, skipReview: false, direct: false, branch: null, worktreePath: null, appliedCommit: null, attachments, createdAt: 0, updatedAt: 0
})

describe('attachment type normalization', () => {
  it('keeps IMAGE_MIME_TYPES image-only and normalizes supported documents', () => {
    expect(IMAGE_MIME_TYPES).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
    expect(normalizeAttachmentMimeType('SPEC.MD', '')).toBe('text/markdown')
    expect(normalizeAttachmentMimeType('guide.Markdown', 'application/octet-stream')).toBe('text/markdown')
    expect(normalizeAttachmentMimeType('README.md', 'text/plain')).toBe('text/markdown')
    expect(normalizeAttachmentMimeType('README.md', 'text/plain; charset=utf-8')).toBe('text/markdown')
    expect(normalizeAttachmentMimeType('notes.TXT', '')).toBe('text/plain')
    expect(normalizeAttachmentMimeType('report.PDF', 'application/octet-stream')).toBe('application/pdf')
    expect(normalizeAttachmentMimeType('photo.JPEG', '')).toBe('image/jpeg')
    expect(normalizeAttachmentMimeType('evil.svg', 'image/svg+xml')).toBeNull()
    expect(normalizeAttachmentMimeType('page.html', 'text/html')).toBeNull()
    expect(normalizeAttachmentMimeType('payload.bin', 'application/octet-stream')).toBeNull()
    expect(normalizeAttachmentMimeType('unknown', '')).toBeNull()
    expect(isImageAttachment({ name: 'a.png', mimeType: 'image/png' })).toBe(true)
    expect(isImageAttachment({ name: 'a.pdf', mimeType: 'application/pdf' })).toBe(false)
    expect(isImageAttachment({ name: 'a.md', mimeType: 'text/markdown' })).toBe(false)
    expect(isImageAttachment({ name: 'a.txt', mimeType: 'text/plain' })).toBe(false)
  })

  it('never passes documents to codex --image and does not require image capability on text-only OpenRouter models', async () => {
    await codexAdapter.run({ ...base, readablePaths: ['/tmp/docs/spec.pdf', '/tmp/docs/notes.md'], referenceFiles: ['/tmp/ref/review.txt'] }, () => {}).result
    expect(argsOf()).not.toContain('--image')
    vi.mocked(spawnLines).mockClear()
    await claudeAdapter.run({ ...base, readablePaths: ['/tmp/docs/spec.pdf'], referenceFiles: ['/tmp/ref/review.txt'] }, () => {}).result
    const cArgs = argsOf()
    expect(cArgs).toContain('/tmp/docs')
    expect(cArgs).toContain('/tmp/ref')
    vi.mocked(spawnLines).mockClear()
    await geminiAdapter.run({ ...base, readablePaths: ['/tmp/docs/spec.pdf'], referenceFiles: ['/tmp/ref/review.txt'] }, () => {}).result
    const gArgs = argsOf()
    expect(gArgs).toContain('/tmp/docs')
    expect(gArgs).toContain('/tmp/ref')

    expect(() =>
      validateCapabilities(
        { contextLength: 100_000, maxCompletionTokens: 4096, inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools'] },
        { images: [] }
      )
    ).not.toThrow()
  })
})

describe('prompts', () => {
  it('worker prompt lists task attachments including documents', () => {
    const p = workerPrompt(task([att('/a/one.png'), att('/a/spec.pdf', 'application/pdf', 'spec.pdf')]), null)
    expect(p).toMatch(/<attachments>[\s\S]*- \/a\/one\.png[\s\S]*- \/a\/spec\.pdf[\s\S]*<\/attachments>/)
    expect(p).toContain('Attached documents')
    expect(workerPrompt(task([]), null)).not.toContain('<attachments>')
  })
  it('human feedback prompt lists follow-up images and preserves documents in continuation mode even when delta images are empty', () => {
    const p = humanFeedbackPrompt(task([]), 'fix it', { applied: false, resumed: true }, ['/f/shot.png'])
    expect(p).toContain('- /f/shot.png')
    expect(p).toContain('follow-up')

    const cont = humanFeedbackPrompt(
      task([att('/a/init.pdf', 'application/pdf', 'init.pdf')]),
      'follow the new spec',
      { applied: false, resumed: true },
      [],
      null,
      null,
      null,
      { continuation: true, images: [] },
      ['/f/new-spec.md']
    )
    expect(cont).toContain('- /f/new-spec.md')
    expect(cont).toContain('Follow-up attached documents')
  })
  it('steering prompt preserves documents even when imagesOverride is empty', () => {
    const p = steeringPrompt([{ text: '', images: [], documents: ['/s/notes.txt'] }], [])
    expect(p).toContain('(see attached file(s))')
    expect(p).toContain('- /s/notes.txt')
  })
  it('orchestrator, reviewer, dispatch, and plan prompts include document attachments', () => {
    const docTask = task([att('/a/guide.md', 'text/markdown', 'guide.md')])
    expect(orchestratorPrompt(docTask, [{ provider: 'claude', model: 'm' }], 'hi', [], null, undefined, undefined, ['/f/add.pdf'])).toContain('/a/guide.md')
    expect(orchestratorPrompt(docTask, [{ provider: 'claude', model: 'm' }], 'hi', [], null, undefined, undefined, ['/f/add.pdf'])).toContain('/f/add.pdf')
    expect(reviewerPrompt(docTask, 'diff', 'ok', 'hi', false, [], null, null, undefined, {}, ['/f/rev.txt'])).toContain('/f/rev.txt')
    expect(dispatchPrompt(docTask, [], [{ provider: 'claude', model: 'm' }], 'hi', [], undefined, undefined, ['/f/disp.md'])).toContain('/f/disp.md')
    expect(planPrompt(docTask, { repos: ['.'], feedback: 'hi', feedbackDocuments: ['/f/plan.pdf'] })).toContain('/f/plan.pdf')
  })
})

describe('attachments storage', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aide-att-'))
    initAttachments(root)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('rejects bad mime, empty file, oversize, and >10 per upload without leaving files', () => {
    expect(() => saveImages('t1', [{ ...png(), mimeType: 'image/svg+xml' }], 'task')).toThrow(/unsupported/)
    expect(() => saveAttachments('t1', [{ name: 'empty.txt', mimeType: 'text/plain', data: new Uint8Array() }], 'task')).toThrow(/empty/)
    expect(() => saveImages('t1', [png(MAX_IMAGE_BYTES + 1)], 'task')).toThrow(/larger/)
    expect(() => saveAttachments('t1', Array.from({ length: MAX_ATTACHMENTS_PER_PROMPT + 1 }, (_, i) => ({ name: `f${i}.txt`, mimeType: 'text/plain', data: new Uint8Array([1]) })), 'task')).toThrow(/at most 10/)
    expect(existsSync(join(root, 't1'))).toBe(false)
  })
  it('stores mixed images and documents with canonical metadata, extensions, safe names, data URLs, and independent copies', () => {
    const saved = saveAttachments('t1', [
      { ...png(), name: '../../evil.png' },
      { name: 'SPEC.MD', mimeType: '', data: new TextEncoder().encode('# Spec') },
      { name: 'notes.markdown', mimeType: 'text/plain', data: new TextEncoder().encode('Notes') },
      { name: 'log.TXT', mimeType: 'application/octet-stream', data: new TextEncoder().encode('Line 1') },
      { name: 'manual.PDF', mimeType: 'application/pdf', data: new Uint8Array([0x25, 0x50, 0x44, 0x46]) }
    ], 'task')
    expect(saved.map((a) => a.mimeType)).toEqual([
      'image/png',
      'text/markdown',
      'text/markdown',
      'text/plain',
      'application/pdf'
    ])
    expect(saved[0].path.endsWith('.png')).toBe(true)
    expect(saved[1].path.endsWith('.md')).toBe(true)
    expect(saved[2].path.endsWith('.markdown')).toBe(true)
    expect(saved[3].path.endsWith('.txt')).toBe(true)
    expect(saved[4].path.endsWith('.pdf')).toBe(true)
    for (const a of saved) {
      expect(relative(root, a.path).startsWith('..')).toBe(false)
      expect(a.name).not.toMatch(/[\\/]/)
    }
    expect(readAsDataUrl(saved[1])).toMatch(/^data:text\/markdown;base64,/)
    expect(readAsDataUrl(saved[4])).toMatch(/^data:application\/pdf;base64,/)
    expect(readdirSync(join(root, 't1'))).toHaveLength(5)

    const copied = copyAttachments('t2', saved)
    expect(copied).toHaveLength(5)
    removeAttachmentFile(saved[1].path)
    expect(existsSync(saved[1].path)).toBe(false)
    expect(existsSync(copied[1].path)).toBe(true)

    removeTaskAttachments('t1')
    expect(existsSync(join(root, 't1'))).toBe(false)
    expect(existsSync(copied[4].path)).toBe(true)
    expect(MAX_ATTACHMENT_BYTES).toBe(MAX_IMAGE_BYTES)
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
