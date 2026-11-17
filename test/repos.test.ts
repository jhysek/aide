import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nestedRepos, commit, deploy, fileDiff, push, repoStatus, scanRepos, stage, unstage } from '../src/main/git/repos'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const init = (dir: string) => {
  mkdirSync(dir, { recursive: true })
  sh(dir, 'init', '-q', '-b', 'main')
  sh(dir, 'config', 'user.email', 't@example.com')
  sh(dir, 'config', 'user.name', 'T')
}
const commitFile = (dir: string, name = 'a.txt', content = 'one\n') => {
  writeFileSync(join(dir, name), content)
  sh(dir, 'add', '-A')
  sh(dir, 'commit', '-q', '-m', `add ${name}`)
}

let tmp: string
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'aide-repos-'))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe('scanRepos', () => {
  it('finds root and nested repos, skipping ignored dirs', () => {
    init(tmp)
    init(join(tmp, 'api'))
    init(join(tmp, 'apps', 'web'))
    mkdirSync(join(tmp, 'node_modules', 'pkg', '.git'), { recursive: true })
    mkdirSync(join(tmp, '.hidden', 'x', '.git'), { recursive: true })
    expect(scanRepos(tmp, 2)).toEqual(['.', 'api', 'apps/web'])
  })
  it('finds repos nested inside non-root repos and works without a root repo', () => {
    init(join(tmp, 'api'))
    init(join(tmp, 'api', 'sub'))
    expect(scanRepos(tmp, 2)).toEqual(['api', 'api/sub'])
  })
  it('finds a repository moved into application when the project root is not a repo', () => {
    init(join(tmp, 'application'))
    expect(scanRepos(tmp)).toEqual(['application'])
  })
  it('defaults to depth 1 and goes deeper on request', () => {
    init(join(tmp, 'api'))
    init(join(tmp, 'api', 'sub'))
    init(join(tmp, 'apps', 'web'))
    expect(scanRepos(tmp)).toEqual(['api'])
    expect(scanRepos(tmp, 2)).toEqual(['api', 'api/sub', 'apps/web'])
  })
  it('clamps out-of-range depth', () => {
    init(join(tmp, 'api'))
    init(join(tmp, 'a', 'b', 'c', 'd', 'e'))
    init(join(tmp, 'a', 'b', 'c', 'd', 'e', 'f'))
    expect(scanRepos(tmp, 0)).toEqual(['api'])
    expect(scanRepos(tmp, NaN)).toEqual(['api'])
    expect(scanRepos(tmp, 99)).toEqual(['a/b/c/d/e', 'api'])
  })
  it('keeps the project root when application is only a subfolder', () => {
    init(tmp)
    mkdirSync(join(tmp, 'application'))
    expect(scanRepos(tmp)).toEqual(['.'])
  })
})

describe('repoStatus', () => {
  it('reports clean, dirty and unborn repos', async () => {
    init(tmp)
    expect(await repoStatus(tmp)).toMatchObject({ hasCommits: false, ahead: 0, files: [] })
    commitFile(tmp)
    const clean = await repoStatus(tmp)
    expect(clean).toMatchObject({ branch: 'main', hasCommits: true, upstream: null, files: [] })
    writeFileSync(join(tmp, 'a.txt'), 'changed\n')
    writeFileSync(join(tmp, 'b.txt'), 'new\n')
    writeFileSync(join(tmp, 'c.txt'), 'staged\n')
    mkdirSync(join(tmp, '.aide'))
    writeFileSync(join(tmp, '.aide', 'x'), 'x')
    sh(tmp, 'add', 'c.txt')
    const st = await repoStatus(tmp)
    const by = Object.fromEntries(st.files.map((f) => [f.path, f]))
    expect(Object.keys(by).sort()).toEqual(['a.txt', 'b.txt', 'c.txt'])
    expect(by['a.txt']).toMatchObject({ staged: false, unstaged: true, untracked: false })
    expect(by['b.txt']).toMatchObject({ untracked: true })
    expect(by['c.txt']).toMatchObject({ staged: true, unstaged: false })
  })
  it('errors instead of throwing for a missing repo', async () => {
    expect((await repoStatus(join(tmp, 'nope'))).error).toBeTruthy()
  })
})

