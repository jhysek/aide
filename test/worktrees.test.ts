import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyToMain,
  commitAll,
  createWorktree,
  diffSummary,
  mergeMainIntoWorktree,
  removeWorktree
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
  })

  it('explains missing git or commits', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'aide-plain-'))
    await expect(createWorktree(plain, 't', 'x')).rejects.toThrow(/not a git repository/)
    sh(plain, 'init', '-q')
    await expect(createWorktree(plain, 't', 'x')).rejects.toThrow(/no commits/)
    rmSync(plain, { recursive: true, force: true })
  })
})
