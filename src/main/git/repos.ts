import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DEFAULT_REPO_SCAN_DEPTH, WORKSPACE_TARGET, repoScanDepth, type RepoActionResult, type RepoFile, type RepoStatus } from '@shared/types'
import { GitError, commitArgs, git, isRepositoryRoot } from './worktrees'
import { projectPath as resolveProjectPath } from './paths'
import { terminalEnv } from '../env'
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

export const SKIP_DIRS = new Set(['node_modules', '.aide', '.git', 'dist', 'build', 'out', 'vendor', 'Pods', '.venv'])

/** Finds git repos under `root`. Returns relative paths ('.' = root itself), root first. */
export function scanRepos(root: string, depth = DEFAULT_REPO_SCAN_DEPTH): string[] {
  const maxDepth = repoScanDepth({ repoScanDepth: depth })
  const found: string[] = []
  const walk = (rel: string, depth: number): void => {
    const abs = rel === '.' ? root : join(root, rel)
    const isRepo = existsSync(join(abs, '.git'))
    if (isRepo) found.push(rel)
    // Keep descending below repos too: nested repos are listed and excluded from their parent by nestedRepos().
    if (depth >= maxDepth) return
    let entries
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
      walk(rel === '.' ? e.name : `${rel}/${e.name}`, depth + 1)
    }
  }
  walk('.', 0)
  return found.sort((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a.localeCompare(b)))
}

/** Legacy root bindings are valid only while the project still has its own Git metadata. */
export function repoRoot(projectPath: string, repo: string | null): string {
  if (repo === WORKSPACE_TARGET) throw new GitError('Workspace files have no git repository or worktree.')
  if ((!repo || repo === '.') && !existsSync(join(projectPath, '.git'))) {
    throw new GitError(`Resolve task repository failed in ${projectPath}: the project folder is not a git repository. Restore the original repository path or reattach the task to its repository and worktree; files and history were kept.`)
  }
  return resolveProjectPath(projectPath, repo || '.')
}

export type TaskTargets =
  | { kind: 'single'; repo: string }
  | { kind: 'multi'; repos: string[] }

/**
 * Where a new task can work. A project folder that is a git repo is used as is (nested repos
 * stay out of scope). In a plain folder the orchestrator always decides, among the visible
 * (not hidden) repos or by creating a new one, so `multi` is returned even for 0 or 1 repos.
 */
export async function taskTargets(projectPath: string, opts: { hidden?: string[]; depth?: number } = {}): Promise<TaskTargets> {
  if (await isRepositoryRoot(projectPath)) return { kind: 'single', repo: '.' }
  const hidden = opts.hidden ?? []
  const all = scanRepos(projectPath, opts.depth).filter((r) => r !== '.')
  // Repos inside other repos (clones in tmp/ etc.) are never task targets.
  const found = all.filter((r) => !all.some((o) => o !== r && r.startsWith(`${o}/`)))
  return { kind: 'multi', repos: found.filter((r) => !hidden.includes(r)) }
}

export interface RepoOverview {
  path: string
  branch: string | null
  origin: string | null
  hasCommits: boolean
  manifests: string[]
  description: string | null
}

const MANIFESTS = ['package.json', 'go.mod', 'Cargo.toml', 'pyproject.toml', 'Gemfile', 'pubspec.yaml', 'build.gradle', 'build.gradle.kts', 'Package.swift', 'Dockerfile', 'config/deploy.yml']

function describeRepo(abs: string): string | null {
  const clip = (t: string) => (t.length > 200 ? `${t.slice(0, 199)}…` : t)
  try {
    const pkg = JSON.parse(readFileSync(join(abs, 'package.json'), 'utf8'))
    const d = typeof pkg?.description === 'string' && pkg.description.trim() ? pkg.description : typeof pkg?.name === 'string' ? pkg.name : ''
    if (d.trim()) return clip(d.trim().replace(/\s+/g, ' '))
  } catch { /* no package.json */ }
  try {
    const line = readFileSync(join(abs, 'README.md'), 'utf8').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'))
    if (line) return clip(line)
  } catch { /* no README */ }
  return null
}

/** Facts about each repo for the orchestrator. Every lookup fails soft. */
export async function describeRepos(projectPath: string, repos: string[]): Promise<RepoOverview[]> {
  return Promise.all(repos.map(async (path) => {
    const abs = repoRoot(projectPath, path)
    const out = async (args: string[]) => (await git(abs, args).catch(() => '')).trim() || null
    const hasCommits = (await out(['rev-parse', '--verify', 'HEAD'])) !== null
    const branch = hasCommits ? await out(['rev-parse', '--abbrev-ref', 'HEAD']) : await out(['symbolic-ref', '--short', 'HEAD'])
    const origin = await out(['remote', 'get-url', 'origin'])
    let manifests: string[] = []
    try {
      manifests = MANIFESTS.filter((m) => existsSync(join(abs, m)))
      manifests.push(...readdirSync(abs).filter((f) => f.endsWith('.xcodeproj')).sort())
    } catch { /* unreadable */ }
    return { path, branch, origin, hasCommits, manifests, description: describeRepo(abs) }
  }))
}