describe('stage / commit / push', () => {
  it('refuses git operations in a plain workspace even when its parent is a repository', async () => {
    init(tmp)
    commitFile(tmp)
    const root = join(tmp, 'workspace')
    mkdirSync(root)
    writeFileSync(join(root, 'docs.md'), 'Keep outside git')
    expect((await repoStatus(root)).error).toBeTruthy()
    await expect(stage(root, 'all')).rejects.toThrow('not a git repository root')
    await expect(unstage(root, 'all')).rejects.toThrow('not a git repository root')
    await expect(fileDiff(root)).rejects.toThrow('not a git repository root')
    await expect(commit(root, 'docs')).rejects.toThrow('not a git repository root')
    expect((await push(root)).ok).toBe(false)
    expect((await deploy('project', '.', root, 'touch should-not-exist')).ok).toBe(false)
    expect(existsSync(join(root, 'should-not-exist'))).toBe(false)
    expect(sh(tmp, 'diff', '--cached')).toBe('')
    expect(existsSync(join(root, '.git'))).toBe(false)
  })
  it('stages, unstages, diffs and commits', async () => {
    init(tmp)
    commitFile(tmp)
    writeFileSync(join(tmp, 'new.txt'), 'hello\n')
    expect(await fileDiff(tmp, { file: 'new.txt', untracked: true })).toContain('+hello')
    await stage(tmp, ['new.txt'])
    expect(await fileDiff(tmp, { file: 'new.txt', staged: true })).toContain('+hello')
    await unstage(tmp, ['new.txt'])
    expect((await repoStatus(tmp)).files[0].untracked).toBe(true)
    expect((await commit(tmp, 'msg')).ok).toBe(false) // nothing staged
    await stage(tmp, 'all')
    expect((await commit(tmp, '  ')).ok).toBe(false)
    expect((await commit(tmp, 'add new')).ok).toBe(true)
    expect((await repoStatus(tmp)).files).toEqual([])
  })
  it('unstages in a repo with no commits', async () => {
    init(tmp)
    writeFileSync(join(tmp, 'a.txt'), 'x')
    await stage(tmp, 'all')
    await unstage(tmp, 'all')
    expect((await repoStatus(tmp)).files[0].untracked).toBe(true)
  })
  it('counts ahead and pushes, setting upstream on first push', async () => {
    const origin = join(tmp, 'origin.git')
    mkdirSync(origin)
    sh(origin, 'init', '-q', '--bare', '-b', 'main')
    const work = join(tmp, 'work')
    init(work)
    commitFile(work)
    expect((await push(work)).ok).toBe(false) // no origin
    sh(work, 'remote', 'add', 'origin', origin)
    const first = await push(work)
    expect(first.ok).toBe(true)
    expect(await repoStatus(work)).toMatchObject({ upstream: 'origin/main', ahead: 0, hasOrigin: true })
    commitFile(work, 'b.txt')
    expect((await repoStatus(work)).ahead).toBe(1)
    expect((await push(work)).ok).toBe(true)
    expect((await repoStatus(work)).ahead).toBe(0)
    expect(sh(origin, 'log', '--oneline', 'main').split('\n')).toHaveLength(2)
  })
})

describe('nested repos in the root repo', () => {
  it('hides them from status and never stages them as gitlinks', async () => {
    init(tmp)
    commitFile(tmp)
    init(join(tmp, 'api'))
    commitFile(join(tmp, 'api'))
    writeFileSync(join(tmp, 'x.txt'), 'x')
    const nested = nestedRepos('.', ['.', 'api'])
    expect(nested).toEqual(['api'])
    expect(nestedRepos('apps', ['.', 'apps', 'apps/web'])).toEqual(['web'])
    expect((await repoStatus(tmp, '.', nested)).files.map((f) => f.path)).toEqual(['x.txt'])
    await stage(tmp, 'all', nested)
    expect(sh(tmp, 'diff', '--cached', '--name-only')).toBe('x.txt')
  })
})

describe('deploy', () => {
  it('runs quoted and compound commands in a repository path containing spaces and captures output', async () => {
    const dir = join(tmp, 'repo with spaces')
    init(dir)
    const result = await deploy('project', 'repo with spaces', dir, `printf '%s\n' "$PWD"; VALUE='hello world'; printf '%s\n' "$VALUE"; printf 'warning\n' >&2`)
    expect(result.ok).toBe(true)
    expect(result.message).toContain(dir)
    expect(result.message).toContain('hello world')
    expect(result.message).toContain('warning')
  })

  it('streams output incrementally through the callback', async () => {
    init(tmp)
    const seen: string[] = []
    const result = await deploy('project', '.', tmp, `printf 'a'; sleep 0.05; printf 'b' >&2`, (d) => seen.push(d))
    expect(result.ok).toBe(true)
    expect(seen.join('')).toContain('a')
    expect(seen.join('')).toContain('b')
    expect(seen.length).toBeGreaterThanOrEqual(2)
  })

  it('reports failures, empty commands, and unavailable repositories', async () => {
    init(tmp)
    const failed = await deploy('project', '.', tmp, `printf 'out'; printf 'bad' >&2; exit 7`)
    expect(failed.ok).toBe(false)
    expect(failed.message).toContain('out')
    expect(failed.message).toContain('bad')
    expect(failed.message).toContain('7')
    expect(await deploy('project', '.', tmp, '  ')).toMatchObject({ ok: false, message: expect.stringContaining('No deploy command') })
    expect(await deploy('project', 'missing', join(tmp, 'missing'), 'pwd')).toMatchObject({ ok: false, message: expect.stringContaining('unavailable') })
  })

  it('finishes verbose deployments while retaining only bounded output', async () => {
    init(tmp)
    const result = await deploy('project', '.', tmp, `head -c 1200000 /dev/zero | tr '\\0' x; head -c 1200000 /dev/zero | tr '\\0' y >&2; printf 'finished' > completed; printf 'final output'`)
    expect(result.ok).toBe(true)
    expect(result.message).toContain('Earlier output truncated.')
    expect(Buffer.byteLength(result.message!)).toBeLessThanOrEqual(1024 * 1024 + 100)
    expect(readFileSync(join(tmp, 'completed'), 'utf8')).toBe('finished')
  })

  it('rejects concurrent deployments of the same repository and releases the guard', async () => {
    init(tmp)
    const first = deploy('project', '.', tmp, 'sleep 0.2')
    expect(await deploy('project', '.', tmp, 'true')).toMatchObject({ ok: false, message: expect.stringContaining('already running') })
    expect((await first).ok).toBe(true)
    expect((await deploy('project', '.', tmp, 'true')).ok).toBe(true)
  })
})
