import { describe, expect, it } from 'vitest'
import type { ProjectDocument } from '../src/shared/types'
import { ancestorKeys, buildDocumentTree } from '../src/renderer/src/features/documents/documentTree'

const doc = (path: string): ProjectDocument => ({ path, name: path.split('/').at(-1)!, title: path, size: 1, modifiedAt: 0, taskId: null })

describe('buildDocumentTree', () => {
  const tree = buildDocumentTree([doc('docs/a.md'), doc('docs/sub/b.md'), doc('docs/app/c.md'), doc('app/docs/d.md'), doc('app/docs/x/y/e.md'), doc('plan.md'), doc('notes/n.md')], 'docs')
  it('keeps root docs at top level and nests subfolders', () => {
    expect(tree.documents.map((d) => d.path)).toEqual(['docs/a.md', 'plan.md'])
    expect(tree.folders.map((f) => f.key)).toEqual(['/app', '/notes', '/sub', 'repo:app'])
  })
  it('keeps repo folders separate from same-named root subfolders', () => {
    const repo = tree.folders.find((f) => f.repo)!
    expect(repo.documents.map((d) => d.path)).toEqual(['app/docs/d.md'])
    expect(repo.folders[0].folders[0].documents[0].path).toBe('app/docs/x/y/e.md')
    expect(tree.folders.find((f) => f.key === '/app')!.documents.map((d) => d.path)).toEqual(['docs/app/c.md'])
  })
  it('places plan links outside docs under their folders', () => {
    expect(tree.folders.find((f) => f.key === '/notes')!.documents[0].path).toBe('notes/n.md')
  })
  it('returns ancestor keys', () => {
    expect(ancestorKeys(tree, 'app/docs/x/y/e.md')).toEqual(['repo:app', 'repo:app/x', 'repo:app/x/y'])
    expect(ancestorKeys(tree, 'docs/a.md')).toEqual([])
    expect(ancestorKeys(tree, 'missing.md')).toEqual([])
  })
})
