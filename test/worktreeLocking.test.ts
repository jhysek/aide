import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  commitAll,
  ConflictMarkersError,
  createWorktree,
  diffSummary,
  fullDiff,
  git,
  mergeMainIntoWorktree,
  withWorktreeLock
} from '../src/main/git/worktrees'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
let repo: string

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'aide-git-lock-'))
  sh(repo, 'init', '-q', '-b', 'main')
  sh(repo, 'config', 'user.email', 'test@example.com')
  sh(repo, 'config', 'user.name', 'Test')
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n')
  sh(repo, 'add', '-A')
  sh(repo, 'commit', '-q', '-m', 'init')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

const conflictSetup = async () => {
  const wt = await createWorktree(repo, 'task1', 'Edit a')
  writeFileSync(join(wt.path, 'a.txt'), 'one\nTASK\nthree\n')
  await commitAll(wt.path, 'task edit')
  writeFileSync(join(repo, 'a.txt'), 'one\nMAIN\nthree\n')
  sh(repo, 'commit', '-qam', 'main edit')
  return wt
}
const gitDir = (wt: string) => sh(wt, 'rev-parse', '--absolute-git-dir')
const indexState = (wt: string) => ({
  status: sh(wt, 'status', '--porcelain=v1', '--untracked-files=all'),
  stage: sh(wt, 'ls-files', '-s'),
  unmerged: sh(wt, 'ls-files', '-u')
})
/** True when any commit reachable from HEAD has a tree containing conflict markers. */
const historyHasMarkers = (wt: string) =>
  sh(wt, 'rev-list', 'HEAD').split('\n').some((rev) => {
    try {
      return !!sh(wt, 'grep', '-l', '-e', '^<<<<<<< ', rev)
    } catch {
      return false
    }
  })

