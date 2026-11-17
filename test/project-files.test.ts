import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listProjectFiles } from '../src/main/files/projectFiles'
import { findMentionAt, rankFiles } from '../src/shared/fileSearch'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const init = (dir: string) => { mkdirSync(dir, { recursive: true }); sh(dir, 'init', '-q', '-b', 'main') }
const put = (root: string, rel: string, c = 'x') => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), c) }

let tmp: string
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'aide-files-')) })
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe('listProjectFiles', () => {
  it('lists repo and root files, honouring gitignore and nested repos', async () => {
    put(tmp, 'AGENTS.md')
    put(tmp, '.env.example')
    put(tmp, 'node_modules/pkg/index.js')
    init(join(tmp, 'app'))
    put(tmp, 'app/.gitignore', 'dist/\nsecret.txt\n')
    put(tmp, 'app/src/main.ts')
    put(tmp, 'app/dist/out.js')
    put(tmp, 'app/secret.txt')
    put(tmp, 'app/untracked.txt')
    init(join(tmp, 'app/inner'))
    put(tmp, 'app/inner/lib.ts')
    init(join(tmp, 'relay'))
    put(tmp, 'relay/server.go')
    const files = await listProjectFiles(tmp, ['app', 'app/inner', 'relay'])
    expect(files).toContain('AGENTS.md')
    expect(files).toContain('.env.example')
    expect(files).toContain('app/src/main.ts')
    expect(files).toContain('app/untracked.txt')
    expect(files).toContain('relay/')
    expect(files).toContain('relay/server.go')
    expect(files).not.toContain('app/dist/out.js')
    expect(files).not.toContain('app/secret.txt')
    expect(files.filter((f) => f.endsWith('lib.ts'))).toEqual(['app/inner/lib.ts'])
    expect(files.some((f) => f.includes('node_modules'))).toBe(false)
    expect(files.some((f) => f.startsWith('/') || f.includes('\\'))).toBe(false)
  })
  it('works when the root is itself a repo', async () => {
    init(tmp)
    put(tmp, '.gitignore', 'dist/\n')
    put(tmp, 'a/b.ts')
    put(tmp, 'dist/x.js')
    const files = await listProjectFiles(tmp, ['.'])
    expect(files).toContain('a/b.ts')
    expect(files).not.toContain('dist/x.js')
  })
})

describe('findMentionAt', () => {
  it('detects mentions only at token starts', () => {
    expect(findMentionAt('@ab', 3)).toEqual({ start: 0, query: 'ab' })
    expect(findMentionAt('x\n@src/m', 8)).toEqual({ start: 2, query: 'src/m' })
    expect(findMentionAt('see (@a', 7)).toEqual({ start: 5, query: 'a' })
    expect(findMentionAt('@', 1)).toEqual({ start: 0, query: '' })
    expect(findMentionAt('a@b.com', 7)).toBeNull()
    expect(findMentionAt('@a b', 4)).toBeNull()
  })
})

describe('rankFiles', () => {
  const files = ['application/src/main/index.ts', 'docs/index.md', 'index.ts', 'src/reindex.ts', 'a/b/c/d/x.ts']
  it('orders by match tier', () => {
    expect(rankFiles(files, 'INDEX.ts')[0]).toBe('index.ts')
    expect(rankFiles(files, 'index').slice(0, 2)).toEqual(['index.ts', 'docs/index.md'])
    expect(rankFiles(files, 'index')).toContain('src/reindex.ts')
  })
  it('matches path queries and fuzzy', () => {
    expect(rankFiles(files, 'app/src/ma')).toEqual(['application/src/main/index.ts'])
    expect(rankFiles(files, 'abcdx')).toEqual(['a/b/c/d/x.ts'])
  })
  it('empty query prefers shallow paths and respects limit', () => {
    expect(rankFiles(files, '', 2)).toEqual(['index.ts', 'docs/index.md'])
  })
})