/** Repos strictly inside `repoPath` (relative to it), which the parent repo must not track. */
export function nestedRepos(repoPath: string, all: string[]): string[] {
  const prefix = repoPath === '.' ? '' : `${repoPath}/`
  return all.filter((r) => r !== repoPath && r !== '.' && r.startsWith(prefix)).map((r) => r.slice(prefix.length))
}

export async function repoStatus(absPath: string, relPath = '.', exclude: string[] = []): Promise<RepoStatus> {
  const base: RepoStatus = {
    path: relPath,
    absPath,
    name: relPath === '.' ? basename(resolve(absPath)) : basename(relPath),
    branch: null,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    hasCommits: false,
    hasOrigin: false,
    files: []
  }
  if (!(await isRepositoryRoot(absPath))) return { ...base, error: 'Not a git repository (anymore).' }
  try {
    const out = await git(absPath, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '-uall'])
    const parts = out.split('\0')
    const files: RepoFile[] = []
    for (let i = 0; i < parts.length; i++) {
      const l = parts[i]
      if (!l) continue
      if (l.startsWith('# branch.oid ')) base.hasCommits = l.slice(13) !== '(initial)'
      else if (l.startsWith('# branch.head ')) {
        const h = l.slice(14)
        if (h === '(detached)') base.detached = true
        else base.branch = h
      } else if (l.startsWith('# branch.upstream ')) base.upstream = l.slice(18)
      else if (l.startsWith('# branch.ab ')) {
        const m = l.match(/\+(\d+) -(\d+)/)
        if (m) {
          base.ahead = Number(m[1])
          base.behind = Number(m[2])
        }
      } else if (l.startsWith('1 ') || l.startsWith('2 ') || l.startsWith('u ')) {
        const kind = l[0]
        const fields = l.split(' ')
        const xy = fields[1]
        const path = fields.slice(kind === '1' ? 8 : kind === 'u' ? 10 : 9).join(' ')
        if (kind === '2') i++ // skip original path
        if (path.startsWith('.aide/')) continue
        const conflicted = kind === 'u'
        files.push({
          path,
          index: xy[0],
          worktree: xy[1],
          staged: !conflicted && xy[0] !== '.',
          unstaged: conflicted || xy[1] !== '.',
          untracked: false,
          conflicted
        })
      } else if (l.startsWith('? ')) {
        const path = l.slice(2)
        if (path.startsWith('.aide/') || isNested(path, exclude)) continue
        files.push({ path, index: '.', worktree: '?', staged: false, unstaged: true, untracked: true, conflicted: false })
      }
    }
    base.files = files
    if (!base.hasCommits) base.ahead = 0
    base.hasOrigin = (await git(absPath, ['--no-optional-locks', 'remote'])).split('\n').includes('origin')
    return base
  } catch (e: any) {
    return { ...base, error: e.message ?? String(e) }
  }
}

const isNested = (path: string, nested: string[]) => nested.some((n) => path === n || path === `${n}/` || path.startsWith(`${n}/`))

const all = (files: string[] | 'all') => files === 'all'

async function requireRepository(abs: string): Promise<void> {
  if (!(await isRepositoryRoot(abs))) throw new GitError(`Git operation refused in ${abs}: not a git repository root.`)
}

export async function stage(abs: string, files: string[] | 'all', exclude: string[] = []): Promise<void> {
  await requireRepository(abs)
  // Nested repos must never be added as embedded gitlinks.
  if (all(files)) await git(abs, ['add', '-A', '--', '.', ...exclude.map((n) => `:(exclude)${n}`)])
  else if (files.length) await git(abs, ['add', '-A', '--', ...files])
}

export async function unstage(abs: string, files: string[] | 'all'): Promise<void> {
  await requireRepository(abs)
  const paths = all(files) ? ['.'] : files
  if (!paths.length) return
  const hasCommits = await git(abs, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false)
  if (hasCommits) await git(abs, ['restore', '--staged', '--', ...paths])
  else await git(abs, ['rm', '--cached', '-r', '-q', '--', ...paths])
}

