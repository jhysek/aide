import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyToMain,
  checkConflicts,
  copyToMain,
  commitAll,
  createWorktree,
  diffSummary,
  mergeMainIntoWorktree,
  removeWorktree,
  reviewGit,
  reviewGitToFile,
  reviewGitUpTo,
  reviewRange,
  validateWorktree
} from '../src/main/git/worktrees'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
let repo: string

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'aide-git-'))
  sh(repo, 'init', '-q', '-b', 'main')
  sh(repo, 'config', 'user.email', 'test@example.com')
  sh(repo, 'config', 'user.name', 'Test')
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n')
  sh(repo, 'add', '-A')
  sh(repo, 'commit', '-q', '-m', 'init')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

const apply = (wt: { path: string; branch: string }, stash = false) =>
  applyToMain({ repo, worktree: wt.path, branch: wt.branch, title: 'Add b', taskId: 'task1', strategy: 'squash', stash })

describe('worktrees', () => {
  it('creates an isolated worktree that is excluded from the main repo', async () => {
    const wt = await createWorktree(repo, 'task1', 'Add a greeting file!')
    expect(wt.branch).toBe('aide/add-a-greeting-file-task1')
    expect(existsSync(join(wt.path, 'a.txt'))).toBe(true)
    expect(sh(repo, 'status', '--porcelain')).toBe('')
  })

  it('restores a missing directory from the existing branch, keeping its commits', async () => {
    const wt = await createWorktree(repo, 'task1', 'Original title')
    writeFileSync(join(wt.path, 'saved.txt'), 'keep this history\n')
    await commitAll(wt.path, 'saved work')
    const head = sh(wt.path, 'rev-parse', 'HEAD')
    rmSync(wt.path, { recursive: true })
    expect(await validateWorktree(repo, wt.path, wt.branch)).toMatchObject({ ok: false, reason: 'missing', path: wt.path })
    const restored = await createWorktree(repo, 'task1', 'New title', { path: wt.path, branch: wt.branch })
    expect(restored).toEqual(wt)
    expect(sh(wt.path, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(wt.path, 'saved.txt'), 'utf8')).toBe('keep this history\n')
    expect(await validateWorktree(repo, wt.path, wt.branch)).toMatchObject({ ok: true })
  })

  it('does not return a branch that differs from the saved task binding', async () => {
    const wt = await createWorktree(repo, 'task1', 'Original title')
    sh(wt.path, 'checkout', '-q', '-b', 'other-branch')
    expect(await validateWorktree(repo, wt.path, wt.branch)).toMatchObject({ ok: false, reason: 'branch-mismatch' })
    await expect(createWorktree(repo, 'task1', 'Original title', wt)).rejects.toThrow('Branch is other-branch')
    expect(sh(repo, 'branch', '--list', wt.branch)).toContain(wt.branch)
  })

  it('keeps a main checkout and foreign files when asked to remove an invalid worktree', async () => {
    const wt = await createWorktree(repo, 'task1', 'Original title')
    await expect(removeWorktree(repo, repo, wt.branch, true)).rejects.toThrow('not a registered linked worktree')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toContain('one')
    expect(sh(repo, 'branch', '--list', wt.branch)).toContain(wt.branch)
  })

  it('summarizes committed and pending changes', async () => {
    const wt = await createWorktree(repo, 'task1', 'Add b')
    writeFileSync(join(wt.path, 'b.txt'), 'hello\n')
    await commitAll(wt.path, 'first')
    writeFileSync(join(wt.path, 'c.txt'), 'pending\n')
    const s = await diffSummary(repo, wt.path)
    expect(s.files.map((f) => f.path).sort()).toEqual(['b.txt', 'c.txt'])
    expect(s.insertions).toBe(2)
  })

  it('squash-applies to main as one commit', async () => {
    const wt = await createWorktree(repo, 'task1', 'Add b')
    writeFileSync(join(wt.path, 'b.txt'), 'hello\n')
    await commitAll(wt.path, 'one')
    writeFileSync(join(wt.path, 'b.txt'), 'hello world\n')
    await commitAll(wt.path, 'two')
    const res = await apply(wt)
    expect(res.ok).toBe(true)
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('hello world\n')
    expect(sh(repo, 'log', '--format=%s')).toBe('Add b\ninit')
    await removeWorktree(repo, wt.path, wt.branch, true)
    expect(existsSync(wt.path)).toBe(false)
    expect(sh(repo, 'branch', '--list', wt.branch)).toBe('')
  })

  it('refuses to apply over uncommitted changes unless stashing', async () => {
    const wt = await createWorktree(repo, 'task1', 'Add b')
    writeFileSync(join(wt.path, 'b.txt'), 'hello\n')
    writeFileSync(join(repo, 'local.txt'), 'mine\n')
    const res = await apply(wt)
    expect(res).toEqual({ ok: false, reason: 'dirty', files: ['local.txt'] })
    const res2 = await apply(wt, true)
    expect(res2.ok).toBe(true)
    expect(readFileSync(join(repo, 'local.txt'), 'utf8')).toBe('mine\n')
  })

  it('reports conflicts without leaving main in a merge state, then resolves in the worktree', async () => {
    const wt = await createWorktree(repo, 'task1', 'Edit a')
    writeFileSync(join(wt.path, 'a.txt'), 'one\nTASK\nthree\n')
    await commitAll(wt.path, 'task edit')
    writeFileSync(join(repo, 'a.txt'), 'one\nMAIN\nthree\n')
    sh(repo, 'commit', '-qam', 'main edit')

    const res = await apply(wt)
    expect(res).toEqual({ ok: false, reason: 'conflict', files: ['a.txt'] })
    expect(sh(repo, 'status', '--porcelain')).toBe('')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\nMAIN\nthree\n')

    const conflicts = await mergeMainIntoWorktree(repo, wt.path)
    expect(conflicts).toEqual(['a.txt'])
    writeFileSync(join(wt.path, 'a.txt'), 'one\nMAIN and TASK\nthree\n')
    await commitAll(wt.path, 'resolve')
    const res2 = await apply(wt)
    expect(res2.ok).toBe(true)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\nMAIN and TASK\nthree\n')
  }, 15_000)

  const conflictSetup = async () => {
    const wt = await createWorktree(repo, 'task1', 'Edit a')
    writeFileSync(join(wt.path, 'a.txt'), 'one\nTASK\nthree\n')
    await commitAll(wt.path, 'task edit')
    writeFileSync(join(repo, 'a.txt'), 'one\nMAIN\nthree\n')
    sh(repo, 'commit', '-qam', 'main edit')
    return wt
  }
  const copy = (wt: { path: string; branch: string }, stash = false) =>
    copyToMain({ repo, worktree: wt.path, branch: wt.branch, title: 'Edit a', stash })
  const commitCount = () => sh(repo, 'rev-list', '--count', 'HEAD')

  it('checkConflicts detects conflicts without touching main', async () => {
    const wt = await conflictSetup()
    expect(await checkConflicts(repo, wt.path, wt.branch)).toEqual({ withMain: ['a.txt'], inWorktree: [] })
    expect(sh(repo, 'status', '--porcelain')).toBe('')

    const clean = await createWorktree(repo, 'task2', 'Add b')
    writeFileSync(join(clean.path, 'b.txt'), 'b\n')
    await commitAll(clean.path, 'add b')
    expect(await checkConflicts(repo, clean.path, clean.branch)).toEqual({ withMain: [], inWorktree: [] })
  })

  it('reports unresolved worktree merges and refuses to apply them', async () => {
    const wt = await conflictSetup()
    await mergeMainIntoWorktree(repo, wt.path)
    expect((await checkConflicts(repo, wt.path, wt.branch)).inWorktree).toEqual(['a.txt'])
    const before = sh(wt.path, 'rev-parse', 'HEAD')
    expect(await apply(wt)).toEqual({ ok: false, reason: 'conflict', files: ['a.txt'] })
    expect(sh(wt.path, 'rev-parse', 'HEAD')).toBe(before)
    const res = await copy(wt)
    expect(res.ok).toBe(false)
  })

  it('mergeMainIntoWorktree does not commit an unfinished merge', async () => {
    const wt = await conflictSetup()
    await mergeMainIntoWorktree(repo, wt.path)
    const head = sh(wt.path, 'rev-parse', 'HEAD')
    expect(await mergeMainIntoWorktree(repo, wt.path)).toEqual(['a.txt'])
    expect(sh(wt.path, 'rev-parse', 'HEAD')).toBe(head)
  })

  it('checkConflicts reports nothing once the merge is resolved but uncommitted', async () => {
    const wt = await conflictSetup()
    await mergeMainIntoWorktree(repo, wt.path)
    writeFileSync(join(wt.path, 'a.txt'), 'one\nBOTH\nthree\n')
    sh(wt.path, 'add', 'a.txt')
    expect(await checkConflicts(repo, wt.path, wt.branch)).toEqual({ withMain: [], inWorktree: [] })
    expect((await apply(wt)).ok).toBe(true)
  })

  it('diffSummary does not mark unfinished merge conflicts as resolved', async () => {
    const wt = await conflictSetup()
    await mergeMainIntoWorktree(repo, wt.path)
    await diffSummary(repo, wt.path)
    expect((await checkConflicts(repo, wt.path, wt.branch)).inWorktree).toEqual(['a.txt'])
    expect(await apply(wt)).toEqual({ ok: false, reason: 'conflict', files: ['a.txt'] })
  })

  it('refuses to apply or copy files with leftover conflict markers even when staged', async () => {
    const wt = await conflictSetup()
    await mergeMainIntoWorktree(repo, wt.path)
    sh(wt.path, 'add', 'a.txt')
    const count = commitCount()
    expect(await apply(wt)).toEqual({ ok: false, reason: 'conflict', files: ['a.txt'] })
    expect((await copy(wt)).ok).toBe(false)
    expect(commitCount()).toBe(count)
  })

  it('copyToMain leaves conflict markers uncommitted in main', async () => {
    const wt = await conflictSetup()
    const count = commitCount()
    expect(await copy(wt)).toEqual({ ok: true, conflicts: ['a.txt'], warning: undefined })
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toContain('<<<<<<<')
    expect(commitCount()).toBe(count)
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false)
  })

  it('copyToMain stages clean changes without committing', async () => {
    const wt = await createWorktree(repo, 'task2', 'Add b')
    writeFileSync(join(wt.path, 'b.txt'), 'b\n')
    const count = commitCount()
    const res = await copy(wt)
    expect(res).toMatchObject({ ok: true, conflicts: [] })
    expect(sh(repo, 'diff', '--cached', '--name-only')).toBe('b.txt')
    expect(commitCount()).toBe(count)
  })

  it('copyToMain refuses a dirty main checkout unless stashing', async () => {
    const wt = await createWorktree(repo, 'task2', 'Add b')
    writeFileSync(join(wt.path, 'b.txt'), 'b\n')
    writeFileSync(join(repo, 'local.txt'), 'mine\n')
    expect(await copy(wt)).toEqual({ ok: false, reason: 'dirty', files: ['local.txt'] })
    expect(await copy(wt, true)).toMatchObject({ ok: true, conflicts: [] })
    expect(readFileSync(join(repo, 'local.txt'), 'utf8')).toBe('mine\n')
  })

  it('explains missing git or commits', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'aide-plain-'))
    await expect(createWorktree(plain, 't', 'x')).rejects.toThrow(/not a git repository/)
    sh(plain, 'init', '-q')
    await expect(createWorktree(plain, 't', 'x')).rejects.toThrow(/no commits/)
    rmSync(plain, { recursive: true, force: true })
  })

  it('read-only review helpers leave index and untracked files untouched while diffSummary keeps working', async () => {
    const wt = await createWorktree(repo, 'task-ro', 'Read only helpers')
    writeFileSync(join(wt.path, 'committed.txt'), 'line\n'.repeat(100))
    await commitAll(wt.path, 'worker commit')
    writeFileSync(join(wt.path, 'untracked.txt'), 'untracked\n')

    const statusBefore = sh(wt.path, 'status', '--porcelain=v1', '--untracked-files=all')
    const range = await reviewRange(repo, wt.path)
    expect(range.baseCommit).toBe(sh(repo, 'rev-parse', 'HEAD'))
    expect(range.headCommit).toBe(sh(wt.path, 'rev-parse', 'HEAD'))
    const raw = await reviewGit(wt.path, ['diff', '--raw', '-z', range.baseCommit, range.headCommit, '--'])
    expect(raw).toContain('committed.txt')
    expect(raw).not.toContain('untracked.txt')
    const bounded = await reviewGitUpTo(wt.path, ['diff', '--patch', range.baseCommit, range.headCommit, '--'], 120)
    expect(bounded.exceeds).toBe(true)
    const outFile = join(wt.path, '.git-packet-tmp')
    const outDir = mkdtempSync(join(tmpdir(), 'aide-wt-pkt-'))
    try {
      await reviewGitToFile(wt.path, ['diff', '--patch', range.baseCommit, range.headCommit, '--'], join(outDir, 'p.txt'))
      expect(readFileSync(join(outDir, 'p.txt'), 'utf8')).toContain('committed.txt')
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
    expect(existsSync(outFile)).toBe(false)
    expect(sh(wt.path, 'status', '--porcelain=v1', '--untracked-files=all')).toBe(statusBefore)

    // Existing diffSummary continues staging for UI diff view.
    const summary = await diffSummary(repo, wt.path)
    expect(summary.files.map((f) => f.path)).toContain('untracked.txt')
  })
})
