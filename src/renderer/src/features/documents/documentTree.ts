import type { ProjectDocument } from '@shared/types'

export interface DocumentFolder { key: string; name: string; repo?: boolean; folders: DocumentFolder[]; documents: ProjectDocument[] }

/** Groups project-relative documents into the root docs folder, plain subfolders and `<repo>/docs` folders. */
export function buildDocumentTree(documents: ProjectDocument[], rootDocsDir: string): DocumentFolder {
  const root: DocumentFolder = { key: '', name: '', folders: [], documents: [] }
  const child = (parent: DocumentFolder, name: string, repo?: boolean): DocumentFolder => {
    const key = repo ? `repo:${name}` : `${parent.key}/${name}`
    let folder = parent.folders.find((f) => f.key === key)
    if (!folder) {
      folder = { key, name, ...(repo ? { repo: true } : {}), folders: [], documents: [] }
      parent.folders.push(folder)
    }
    return folder
  }
  for (const doc of documents) {
    let start = root
    let rest = doc.path
    const prefix = `${rootDocsDir}/`
    const repo = doc.path.match(/^([^/]+)\/docs\/(.*)$/)
    if (doc.path.startsWith(prefix)) rest = doc.path.slice(prefix.length)
    else if (repo) { start = child(root, repo[1], true); rest = repo[2] }
    const segments = rest.split('/').slice(0, -1)
    for (const segment of segments) start = child(start, segment)
    start.documents.push(doc)
  }
  const sort = (folder: DocumentFolder) => {
    folder.folders.sort((a, b) => Number(!!a.repo) - Number(!!b.repo) || a.name.localeCompare(b.name))
    folder.folders.forEach(sort)
  }
  sort(root)
  return root
}

export function documentCount(folder: DocumentFolder): number {
  return folder.documents.length + folder.folders.reduce((n, f) => n + documentCount(f), 0)
}

/** Keys of the folders containing the document with this path. */
export function ancestorKeys(tree: DocumentFolder, path: string): string[] {
  const find = (folder: DocumentFolder): string[] | null => {
    if (folder.documents.some((d) => d.path === path)) return []
    for (const sub of folder.folders) {
      const found = find(sub)
      if (found) return [sub.key, ...found]
    }
    return null
  }
  return find(tree) ?? []
}