export async function fileDiff(abs: string, opts: { file?: string; staged?: boolean; untracked?: boolean } = {}): Promise<string> {
  await requireRepository(abs)
  const tail = opts.file ? ['--', opts.file] : []
  if (opts.untracked && opts.file) {
    try {
      return await git(abs, ['diff', '--no-index', '--', '/dev/null', opts.file])
    } catch (e) {
      if (e instanceof GitError && e.stdout) return e.stdout
      throw e
    }
  }
  return git(abs, ['--no-optional-locks', 'diff', ...(opts.staged ? ['--cached'] : []), ...tail])
}

export async function commit(abs: string, message: string): Promise<RepoActionResult> {
  await requireRepository(abs)
  if (!message.trim()) return { ok: false, message: 'Commit message is empty.' }
  const staged = await git(abs, ['diff', '--cached', '--name-only'])
  if (!staged.trim()) return { ok: false, message: 'Nothing is staged.' }
  try {
    // No --no-verify: these are the user's own commits, their hooks should run.
    const out = await git(abs, [...(await commitArgs(abs)), 'commit', '-m', message])
    return { ok: true, message: out.split('\n')[0] }
  } catch (e: any) {
    return { ok: false, message: [e.stdout, e.message].filter(Boolean).join('\n').trim() }
  }
}

export async function push(abs: string): Promise<RepoActionResult> {
  const st = await repoStatus(abs)
  if (st.error) return { ok: false, message: st.error }
  if (!st.hasCommits) return { ok: false, message: 'Nothing to push: no commits yet.' }
  try {
    let args: string[]
    if (st.upstream) args = ['push']
    else {
      if (!st.hasOrigin) return { ok: false, message: 'No "origin" remote configured. Add one with `git remote add origin <url>`.' }
      if (!st.branch) return { ok: false, message: 'Detached HEAD: check out a branch before pushing.' }
      args = ['push', '-u', 'origin', st.branch]
    }
    // git writes push progress to stderr, so run it by hand to capture both.
    const { execFile } = await import('node:child_process')
    return await new Promise<RepoActionResult>((res) => {
      execFile('git', args, { cwd: abs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        const message = `${stdout}${stderr}`.trim()
        res({ ok: !err, message: message || (err ? String(err.message) : 'Pushed.') })
      })
    })
  } catch (e: any) {
    return { ok: false, message: e.message ?? String(e) }
  }
}

const deployments = new Set<string>()

export async function deploy(projectId: string, repoPath: string, abs: string, command: string, onOutput?: (data: string) => void): Promise<RepoActionResult> {
  if (!command.trim()) return { ok: false, message: 'No deploy command configured.' }
  const key = JSON.stringify([projectId, repoPath])
  if (deployments.has(key)) return { ok: false, message: 'Deployment is already running for this repository.' }
  deployments.add(key)
  try {
    if (!(await isRepositoryRoot(abs))) return { ok: false, message: 'Repository is unavailable or no longer a git repository.' }
    return await new Promise<RepoActionResult>((resolve) => {
      const child = spawn(process.env.SHELL || '/bin/zsh', ['-c', command], { cwd: abs, env: terminalEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
      const limit = 1024 * 1024
      const chunks: Buffer[] = []
      let size = 0
      let truncated = false
      let spawnError: Error | undefined
      const retain = (chunk: Buffer) => {
        chunks.push(chunk)
        size += chunk.length
        while (size > limit) {
          const excess = size - limit
          const first = chunks.shift()!
          if (first.length > excess) chunks.unshift(first.subarray(excess))
          size -= Math.min(first.length, excess)
          truncated = true
        }
      }
      const stream = (s: NodeJS.ReadableStream) => {
        const decoder = new StringDecoder('utf8')
        s.on('data', (chunk: Buffer) => {
          retain(chunk)
          const text = decoder.write(chunk)
          if (text) onOutput?.(text)
        })
        s.on('end', () => { const rest = decoder.end(); if (rest) onOutput?.(rest) })
      }
      stream(child.stdout)
      stream(child.stderr)
      child.on('error', (err) => { spawnError = err })
      child.on('close', (code, signal) => {
        const output = Buffer.concat(chunks).toString('utf8').trim()
        const error = spawnError?.message ?? (signal ? `Deployment terminated by signal ${signal}.` : code !== 0 ? `Deployment exited with code ${code}.` : '')
        const message = [truncated ? 'Earlier output truncated.' : '', output, error].filter(Boolean).join('\n') || 'Deployment completed.'
        resolve({ ok: !spawnError && code === 0 && !signal, message })
      })
    })
  } catch (e: any) {
    return { ok: false, message: e.message ?? String(e) }
  } finally {
    deployments.delete(key)
  }
}
