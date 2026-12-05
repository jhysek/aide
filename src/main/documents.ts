import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, relative, sep, win32 } from 'node:path'
import { DEFAULT_DOCS_DIR, docsDir, type Project, type ProjectDocument, type Task } from '@shared/types'
import { projectPath } from './git/paths'

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024

function directory(project: Project): string {
  return projectPath(project.path, docsDir(project.settings))
}

/** `<child>/docs` folders of direct, non-hidden, real project subfolders (e.g. repositories). */
function nestedDocsDirs(project: Project): string[] {
  const dirs: string[] = []
  let entries
  try { entries = readdirSync(project.path, { withFileTypes: true }) } catch { return dirs }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    try {
      const dir = projectPath(project.path, `${entry.name}/${DEFAULT_DOCS_DIR}`)
      const stat = lstatSync(dir)
      if (stat.isDirectory() && !stat.isSymbolicLink()) dirs.push(dir)
    } catch { /* No usable docs folder here. */ }
  }
  return dirs
}

/** Saved task documents stay project-relative even when the documents folder changes. */
function linkedDocumentFile(project: Project, path: string): string {
  if (typeof path !== 'string' || !/\.md$/i.test(path) || path.includes('\\') || win32.isAbsolute(path) || /^[a-z]:/i.test(path)) {
    throw new Error('Document must be a Markdown file inside the project folder.')
  }
  return projectPath(project.path, path)
}

/** Checks real paths too; only saved plan links may live outside the current documents folder. */
export function documentFile(project: Project, path: string, linkedTasks: Task[] = []): string {
  const file = linkedDocumentFile(project, path)
  const normalized = relative(project.path, file).split(sep).join('/')
  if (linkedTasks.some((t) => t.mode === 'plan' && t.documentPath === normalized)) return file
  const dir = directory(project)
  try {
    projectPath(dir, relative(dir, file))
  } catch (error) {
    const first = normalized.match(new RegExp(`^([^/.][^/]*)/${DEFAULT_DOCS_DIR}/`))?.[1]
    if (!first || first === 'node_modules') throw error
    try {
      const nested = projectPath(project.path, `${first}/${DEFAULT_DOCS_DIR}`)
      if (lstatSync(projectPath(project.path, first)).isSymbolicLink() || lstatSync(nested).isSymbolicLink()) throw error
      projectPath(nested, relative(nested, file))
    } catch { throw error }
  }
  return file
}

export function readDocument(project: Project, path: string, linkedTasks: Task[] = []): string {
  const file = documentFile(project, path, linkedTasks)
  const stat = statSync(file)
  if (!stat.isFile()) throw new Error('Document is not a file.')
  if (stat.size > MAX_DOCUMENT_BYTES) throw new Error('Document is larger than 2 MB.')
  return readFileSync(file, 'utf8')
}

export function planSlug(title: string): string {
  return title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '') || 'plan'
}

/** Tolerate one outer Markdown fence; reject an empty agent reply. */
export function planMarkdown(text: string): string {
  const trimmed = text.trim()
  const fence = trimmed.match(/^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?```$/i)
  const markdown = (fence ? fence[1] : trimmed).trim()
  if (!markdown) throw new Error('The planner returned an empty Markdown document. Please try again.')
  return markdown
}

export function savePlan(project: Project, task: Task, markdown: string, now = new Date(), beforeWrite?: (file: string) => void): string {
  const content = planMarkdown(markdown)
  let path = task.documentPath
  if (path && !existsSync(documentFile(project, path, [task]))) path = null
  if (!path) {
    const base = `${docsDir(project.settings)}/${now.toISOString().slice(0, 10)}-${planSlug(task.title)}`
    path = `${base}.md`
    for (let n = 2; existsSync(linkedDocumentFile(project, path)); n++) path = `${base}-${n}.md`
  }
  const file = linkedDocumentFile(project, path)
  beforeWrite?.(file)
  mkdirSync(dirname(file), { recursive: true })
  documentFile(project, path, [task])
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `${content}\n`, { flag: 'wx' })
    documentFile(project, path, [task])
    renameSync(temp, file)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
  return path
}

export function listDocuments(project: Project, tasks: Task[]): ProjectDocument[] {
  const dir = directory(project)
  const linked = new Map(tasks.filter((t) => t.mode === 'plan' && t.documentPath).map((t) => [t.documentPath, t.id]))
  const documents: ProjectDocument[] = []
  const seen = new Set<string>()
  const add = (path: string) => {
    const file = documentFile(project, path, tasks)
    path = relative(project.path, file).split(sep).join('/')
    if (seen.has(path)) return
    const stat = statSync(file)
    if (!stat.isFile()) return
    const name = basename(file)
    const content = stat.size <= MAX_DOCUMENT_BYTES ? readDocument(project, path, tasks) : ''
    documents.push({ path, name, title: content.match(/^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m)?.[1] ?? name.replace(/\.md$/i, ''), size: stat.size, modifiedAt: stat.mtimeMs, taskId: linked.get(path) ?? null })
    seen.add(path)
  }
  const walk = (folder: string, depth: number) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue
      const file = projectPath(folder, entry.name)
      if (entry.isDirectory()) {
        if (depth < 3) walk(file, depth + 1)
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        add(relative(project.path, file).split(sep).join('/'))
      }
    }
  }
  if (existsSync(dir)) walk(dir, 0)
  for (const nested of nestedDocsDirs(project)) walk(nested, 0)
  for (const path of linked.keys()) {
    if (!path) continue
    try { add(path) } catch { /* Missing or unsafe saved links must not hide the other documents. */ }
  }
  return documents.sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))
}

export function removeDocument(project: Project, path: string, linkedTasks: Task[] = []): void {
  const file = documentFile(project, path, linkedTasks)
  if (!statSync(file).isFile()) throw new Error('Document is not a file.')
  unlinkSync(file)
}
