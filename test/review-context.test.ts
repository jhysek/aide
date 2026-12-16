import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectToolsContext, ReviewContext } from '../src/shared/projectTools'
import { PROJECT_TOOL_NAMES } from '../src/shared/projectTools'
import { WORKSPACE_TARGET } from '../src/shared/types'
import {
  captureReviewContext,
  INLINE_DIFF_THRESHOLD,
  NATIVE_REVIEW_VERIFIED,
  nativeReviewPacket,
  reviewInlinePatch,
  reviewManifest,
  reviewPatch,
  validateReviewContext,
  workspaceChangedFiles
} from '../src/main/orchestration/reviewContext'
import { reviewGit, reviewRange } from '../src/main/git/worktrees'
import { callTool, listTools, MAX_OUTPUT } from '../src/main/projectTools/handlers'
import { handleLine } from '../src/main/projectTools/rpc'
import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { initAttachments } from '../src/main/attachments'
import { getAdapter } from '../src/main/agents/registry'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))

let dir: string
let main: string
let wt: string

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim()
const commit = (cwd: string, msg: string) => { sh(cwd, 'add', '-A'); sh(cwd, 'commit', '-q', '-m', msg) }
const textOf = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('\n')
const meta = (r: { content: { text: string }[] }) => JSON.parse(textOf(r).match(/<paging>([\s\S]*)<\/paging>$/)![1])

/** Snapshot of everything a read-only helper must leave unchanged. */
function gitState(cwd: string) {
  const gitDir = sh(cwd, 'rev-parse', '--absolute-git-dir')
  const index = join(gitDir, 'index')
  return {
    status: sh(cwd, 'status', '--porcelain=v1', '--untracked-files=all'),
    cached: sh(cwd, 'diff', '--cached'),
    index: existsSync(index) ? createHash('sha256').update(readFileSync(index)).digest('hex') : null,
    head: sh(cwd, 'rev-parse', 'HEAD')
  }
}

beforeEach(() => {
  // Temporary repositories live outside the real workspace.
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'aide-review-ctx-')))
  main = join(dir, 'repo')
  mkdirSync(main)
  // The main checkout's current branch is deliberately not named "main".
  sh(main, 'init', '-q', '-b', 'trunk')
  writeFileSync(join(main, 'keep.txt'), 'keep\n')
  writeFileSync(join(main, 'edit.txt'), 'one\n')
  writeFileSync(join(main, 'gone.txt'), 'bye\n')
  writeFileSync(join(main, 'old-name.txt'), 'rename me please, enough content to detect a rename\n')
  writeFileSync(join(main, 'script.sh'), 'echo hi\n')
  commit(main, 'base')
  wt = join(dir, 'wt')
  sh(main, 'worktree', 'add', '-q', '-b', 'aide/x', wt)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function seedChanges() {
  writeFileSync(join(wt, 'added.txt'), 'new\n')
  writeFileSync(join(wt, 'edit.txt'), 'two\n')
  unlinkSync(join(wt, 'gone.txt'))
  sh(wt, 'mv', 'old-name.txt', 'new-name.txt')
  chmodSync(join(wt, 'script.sh'), 0o755)
  writeFileSync(join(wt, 'logo.bin'), Buffer.from([0, 1, 2, 3, 0, 255]))
  symlinkSync('keep.txt', join(wt, 'link'))
  writeFileSync(join(wt, 'tab\there.txt'), 'tab\n')
  writeFileSync(join(wt, 'new\nline.txt'), 'nl\n')
  writeFileSync(join(wt, 'ünïcødé.txt'), 'u\n')
  writeFileSync(join(wt, '-leading.txt'), 'dash\n')
  commit(wt, 'worker')
}