describe('worktree git locking', () => {
  it('a diff query racing a conflicting merge leaves conflicts unresolved and creates no merge commit', async () => {
    const wt = await conflictSetup()
    const before = sh(wt.path, 'rev-parse', 'HEAD')
    const [conflicts, s1, s2] = await Promise.all([
      mergeMainIntoWorktree(repo, wt.path),
      diffSummary(repo, wt.path),
      diffSummary(repo, wt.path)
    ])
    expect(conflicts).toEqual(['a.txt'])
    expect(s1.hasChanges && s2.hasChanges).toBe(true)
    expect(sh(wt.path, 'rev-parse', 'HEAD')).toBe(before)
    expect(existsSync(join(gitDir(wt.path), 'MERGE_HEAD'))).toBe(true)
    expect(sh(wt.path, 'ls-files', '-u')).toContain('a.txt')

    // More queries during the unfinished merge do not touch the real index either.
    const state = indexState(wt.path)
    await diffSummary(repo, wt.path)
    await fullDiff(repo, wt.path)
    expect(indexState(wt.path)).toEqual(state)
    expect(historyHasMarkers(wt.path)).toBe(false)
  })

  it('diff queries never change the worktree index and still include untracked files', async () => {
    const wt = await createWorktree(repo, 'task1', 'Dirty')
    writeFileSync(join(wt.path, 'committed.txt'), 'committed\n')
    await commitAll(wt.path, 'commit')
    writeFileSync(join(wt.path, 'a.txt'), 'one\nTWO\nthree\n')
    writeFileSync(join(wt.path, 'staged.txt'), 'staged\n')
    sh(wt.path, 'add', 'staged.txt')
    writeFileSync(join(wt.path, 'staged.txt'), 'staged then edited\n')
    writeFileSync(join(wt.path, 'untracked.txt'), 'untracked\n')

    const state = indexState(wt.path)
    const summary = await diffSummary(repo, wt.path)
    const diff = await fullDiff(repo, wt.path)
    expect(indexState(wt.path)).toEqual(state)
    expect(summary.files.map((f) => f.path).sort()).toEqual(['a.txt', 'committed.txt', 'staged.txt', 'untracked.txt'])
    expect(diff).toContain('untracked.txt')
    expect(diff).toContain('+staged then edited')
    expect(existsSync(join(gitDir(wt.path), 'index.lock'))).toBe(false)
  })

  it('commitAll refuses to commit a merge whose staged files still contain conflict markers', async () => {
    const wt = await conflictSetup()
    expect(await mergeMainIntoWorktree(repo, wt.path)).toEqual(['a.txt'])
    // What a racing `git add -A` used to do: mark the conflicted file resolved with markers inside.
    sh(wt.path, 'add', 'a.txt')
    expect(sh(wt.path, 'ls-files', '-u')).toBe('')
    const head = sh(wt.path, 'rev-parse', 'HEAD')

    const err = await commitAll(wt.path, 'x').catch((e) => e)
    expect(err).toBeInstanceOf(ConflictMarkersError)
    expect(err.files).toEqual(['a.txt'])
    expect(sh(wt.path, 'rev-parse', 'HEAD')).toBe(head)

    // Pipeline-style merge + commit under one lock routes the files back as conflicts.
    const conflicts = await withWorktreeLock(wt.path, async () => {
      const found = await mergeMainIntoWorktree(repo, wt.path)
      if (found.length) return found
      await commitAll(wt.path, 'aide: merge main')
      return []
    })
    expect(conflicts).toEqual(['a.txt'])
    expect(sh(wt.path, 'rev-parse', 'HEAD')).toBe(head)
    expect(historyHasMarkers(wt.path)).toBe(false)

    // Once resolved (without `git add`, as agents do), the merge commits normally.
    writeFileSync(join(wt.path, 'a.txt'), 'one\nMAIN and TASK\nthree\n')
    expect(await commitAll(wt.path, 'resolve')).toBe(true)
    expect(sh(wt.path, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3)
    expect(historyHasMarkers(wt.path)).toBe(false)
  })

  it('a merge that fails without conflicts is not reported as clean', async () => {
    const wt = await createWorktree(repo, 'task1', 'Hook failure')
    writeFileSync(join(wt.path, 'b.txt'), 'task\n')
    await commitAll(wt.path, 'task')
    writeFileSync(join(repo, 'c.txt'), 'main\n')
    sh(repo, 'add', 'c.txt')
    sh(repo, 'commit', '-qm', 'main')
    const hook = join(repo, '.git', 'hooks', 'pre-merge-commit')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const head = sh(wt.path, 'rev-parse', 'HEAD')
    await expect(mergeMainIntoWorktree(repo, wt.path)).rejects.toThrow(/merge/)
    expect(sh(wt.path, 'rev-parse', 'HEAD')).toBe(head)
  })

  it('parallel commits and diff queries do not fail on index.lock', async () => {
    const wt = await createWorktree(repo, 'task1', 'Parallel')
    const jobs: Promise<unknown>[] = []
    for (let i = 0; i < 10; i++) {
      writeFileSync(join(wt.path, `f${i}.txt`), `file ${i}\n`)
      jobs.push(commitAll(wt.path, `commit ${i}`))
      jobs.push(diffSummary(repo, wt.path))
      jobs.push(fullDiff(repo, wt.path))
    }
    const results = await Promise.allSettled(jobs)
    expect(results.filter((r) => r.status === 'rejected')).toEqual([])
    expect(sh(wt.path, 'status', '--porcelain')).toBe('')
    const tracked = sh(wt.path, 'ls-files').split('\n')
    for (let i = 0; i < 10; i++) expect(tracked).toContain(`f${i}.txt`)
  }, 15_000)

  it('the lock is reentrant and a failing holder does not block later callers', async () => {
    const wt = await createWorktree(repo, 'task1', 'Reentrant')
    await expect(withWorktreeLock(wt.path, async () => { throw new Error('boom') })).rejects.toThrow('boom')
    writeFileSync(join(wt.path, 'b.txt'), 'b\n')
    const committed = await withWorktreeLock(wt.path, () => withWorktreeLock(join(wt.path, '.'), () => commitAll(wt.path, 'nested')))
    expect(committed).toBe(true)
  })

  it('git() waits for a transient index.lock and never removes a stuck one', async () => {
    const wt = await createWorktree(repo, 'task1', 'Lock retry')
    const lock = join(gitDir(wt.path), 'index.lock')
    writeFileSync(join(wt.path, 'b.txt'), 'b\n')
    writeFileSync(lock, '')
    const release = setTimeout(() => rmSync(lock, { force: true }), 300)
    await git(wt.path, ['add', '-A'])
    clearTimeout(release)
    expect(sh(wt.path, 'diff', '--cached', '--name-only')).toBe('b.txt')

    writeFileSync(lock, '')
    writeFileSync(join(wt.path, 'c.txt'), 'c\n')
    await expect(git(wt.path, ['add', '-A'])).rejects.toThrow(/another git process is still using the index.*lock file was left in place/)
    expect(existsSync(lock)).toBe(true)
    rmSync(lock)
  }, 10_000)
})
