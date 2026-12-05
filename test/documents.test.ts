import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, docsDir, normalizeDocsDir, type Project, type Task } from '../src/shared/types'
import { documentFile, listDocuments, MAX_DOCUMENT_BYTES, planMarkdown, planSlug, readDocument, removeDocument, savePlan } from '../src/main/documents'

let root: string
let project: Project
const task = { title: 'Dark mode', documentPath: null, mode: 'plan', id: 'task' } as Task
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aide-docs-'))
  mkdirSync(join(root, 'project'))
  project = { id: 'project', name: 'Project', path: join(root, 'project'), createdAt: 0, settings: structuredClone(DEFAULT_SETTINGS) }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('docsDir', () => {
  it('normalizes portable relative paths and defaults missing or empty settings', () => {
    expect(docsDir({})).toBe('docs')
    expect(docsDir({ docsDir: '  ' })).toBe('docs')
    expect(docsDir({ docsDir: ' ././design\\plans/// ' })).toBe('design/plans')
    expect(docsDir({ docsDir: 'notes/./plans//drafts' })).toBe('notes/plans/drafts')
  })
  it.each(['../docs', 'docs/../private', '/tmp/docs', '//docs', 'C:\\plans', 'C:plans', '.git', '.github/plans', 'docs/.GIT/hooks', '.', 'docs\0evil'])('rejects %s', (value) => {
    expect(normalizeDocsDir(value)).toBeNull()
    expect(docsDir({ docsDir: value })).toBe('docs')
  })
})

describe('planner Markdown', () => {
  it('strips one outer fence and preserves document code blocks', () => {
    expect(planMarkdown(' \n```markdown\n# Plan\n\n```ts\nconst x = 1\n```\n```\n')).toBe('# Plan\n\n```ts\nconst x = 1\n```')
    expect(planMarkdown('```md\r\n# Plan\r\n```')).toBe('# Plan')
    expect(planMarkdown('```\n# Plan\n```')).toBe('# Plan')
    expect(planMarkdown('# Plan\n\n```ts\nx\n```')).toBe('# Plan\n\n```ts\nx\n```')
  })
  it.each(['', ' \n\t', '```markdown\n\n```', '```\n```'])('rejects empty output %j', (text) => {
    expect(() => planMarkdown(text)).toThrow('empty Markdown document')
  })
})