describe('captured review manifests', () => {
  it('lists every change kind and unusual path without touching the index or worktree', async () => {
    seedChanges()
    const before = gitState(wt)
    const range = await reviewRange(main, wt)
    expect(range.baseCommit).toBe(sh(main, 'rev-parse', 'trunk'))
    const files = await reviewManifest(wt, range)
    const byPath = new Map(files.map((f) => [f.path, f]))
    expect(byPath.get('added.txt')?.changeKind).toBe('added')
    expect(byPath.get('edit.txt')?.changeKind).toBe('modified')
    expect(byPath.get('gone.txt')?.changeKind).toBe('deleted')
    expect(byPath.get('new-name.txt')).toMatchObject({ changeKind: 'renamed', oldPath: 'old-name.txt' })
    expect(byPath.get('script.sh')).toMatchObject({ oldMode: '100644', mode: '100755' })
    expect(byPath.get('logo.bin')).toMatchObject({ binary: true })
    expect(byPath.get('link')).toMatchObject({ mode: '120000' })
    for (const p of ['tab\there.txt', 'new\nline.txt', 'ünïcødé.txt', '-leading.txt']) expect(byPath.has(p), p).toBe(true)
    expect(new Set(files.map((f) => f.id)).size).toBe(files.length)
    const patch = await reviewPatch({ ...(await captureReviewContext(main, wt)) }, 'cumulative', byPath.get('-leading.txt')!.id)
    expect(patch).toContain('+dash')
    expect(gitState(wt)).toEqual(before)
  })

  it('records submodule changes as metadata', async () => {
    const sub = join(dir, 'sub')
    mkdirSync(sub)
    sh(sub, 'init', '-q', '-b', 'main')
    writeFileSync(join(sub, 'a'), 'a\n')
    commit(sub, 'sub')
    sh(wt, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/sub')
    commit(wt, 'add submodule')
    const ctx = await captureReviewContext(main, wt)
    expect(ctx.files.find((f) => f.path === 'vendor/sub')).toMatchObject({ changeKind: 'submodule', mode: '160000' })
  })

  it('ties patches to captured commits even after the branch moves', async () => {
    writeFileSync(join(wt, 'edit.txt'), 'captured\n')
    commit(wt, 'first')
    const ctx = await captureReviewContext(main, wt)
    writeFileSync(join(wt, 'edit.txt'), 'later\n')
    commit(wt, 'second')
    const patch = await reviewPatch(ctx)
    expect(patch).toContain('+captured')
    expect(patch).not.toContain('+later')
    await expect(validateReviewContext(ctx)).rejects.toThrow(/Stale review context/)
  })

  it('creates a fix range only for the same base and an ancestor head', async () => {
    writeFileSync(join(wt, 'edit.txt'), 'v1\n')
    commit(wt, 'v1')
    const first = await captureReviewContext(main, wt)
    expect(first.fix).toBeUndefined()
    writeFileSync(join(wt, 'edit.txt'), 'v2\n')
    commit(wt, 'v2')
    const second = await captureReviewContext(main, wt, first, ['finding'])
    expect(second.fix).toEqual({ baseCommit: first.cumulative.headCommit, headCommit: second.cumulative.headCommit })
    expect(second.fixFiles?.map((f) => f.path)).toEqual(['edit.txt'])
    expect(second.outstandingFindings).toEqual(['finding'])

    // Non-ancestor head (history rewritten): no fix range.
    sh(wt, 'reset', '-q', '--hard', first.cumulative.baseCommit)
    writeFileSync(join(wt, 'edit.txt'), 'rewritten\n')
    commit(wt, 'rewrite')
    const rewritten = await captureReviewContext(main, wt, second)
    expect(rewritten.fix).toBeUndefined()

    // Changed base (main moved and was merged): no fix range.
    writeFileSync(join(main, 'keep.txt'), 'main moved\n')
    commit(main, 'main moves')
    sh(wt, 'merge', '-q', '--no-edit', 'trunk')
    const rebased = await captureReviewContext(main, wt, rewritten)
    expect(rebased.cumulative.baseCommit).not.toBe(rewritten.cumulative.baseCommit)
    expect(rebased.fix).toBeUndefined()
  })

  it('rejects stale base, stale HEAD and a dirty worktree', async () => {
    writeFileSync(join(wt, 'edit.txt'), 'v1\n')
    commit(wt, 'v1')
    const ctx = await captureReviewContext(main, wt)
    await expect(validateReviewContext(ctx)).resolves.toBeUndefined()
    writeFileSync(join(wt, 'dirty.txt'), 'x')
    await expect(validateReviewContext(ctx)).rejects.toThrow(/Stale/)
    unlinkSync(join(wt, 'dirty.txt'))
    await expect(validateReviewContext(ctx)).resolves.toBeUndefined()
    writeFileSync(join(main, 'keep.txt'), 'moved\n')
    commit(main, 'main moves')
    sh(wt, 'merge', '-q', '--no-edit', 'trunk')
    await expect(validateReviewContext(ctx)).rejects.toThrow(/Stale/)
  })

  it('fails visibly on failed Git output and invalid captured commits', async () => {
    await expect(reviewGit(wt, ['diff', 'deadbeef'.repeat(5), 'HEAD'])).rejects.toThrow(/Read-only review Git failed/)
    const bad = { baseCommit: 'HEAD', headCommit: 'HEAD' }
    await expect(reviewManifest(wt, bad)).rejects.toThrow(/Invalid captured review commit/)
    writeFileSync(join(wt, 'edit.txt'), 'v1\n')
    commit(wt, 'v1')
    const ctx = await captureReviewContext(main, wt)
    rmSync(join(main, '.git', 'objects'), { recursive: true, force: true })
    await expect(reviewPatch(ctx)).rejects.toThrow()
  })
})

describe('review delivery', () => {
  const big = (marker: string) => {
    // Many files so the cumulative patch is well beyond the old 150,000-character clip.
    for (let i = 0; i < 40; i++) writeFileSync(join(wt, `gen-${String(i).padStart(2, '0')}.txt`), `${'filler line\n'.repeat(400)}`)
    writeFileSync(join(wt, 'zz-late.ts'), `${'const ok = 1\n'.repeat(200)}export const defect = ${marker}\n`)
    commit(wt, 'big')
  }

  it('inlines a patch at the 12,000-character threshold but not above it', async () => {
    writeFileSync(join(wt, 'edit.txt'), 'small\n')
    commit(wt, 'small')
    const ctx = await captureReviewContext(main, wt)
    const full = await reviewPatch(ctx)
    const exact = await reviewInlinePatch(ctx, 'cumulative', full.length)
    expect(exact).toEqual({ inline: true, patch: full })
    const over = await reviewInlinePatch(ctx, 'cumulative', full.length - 1)
    expect(over).toEqual({ inline: false, totalChars: full.length })
    expect(INLINE_DIFF_THRESHOLD).toBe(12_000)
  })

  it('reaches a seeded defect beyond character 150,000 through review_changes pages and the native packet', async () => {
    big('"SEEDED_DEFECT_TOKEN"')
    const before = gitState(wt)
    const ctx = await captureReviewContext(main, wt)
    const full = await reviewPatch(ctx)
    expect(full.length).toBeGreaterThan(150_000)
    expect(full.indexOf('SEEDED_DEFECT_TOKEN')).toBeGreaterThan(150_000)
    expect((await reviewInlinePatch(ctx)).inline).toBe(false)

    const snap: ProjectToolsContext = {
      role: 'reviewer', review: ctx, projectName: 'p', projectPath: main, isGitRepo: true, kind: 'single',
      repos: [], hiddenRepos: [], currentRepo: '.', cwd: wt
    }
    // Manifest pages reconstruct the complete manifest.
    let manifestText = ''
    let cursor: string | undefined
    for (let i = 0; i < 20; i++) {
      const res = await callTool('review_changes', { kind: 'manifest', ...(cursor ? { cursor } : {}) }, snap)
      expect(res.isError).toBeFalsy()
      manifestText += (res.structuredContent as { content: string }).content
      const m = meta(res)
      if (m.complete) break
      cursor = m.next.cursor
    }
    const manifest = JSON.parse(manifestText)
    expect(manifest.files).toHaveLength(ctx.files.length)
    expect(manifest.contextId).toBe(ctx.id)

    // Every file's patch pages are complete; concatenated patches contain the seeded defect.
    let seen = ''
    for (const f of manifest.files) {
      let body = ''
      let c: string | undefined
      for (let i = 0; i < 20; i++) {
        const res = await callTool('review_changes', { kind: 'patch', fileId: f.id, ...(c ? { cursor: c } : {}) }, snap)
        expect(res.isError, textOf(res).slice(0, 200)).toBeFalsy()
        expect(textOf(res).length).toBeLessThanOrEqual(MAX_OUTPUT)
        body += (res.structuredContent as { content: string }).content
        const m = meta(res)
        if (m.complete) break
        c = m.next.cursor
      }
      expect(body).toContain(await reviewPatch(ctx, 'cumulative', f.id))
      seen += body
    }
    expect(seen).toContain('SEEDED_DEFECT_TOKEN')

    const packet = await nativeReviewPacket(ctx)
    const packetText = readFileSync(packet.file, 'utf8')
    expect(packetText).toContain(full)
    expect(packetText).toContain(ctx.id)
    expect(statSync(packet.file).mode & 0o777).toBe(0o600)
    packet.cleanup()
    expect(existsSync(packet.dir)).toBe(false)
    packet.cleanup()
    expect(gitState(wt)).toEqual(before)
  }, 15_000)

  it('authorizes review_changes only for a reviewer snapshot with a valid context', async () => {
    writeFileSync(join(wt, 'edit.txt'), 'v1\n')
    commit(wt, 'v1')
    const ctx = await captureReviewContext(main, wt)
    const base: ProjectToolsContext = { projectName: 'p', projectPath: main, isGitRepo: true, kind: 'single', repos: [], hiddenRepos: [], currentRepo: '.', cwd: wt }
    const reviewer = { ...base, role: 'reviewer', review: ctx }
    expect(listTools(reviewer).map((t) => t.name)).toEqual([...PROJECT_TOOL_NAMES, 'review_changes'])
    const denied: ProjectToolsContext[] = [
      base,
      { ...base, role: 'worker', review: ctx },
      { ...base, role: 'reviewer' },
      { ...base, role: 'reviewer', review: { ...ctx, id: '../etc' } },
      { ...base, role: 'reviewer', review: { ...ctx, cumulative: { baseCommit: 'main', headCommit: 'HEAD' } } },
      { ...base, role: 'reviewer', review: { ...ctx, cwd: '/somewhere/else' } }
    ]
    for (const snap of denied) {
      expect(listTools(snap).map((t) => t.name)).toEqual([...PROJECT_TOOL_NAMES])
      const res = await callTool('review_changes', { kind: 'manifest' }, snap)
      expect(res.isError).toBe(true)
    }
    // JSON-RPC listing follows the same authorization.
    const list = JSON.parse((await handleLine('{"jsonrpc":"2.0","id":1,"method":"tools/list"}', base))!)
    expect(list.result.tools.map((t: { name: string }) => t.name)).not.toContain('review_changes')
    const listed = JSON.parse((await handleLine('{"jsonrpc":"2.0","id":1,"method":"tools/list"}', reviewer))!)
    expect(listed.result.tools.map((t: { name: string }) => t.name)).toContain('review_changes')

    // Arbitrary paths, revisions, Git arguments and unknown file IDs are refused.
    for (const args of [
      { kind: 'patch', fileId: 'edit.txt' },
      { kind: 'patch', fileId: ctx.files[0].id, path: '/etc/passwd' },
      { kind: 'patch', fileId: ctx.files[0].id, revision: 'HEAD~1' },
      { kind: 'patch', fileId: ctx.files[0].id, args: ['--output=/tmp/x'] },
      { kind: 'patch', fileId: ctx.files[0].id, range: 'HEAD..main' },
      { kind: 'patch' },
      { kind: 'manifest', range: 'fix' },
      { kind: 'manifest', fileId: ctx.files[0].id },
      { kind: 'exec' }
    ]) {
      const res = await callTool('review_changes', args, reviewer)
      expect(res.isError, JSON.stringify(args)).toBe(true)
    }
    const cursorFromOther = meta(await callTool('read_file', { path: 'edit.txt', limit: 1 }, { ...base, currentRepo: '.' }))
    expect(cursorFromOther.complete).toBe(true)
  })

  it('keeps metadata-only entries discoverable with an explicit no-text note', async () => {
    chmodSync(join(wt, 'script.sh'), 0o755)
    writeFileSync(join(wt, 'logo.bin'), Buffer.from([0, 1, 2, 0]))
    commit(wt, 'meta')
    const ctx: ReviewContext = await captureReviewContext(main, wt)
    const snap: ProjectToolsContext = { role: 'reviewer', review: ctx, projectName: 'p', projectPath: main, isGitRepo: true, kind: 'single', repos: [], hiddenRepos: [], currentRepo: '.', cwd: wt }
    const mode = ctx.files.find((f) => f.path === 'script.sh')!
    const out = textOf(await callTool('review_changes', { kind: 'patch', fileId: mode.id }, snap))
    expect(out).toContain('"mode": "100755"')
    const bin = ctx.files.find((f) => f.path === 'logo.bin')!
    expect(textOf(await callTool('review_changes', { kind: 'patch', fileId: bin.id }, snap))).toMatch(/Binary files|No textual patch/)

    // Temporary native review packets live outside allowed roots and are refused by read_file.
    const packet = await nativeReviewPacket(ctx)
    try {
      const refused = await callTool('read_file', { path: packet.file }, snap)
      expect(refused.isError).toBe(true)
      expect(textOf(refused)).toContain('outside the project folder')
    } finally {
      packet.cleanup()
    }
  })

  it('validates workspaceChangedFiles strictly across roots, repos, .git, symlinks and invalid inputs', () => {
    const ws = join(dir, 'ws')
    mkdirSync(join(ws, 'notes'), { recursive: true })
    mkdirSync(join(ws, 'repo-a', '.git'), { recursive: true })
    mkdirSync(join(ws, 'hidden-repo', '.git'), { recursive: true })
    mkdirSync(join(ws, 'nested', '.git'), { recursive: true })
    mkdirSync(join(ws, 'nested', 'sub'), { recursive: true })
    writeFileSync(join(ws, 'notes', 'a.md'), 'hello\n')
    writeFileSync(join(ws, 'repo-a', 'x.ts'), 'x\n')
    writeFileSync(join(ws, 'hidden-repo', 'secret.txt'), 's\n')
    writeFileSync(join(ws, 'nested', 'sub', 'f.txt'), 'f\n')
    writeFileSync(join(dir, 'outside.txt'), 'out\n')
    symlinkSync(join(dir, 'outside.txt'), join(ws, 'notes', 'escape.txt'))
    symlinkSync(join(ws, 'repo-a', 'x.ts'), join(ws, 'notes', 'repo-link.ts'))

    const okReport = 'Done\n<changed_files>["notes/a.md", "./notes/a.md"]</changed_files>'
    expect(workspaceChangedFiles(okReport, ws, ['repo-a'])).toEqual(['notes/a.md'])

    for (const bad of [
      'No changed files block',
      '<changed_files>{not json}</changed_files>',
      '<changed_files>{"a":1}</changed_files>',
      '<changed_files>[123]</changed_files>',
      '<changed_files>["/etc/passwd"]</changed_files>',
      '<changed_files>["C:\\\\win.txt"]</changed_files>',
      '<changed_files>["../outside.txt"]</changed_files>',
      '<changed_files>["notes/../outside.txt"]</changed_files>',
      '<changed_files>[".git/config"]</changed_files>',
      '<changed_files>[".aide/state.json"]</changed_files>',
      '<changed_files>["repo-a/x.ts"]</changed_files>',
      '<changed_files>["hidden-repo/secret.txt"]</changed_files>',
      '<changed_files>["nested/sub/f.txt"]</changed_files>',
      '<changed_files>["notes/escape.txt"]</changed_files>',
      '<changed_files>["notes/repo-link.ts"]</changed_files>',
      '<changed_files>["notes/missing.txt"]</changed_files>',
      '<changed_files>["notes"]</changed_files>'
    ]) {
      expect(() => workspaceChangedFiles(bad, ws, ['repo-a']), bad).toThrow()
    }
  })

  it('handles workspace <needs_input> before <changed_files> and reviews valid workspace reports without git', async () => {
    const dbDir = join(dir, 'db-ws')
    const ws = join(dir, 'ws-pipe')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'doc.md'), 'original\n')
    initDb(dbDir)
    initAttachments(join(dir, 'att-ws'))
    try {
      const project = repo.createProject('WS', ws)
      let workerCalls = 0
      let reviewerPromptSeen = ''
      vi.mocked(getAdapter).mockImplementation((provider) => ({
        provider,
        run(opts) {
          const props = (opts.jsonSchema as any)?.properties ?? {}
          if (props.verdict) {
            reviewerPromptSeen = opts.prompt
            return { result: Promise.resolve({ exitCode: 0, sessionId: 'r', finalText: '', structured: { verdict: 'approve', summary: 'ok', comments: [] }, isError: false, cancelled: false }), cancel: vi.fn() }
          }
          workerCalls++
          if (workerCalls === 1) {
            return { result: Promise.resolve({ exitCode: 0, sessionId: 'w1', finalText: '<needs_input>Which section?</needs_input>', structured: null, isError: false, cancelled: false }), cancel: vi.fn() }
          }
          writeFileSync(join(ws, 'doc.md'), 'updated\n')
          return { result: Promise.resolve({ exitCode: 0, sessionId: 'w1', finalText: 'Updated.\n<changed_files>["doc.md"]</changed_files>', structured: null, isError: false, cancelled: false }), cancel: vi.fn() }
        }
      }))

      const task = repo.createTask({ projectId: project.id, title: 'Update doc', description: 'Update doc.md', repo: WORKSPACE_TARGET })
      startTask(task.id, { workerIndex: 0 })
      for (let i = 0; i < 200 && isRunning(task.id); i++) await new Promise((r) => setTimeout(r, 20))
      expect(repo.getTask(task.id).runState).toBe('needs_input')

      // Answer worker question; now worker finishes with <changed_files> and reviewer runs without Git.
      startTask(task.id, { feedback: 'Section 1' })
      for (let i = 0; i < 200 && isRunning(task.id); i++) await new Promise((r) => setTimeout(r, 20))
      expect(repo.getTask(task.id)).toMatchObject({ column: 'done', runState: 'idle' })
      expect(reviewerPromptSeen).toContain('["doc.md"]')
      expect(reviewerPromptSeen).toContain('no Git baseline exists')

      // Missing <changed_files> fails visibly.
      vi.mocked(getAdapter).mockImplementation((provider) => ({
        provider,
        run(opts) {
          const props = (opts.jsonSchema as any)?.properties ?? {}
          if (props.verdict) return { result: Promise.resolve({ exitCode: 0, sessionId: 'r', finalText: '', structured: { verdict: 'approve', summary: 'ok', comments: [] }, isError: false, cancelled: false }), cancel: vi.fn() }
          return { result: Promise.resolve({ exitCode: 0, sessionId: 'w2', finalText: 'Done without tag', structured: null, isError: false, cancelled: false }), cancel: vi.fn() }
        }
      }))
      const badTask = repo.createTask({ projectId: project.id, title: 'Missing tag', description: 'Edit', repo: WORKSPACE_TARGET })
      startTask(badTask.id, { workerIndex: 0 })
      for (let i = 0; i < 200 && isRunning(badTask.id); i++) await new Promise((r) => setTimeout(r, 20))
      expect(repo.getTask(badTask.id)).toMatchObject({ runState: 'failed' })
      expect(repo.getTask(badTask.id).statusText).toContain('<changed_files>')
    } finally {
      getDb().$client.close()
    }
  })

  it('accepts workspace files when the former root repository is still hidden, but rejects files in a hidden repository', async () => {
    const ws = join(dir, 'ws-hidden-root')
    mkdirSync(join(ws, 'docs'), { recursive: true })
    // Below the default scan depth, so only hiddenRepos can make it a known repository.
    const hidden = join(ws, 'nested', 'hidden-repo')
    mkdirSync(hidden, { recursive: true })
    sh(hidden, 'init', '-q', '-b', 'main')
    writeFileSync(join(hidden, 'secret.txt'), 's\n')
    commit(hidden, 'init')
    initDb(join(dir, 'db-ws-hidden-root'))
    initAttachments(join(dir, 'att-ws-hidden-root'))
    try {
      const project = repo.createProject('WS hidden root', ws)
      repo.updateProject(project.id, { settings: { ...project.settings, hiddenRepos: ['.', 'nested/hidden-repo'] } })
      let reported = 'docs/report.pdf'
      let workerPromptSeen = ''
      let reviewerPromptSeen = ''
      vi.mocked(getAdapter).mockImplementation((provider) => ({
        provider,
        run(opts) {
          const props = (opts.jsonSchema as any)?.properties ?? {}
          if (props.verdict) {
            reviewerPromptSeen = opts.prompt
            return { result: Promise.resolve({ exitCode: 0, sessionId: 'r', finalText: '', structured: { verdict: 'approve', summary: 'ok', comments: [] }, isError: false, cancelled: false }), cancel: vi.fn() }
          }
          workerPromptSeen = `${opts.systemAppend ?? ''}\n${opts.prompt}`
          writeFileSync(join(ws, 'docs', 'report.pdf'), '%PDF-1.4\n')
          return { result: Promise.resolve({ exitCode: 0, sessionId: 'w', finalText: `Done.\n<changed_files>["${reported}"]</changed_files>`, structured: null, isError: false, cancelled: false }), cancel: vi.fn() }
        }
      }))

      const task = repo.createTask({ projectId: project.id, title: 'Generate PDF', description: 'Write docs/report.pdf', repo: WORKSPACE_TARGET })
      startTask(task.id, { workerIndex: 0 })
      for (let i = 0; i < 200 && isRunning(task.id); i++) await new Promise((r) => setTimeout(r, 20))
      expect(repo.getTask(task.id)).toMatchObject({ column: 'done', runState: 'idle' })
      expect(reviewerPromptSeen).toContain('["docs/report.pdf"]')
      expect(workerPromptSeen).toContain('Forbidden repository folders (including hidden): nested/hidden-repo.\n')

      reported = 'nested/hidden-repo/secret.txt'
      const badTask = repo.createTask({ projectId: project.id, title: 'Touch hidden repo', description: 'Edit', repo: WORKSPACE_TARGET })
      startTask(badTask.id, { workerIndex: 0 })
      for (let i = 0; i < 200 && isRunning(badTask.id); i++) await new Promise((r) => setTimeout(r, 20))
      expect(repo.getTask(badTask.id)).toMatchObject({ runState: 'failed' })
      expect(repo.getTask(badTask.id).statusText).toContain('crosses a repository boundary')
    } finally {
      getDb().$client.close()
    }
  })

  it('delivers and cleans up native review packets on verified gemini when projectTools is off, and never sends them to unverified claude', async () => {
    const dbDir = join(dir, 'db-native')
    initDb(dbDir)
    initAttachments(join(dir, 'att-native'))
    try {
      expect(NATIVE_REVIEW_VERIFIED.gemini).toBe(true)
      expect(NATIVE_REVIEW_VERIFIED.claude).toBe(false)
      let project = repo.createProject('NativeRev', main)
      const gemini = { provider: 'gemini' as const, model: 'gemini-4-neon-high' }
      project = repo.updateProject(project.id, {
        settings: {
          ...project.settings,
          projectTools: false,
          agents: { ...project.settings.agents, orchestrator: gemini, reviewer: gemini, workers: [{ ...gemini, tier: 'standard' }] }
        }
      })

      let refFileSeen = ''
      let refExistsDuringRun = false
      vi.mocked(getAdapter).mockImplementation((provider) => ({
        provider,
        run(opts) {
          const props = (opts.jsonSchema as any)?.properties ?? {}
          if (props.tier) {
            return { result: Promise.resolve({ exitCode: 0, sessionId: 'o', finalText: '', structured: { tier: 'standard', workerIndex: 0, summary: 'p', instructions: 'big change', images: [], question: '' }, isError: false, cancelled: false }), cancel: vi.fn() }
          }
          if (props.verdict) {
            refFileSeen = opts.referenceFiles?.[0] ?? ''
            refExistsDuringRun = !!refFileSeen && existsSync(refFileSeen)
            expect(opts.prompt).toContain(refFileSeen)
            expect(readFileSync(refFileSeen, 'utf8')).toContain('SEEDED_DEFECT_NATIVE')
            return { result: Promise.resolve({ exitCode: 0, sessionId: 'r', finalText: '', structured: { verdict: 'approve', summary: 'ok', comments: [] }, isError: false, cancelled: false }), cancel: vi.fn() }
          }
          for (let i = 0; i < 40; i++) writeFileSync(join(opts.cwd, `gen-${String(i).padStart(2, '0')}.txt`), 'filler line\n'.repeat(400))
          writeFileSync(join(opts.cwd, 'zz.ts'), 'export const bug = "SEEDED_DEFECT_NATIVE"\n')
          return { result: Promise.resolve({ exitCode: 0, sessionId: 'w', finalText: 'done', structured: null, isError: false, cancelled: false }), cancel: vi.fn() }
        }
      }))

      const t1 = repo.createTask({ projectId: project.id, title: 'Large native', description: 'Big edit' })
      startTask(t1.id)
      for (let i = 0; i < 500 && isRunning(t1.id); i++) await new Promise((r) => setTimeout(r, 20))
      expect(repo.getTask(t1.id).runState).toBe('waiting')
      expect(refExistsDuringRun).toBe(true)
      expect(existsSync(refFileSeen)).toBe(false)

      // Unverified providers with projectTools off are skipped; with every capable reviewer unusable the task fails without approving.
      vi.mocked(getAdapter).mockImplementation((provider) => ({
        provider,
        run(opts) {
          const props = (opts.jsonSchema as any)?.properties ?? {}
          if (props.tier) {
            return { result: Promise.resolve({ exitCode: 0, sessionId: 'o', finalText: '', structured: { tier: 'standard', workerIndex: 0, summary: 'p', instructions: 'big change', images: [], question: '' }, isError: false, cancelled: false }), cancel: vi.fn() }
          }
          if (props.verdict) {
            expect(provider).toBe('gemini')
            return { result: Promise.resolve({ exitCode: 1, sessionId: null, finalText: '', structured: null, isError: true, cancelled: false, errorMessage: 'usage limit reached' }), cancel: vi.fn() }
          }
          for (let i = 0; i < 40; i++) writeFileSync(join(opts.cwd, `gen-${String(i).padStart(2, '0')}.txt`), 'filler line\n'.repeat(400))
          return { result: Promise.resolve({ exitCode: 0, sessionId: 'w', finalText: 'done', structured: null, isError: false, cancelled: false }), cancel: vi.fn() }
        }
      }))
      const claude = { provider: 'claude' as const, model: 'claude-opus-5-5' }
      repo.updateProject(project.id, {
        settings: { ...project.settings, agents: { ...project.settings.agents, orchestrator: claude, reviewer: claude, workers: [{ ...claude, tier: 'standard' }] } }
      })
      const t2 = repo.createTask({ projectId: project.id, title: 'Large unverified', description: 'Big edit' })
      startTask(t2.id)
      for (let i = 0; i < 500 && isRunning(t2.id); i++) await new Promise((r) => setTimeout(r, 20))
      expect(repo.getTask(t2.id).runState).toBe('failed')
      expect(repo.getTask(t2.id).statusText).toContain('Reviewers are out of usage')
    } finally {
      getDb().$client.close()
    }
  }, 15_000)
})
