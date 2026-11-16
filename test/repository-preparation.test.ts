import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { prepareRepository, RepositoryPreparationError } from '../src/main/orchestration/repositories'
import { git } from '../src/main/git/worktrees'
import { taskTargets } from '../src/main/git/repos'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
let dir: string
let root: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-prepare-'))
  root = join(dir, 'project')
  mkdirSync(root)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('repository preparation with real Git', () => {
  it('serializes parallel preparation and reuses a committed repo without modifying it', async () => {
    const [first, second] = await Promise.all([prepareRepository(root, 'app'), prepareRepository(root, 'app')])
    expect(first).toBe(second)
    expect(sh(first, 'rev-list', '--count', 'HEAD')).toBe('1')
    writeFileSync(join(first, 'mine.txt'), 'pending content')
    const head = sh(first, 'rev-parse', 'HEAD')
    await prepareRepository(root, 'app')
    expect(sh(first, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(first, 'mine.txt'), 'utf8')).toBe('pending content')
    expect(sh(first, 'status', '--porcelain')).toBe('?? mine.txt')
    expect(readdirSync(root)).toEqual(['app'])
  })

  it('finishes an empty Git init after restart, and keeps the resulting initial commit on retry', async () => {
    const abs = join(root, 'app')
    mkdirSync(abs)
    sh(abs, 'init', '-q', '-b', 'main')
    await prepareRepository(root, 'app')
    const head = sh(abs, 'rev-parse', 'HEAD')
    await prepareRepository(root, 'app')
    expect(sh(abs, 'rev-parse', 'HEAD')).toBe(head)
    expect(sh(abs, 'branch', '--show-current')).toBe('main')
    expect(sh(abs, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('')
  })

  it.each(['files', 'index'] as const)('preserves a repository without commits that has %s', async (kind) => {
    const abs = join(root, 'app')
    mkdirSync(abs)
    sh(abs, 'init', '-q', '-b', 'main')
    writeFileSync(join(abs, 'mine.txt'), 'mine')
    if (kind === 'index') {
      sh(abs, 'add', 'mine.txt')
      rmSync(join(abs, 'mine.txt'))
    }
    await expect(prepareRepository(root, 'app')).rejects.toThrow(`Prepare repository failed in ${abs}`)
    expect(sh(abs, 'rev-list', '--all')).toBe('')
    if (kind === 'files') expect(readFileSync(join(abs, 'mine.txt'), 'utf8')).toBe('mine')
    else expect(sh(abs, 'show', ':mine.txt')).toBe('mine')
  })

  it('rejects a populated folder, a file and invalid Git metadata without modifying them', async () => {
    mkdirSync(join(root, 'app'))
    writeFileSync(join(root, 'app', 'mine.txt'), 'mine')
    await expect(prepareRepository(root, 'app')).rejects.toThrow(RepositoryPreparationError)
    await expect(prepareRepository(root, 'app')).rejects.toThrow('Target folder contains files')
    expect(readFileSync(join(root, 'app', 'mine.txt'), 'utf8')).toBe('mine')
    writeFileSync(join(root, 'file'), 'mine')
    await expect(prepareRepository(root, 'file')).rejects.toThrow(`Prepare repository failed in ${join(root, 'file')}`)
    mkdirSync(join(root, 'broken', '.git'), { recursive: true })
    await expect(prepareRepository(root, 'broken')).rejects.toThrow('invalid Git metadata')
    expect(readdirSync(join(root, 'broken', '.git'))).toEqual([])
    expect(existsSync(join(root, '.git'))).toBe(false)
  })

  it('rejects traversal, absolute paths and symlink escapes, including missing target descendants', async () => {
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(root, 'link'))
    for (const path of ['../outside/app', outside, 'link', 'link/missing/app', '.']) {
      await expect(prepareRepository(root, path), path).rejects.toThrow(RepositoryPreparationError)
      await expect(prepareRepository(root, path), path).rejects.toThrow(/(Resolve repository path|Prepare repository) failed/)
    }
    expect(readdirSync(outside)).toEqual([])
    expect(existsSync(join(root, '.git'))).toBe(false)
  })

  it('rejects a folder whose Git top-level would be its parent', async () => {
    const parent = await prepareRepository(root, 'existing')
    mkdirSync(join(parent, 'child'))
    await expect(prepareRepository(root, 'existing/child')).rejects.toThrow(`Parent ${parent} is already a repository`)
    await expect(prepareRepository(parent, 'child')).rejects.toThrow(`Parent ${parent} is already a repository`)
    expect(readdirSync(join(parent, 'child'))).toEqual([])
    // A project directory inside a checkout is still not itself a repository.
    expect(await taskTargets(join(parent, 'child'))).toEqual({ kind: 'multi', repos: [] })
  })

  it('creates a repository in a plain project folder inside an unrelated checkout', async () => {
    sh(dir, 'init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'dotfile'), 'user config\n')
    sh(dir, 'add', 'dotfile')
    sh(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'dotfiles')
    const outerHead = sh(dir, 'rev-parse', 'HEAD')
    expect(await taskTargets(root)).toEqual({ kind: 'multi', repos: [] })
    const app = await prepareRepository(root, 'app')
    expect(await taskTargets(root)).toEqual({ kind: 'multi', repos: ['app'] })
    expect(sh(app, 'branch', '--show-current')).toBe('main')
    expect(sh(app, 'rev-list', '--count', 'HEAD')).toBe('1')
    expect(existsSync(join(root, '.git'))).toBe(false)
    expect(sh(dir, 'rev-parse', 'HEAD')).toBe(outerHead)
    expect(sh(dir, 'ls-files')).toBe('dotfile')
    expect(readFileSync(join(dir, 'dotfile'), 'utf8')).toBe('user config\n')
  })

  it('names the failing Git operation and working directory', async () => {
    await expect(git(root, ['worktree', 'list'])).rejects.toThrow(`git worktree list failed in ${root}:`)
  })
})