describe('document files', () => {
  it('creates dated ASCII filenames, avoids collisions, and revises the same file atomically', () => {
    expect(planSlug('Příliš žluťoučký!')).toBe('prilis-zlutoucky')
    expect(planSlug('✨')).toBe('plan')
    expect(planSlug('a'.repeat(100))).toHaveLength(60)
    const date = new Date('2026-11-18T12:00:00Z')
    const first = savePlan(project, task, '# First', date)
    expect(first).toBe('docs/2026-11-18-dark-mode.md')
    expect(savePlan(project, task, '# Second', date)).toBe('docs/2026-11-18-dark-mode-2.md')
    expect(savePlan(project, { ...task, documentPath: first }, '# Revised', date)).toBe(first)
    expect(readDocument(project, first)).toBe('# Revised\n')
    expect(listDocuments(project, [])).toHaveLength(2)
  })
  it('uses a custom folder and returns empty when it does not exist', () => {
    project.settings.docsDir = 'design/plans'
    expect(listDocuments(project, [])).toEqual([])
    const path = savePlan(project, task, '# Plan')
    expect(path).toMatch(/^design\/plans\/\d{4}-\d{2}-\d{2}-dark-mode.md$/)
  })
  it('keeps revising and listing linked plans after the documents folder changes', () => {
    const path = savePlan(project, task, '# Original')
    const linkedTask = { ...task, documentPath: path }
    project.settings.docsDir = 'design/plans'
    expect(savePlan(project, linkedTask, '# Revised')).toBe(path)
    expect(readFileSync(join(project.path, path), 'utf8')).toBe('# Revised\n')
    expect(existsSync(join(project.path, 'design'))).toBe(false)
    expect(listDocuments(project, [linkedTask])).toEqual([expect.objectContaining({ path, title: 'Revised', taskId: task.id })])

    const newPath = savePlan(project, { ...task, title: 'New plan' }, '# New plan')
    expect(newPath).toMatch(/^design\/plans\//)
    expect(listDocuments(project, [linkedTask]).map((d) => d.path).sort()).toEqual([path, newPath].sort())
  })
  it.each(['../x.md', '/tmp/x.md', 'docs/../../x.md', 'elsewhere/x.md', 'docs/x.txt', 'C:\\x.md', 'docs\\x.md'])('rejects escaping or non-Markdown paths %s', (path) => {
    mkdirSync(join(project.path, 'docs'))
    expect(() => documentFile(project, path)).toThrow()
  })
  it('rejects symlinks that escape the docs folder or project, including new destinations', () => {
    mkdirSync(join(project.path, 'docs'))
    mkdirSync(join(root, 'outside'))
    writeFileSync(join(root, 'outside', 'secret.md'), 'secret')
    symlinkSync(join(root, 'outside'), join(project.path, 'docs', 'escape'))
    symlinkSync(join(root, 'outside', 'secret.md'), join(project.path, 'docs', 'secret.md'))
    expect(() => readDocument(project, 'docs/escape/secret.md')).toThrow()
    expect(() => documentFile(project, 'docs/escape/new.md')).toThrow()
    expect(() => readDocument(project, 'docs/secret.md')).toThrow()
    expect(listDocuments(project, [])).toEqual([])
    project.settings.docsDir = 'redirect'
    symlinkSync(join(root, 'outside'), join(project.path, 'redirect'))
    expect(() => savePlan(project, task, '# Plan')).toThrow()
    expect(readFileSync(join(root, 'outside', 'secret.md'), 'utf8')).toBe('secret')
  })
  it('lists titles, task links, size and modification order, skipping hidden files and deep folders', () => {
    const dir = join(project.path, 'docs')
    mkdirSync(join(dir, 'a', 'b', 'c', 'd'), { recursive: true })
    mkdirSync(join(dir, 'node_modules'))
    for (const [name, content] of Object.entries({ 'old.md': '# Old title\nbody', 'new.md': '# New title\n', 'fallback.md': 'No heading', '.hidden.md': '# Hidden', 'ignore.txt': '# Ignored', 'node_modules/ignore.md': '# Ignored', 'a/b/c/allowed.md': '# Depth 3', 'a/b/c/d/deep.md': '# Too deep' })) writeFileSync(join(dir, name), content)
    utimesSync(join(dir, 'old.md'), 1, 1)
    utimesSync(join(dir, 'new.md'), 9999999999, 9999999999)
    const list = listDocuments(project, [{ ...task, documentPath: 'docs/new.md' }])
    expect(list[0]).toMatchObject({ title: 'New title', path: 'docs/new.md', taskId: 'task', size: 12 })
    expect(list.at(-1)?.title).toBe('Old title')
    expect(list.find((d) => d.name === 'fallback.md')?.title).toBe('fallback')
    expect(list.map((d) => d.name).sort()).toEqual(['allowed.md', 'fallback.md', 'new.md', 'old.md'])
  })
  it('lists docs of direct subfolders, ignoring hidden, node_modules and symlinked ones', () => {
    const w = (path: string, text = '# T') => { mkdirSync(join(project.path, path, '..'), { recursive: true }); writeFileSync(join(project.path, path), text) }
    w('docs/c.md'); w('docs/docs/x.md'); w('app/docs/a.md'); w('app/docs/sub/b.md'); w('.hidden/docs/x.md'); w('node_modules/docs/x.md'); w('app/other/x.md'); w('app/sub/docs/x.md')
    mkdirSync(join(root, 'real', 'docs'), { recursive: true })
    writeFileSync(join(root, 'real', 'docs', 'l.md'), '# L')
    symlinkSync(join(root, 'real'), join(project.path, 'link'))
    const paths = listDocuments(project, []).map((d) => d.path).sort()
    expect(paths).toEqual(['app/docs/a.md', 'app/docs/sub/b.md', 'docs/c.md', 'docs/docs/x.md'])
    expect(readDocument(project, 'app/docs/a.md')).toBe('# T')
    expect(() => readDocument(project, 'app/other/x.md')).toThrow()
    expect(() => readDocument(project, 'app/sub/docs/x.md')).toThrow()
    expect(() => readDocument(project, 'link/docs/l.md')).toThrow()
    expect(() => readDocument(project, '.hidden/docs/x.md')).toThrow()
    w('private/secret.md', '# S')
    mkdirSync(join(project.path, 'inner'))
    symlinkSync(join(project.path, 'private'), join(project.path, 'inner', 'docs'))
    symlinkSync(join(project.path, 'app'), join(project.path, 'alias'))
    expect(() => readDocument(project, 'inner/docs/secret.md')).toThrow()
    expect(() => removeDocument(project, 'inner/docs/secret.md')).toThrow()
    expect(() => readDocument(project, 'alias/docs/a.md')).toThrow()
    expect(listDocuments(project, []).map((d) => d.path)).not.toContain('inner/docs/secret.md')
  })
  it('caps reads and deletes only a validated document', () => {
    const path = savePlan(project, task, '# Plan')
    writeFileSync(join(project.path, path), 'x'.repeat(MAX_DOCUMENT_BYTES + 1))
    expect(() => readDocument(project, path)).toThrow('larger than 2 MB')
    expect(() => removeDocument(project, '../outside.md')).toThrow()
    removeDocument(project, path)
    expect(existsSync(join(project.path, path))).toBe(false)
  })
})
