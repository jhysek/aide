import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { git, isRepositoryRoot } from '../git/worktrees'
import { SKIP_DIRS, nestedRepos } from '../git/repos'

const MAX_ENTRIES = 50_000
const MAX_DEPTH = 8
const TTL_MS = 12_000

function walkRoot(root: string, repos: string[], out: Set<string>): void {
  const repoSet = new Set(repos)
  const walk = (rel: string, d: number): void => {
    if (out.size >= MAX_ENTRIES) return
    let entries
    try {
      entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const path = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) {
        if (!e.isDirectory()) out.add(path)
        continue
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.') || repoSet.has(path) || d >= MAX_DEPTH) continue
        // A folder holding repos is covered by them; walking it still finds loose files.
        walk(path, d + 1)
      } else if (e.isFile()) out.add(path)
      if (out.size >= MAX_ENTRIES) return
    }
  }
  walk('', 0)
}

/** Files of every repo (minus git-ignored ones) plus loose files in a non-repo project root, relative POSIX paths. */
export async function listProjectFiles(projectPath: string, repos: string[]): Promise<string[]> {
  const out = new Set<string>()
  for (const r of repos) {
    if (out.size >= MAX_ENTRIES) break
    try {
      const nested = nestedRepos(r, repos)
      const prefix = r === '.' ? '' : `${r}/`
      const cwd = r === '.' ? projectPath : join(projectPath, r)
      const raw = await git(cwd, ['--no-optional-locks', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'])
      if (r !== '.') out.add(`${r}/`)
      for (const f of raw.split('\0')) {
        if (!f || f.startsWith('.aide/')) continue
        if (nested.some((n) => f === n || f.startsWith(`${n}/`))) continue
        out.add(prefix + f)
        if (out.size >= MAX_ENTRIES) break
      }
    } catch {
      /* repo unavailable: skip */
    }
  }
  if (!repos.includes('.') && !(await isRepositoryRoot(projectPath).catch(() => false))) walkRoot(projectPath, repos, out)
  return [...out].sort()
}

const cache = new Map<string, { at: number; files: string[] }>()
const inflight = new Map<string, Promise<string[]>>()

/** Cached per project; concurrent callers share one lookup. */
export function listProjectFilesCached(projectId: string, projectPath: string, repos: string[]): Promise<string[]> {
  const hit = cache.get(projectId)
  if (hit && Date.now() - hit.at < TTL_MS) return Promise.resolve(hit.files)
  let p = inflight.get(projectId)
  if (!p) {
    p = listProjectFiles(projectPath, repos)
      .then((files) => {
        cache.set(projectId, { at: Date.now(), files })
        return files
      })
      .finally(() => inflight.delete(projectId))
    inflight.set(projectId, p)
  }
  return p
}
