import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  WORKSPACE_TARGET,
  repoScanDepth,
  type ChatChange,
  type ChatMessage,
  type Project
} from '@shared/types'
import { getDb, schema } from '../db'
import type { ChatCheckpoint } from '../db/schema'
import { emit } from '../events'
import { canonicalPath, projectPath } from '../git/paths'
import { nestedRepos as findNestedRepos, scanRepos } from '../git/repos'
import { GitError } from '../git/worktrees'
import * as repo from '../repo'
import { withRepositoryLock } from '../services/taskLock'
import { subscriptionsDir } from '../subscriptions/store'

const execFileAsync = promisify(execFile)

export const CHECKPOINT_REF_PREFIX = 'refs/aide/chat/'
export const CHECKPOINT_INTERNAL_REF_NAMESPACE = 'refs/aide/'
export const MAX_UNTRACKED_FILE_BYTES = 50 * 1024 * 1024
export const MAX_LOOSE_FILES = 2_000
export const MAX_LOOSE_BYTES = 20 * 1024 * 1024
export const CHECKPOINT_TTL_MS = 30 * 24 * 3_600_000
export const MAX_CHECKPOINTS_PER_REPO = 50

const MAX_GUARD_UNCOVERED_PATHS = 2_000
const MAX_LOOSE_DIFF_FILES = 50_000
const PRIVATE_DIR_NAMES = new Set(['.git', '.aide', '.codex', '.claude', '.aws', '.ssh', '.gnupg'])
const MID_OPERATION_SENTINELS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply'
] as const

let configuredStorageDir: string | null = null
let idCounter = 0

export function configureCheckpoints(dir: string | null): void {
  configuredStorageDir = dir ? resolve(dir) : null
}

function resolveStorageRoot(override?: string): string {
  if (override) return resolve(override)
  if (configuredStorageDir) return configuredStorageDir
  if (process.env.AIDE_USER_DATA) return join(resolve(process.env.AIDE_USER_DATA), 'checkpoints')
  try {
    return join(dirname(subscriptionsDir()), 'checkpoints')
  } catch {
    return join(tmpdir(), 'aide-checkpoints')
  }
}

function ensurePrivateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  return canonicalPath(dir)
}

function writePrivateJson(filePath: string, value: unknown): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.tmp-${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' })
    chmodSync(tmp, 0o600)
    renameSync(tmp, filePath)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/** Monotonic, lexicographically time-ordered checkpoint id safe for Git refs and filenames. */
function nextCheckpointId(now: number): string {
  idCounter = (idCounter + 1) % 1_679_616 // 36^4
  const ts = Math.max(0, Math.trunc(now)).toString(36).padStart(9, '0')
  const seq = idCounter.toString(36).padStart(4, '0')
  return `${ts}-${seq}-${randomBytes(6).toString('hex')}`
}

export class CheckpointError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CheckpointError'
  }
}

export interface RepoCheckpoint extends ChatCheckpoint {
  kind: 'git'
  id: string
  bundleId: string
  projectId: string
  repo: string
  repoPath: string
  ref: string
  commit: string
  tree: string
  head: string | null
  headRef: string | null
  refsDigest: string
  nestedRepos: string[]
  submodules: string[]
  uncoveredPaths: string[]
  manifestPath: string
  createdAt: number
  expiresAt: number
}

export interface LooseFileEntry {
  path: string
  size: number
  mode: number
  sha256: string
  blob: string
}

export interface LooseCheckpoint extends ChatCheckpoint {
  kind: 'loose'
  id: string
  bundleId?: string
  projectId?: string
  repo: typeof WORKSPACE_TARGET
  rootPath: string
  storageDir: string
  manifestPath: string
  complete: boolean
  limitExceeded: 'files' | 'bytes' | 'unreadable' | null
  fileCount: number
  totalBytes: number
  excludedRoots: string[]
  uncoveredPaths: string[]
  skippedSymlinks: string[]
  createdAt: number
  expiresAt: number
}

export type TurnCheckpoint = RepoCheckpoint | LooseCheckpoint

export interface LooseSnapshotResult extends LooseCheckpoint {
  files: LooseFileEntry[]
  unknownRepos: string[]
}

export interface CheckpointCoverage {
  roots: string[]
  repos: string[]
  forbiddenRoots: string[]
  uncoveredPaths: string[]
  looseSnapshot: boolean
}

export interface HistoryChange {
  repo: string
  repoPath: string
  expectedHead: string | null
  currentHead: string | null
  expectedHeadRef: string | null
  currentHeadRef: string | null
  expectedRefsDigest: string
  currentRefsDigest: string
}

export interface CheckpointManifest {
  id: string
  projectId: string
  projectPath: string
  manifestPath: string
  createdAt: number
  expiresAt: number
  coverage: CheckpointCoverage
  repos: RepoCheckpoint[]
  loose: LooseCheckpoint | null
  checkpoints: TurnCheckpoint[]
  changes: ChatChange[]
  historyChanges: HistoryChange[]
  warnings: string[]
}

export interface SnapshotLooseFilesOptions {
  excludedRoots?: string[]
  /** Subset of excludedRoots that are checkpointed (covered) repositories; symlinks into them must not poison uncoveredPaths. */
  coveredRoots?: string[]
  storageDir?: string
  bundleId?: string
  projectId?: string
  maxFiles?: number
  maxBytes?: number
  now?: number
  ttlMs?: number
}

export interface CreateCheckpointsOptions {
  storageDir?: string
  now?: number
  ttlMs?: number
  maxUntrackedBytes?: number
  maxLooseFiles?: number
  maxLooseBytes?: number
}

export interface DiffCheckpointOptions {
  messageId?: string
  maxUntrackedBytes?: number
}

export interface CheckpointDiffResult {
  changes: ChatChange[]
  changesTruncated: boolean
  historyChanges: HistoryChange[]
  warnings: string[]
  checkpoints: TurnCheckpoint[]
}

export interface RestoreFailure {
  repo: string
  path: string
  status: ChatChange['status']
  reason: string
}

export interface RestoreCheckpointOptions {
  now?: number
  /** Must be synchronous: the final executor check and file restoration cannot yield. */
  assertCanRestore?: () => void
}

export type RestoreCheckpointResult =
  | {
      ok: true
      message: ChatMessage
      restored: ChatChange[]
    }
  | {
      ok: false
      reason:
        | 'not_found'
        | 'running'
        | 'already_undone'
        | 'no_changes'
        | 'expired'
        | 'busy'
        | 'history_changed'
        | 'invalid_state'
        | 'partial_failure'
      partial: boolean
      error: string
      restored: ChatChange[]
      failed: RestoreFailure[]
      historyChanges?: HistoryChange[]
    }

export interface PruneCheckpointsOptions {
  projectId?: string
  now?: number
  ttlMs?: number
  maxPerRepo?: number
  storageDir?: string
}

export interface PruneCheckpointsResult {
  prunedRefs: number
  prunedLooseSnapshots: number
  invalidatedMessages: string[]
  errors: string[]
}

// ---------- path & lock helpers ----------

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function fromPosix(root: string, relPosix: string): string {
  return join(root, ...relPosix.split('/'))
}

function normalizeRepoRel(repoRel: string): string {
  const clean = repoRel.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '')
  return clean || '.'
}

function isUnderPrefix(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => path === p || path.startsWith(`${p}/`))
}

/** Validates a relative POSIX file path for restore safety. */
function isSafeRelPosixPath(relPosix: string): boolean {
  if (!relPosix || relPosix.includes('\0') || relPosix.startsWith('/') || relPosix.endsWith('/')) return false
  if (/^[a-z]:/i.test(relPosix)) return false
  const parts = relPosix.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return false
  if (parts.some((p) => p === '.git' || p === '.aide')) return false
  return true
}

/**
 * Verifies every existing ancestor component from `root` to `dirname(target)` is a real directory
 * (never a symlink) and does not cross a nested `.git` boundary.
 */
function assertSafeAncestors(root: string, relPosix: string): void {
  const parts = relPosix.split('/')
  let cur = root
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i])
    let st
    try {
      st = lstatSync(cur)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (st.isSymbolicLink()) throw new CheckpointError(`Refusing to traverse symlink directory "${parts.slice(0, i + 1).join('/')}"`)
    if (!st.isDirectory()) throw new CheckpointError(`Expected directory at "${parts.slice(0, i + 1).join('/')}"`)
    if (existsSync(join(cur, '.git'))) throw new CheckpointError(`Refusing to cross nested repository boundary "${parts.slice(0, i + 1).join('/')}"`)
  }
}

/**
 * Decides whether a symlink may be listed in `GuardContext.uncoveredPaths`.
 * Both `prepareGuard()` and `checkGuardPath()` canonicalize every `uncoveredPaths` entry and deny
 * reads/writes/cwd overlapping the resolved target. Including a broken symlink breaks guard
 * validation, and including a symlink targeting a covered repo/directory locks out that target.
 */
function shouldIncludeSymlinkInGuardUncovered(
  symlinkAbs: string,
  projectRoot: string,
  coveredRepoPaths: readonly string[],
  looseCovered: boolean,
  baseUncovered: readonly string[]
): boolean {
  let target: string
  try {
    target = canonicalPath(symlinkAbs)
  } catch {
    return false
  }
  // Never include an ancestor of projectRoot (would overlap the entire workspace).
  if (isInside(target, projectRoot)) return false
  // Escaping outside projectRoot (e.g. sibling external dir) is explicitly uncovered and safe.
  if (!isInside(projectRoot, target)) return true
  const insideBaseUncovered = baseUncovered.some((u) => isInside(u, target))
  const overlapsCoveredRepo = coveredRepoPaths.some((r) => isInside(r, target) || isInside(target, r))
  if (overlapsCoveredRepo) {
    // Only include if target is strictly inside a known uncovered boundary (e.g. gitignored file,
    // >50 MiB file, nested repo, submodule) and never contains a covered repo root.
    return insideBaseUncovered && !coveredRepoPaths.some((r) => isInside(target, r))
  }
  // Loose workspace target: only uncovered if explicitly in baseUncovered or loose snapshot is incomplete.
  return insideBaseUncovered || !looseCovered
}

/** Acquires repository locks in deterministic lexicographical canonical path order. */
async function withSortedRepositoryLocks<T>(paths: string[], fn: () => Promise<T>): Promise<T> {
  const unique = [...new Set(paths.map((p) => canonicalPath(p)))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const run = (index: number): Promise<T> =>
    index >= unique.length ? fn() : withRepositoryLock(unique[index], () => run(index + 1))
  return run(0)
}

function dedupeStrings(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

// ---------- isolated git plumbing helpers ----------

interface GitRunOptions {
  indexFile?: string
  env?: Record<string, string>
  input?: string | Buffer
}

function cleanGitEnv(opts: GitRunOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_')) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  if (opts.indexFile) env.GIT_INDEX_FILE = opts.indexFile
  if (opts.env) Object.assign(env, opts.env)
  return env
}

async function runGit(cwd: string, args: string[], opts: GitRunOptions = {}): Promise<string> {
  if (opts.input !== undefined) {
    const buf = await runGitSpawn(cwd, args, opts)
    return buf.toString('utf8')
  }
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      env: cleanGitEnv(opts),
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8'
    })
    return stdout
  } catch (error: any) {
    throw new GitError(
      `git ${args.join(' ')} failed in ${cwd}: ${String(error.stderr || error.message).trim()}`,
      error.stdout ?? '',
      error.stderr ?? ''
    )
  }
}

function runGitSpawn(cwd: string, args: string[], opts: GitRunOptions = {}): Promise<Buffer> {
  return new Promise((resolveOut, reject) => {
    const proc = spawn('git', args, {
      cwd,
      env: cleanGitEnv(opts),
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    proc.stdout!.on('data', (chunk: Buffer) => out.push(chunk))
    proc.stderr!.on('data', (chunk: Buffer) => err.push(chunk))
    proc.on('error', fail)
    proc.stdout!.on('error', fail)
    proc.stderr!.on('error', fail)
    if (proc.stdin && opts.input !== undefined) {
      proc.stdin.on('error', fail)
      proc.stdin.end(opts.input)
    }
    proc.on('close', (code, signal) => {
      if (settled) return
      settled = true
      if (code === 0 && !signal) resolveOut(Buffer.concat(out))
      else {
        const stderr = Buffer.concat(err).toString('utf8').trim()
        reject(new GitError(`git ${args.join(' ')} failed in ${cwd} (${code ?? signal}): ${stderr}`, '', stderr))
      }
    })
  })
}

async function isCleanRepositoryRoot(path: string): Promise<boolean> {
  try {
    const top = (await runGit(path, ['rev-parse', '--show-toplevel'])).trim()
    return canonicalPath(top) === canonicalPath(path)
  } catch {
    return false
  }
}

async function resolveGitState(repoAbs: string): Promise<{
  head: string | null
  headRef: string | null
  refsDigest: string
}> {
  const [head, headRef, refsRaw] = await Promise.all([
    runGit(repoAbs, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
      .then((rev) => rev.trim() || null)
      .catch(() => null),
    runGit(repoAbs, ['symbolic-ref', '--quiet', 'HEAD'])
      .then((sym) => sym.trim() || null)
      .catch(() => null),
    runGit(repoAbs, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)'])
  ])
  const relevantLines = refsRaw
    .split('\n')
    .filter((line) => {
      if (!line) return false
      const refName = line.split('\0', 1)[0]
      return !refName.startsWith(CHECKPOINT_INTERNAL_REF_NAMESPACE)
    })
  const refsDigest = createHash('sha256').update(relevantLines.join('\n')).digest('hex')
  return { head, headRef, refsDigest }
}

async function assertRepoNotConflicted(repoAbs: string, repoLabel: string): Promise<void> {
  const [gitDirRaw, unmerged] = await Promise.all([
    runGit(repoAbs, ['rev-parse', '--absolute-git-dir']),
    runGit(repoAbs, ['ls-files', '-z', '--unmerged'])
  ])
  const gitDir = resolve(repoAbs, gitDirRaw.trim())
  for (const sentinel of MID_OPERATION_SENTINELS) {
    if (existsSync(join(gitDir, sentinel))) {
      throw new CheckpointError(`Cannot checkpoint repository "${repoLabel}": unfinished git operation (${sentinel}) in progress.`)
    }
  }
  if (unmerged.length > 0) {
    throw new CheckpointError(`Cannot checkpoint repository "${repoLabel}": unresolved merge conflicts in index.`)
  }
}

interface TreeEntry {
  mode: string
  type: string
  oid: string
  path: string
}

function parseLsTreeZ(output: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>()
  if (!output) return entries
  for (const record of output.split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const meta = record.slice(0, tab).split(' ')
    const path = record.slice(tab + 1)
    if (meta.length >= 3 && path) {
      entries.set(path, { mode: meta[0], type: meta[1], oid: meta[2], path })
    }
  }
  return entries
}

function parseLsFilesStageZ(output: string): { path: string; mode: string; oid: string }[] {
  const entries: { path: string; mode: string; oid: string }[] = []
  if (!output) return entries
  for (const record of output.split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const meta = record.slice(0, tab).split(' ')
    const path = record.slice(tab + 1)
    if (meta.length >= 2 && path) {
      entries.push({ mode: meta[0], oid: meta[1], path })
    }
  }
  return entries
}

interface BuiltRepoTree {
  tree: string
  head: string | null
  headRef: string | null
  refsDigest: string
  nestedRepos: string[]
  submodules: string[]
  uncoveredPaths: string[]
  symlinkCandidates: string[]
}

/**
 * Builds an immutable Git tree capturing the repository's working tree (including pre-turn
 * untracked files <= maxUntrackedBytes) using a private non-existent temp GIT_INDEX_FILE.
 * Never mutates the real index, HEAD, or working files.
 */
async function buildRepoTree(
  repoAbs: string,
  knownNestedRepos: string[],
  maxUntrackedBytes: number
): Promise<BuiltRepoTree> {
  const filemodeArgs = process.platform === 'win32' ? [] : ['-c', 'core.filemode=true']

  // Run independent read-only repo inspections in parallel.
  const [state, indexStageOut, untrackedOut, ignoredOut] = await Promise.all([
    resolveGitState(repoAbs),
    runGit(repoAbs, ['-c', 'core.quotePath=false', 'ls-files', '-z', '--stage']),
    runGit(repoAbs, ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--exclude-standard']),
    runGit(repoAbs, ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])
  ])

  // Collect submodules (160000 gitlinks) from HEAD and real index.
  const submoduleSet = new Set<string>()
  const realIndexEntries = parseLsFilesStageZ(indexStageOut)
  for (const entry of realIndexEntries) {
    if (entry.mode === '160000') submoduleSet.add(entry.path)
  }

  const headTreeOut = state.head
    ? await runGit(repoAbs, ['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', state.head])
    : ''
  if (headTreeOut) {
    for (const entry of parseLsTreeZ(headTreeOut).values()) {
      if (entry.mode === '160000' || entry.type === 'commit') submoduleSet.add(entry.path)
    }
  }

  // Known nested repos + discovered unknown .git boundaries inside repoAbs.
  const nestedSet = new Set<string>(knownNestedRepos.map(normalizeRepoRel).filter((p) => p !== '.'))

  // Check unique parent directories of tracked files for unexpected .git boundaries.
  const checkedDirs = new Set<string>()
  const checkAncestorDirsForGit = (relPosix: string): void => {
    const parts = relPosix.split('/')
    let acc = ''
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i]
      if (checkedDirs.has(acc)) continue
      checkedDirs.add(acc)
      if (acc === '.aide' || acc.startsWith('.aide/')) continue
      if (existsSync(join(fromPosix(repoAbs, acc), '.git'))) nestedSet.add(acc)
    }
  }
  for (const entry of realIndexEntries) checkAncestorDirsForGit(entry.path)

  const rawUntracked = untrackedOut.split('\0').filter(Boolean)
  const rawIgnored = ignoredOut.split('\0').filter(Boolean)

  const uncovered = new Set<string>()
  const symlinkCandidates = new Set<string>()
  for (const raw of rawIgnored) {
    const clean = raw.replace(/\/+$/, '')
    if (!clean) continue
    const abs = fromPosix(repoAbs, clean)
    try {
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) {
        // Evaluate against full project coverage later so in-project symlinks never lock out covered targets.
        symlinkCandidates.add(resolve(abs))
      } else {
        uncovered.add(canonicalPath(abs))
      }
    } catch {
      uncovered.add(resolve(abs))
    }
  }

  if (existsSync(join(repoAbs, '.aide'))) {
    uncovered.add(canonicalPath(join(repoAbs, '.aide')))
  }

  const eligibleUntracked: string[] = []
  for (const raw of rawUntracked) {
    // Git emits a trailing '/' in `ls-files -o` for untracked embedded git repos.
    if (raw.endsWith('/')) {
      const clean = raw.replace(/\/+$/, '')
      if (clean && existsSync(join(fromPosix(repoAbs, clean), '.git'))) {
        nestedSet.add(clean)
      }
      continue
    }
    if (raw === '.aide' || raw.startsWith('.aide/')) continue
    checkAncestorDirsForGit(raw)
    const excludedPrefixes = [...nestedSet, ...submoduleSet]
    if (isUnderPrefix(raw, excludedPrefixes)) continue

    const abs = fromPosix(repoAbs, raw)
    let st
    try {
      st = lstatSync(abs)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (existsSync(join(abs, '.git'))) nestedSet.add(raw)
      continue
    }
    if (st.isSymbolicLink()) {
      // Git stores symlinks as 120000 target strings without traversing; classify target against full coverage later.
      symlinkCandidates.add(resolve(abs))
      eligibleUntracked.push(raw)
      continue
    }
    if (!st.isFile()) {
      // FIFO / socket / device cannot be snapshotted by git.
      uncovered.add(canonicalPath(abs))
      continue
    }
    if (st.size > maxUntrackedBytes) {
      uncovered.add(canonicalPath(abs))
      continue
    }
    eligibleUntracked.push(raw)
  }

  const excludedPrefixes = dedupeStrings([...nestedSet, ...submoduleSet])
  for (const rel of excludedPrefixes) {
    const abs = fromPosix(repoAbs, rel)
    try {
      uncovered.add(canonicalPath(abs))
    } catch {
      uncovered.add(resolve(abs))
    }
  }

  // Tracked symlinks (120000): classify target against full coverage later so covered targets are never locked out.
  for (const entry of realIndexEntries) {
    if (entry.mode !== '120000') continue
    if (isUnderPrefix(entry.path, excludedPrefixes)) continue
    symlinkCandidates.add(resolve(fromPosix(repoAbs, entry.path)))
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'aide-ckpt-idx-'))
  chmodSync(tmpDir, 0o700)
  const indexFile = join(tmpDir, 'index') // Must NOT exist before git read-tree.
  try {
    if (state.head) {
      await runGit(repoAbs, ['read-tree', state.head], { indexFile })
    } else {
      await runGit(repoAbs, ['read-tree', '--empty'], { indexFile })
    }

    const pathsToAdd = new Set<string>()
    const pathsToRemove = new Set<string>()

    if (state.head) {
      // Compare HEAD (loaded into temp index) against working tree, and inspect newly staged files in parallel.
      const [changedOut, stagedAddedOut] = await Promise.all([
        runGit(repoAbs, [...filemodeArgs, '-c', 'core.quotePath=false', 'diff-index', '--name-only', '-z', state.head], { indexFile }),
        runGit(repoAbs, ['-c', 'core.quotePath=false', 'diff-index', '--cached', '--name-only', '--diff-filter=A', '-z', state.head])
      ])
      for (const rel of changedOut.split('\0').filter(Boolean)) {
        if (rel === '.aide' || rel.startsWith('.aide/') || isUnderPrefix(rel, excludedPrefixes)) continue
        const abs = fromPosix(repoAbs, rel)
        let st
        try {
          st = lstatSync(abs)
        } catch {
          pathsToRemove.add(rel)
          continue
        }
        if (st.isFile() || st.isSymbolicLink()) {
          pathsToAdd.add(rel)
        } else {
          // Directory replaced a previously tracked file (or special file).
          pathsToRemove.add(rel)
        }
      }
      for (const rel of stagedAddedOut.split('\0').filter(Boolean)) {
        if (rel === '.aide' || rel.startsWith('.aide/') || isUnderPrefix(rel, excludedPrefixes)) continue
        const abs = fromPosix(repoAbs, rel)
        try {
          const st = lstatSync(abs)
          if (st.isFile() || st.isSymbolicLink()) pathsToAdd.add(rel)
        } catch {
          // Staged new file was deleted from worktree: omit from worktree snapshot.
        }
      }
    } else {
      // Unborn repo: capture staged files present in worktree.
      for (const entry of realIndexEntries) {
        if (entry.mode === '160000') continue
        if (entry.path === '.aide' || entry.path.startsWith('.aide/') || isUnderPrefix(entry.path, excludedPrefixes)) continue
        const abs = fromPosix(repoAbs, entry.path)
        try {
          const st = lstatSync(abs)
          if (st.isFile() || st.isSymbolicLink()) pathsToAdd.add(entry.path)
        } catch {
          // Staged file missing from worktree.
        }
      }
    }

    for (const rel of eligibleUntracked) {
      if (isUnderPrefix(rel, excludedPrefixes)) continue
      pathsToAdd.add(rel)
    }

    if (pathsToRemove.size > 0) {
      await runGit(
        repoAbs,
        ['-c', 'core.quotePath=false', 'update-index', '--force-remove', '-z', '--stdin'],
        { indexFile, input: `${[...pathsToRemove].join('\0')}\0` }
      )
    }

    if (pathsToAdd.size > 0) {
      await runGit(
        repoAbs,
        [...filemodeArgs, '-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'update-index', '--add', '--replace', '-z', '--stdin'],
        { indexFile, input: `${[...pathsToAdd].join('\0')}\0` }
      )
    }

    const tree = (await runGit(repoAbs, ['write-tree'], { indexFile })).trim()
    return {
      tree,
      head: state.head,
      headRef: state.headRef,
      refsDigest: state.refsDigest,
      nestedRepos: dedupeStrings(nestedSet),
      submodules: dedupeStrings(submoduleSet),
      uncoveredPaths: dedupeStrings(uncovered),
      symlinkCandidates: dedupeStrings(symlinkCandidates)
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

/** Reads multiple git blobs in a single binary-safe `git cat-file --batch` invocation. */
async function readGitBlobs(repoAbs: string, oids: string[]): Promise<Map<string, Buffer>> {
  const unique = [...new Set(oids)]
  const result = new Map<string, Buffer>()
  if (unique.length === 0) return result
  const input = `${unique.join('\n')}\n`
  const raw = await runGitSpawn(repoAbs, ['cat-file', '--batch'], { input })
  let offset = 0
  for (const expectedOid of unique) {
    const nl = raw.indexOf(0x0a, offset)
    if (nl === -1) throw new CheckpointError(`Unexpected EOF reading git blob ${expectedOid}`)
    const header = raw.subarray(offset, nl).toString('utf8')
    offset = nl + 1
    const parts = header.split(' ')
    if (parts[1] === 'missing' || parts.length < 3) {
      throw new CheckpointError(`Checkpoint git blob ${expectedOid} is missing`)
    }
    const size = Number(parts[2])
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > raw.length) {
      throw new CheckpointError(`Corrupted git blob header for ${expectedOid}`)
    }
    result.set(expectedOid, Buffer.from(raw.subarray(offset, offset + size)))
    offset += size
    if (offset < raw.length && raw[offset] === 0x0a) offset += 1
  }
  return result
}

function parseDiffTreeRawZ(repoLabel: string, output: string): ChatChange[] {
  const changes: ChatChange[] = []
  if (!output) return changes
  const tokens = output.split('\0')
  let i = 0
  while (i < tokens.length) {
    const header = tokens[i++]
    if (!header) continue
    if (!header.startsWith(':')) continue
    const fields = header.slice(1).split(' ')
    const statusToken = fields[4] ?? ''
    const code = statusToken[0]
    const filePath = tokens[i++]
    if (!filePath) break
    if (code === 'R' || code === 'C') {
      const nextPath = tokens[i++]
      if (code === 'R') changes.push({ repo: repoLabel, path: filePath, status: 'deleted' })
      if (nextPath) changes.push({ repo: repoLabel, path: nextPath, status: 'added' })
    } else if (code === 'A') {
      changes.push({ repo: repoLabel, path: filePath, status: 'added' })
    } else if (code === 'D') {
      changes.push({ repo: repoLabel, path: filePath, status: 'deleted' })
    } else if (code === 'M' || code === 'T') {
      changes.push({ repo: repoLabel, path: filePath, status: 'modified' })
    }
  }
  return changes
}

function sortChanges(changes: ChatChange[]): ChatChange[] {
  return [...changes].sort((a, b) => {
    if (a.repo !== b.repo) return a.repo < b.repo ? -1 : 1
    if (a.path !== b.path) return a.path < b.path ? -1 : 1
    if (a.status !== b.status) return a.status < b.status ? -1 : 1
    return 0
  })
}

/** Reads a regular file without following symlinks and verifies its size stays within budget. */
function readRegularFileNoFollow(filePath: string, maxBytes: number): { buffer: Buffer; mode: number } | { tooLarge: true } | null {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
  let fd: number
  try {
    fd = openSync(filePath, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP' || code === 'ENOENT') return null
    throw error
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    if (st.size > maxBytes) return { tooLarge: true }
    const buffer = readFileSync(fd)
    if (buffer.byteLength > maxBytes) return { tooLarge: true }
    return { buffer, mode: st.mode & 0o777 }
  } finally {
    closeSync(fd)
  }
}

// ---------- loose files snapshot ----------

interface StoredLooseManifest extends LooseCheckpoint {
  files: LooseFileEntry[]
  unknownRepos: string[]
}

/**
 * Snapshots loose files in `rootPath` (outside excluded git repositories), enforcing file/byte limits
 * and never traversing symlinks. Incomplete snapshots never silently permit writes: callers receive
 * `complete: false` along with explicit `uncoveredPaths` / `unknownRepos`.
 */
export async function snapshotLooseFiles(
  rootPath: string,
  options: SnapshotLooseFilesOptions = {}
): Promise<LooseSnapshotResult> {
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? CHECKPOINT_TTL_MS
  const maxFiles = options.maxFiles ?? MAX_LOOSE_FILES
  const maxBytes = options.maxBytes ?? MAX_LOOSE_BYTES
  const rootCanonical = canonicalPath(rootPath)
  if (!existsSync(rootCanonical) || !lstatSync(rootCanonical).isDirectory()) {
    throw new CheckpointError(`Loose snapshot root is missing or not a directory: ${rootPath}`)
  }

  const storageRoot = ensurePrivateDir(resolveStorageRoot(options.storageDir))
  const id = nextCheckpointId(now)
  const snapshotDir = ensurePrivateDir(join(storageRoot, `loose-${id}`))
  const blobsDir = ensurePrivateDir(join(snapshotDir, 'blobs'))
  const manifestPath = join(snapshotDir, 'manifest.json')

  const excludedCanonical = dedupeStrings([
    ...(options.excludedRoots ?? []).map((p) => {
      try { return canonicalPath(p) } catch { return resolve(p) }
    }),
    storageRoot
  ])

  const files: LooseFileEntry[] = []
  const unknownRepos = new Set<string>()
  const uncoveredPaths = new Set<string>()
  const skippedSymlinks = new Set<string>()
  let fileCount = 0
  let totalBytes = 0
  let complete = true
  let limitExceeded: 'files' | 'bytes' | 'unreadable' | null = null

  const isExcluded = (absPath: string): boolean => excludedCanonical.some((ex) => isInside(ex, absPath))

  const walk = (dirAbs: string, relPrefix: string): void => {
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    } catch {
      complete = false
      if (!limitExceeded) limitExceeded = 'unreadable'
      uncoveredPaths.add(dirAbs)
      return
    }

    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name)
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name

      let st
      try {
        st = lstatSync(childAbs)
      } catch {
        complete = false
        if (!limitExceeded) limitExceeded = 'unreadable'
        uncoveredPaths.add(childAbs)
        continue
      }

      if (st.isSymbolicLink()) {
        // Never traverse symlinks; classify against full coverage after walking.
        skippedSymlinks.add(childAbs)
        continue
      }

      if (PRIVATE_DIR_NAMES.has(entry.name)) {
        if (entry.name !== '.git') uncoveredPaths.add(childAbs)
        continue
      }

      if (isExcluded(childAbs)) continue

      if (st.isDirectory()) {
        // Detect unregistered/unknown nested .git repository boundaries.
        const nestedGit = join(childAbs, '.git')
        try {
          lstatSync(nestedGit)
          unknownRepos.add(childAbs)
          uncoveredPaths.add(childAbs)
          continue
        } catch {
          // Not a git repository boundary.
        }
        walk(childAbs, childRel)
        continue
      }

      if (!st.isFile()) {
        // FIFO / socket / block or char device.
        uncoveredPaths.add(childAbs)
        continue
      }

      if (!complete) {
        // Already hit a limit: keep scanning for unknown .git dirs, avoid blowing up uncoveredPaths.
        if (uncoveredPaths.size < 256) uncoveredPaths.add(childAbs)
        continue
      }

      if (fileCount + 1 > maxFiles) {
        complete = false
        limitExceeded = 'files'
        uncoveredPaths.add(childAbs)
        continue
      }

      if (totalBytes + st.size > maxBytes) {
        complete = false
        limitExceeded = 'bytes'
        uncoveredPaths.add(childAbs)
        continue
      }

      let readRes: { buffer: Buffer; mode: number } | { tooLarge: true } | null
      try {
        readRes = readRegularFileNoFollow(childAbs, maxBytes - totalBytes)
      } catch {
        complete = false
        limitExceeded = 'unreadable'
        uncoveredPaths.add(childAbs)
        continue
      }
      if (!readRes) {
        skippedSymlinks.add(childAbs)
        continue
      }
      if ('tooLarge' in readRes) {
        complete = false
        limitExceeded = 'bytes'
        uncoveredPaths.add(childAbs)
        continue
      }

      const sha256 = createHash('sha256').update(readRes.buffer).digest('hex')
      const blobPath = join(blobsDir, sha256)
      if (!existsSync(blobPath)) {
        writeFileSync(blobPath, readRes.buffer, { mode: 0o600 })
      }
      fileCount += 1
      totalBytes += readRes.buffer.byteLength
      files.push({
        path: childRel,
        size: readRes.buffer.byteLength,
        mode: readRes.mode,
        sha256,
        blob: sha256
      })
    }
  }

  try {
    walk(rootCanonical, '')
    // Incomplete loose snapshot cannot be restored safely; release copied blobs to avoid wasting disk.
    if (!complete) {
      rmSync(blobsDir, { recursive: true, force: true })
    }
    const coveredCanonical = dedupeStrings((options.coveredRoots ?? []).map(safeCanonical))
    const uncoveredExcluded = excludedCanonical.filter(
      (ex) => ex !== storageRoot && !coveredCanonical.some((r) => isInside(r, ex) || isInside(ex, r))
    )
    const baseUncovered = dedupeStrings([...uncoveredPaths, ...unknownRepos, ...uncoveredExcluded])
    for (const sym of skippedSymlinks) {
      if (shouldIncludeSymlinkInGuardUncovered(sym, rootCanonical, coveredCanonical, complete, baseUncovered)) {
        uncoveredPaths.add(sym)
      }
    }
    const result: LooseSnapshotResult = {
      kind: 'loose',
      id,
      ...(options.bundleId ? { bundleId: options.bundleId } : {}),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      repo: WORKSPACE_TARGET,
      rootPath: rootCanonical,
      storageDir: snapshotDir,
      manifestPath,
      complete,
      limitExceeded,
      fileCount,
      totalBytes,
      excludedRoots: excludedCanonical,
      uncoveredPaths: dedupeStrings(uncoveredPaths),
      skippedSymlinks: dedupeStrings(skippedSymlinks),
      unknownRepos: dedupeStrings(unknownRepos),
      files: complete ? files : [],
      createdAt: now,
      expiresAt: now + ttlMs
    }
    writePrivateJson(manifestPath, result)
    return result
  } catch (error) {
    rmSync(snapshotDir, { recursive: true, force: true })
    throw error
  }
}

function readLooseManifest(manifestPath: string, expectedStorageDir: string): StoredLooseManifest {
  const canonStorage = canonicalPath(expectedStorageDir)
  const resolvedManifest = resolve(manifestPath)
  if (!isStrictlyInside(canonStorage, resolvedManifest)) {
    throw new CheckpointError('Loose checkpoint manifest path escapes private storage directory.')
  }
  const st = lstatSync(resolvedManifest)
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new CheckpointError('Loose checkpoint manifest is missing or invalid.')
  }
  const parsed = JSON.parse(readFileSync(resolvedManifest, 'utf8')) as StoredLooseManifest
  if (!parsed || parsed.kind !== 'loose' || !Array.isArray(parsed.files)) {
    throw new CheckpointError('Malformed loose checkpoint manifest.')
  }
  return parsed
}

function diffLooseFiles(checkpoint: LooseCheckpoint): { changes: ChatChange[]; warnings: string[] } {
  const manifest = readLooseManifest(checkpoint.manifestPath, checkpoint.storageDir)
  const expectedFiles = new Map<string, LooseFileEntry>()
  for (const entry of manifest.files) expectedFiles.set(entry.path, entry)

  const rootCanonical = canonicalPath(checkpoint.rootPath)
  const excludedCanonical = manifest.excludedRoots
  const isExcluded = (absPath: string): boolean => excludedCanonical.some((ex) => isInside(ex, absPath))

  const seen = new Set<string>()
  const changes: ChatChange[] = []
  const warnings: string[] = []
  let scanned = 0
  let truncatedScan = false

  // Detect if a .git boundary was created at the workspace root itself.
  if (existsSync(join(rootCanonical, '.git'))) {
    warnings.push('A .git directory appeared at the workspace root during the turn.')
  }

  const walk = (dirAbs: string, relPrefix: string): void => {
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    } catch {
      warnings.push(`Could not read directory "${relPrefix || '.'}" while diffing loose files.`)
      return
    }
    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name)
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      let st
      try {
        st = lstatSync(childAbs)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        if (!manifest.skippedSymlinks.includes(childAbs)) {
          warnings.push(`New symlink "${childRel}" appeared in loose workspace files.`)
        }
        continue
      }
      if (PRIVATE_DIR_NAMES.has(entry.name)) continue
      if (isExcluded(childAbs)) continue
      if (st.isDirectory()) {
        if (existsSync(join(childAbs, '.git'))) {
          if (!manifest.unknownRepos.includes(childAbs)) {
            warnings.push(`New git repository "${childRel}" appeared in loose workspace files.`)
          }
          continue
        }
        walk(childAbs, childRel)
        continue
      }
      if (!st.isFile()) continue

      scanned += 1
      if (scanned > MAX_LOOSE_DIFF_FILES) {
        truncatedScan = true
        return
      }
      seen.add(childRel)
      const before = expectedFiles.get(childRel)
      if (!before) {
        changes.push({ repo: WORKSPACE_TARGET, path: childRel, status: 'added' })
        continue
      }
      if ((st.mode & 0o777) !== before.mode || st.size !== before.size) {
        changes.push({ repo: WORKSPACE_TARGET, path: childRel, status: 'modified' })
        continue
      }
      const readRes = readRegularFileNoFollow(childAbs, Math.max(MAX_LOOSE_BYTES, before.size))
      if (!readRes || 'tooLarge' in readRes) {
        changes.push({ repo: WORKSPACE_TARGET, path: childRel, status: 'modified' })
        continue
      }
      const sha256 = createHash('sha256').update(readRes.buffer).digest('hex')
      if (sha256 !== before.sha256) {
        changes.push({ repo: WORKSPACE_TARGET, path: childRel, status: 'modified' })
      }
    }
  }

  walk(rootCanonical, '')
  if (truncatedScan) {
    warnings.push(`Loose file diff scan hit the ${MAX_LOOSE_DIFF_FILES}-file safety cap.`)
  }
  for (const relPath of expectedFiles.keys()) {
    if (!seen.has(relPath)) {
      changes.push({ repo: WORKSPACE_TARGET, path: relPath, status: 'deleted' })
    }
  }
  return { changes, warnings }
}

/**
 * Ensures uncoveredPaths never silently exceeds GuardContext's 2,000-entry limit by collapsing
 * deep sibling entries into their parent directories (never collapsing to a covered repo root or project root).
 */
function boundUncoveredPaths(paths: string[], protectedRoots: string[]): string[] {
  let current = dedupeStrings(paths)
  // Remove redundant children whose ancestor is already in current.
  const pruned: string[] = []
  for (const p of current) {
    if (!pruned.some((existing) => isInside(existing, p))) pruned.push(p)
  }
  current = pruned
  if (current.length <= MAX_GUARD_UNCOVERED_PATHS) return current

  const protectedSet = new Set(protectedRoots.map(canonicalPath))
  // Iteratively collapse the deepest directory groups that are not protected roots.
  for (let pass = 0; pass < 8 && current.length > MAX_GUARD_UNCOVERED_PATHS; pass++) {
    const byParent = new Map<string, string[]>()
    for (const p of current) {
      const parent = dirname(p)
      if (parent === p || protectedSet.has(parent) || protectedRoots.some((r) => isInside(parent, r))) {
        continue
      }
      const list = byParent.get(parent) ?? []
      list.push(p)
      byParent.set(parent, list)
    }
    const candidates = [...byParent.entries()]
      .filter(([, children]) => children.length > 1)
      .sort((a, b) => b[1].length - a[1].length)
    if (candidates.length === 0) break
    const collapsed = new Set<string>(current)
    for (const [parent, children] of candidates) {
      for (const c of children) collapsed.delete(c)
      collapsed.add(parent)
      if (collapsed.size <= MAX_GUARD_UNCOVERED_PATHS) break
    }
    current = dedupeStrings(collapsed)
  }

  if (current.length > MAX_GUARD_UNCOVERED_PATHS) {
    throw new CheckpointError(
      `Too many uncovered paths (${current.length} > ${MAX_GUARD_UNCOVERED_PATHS}) to pass safely to the agent guard.`
    )
  }
  return current
}

// ---------- createCheckpoints ----------

export async function createCheckpoints(
  projectOrId: Project | string,
  options: CreateCheckpointsOptions = {}
): Promise<CheckpointManifest> {
  const project = typeof projectOrId === 'string' ? repo.getProject(projectOrId) : projectOrId
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? CHECKPOINT_TTL_MS
  const expiresAt = now + ttlMs
  const maxUntrackedBytes = options.maxUntrackedBytes ?? MAX_UNTRACKED_FILE_BYTES

  if (!existsSync(project.path) || !lstatSync(project.path).isDirectory()) {
    throw new CheckpointError(`Project path does not exist or is not a directory: ${project.path}`)
  }
  const projectRoot = canonicalPath(project.path)
  const storageRoot = ensurePrivateDir(resolveStorageRoot(options.storageDir))

  const rawRepos = Array.isArray(project.settings.repos)
    ? project.settings.repos
    : scanRepos(projectRoot, repoScanDepth(project.settings))
  const registered = dedupeStrings(rawRepos.map(normalizeRepoRel))
  const hiddenSet = new Set((project.settings.hiddenRepos ?? []).map(normalizeRepoRel))

  const rootIsGitRepo = await isCleanRepositoryRoot(projectRoot)
  // If project root is itself a git repo, only '.' can be a top-level target; everything inside is nested.
  const allKnownRel = rootIsGitRepo ? dedupeStrings(['.', ...registered, ...hiddenSet]) : dedupeStrings([...registered, ...hiddenSet])

  const resolveInsideProject = (rel: string): string => {
    if (rel === '.') return projectRoot
    const abs = projectPath(projectRoot, rel)
    return canonicalPath(abs)
  }

  const allowedRepos: { rel: string; abs: string; nested: string[] }[] = []
  const excludedRepoPaths = new Set<string>()
  const uncoveredPaths = new Set<string>()

  for (const rel of registered) {
    let abs: string
    try {
      abs = resolveInsideProject(rel)
    } catch {
      throw new CheckpointError(`Registered repository "${rel}" escapes the project folder.`)
    }

    const isNested = registered.some((other) => other !== rel && (other === '.' ? rel !== '.' : rel.startsWith(`${other}/`)))
      || (rootIsGitRepo && rel !== '.')

    if (hiddenSet.has(rel) || isNested) {
      excludedRepoPaths.add(abs)
      uncoveredPaths.add(abs)
      continue
    }

    if (!existsSync(abs) || !(await isCleanRepositoryRoot(abs))) {
      throw new CheckpointError(`Registered repository "${rel}" is missing or no longer a valid git repository root.`)
    }
    allowedRepos.push({
      rel,
      abs,
      nested: findNestedRepos(rel, allKnownRel)
    })
  }

  for (const hiddenRel of hiddenSet) {
    if (registered.includes(hiddenRel)) continue
    try {
      const abs = resolveInsideProject(hiddenRel)
      if (existsSync(abs)) {
        excludedRepoPaths.add(abs)
        uncoveredPaths.add(abs)
      }
    } catch {
      // Ignore stale/invalid hidden repo path outside project.
    }
  }

  // If projectRoot itself has .git (e.g. hidden or unregistered), never treat it as loose files.
  if (rootIsGitRepo && !allowedRepos.some((r) => r.rel === '.')) {
    excludedRepoPaths.add(projectRoot)
    uncoveredPaths.add(projectRoot)
  }

  const bundleId = nextCheckpointId(now)
  const bundleDir = ensurePrivateDir(join(storageRoot, `turn-${bundleId}`))
  const manifestPath = join(bundleDir, 'manifest.json')
  const createdRefs: { repoAbs: string; ref: string }[] = []
  let looseResult: LooseSnapshotResult | null = null

  const lockTargets = [
    ...allowedRepos.map((r) => r.abs),
    ...(!rootIsGitRepo ? [projectRoot] : [])
  ]

  const symlinkCandidatesByRepo = new Map<string, string[]>()

  try {
    const repoCheckpoints = await withSortedRepositoryLocks(lockTargets, async () => {
      const builtRepos: RepoCheckpoint[] = []
      const gitCommitEnv = {
        GIT_AUTHOR_NAME: 'aide',
        GIT_AUTHOR_EMAIL: 'aide@localhost',
        GIT_COMMITTER_NAME: 'aide',
        GIT_COMMITTER_EMAIL: 'aide@localhost'
      }

      for (const target of allowedRepos) {
        await assertRepoNotConflicted(target.abs, target.rel)
        const built = await buildRepoTree(target.abs, target.nested, maxUntrackedBytes)
        const cpId = nextCheckpointId(now)
        const ref = `${CHECKPOINT_REF_PREFIX}${cpId}`
        const commitArgs = [
          'commit-tree',
          built.tree,
          ...(built.head ? ['-p', built.head] : []),
          '-m',
          `aide chat checkpoint ${cpId}\ncreatedAt: ${now}`
        ]
        const commit = (await runGit(target.abs, commitArgs, { env: gitCommitEnv })).trim()
        await runGit(target.abs, ['update-ref', ref, commit])
        createdRefs.push({ repoAbs: target.abs, ref })

        for (const p of built.uncoveredPaths) uncoveredPaths.add(p)
        symlinkCandidatesByRepo.set(cpId, built.symlinkCandidates)
        builtRepos.push({
          kind: 'git',
          id: cpId,
          bundleId,
          projectId: project.id,
          repo: target.rel,
          repoPath: target.abs,
          ref,
          commit,
          tree: built.tree,
          head: built.head,
          headRef: built.headRef,
          refsDigest: built.refsDigest,
          nestedRepos: built.nestedRepos,
          submodules: built.submodules,
          uncoveredPaths: built.uncoveredPaths,
          manifestPath,
          createdAt: now,
          expiresAt
        })
      }

      if (!rootIsGitRepo) {
        const coveredForLoose = allowedRepos.map((r) => r.abs)
        const excludedForLoose = [
          ...coveredForLoose,
          ...excludedRepoPaths,
          storageRoot
        ]
        looseResult = await snapshotLooseFiles(projectRoot, {
          excludedRoots: excludedForLoose,
          coveredRoots: coveredForLoose,
          storageDir: storageRoot,
          bundleId,
          projectId: project.id,
          ...(options.maxLooseFiles !== undefined ? { maxFiles: options.maxLooseFiles } : {}),
          ...(options.maxLooseBytes !== undefined ? { maxBytes: options.maxLooseBytes } : {}),
          now,
          ttlMs
        })
        for (const p of looseResult.uncoveredPaths) uncoveredPaths.add(p)
        for (const p of looseResult.unknownRepos) uncoveredPaths.add(p)
      }

      return builtRepos
    })

    const looseCheckpoint: LooseCheckpoint | null = looseResult
      ? (({ files: _files, unknownRepos: _unknown, ...meta }: LooseSnapshotResult) => meta)(looseResult)
      : null

    const coveredRepoPaths = repoCheckpoints.map((r) => r.repoPath)
    const looseCovered = Boolean(looseCheckpoint?.complete)
    const baseUncovered = dedupeStrings(uncoveredPaths)

    // Classify repo symlinks against full project coverage so symlinks pointing to covered repos
    // or covered loose targets never poison GuardContext.uncoveredPaths.
    for (const cp of repoCheckpoints) {
      const candidates = symlinkCandidatesByRepo.get(cp.id) ?? []
      const extraUncovered: string[] = []
      for (const sym of candidates) {
        if (shouldIncludeSymlinkInGuardUncovered(sym, projectRoot, coveredRepoPaths, looseCovered, baseUncovered)) {
          extraUncovered.push(sym)
          uncoveredPaths.add(sym)
        }
      }
      if (extraUncovered.length > 0) {
        cp.uncoveredPaths = dedupeStrings([...cp.uncoveredPaths, ...extraUncovered])
      }
    }

    const protectedRoots = [projectRoot, ...coveredRepoPaths]
    const boundedUncovered = boundUncoveredPaths([...uncoveredPaths], protectedRoots)

    const coverage: CheckpointCoverage = {
      roots: [projectRoot],
      repos: coveredRepoPaths,
      forbiddenRoots: [storageRoot],
      uncoveredPaths: boundedUncovered,
      looseSnapshot: looseCovered
    }

    const checkpoints: TurnCheckpoint[] = [
      ...repoCheckpoints,
      ...(looseCheckpoint && looseCheckpoint.complete ? [looseCheckpoint] : [])
    ]

    const warnings: string[] = []
    if (looseCheckpoint && !looseCheckpoint.complete) {
      warnings.push(
        `Loose workspace snapshot incomplete (${looseCheckpoint.limitExceeded ?? 'limit'}); writes outside checkpointed git repositories are blocked.`
      )
    }

    const manifest: CheckpointManifest = {
      id: bundleId,
      projectId: project.id,
      projectPath: projectRoot,
      manifestPath,
      createdAt: now,
      expiresAt,
      coverage,
      repos: repoCheckpoints,
      loose: looseCheckpoint,
      checkpoints,
      changes: [],
      historyChanges: [],
      warnings
    }
    writePrivateJson(manifestPath, manifest)
    return manifest
  } catch (error) {
    for (const created of createdRefs) {
      await runGit(created.repoAbs, ['update-ref', '-d', created.ref]).catch(() => {})
    }
    if (looseResult) {
      rmSync((looseResult as LooseSnapshotResult).storageDir, { recursive: true, force: true })
    }
    rmSync(bundleDir, { recursive: true, force: true })
    throw error
  }
}

// ---------- diffSinceCheckpoint ----------

export async function diffSinceCheckpoint(
  manifest: CheckpointManifest,
  options: DiffCheckpointOptions = {}
): Promise<CheckpointDiffResult> {
  const maxUntrackedBytes = options.maxUntrackedBytes ?? MAX_UNTRACKED_FILE_BYTES
  const changes: ChatChange[] = []
  const historyChanges: HistoryChange[] = []
  const warnings: string[] = [...manifest.warnings]

  for (const cp of manifest.repos) {
    if (!existsSync(cp.repoPath) || !(await isCleanRepositoryRoot(cp.repoPath))) {
      warnings.push(`Repository "${cp.repo}" is no longer available at ${cp.repoPath}.`)
      continue
    }
    const after = await buildRepoTree(cp.repoPath, cp.nestedRepos, maxUntrackedBytes)
    const afterUncovered = [
      ...after.uncoveredPaths,
      ...after.symlinkCandidates.filter((sym) =>
        shouldIncludeSymlinkInGuardUncovered(
          sym,
          manifest.projectPath,
          manifest.coverage.repos,
          manifest.coverage.looseSnapshot,
          [...manifest.coverage.uncoveredPaths, ...after.uncoveredPaths]
        )
      )
    ]
    const previousUncovered = new Set(cp.uncoveredPaths)
    const newUncovered = dedupeStrings(afterUncovered).filter((p) => !previousUncovered.has(p))
    if (newUncovered.length > 0) {
      warnings.push(
        `New uncovered paths appeared in repository "${cp.repo}" (${newUncovered.slice(0, 3).join(', ')}${newUncovered.length > 3 ? `, +${newUncovered.length - 3} more` : ''}).`
      )
    }
    if (after.head !== cp.head || after.headRef !== cp.headRef || after.refsDigest !== cp.refsDigest) {
      historyChanges.push({
        repo: cp.repo,
        repoPath: cp.repoPath,
        expectedHead: cp.head,
        currentHead: after.head,
        expectedHeadRef: cp.headRef,
        currentHeadRef: after.headRef,
        expectedRefsDigest: cp.refsDigest,
        currentRefsDigest: after.refsDigest
      })
      warnings.push(`Git history or refs changed in repository "${cp.repo}" since checkpoint creation.`)
    }
    const diffOut = await runGit(cp.repoPath, [
      '-c', 'diff.renames=false',
      '-c', 'core.quotePath=false',
      'diff-tree', '-r', '--no-renames', '--raw', '-z',
      cp.tree,
      after.tree
    ])
    changes.push(...parseDiffTreeRawZ(cp.repo, diffOut))
  }

  if (manifest.loose && manifest.loose.complete) {
    const looseDiff = diffLooseFiles(manifest.loose)
    changes.push(...looseDiff.changes)
    warnings.push(...looseDiff.warnings)
  }

  const sortedChanges = sortChanges(changes)
  const updatedManifest: CheckpointManifest = {
    ...manifest,
    changes: sortedChanges,
    historyChanges,
    warnings
  }
  try {
    if (existsSync(dirname(manifest.manifestPath))) {
      writePrivateJson(manifest.manifestPath, updatedManifest)
    }
  } catch {
    // Non-fatal if private manifest dir was pruned externally; DB state holds the changes.
  }

  if (options.messageId) {
    repo.setChatTurnChanges(options.messageId, sortedChanges, manifest.checkpoints)
  }

  return {
    changes: sortedChanges,
    changesTruncated: sortedChanges.length > 200,
    historyChanges,
    warnings,
    checkpoints: manifest.checkpoints
  }
}

// ---------- restoreCheckpoint (Undo turn) ----------

function isTurnCheckpoint(value: ChatCheckpoint): value is TurnCheckpoint {
  if (!value || typeof value !== 'object') return false
  if (value.kind === 'git') {
    return typeof value.repo === 'string' && typeof value.repoPath === 'string'
      && typeof value.ref === 'string' && typeof value.commit === 'string'
      && typeof value.tree === 'string' && typeof value.refsDigest === 'string'
  }
  if (value.kind === 'loose') {
    return value.repo === WORKSPACE_TARGET && typeof value.rootPath === 'string'
      && typeof value.storageDir === 'string' && typeof value.manifestPath === 'string'
  }
  return false
}

function writeFileAtomically(targetAbs: string, content: Buffer, mode: number): void {
  const dir = dirname(targetAbs)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.aide-restore-${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(tmp, content, { mode, flag: 'wx' })
    chmodSync(tmp, mode)
    renameSync(tmp, targetAbs)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/** Atomically creates or replaces a symlink (including over an existing regular file). */
function writeSymlinkAtomically(targetAbs: string, linkTarget: string): void {
  const dir = dirname(targetAbs)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.aide-restore-${randomBytes(6).toString('hex')}`)
  try {
    symlinkSync(linkTarget, tmp)
    renameSync(tmp, targetAbs)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/** Removes empty parent directories up to (never including) `rootAbs` if they had no pre-turn entries. */
function pruneEmptyParentDirs(rootAbs: string, relPosix: string, preExistingDirs: Set<string>): void {
  const parts = relPosix.split('/')
  parts.pop()
  while (parts.length > 0) {
    const dirRel = parts.join('/')
    if (preExistingDirs.has(dirRel)) break
    const dirAbs = fromPosix(rootAbs, dirRel)
    try {
      const st = lstatSync(dirAbs)
      if (!st.isDirectory() || st.isSymbolicLink()) break
      if (readdirSync(dirAbs).length > 0) break
      rmdirSync(dirAbs)
    } catch {
      break
    }
    parts.pop()
  }
}

function collectPreExistingDirs(relPaths: Iterable<string>): Set<string> {
  const dirs = new Set<string>()
  for (const rel of relPaths) {
    const parts = rel.split('/')
    let acc = ''
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i]
      dirs.add(acc)
    }
  }
  return dirs
}

export async function restoreCheckpoint(
  messageId: string,
  options: RestoreCheckpointOptions = {}
): Promise<RestoreCheckpointResult> {
  const fail = (
    reason: Extract<RestoreCheckpointResult, { ok: false }>['reason'],
    error: string,
    extra: { restored?: ChatChange[]; failed?: RestoreFailure[]; historyChanges?: HistoryChange[] } = {}
  ): RestoreCheckpointResult => ({
    ok: false,
    reason,
    partial: (extra.restored?.length ?? 0) > 0,
    error,
    restored: extra.restored ?? [],
    failed: extra.failed ?? [],
    ...(extra.historyChanges ? { historyChanges: extra.historyChanges } : {})
  })

  const now = options.now ?? Date.now()
  const initialMsg = repo.getChatMessage(messageId)
  const initialState = repo.getChatTurnState(messageId)
  if (!initialMsg || !initialState) return fail('not_found', 'Chat turn not found.')
  if (initialMsg.status === 'running') return fail('running', 'Cannot undo a turn while it is still running.')
  if (initialState.undoneAt !== null) return fail('already_undone', 'This turn has already been undone.')
  if (initialState.changes.length === 0) return fail('no_changes', 'This turn has no file changes to undo.')
  if (initialState.checkpoints.length === 0) return fail('expired', 'No checkpoint is available for this turn.')

  const parsedCheckpoints: TurnCheckpoint[] = []
  for (const cp of initialState.checkpoints) {
    if (!isTurnCheckpoint(cp)) return fail('invalid_state', 'Checkpoint metadata is incomplete or invalid.')
    if (cp.expiresAt <= now) return fail('expired', 'Checkpoint has expired or been pruned and can no longer be undone.')
    parsedCheckpoints.push(cp)
  }

  let project: Project
  try {
    project = repo.getProject(initialMsg.projectId)
  } catch {
    return fail('not_found', 'Project for this chat turn was not found.')
  }
  if (!existsSync(project.path) || !lstatSync(project.path).isDirectory()) {
    return fail('invalid_state', `Project folder is missing: ${project.path}`)
  }
  const projectRoot = canonicalPath(project.path)

  const lockPaths: string[] = []
  for (const cp of parsedCheckpoints) {
    const target = cp.kind === 'git' ? cp.repoPath : cp.rootPath
    try {
      const canon = canonicalPath(target)
      if (!isInside(projectRoot, canon)) {
        return fail('invalid_state', `Checkpoint path "${target}" is outside the project folder.`)
      }
      lockPaths.push(canon)
    } catch {
      return fail('invalid_state', `Checkpoint path "${target}" is missing or unreadable.`)
    }
  }

  return withSortedRepositoryLocks(lockPaths, async () => {
    const msg = repo.getChatMessage(messageId)
    const state = repo.getChatTurnState(messageId)
    if (!msg || !state) return fail('not_found', 'Chat turn not found.')
    if (msg.status === 'running') return fail('running', 'Cannot undo a turn while it is still running.')
    if (state.undoneAt !== null) return fail('already_undone', 'This turn has already been undone.')
    if (state.changes.length === 0) return fail('no_changes', 'This turn has no file changes to undo.')

    if (repo.listChatApprovals(msg.projectId).some((a) => a.status === 'running')) {
      return fail('busy', 'Cannot undo while an approved operation is running for this project.')
    }
    if (options.assertCanRestore) {
      try {
        options.assertCanRestore()
      } catch (error) {
        return fail('busy', error instanceof Error ? error.message : String(error))
      }
    }

    const checkpoints: TurnCheckpoint[] = []
    for (const cp of state.checkpoints) {
      if (!isTurnCheckpoint(cp)) return fail('invalid_state', 'Checkpoint metadata is incomplete or invalid.')
      if (cp.expiresAt <= now) return fail('expired', 'Checkpoint has expired or been pruned and can no longer be undone.')
      checkpoints.push(cp)
    }

    const byRepo = new Map<string, TurnCheckpoint>()
    for (const cp of checkpoints) byRepo.set(cp.repo, cp)

    // Verify every change targets a covered checkpoint and has a valid relative path.
    const changesByRepo = new Map<string, ChatChange[]>()
    for (const change of state.changes) {
      if (!isSafeRelPosixPath(change.path)) {
        return fail('invalid_state', `Refusing to restore unsafe path "${change.path}".`)
      }
      if (!byRepo.has(change.repo)) {
        return fail('invalid_state', `No checkpoint found for target "${change.repo}".`)
      }
      const list = changesByRepo.get(change.repo) ?? []
      list.push(change)
      changesByRepo.set(change.repo, list)
    }

    // Re-verify ALL git checkpoints: canonical boundaries, ref integrity, conflict state, history stability.
    const historyChanges: HistoryChange[] = []
    const gitTrees = new Map<string, Map<string, TreeEntry>>()
    const gitBlobs = new Map<string, Map<string, Buffer>>()
    const looseManifests = new Map<string, { manifest: StoredLooseManifest; files: Map<string, LooseFileEntry>; blobs: Map<string, Buffer> }>()

    for (const cp of checkpoints) {
      if (cp.kind === 'git') {
        const canonRepo = canonicalPath(cp.repoPath)
        if (!isInside(projectRoot, canonRepo)) {
          return fail('invalid_state', `Repository "${cp.repo}" is outside the project folder.`)
        }
        if (!existsSync(canonRepo) || !(await isCleanRepositoryRoot(canonRepo))) {
          return fail('invalid_state', `Repository "${cp.repo}" is missing or no longer a git repository root.`)
        }
        try {
          await assertRepoNotConflicted(canonRepo, cp.repo)
        } catch (error) {
          return fail('invalid_state', error instanceof Error ? error.message : String(error))
        }

        // Verify ref still exists and matches the checkpoint commit and tree.
        let refCommit: string
        let commitTree: string
        try {
          refCommit = (await runGit(canonRepo, ['rev-parse', '--verify', '--quiet', `${cp.ref}^{commit}`])).trim()
          commitTree = (await runGit(canonRepo, ['rev-parse', '--verify', '--quiet', `${cp.commit}^{tree}`])).trim()
        } catch {
          return fail('expired', `Checkpoint git ref "${cp.ref}" in repository "${cp.repo}" is missing.`)
        }
        if (refCommit !== cp.commit || commitTree !== cp.tree) {
          return fail('invalid_state', `Checkpoint ref "${cp.ref}" in repository "${cp.repo}" no longer matches its recorded commit/tree.`)
        }

        // Refuse if HEAD, symbolic HEAD, or any non-internal ref moved since checkpoint creation.
        const current = await resolveGitState(canonRepo)
        if (current.head !== cp.head || current.headRef !== cp.headRef || current.refsDigest !== cp.refsDigest) {
          historyChanges.push({
            repo: cp.repo,
            repoPath: canonRepo,
            expectedHead: cp.head,
            currentHead: current.head,
            expectedHeadRef: cp.headRef,
            currentHeadRef: current.headRef,
            expectedRefsDigest: cp.refsDigest,
            currentRefsDigest: current.refsDigest
          })
          continue
        }

        const repoChanges = changesByRepo.get(cp.repo) ?? []
        if (repoChanges.length > 0) {
          const treeOut = await runGit(canonRepo, ['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', cp.tree])
          const entries = parseLsTreeZ(treeOut)
          gitTrees.set(cp.repo, entries)

          const neededOids: string[] = []
          for (const change of repoChanges) {
            if (isUnderPrefix(change.path, [...cp.nestedRepos, ...cp.submodules])) {
              return fail('invalid_state', `Refusing to modify nested repository/submodule path "${change.path}".`)
            }
            const existing = entries.get(change.path)
            if (change.status === 'added') {
              if (existing) {
                return fail('invalid_state', `Refusing to delete "${change.path}": file existed in checkpoint "${cp.repo}".`)
              }
            } else {
              if (!existing || existing.type !== 'blob') {
                return fail('invalid_state', `Cannot restore "${change.path}": missing blob in checkpoint tree for "${cp.repo}".`)
              }
              neededOids.push(existing.oid)
            }
          }
          gitBlobs.set(cp.repo, await readGitBlobs(canonRepo, neededOids))
        }
      } else {
        if (!cp.complete) {
          return fail('invalid_state', 'Loose workspace snapshot was incomplete and cannot be restored.')
        }
        const canonRoot = canonicalPath(cp.rootPath)
        if (canonRoot !== projectRoot) {
          return fail('invalid_state', 'Loose checkpoint root does not match project root.')
        }
        const looseChanges = changesByRepo.get(WORKSPACE_TARGET) ?? []
        if (looseChanges.length > 0) {
          let manifest: StoredLooseManifest
          try {
            manifest = readLooseManifest(cp.manifestPath, cp.storageDir)
          } catch (error) {
            return fail('expired', error instanceof Error ? error.message : String(error))
          }
          const filesMap = new Map<string, LooseFileEntry>()
          for (const entry of manifest.files) filesMap.set(entry.path, entry)
          const blobCache = new Map<string, Buffer>()
          const blobsDir = canonicalPath(join(cp.storageDir, 'blobs'))
          for (const change of looseChanges) {
            const absTarget = fromPosix(canonRoot, change.path)
            if (manifest.excludedRoots.some((ex) => isInside(ex, absTarget))) {
              return fail('invalid_state', `Refusing to restore excluded path "${change.path}" as a loose file.`)
            }
            const entry = filesMap.get(change.path)
            if (change.status === 'added') {
              if (entry) {
                return fail('invalid_state', `Refusing to delete loose file "${change.path}": file existed before the turn.`)
              }
            } else {
              if (!entry) {
                return fail('invalid_state', `Cannot restore loose file "${change.path}": missing from snapshot manifest.`)
              }
              if (!blobCache.has(entry.blob)) {
                const blobAbs = resolve(blobsDir, entry.blob)
                if (!isStrictlyInside(blobsDir, blobAbs)) {
                  return fail('invalid_state', `Invalid snapshot blob reference for "${change.path}".`)
                }
                let buf: Buffer
                try {
                  const st = lstatSync(blobAbs)
                  if (!st.isFile() || st.isSymbolicLink()) throw new Error('not a regular file')
                  buf = readFileSync(blobAbs)
                } catch {
                  return fail('expired', `Snapshot blob for loose file "${change.path}" is missing or unreadable.`)
                }
                const digest = createHash('sha256').update(buf).digest('hex')
                if (digest !== entry.sha256) {
                  return fail('invalid_state', `Snapshot blob integrity check failed for loose file "${change.path}".`)
                }
                blobCache.set(entry.blob, buf)
              }
            }
          }
          looseManifests.set(WORKSPACE_TARGET, { manifest, files: filesMap, blobs: blobCache })
        }
      }
    }

    if (historyChanges.length > 0) {
      const repos = historyChanges.map((h) => h.repo).join(', ')
      return fail(
        'history_changed',
        `Cannot undo turn: git history or refs changed in ${repos} since the checkpoint was created.`,
        { historyChanges }
      )
    }

    // Git validation above yields. Recheck executors, then keep all restoration synchronous.
    if (repo.listChatApprovals(msg.projectId).some((a) => a.status === 'running')) {
      return fail('busy', 'Cannot undo while an approved operation is running for this project.')
    }
    try {
      options.assertCanRestore?.()
    } catch (error) {
      return fail('busy', error instanceof Error ? error.message : String(error))
    }

    // Apply restore per target: Phase 1 deletes proven `added` files, Phase 2 restores `modified`/`deleted` files.
    const restored: ChatChange[] = []
    const failed: RestoreFailure[] = []

    for (const [repoKey, repoChanges] of changesByRepo.entries()) {
      const cp = byRepo.get(repoKey)!
      const rootAbs = canonicalPath(cp.kind === 'git' ? cp.repoPath : cp.rootPath)
      const preExistingDirs = cp.kind === 'git'
        ? collectPreExistingDirs((gitTrees.get(repoKey) ?? new Map()).keys())
        : collectPreExistingDirs((looseManifests.get(repoKey)?.files ?? new Map()).keys())

      const added = repoChanges.filter((c) => c.status === 'added')
      const toRestore = repoChanges.filter((c) => c.status !== 'added')

      // Phase 1: delete newly added files (never follow symlinks, never `git clean`).
      for (const change of added) {
        try {
          assertSafeAncestors(rootAbs, change.path)
          const targetAbs = fromPosix(rootAbs, change.path)
          let st
          try {
            st = lstatSync(targetAbs)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              restored.push(change)
              continue
            }
            throw error
          }
          if (st.isDirectory()) {
            throw new CheckpointError(`Expected file at "${change.path}", found a directory`)
          }
          unlinkSync(targetAbs)
          pruneEmptyParentDirs(rootAbs, change.path, preExistingDirs)
          restored.push(change)
        } catch (error) {
          failed.push({
            repo: change.repo,
            path: change.path,
            status: change.status,
            reason: error instanceof Error ? error.message : String(error)
          })
        }
      }

      // Phase 2: restore modified and deleted files from checkpoint blobs.
      for (const change of toRestore) {
        try {
          assertSafeAncestors(rootAbs, change.path)
          const targetAbs = fromPosix(rootAbs, change.path)

          // Clear existing directory (only if empty) or symlink at target path before writing.
          try {
            const st = lstatSync(targetAbs)
            if (st.isDirectory()) {
              if (readdirSync(targetAbs).length > 0) {
                throw new CheckpointError(`Cannot overwrite non-empty directory at "${change.path}"`)
              }
              rmdirSync(targetAbs)
            } else if (st.isSymbolicLink()) {
              unlinkSync(targetAbs)
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }

          if (cp.kind === 'git') {
            const entry = gitTrees.get(repoKey)!.get(change.path)!
            const blob = gitBlobs.get(repoKey)!.get(entry.oid)!
            if (entry.mode === '120000') {
              writeSymlinkAtomically(targetAbs, blob.toString('utf8'))
            } else {
              const mode = entry.mode === '100755' ? 0o755 : 0o644
              writeFileAtomically(targetAbs, blob, mode)
            }
          } else {
            const looseData = looseManifests.get(repoKey)!
            const entry = looseData.files.get(change.path)!
            const blob = looseData.blobs.get(entry.blob)!
            writeFileAtomically(targetAbs, blob, entry.mode)
          }
          restored.push(change)
        } catch (error) {
          failed.push({
            repo: change.repo,
            path: change.path,
            status: change.status,
            reason: error instanceof Error ? error.message : String(error)
          })
        }
      }
    }

    if (failed.length > 0) {
      const details = failed.slice(0, 10).map((f) => `${f.repo}:${f.path} (${f.reason})`).join('; ')
      const suffix = failed.length > 10 ? ` (+${failed.length - 10} more)` : ''
      const summary = restored.length > 0
        ? `Partially restored ${restored.length} of ${state.changes.length} files; failed to restore ${failed.length}: ${details}${suffix}.`
        : `Failed to restore ${failed.length} files: ${details}${suffix}.`
      return fail('partial_failure', summary, { restored, failed })
    }

    const updated = repo.markChatTurnUndone(messageId, now)
    if (!updated) {
      return fail('already_undone', 'Turn was already marked undone.', { restored })
    }
    emit.chatChanged(updated)
    return { ok: true, message: updated, restored }
  })
}

// ---------- pruneCheckpoints ----------

function createdAtFromCheckpointId(id: string): number | null {
  const first = id.split('-', 1)[0]
  if (!first || !/^[0-9a-z]+$/.test(first)) return null
  const ms = Number.parseInt(first, 36)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null
}

/**
 * Prunes checkpoints older than `ttlMs` (default 30 days) or exceeding `maxPerRepo` (default 50)
 * per repository/loose root, deletes git refs & private snapshot directories under repository locks,
 * and invalidates `undoable` across all affected DB turns (including shared repositories).
 */
export async function pruneCheckpoints(options: PruneCheckpointsOptions = {}): Promise<PruneCheckpointsResult> {
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? CHECKPOINT_TTL_MS
  const maxPerRepo = options.maxPerRepo ?? MAX_CHECKPOINTS_PER_REPO
  const storageRoot = resolveStorageRoot(options.storageDir)
  const canonStorageRoot = existsSync(storageRoot) ? safeCanonical(storageRoot) : resolve(storageRoot)

  const result: PruneCheckpointsResult = {
    prunedRefs: 0,
    prunedLooseSnapshots: 0,
    invalidatedMessages: [],
    errors: []
  }

  // Always load active DB checkpoints across ALL projects so shared repositories and loose roots
  // never have another project's active refs/dirs deleted without invalidating its DB `undoable` flag.
  const allRows = getDb().select().from(schema.chatMessages).all()

  interface DbCheckpointOwner {
    messageId: string
    projectId: string
    cp: TurnCheckpoint
    createdAt: number
  }

  const messageActive = new Map<string, ChatCheckpoint[]>()
  const cpIdToMessageIds = new Map<string, Set<string>>()
  const dbGitOwnersByRepo = new Map<string, Map<string, DbCheckpointOwner[]>>()
  const dbLooseOwnersByRoot = new Map<string, Map<string, DbCheckpointOwner[]>>()
  const invalidatedSet = new Set<string>()
  const candidateTurnDirsToClean = new Set<string>()

  const scopedRepoPaths = new Set<string>()
  const scopedLooseRoots = new Set<string>()

  for (const row of allRows) {
    if (row.role !== 'assistant' || !Array.isArray(row.checkpoints) || row.checkpoints.length === 0) continue
    const active: ChatCheckpoint[] = []
    for (const cp of row.checkpoints) {
      if (cp.expiresAt <= 0) continue
      active.push(cp)
      const msgs = cpIdToMessageIds.get(cp.id) ?? new Set<string>()
      msgs.add(row.id)
      cpIdToMessageIds.set(cp.id, msgs)

      if (!isTurnCheckpoint(cp)) continue
      const createdAt = typeof cp.createdAt === 'number' ? cp.createdAt : (createdAtFromCheckpointId(cp.id) ?? 0)
      const owner: DbCheckpointOwner = { messageId: row.id, projectId: row.projectId, cp, createdAt }
      const inProjectScope = !options.projectId || row.projectId === options.projectId
      if (cp.kind === 'git') {
        const repoAbs = safeCanonical(cp.repoPath)
        const byRef = dbGitOwnersByRepo.get(repoAbs) ?? new Map<string, DbCheckpointOwner[]>()
        const list = byRef.get(cp.ref) ?? []
        list.push(owner)
        byRef.set(cp.ref, list)
        dbGitOwnersByRepo.set(repoAbs, byRef)
        if (inProjectScope) scopedRepoPaths.add(repoAbs)
      } else {
        const rootAbs = safeCanonical(cp.rootPath)
        const dirKey = safeCanonical(cp.storageDir)
        const byDir = dbLooseOwnersByRoot.get(rootAbs) ?? new Map<string, DbCheckpointOwner[]>()
        const list = byDir.get(dirKey) ?? []
        list.push(owner)
        byDir.set(dirKey, list)
        dbLooseOwnersByRoot.set(rootAbs, byDir)
        if (inProjectScope) scopedLooseRoots.add(rootAbs)
      }
    }
    if (active.length > 0) messageActive.set(row.id, active)
  }

  /** Invalidates DB messages owning any of `checkpointIds` immediately before physical deletion. */
  const invalidateCheckpointIds = (checkpointIds: Iterable<string>): void => {
    const affectedMessages = new Map<string, Set<string>>()
    for (const cpId of checkpointIds) {
      const msgIds = cpIdToMessageIds.get(cpId)
      if (!msgIds) continue
      for (const msgId of msgIds) {
        const set = affectedMessages.get(msgId) ?? new Set<string>()
        set.add(cpId)
        affectedMessages.set(msgId, set)
      }
    }
    for (const [msgId, removeIds] of affectedMessages.entries()) {
      const current = messageActive.get(msgId)
      if (!current) continue
      const remaining: ChatCheckpoint[] = []
      let removedAny = false
      for (const cp of current) {
        if (removeIds.has(cp.id)) {
          removedAny = true
          if (isTurnCheckpoint(cp)) {
            if (cp.kind === 'git' && cp.manifestPath) candidateTurnDirsToClean.add(safeCanonical(dirname(cp.manifestPath)))
            if (cp.kind === 'loose' && cp.bundleId) candidateTurnDirsToClean.add(safeCanonical(join(dirname(cp.storageDir), `turn-${cp.bundleId}`)))
          }
        } else {
          remaining.push(cp)
        }
      }
      if (!removedAny) continue
      if (remaining.length > 0) messageActive.set(msgId, remaining)
      else messageActive.delete(msgId)
      const updated = repo.setChatTurnCheckpoints(msgId, remaining)
      if (!invalidatedSet.has(msgId)) {
        invalidatedSet.add(msgId)
        result.invalidatedMessages.push(msgId)
      }
      if (updated) emit.chatChanged(updated)
    }
  }

  // Add project repositories and workspace roots into scan scope.
  const projectsToScan = options.projectId
    ? (() => { try { return [repo.getProject(options.projectId)] } catch { return [] } })()
    : repo.listProjects()

  for (const project of projectsToScan) {
    if (!existsSync(project.path)) continue
    const projectRoot = safeCanonical(project.path)
    scopedLooseRoots.add(projectRoot)
    const repos = Array.isArray(project.settings.repos)
      ? project.settings.repos
      : scanRepos(projectRoot, repoScanDepth(project.settings))
    for (const rel of repos) {
      try {
        const abs = rel === '.' ? projectRoot : projectPath(projectRoot, rel)
        if (existsSync(abs)) scopedRepoPaths.add(safeCanonical(abs))
      } catch {
        // Skip invalid repo path.
      }
    }
  }

  // 1. Prune git repository refs chronologically under per-repo locks (never evicting newer in-flight refs ahead of older DB refs).
  const sortedRepos = [...scopedRepoPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const repoAbs of sortedRepos) {
    const ownersByRef = dbGitOwnersByRepo.get(repoAbs) ?? new Map<string, DbCheckpointOwner[]>()
    const repoAvailable = existsSync(repoAbs) && (await isCleanRepositoryRoot(repoAbs))

    if (!repoAvailable) {
      // Repo is gone from disk: still expire or cap its DB entries cleanly.
      const dbLive: { id: string; createdAt: number }[] = []
      const toInvalidate = new Set<string>()
      for (const owners of ownersByRef.values()) {
        for (const o of owners) {
          const expired = o.cp.expiresAt <= now || (o.createdAt > 0 && now - o.createdAt >= ttlMs)
          if (expired) toInvalidate.add(o.cp.id)
          else dbLive.push({ id: o.cp.id, createdAt: o.createdAt })
        }
      }
      dbLive.sort((a, b) => (b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.id < a.id ? -1 : b.id > a.id ? 1 : 0))
      for (let i = maxPerRepo; i < dbLive.length; i++) toInvalidate.add(dbLive[i].id)
      invalidateCheckpointIds(toInvalidate)
      continue
    }

    try {
      await withRepositoryLock(repoAbs, async () => {
        const refsOut = await runGit(repoAbs, [
          'for-each-ref',
          '--format=%(refname)%00%(committerdate:unix)',
          CHECKPOINT_REF_PREFIX
        ])
        const onDiskRefs = new Map<string, { ref: string; id: string; createdAt: number }>()
        for (const line of refsOut.split('\n')) {
          if (!line) continue
          const [ref, unixSec] = line.split('\0')
          if (!ref || !ref.startsWith(CHECKPOINT_REF_PREFIX)) continue
          const id = ref.slice(CHECKPOINT_REF_PREFIX.length)
          const idTs = createdAtFromCheckpointId(id)
          const commitTs = Number(unixSec) * 1000
          const createdAt = idTs ?? (Number.isFinite(commitTs) ? commitTs : 0)
          onDiskRefs.set(ref, { ref, id, createdAt })
        }

        const refsToDelete = new Set<string>()
        const cpIdsToInvalidate = new Set<string>()
        const liveRefs: { ref: string; id: string; createdAt: number; cpIds: string[] }[] = []

        // Inspect all on-disk refs (both DB-backed across all projects and in-flight/unattached).
        for (const [ref, info] of onDiskRefs.entries()) {
          const owners = ownersByRef.get(ref) ?? []
          const createdAt = owners.length > 0
            ? Math.max(info.createdAt, ...owners.map((o) => o.createdAt))
            : info.createdAt
          const expiredByDb = owners.length > 0 && owners.every((o) => o.cp.expiresAt <= now)
          const expiredByTtl = createdAt > 0 && now - createdAt >= ttlMs
          if (expiredByDb || expiredByTtl) {
            refsToDelete.add(ref)
            for (const o of owners) cpIdsToInvalidate.add(o.cp.id)
          } else {
            // Invalidate any individually-expired DB owner if another owner keeps the ref alive.
            for (const o of owners) {
              if (o.cp.expiresAt <= now) cpIdsToInvalidate.add(o.cp.id)
            }
            liveRefs.push({
              ref,
              id: info.id,
              createdAt,
              cpIds: owners.filter((o) => o.cp.expiresAt > now).map((o) => o.cp.id)
            })
          }
        }

        // Also invalidate DB entries whose ref is already missing from disk if expired.
        for (const [ref, owners] of ownersByRef.entries()) {
          if (onDiskRefs.has(ref)) continue
          for (const o of owners) {
            if (o.cp.expiresAt <= now || (o.createdAt > 0 && now - o.createdAt >= ttlMs)) {
              cpIdsToInvalidate.add(o.cp.id)
            }
          }
        }

        // Enforce maxPerRepo strictly chronologically (newest first), so in-flight checkpoints are
        // never evicted ahead of older persisted checkpoints.
        if (liveRefs.length > maxPerRepo) {
          liveRefs.sort((a, b) => {
            if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
            return b.id < a.id ? -1 : b.id > a.id ? 1 : 0
          })
          for (let i = maxPerRepo; i < liveRefs.length; i++) {
            refsToDelete.add(liveRefs[i].ref)
            for (const cpId of liveRefs[i].cpIds) cpIdsToInvalidate.add(cpId)
          }
        }

        // Invalidate DB turns BEFORE deleting git refs so undoable never points at a removed ref.
        invalidateCheckpointIds(cpIdsToInvalidate)

        for (const ref of refsToDelete) {
          try {
            await runGit(repoAbs, ['show-ref', '--verify', '--quiet', ref])
            await runGit(repoAbs, ['update-ref', '-d', ref])
            result.prunedRefs += 1
          } catch {
            // Already absent.
          }
        }
      })
    } catch (error) {
      result.errors.push(`Failed pruning refs in ${repoAbs}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 2. Scan private storage for loose-* and turn-* directories, fixing project-scoped matching.
  interface DiskStorageEntry {
    kind: 'loose' | 'turn'
    name: string
    id: string
    canonDir: string
    projectId: string | null
    rootPath: string | null
    bundleId: string | null
    createdAt: number
    expiresAt: number
  }

  const diskLooseByRoot = new Map<string, Map<string, DiskStorageEntry>>()
  const diskTurnEntries: DiskStorageEntry[] = []

  if (existsSync(canonStorageRoot)) {
    try {
      for (const entry of readdirSync(canonStorageRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        const isLoose = entry.name.startsWith('loose-')
        const isTurn = entry.name.startsWith('turn-')
        if (!isLoose && !isTurn) continue

        const canonDir = safeCanonical(join(canonStorageRoot, entry.name))
        if (!isStrictlyInside(canonStorageRoot, canonDir)) continue

        const id = entry.name.replace(/^(loose|turn)-/, '')
        const manifestFile = join(canonDir, 'manifest.json')
        let createdAt = createdAtFromCheckpointId(id) ?? 0
        let expiresAt = createdAt ? createdAt + ttlMs : 0
        let projectId: string | null = null
        let rootPath: string | null = null
        let bundleId: string | null = null

        if (existsSync(manifestFile)) {
          try {
            const data = JSON.parse(readFileSync(manifestFile, 'utf8')) as {
              projectId?: string
              rootPath?: string
              projectPath?: string
              bundleId?: string
              createdAt?: number
              expiresAt?: number
            }
            if (typeof data.projectId === 'string') projectId = data.projectId
            if (typeof data.createdAt === 'number') createdAt = data.createdAt
            if (typeof data.expiresAt === 'number') expiresAt = data.expiresAt
            if (typeof data.bundleId === 'string') bundleId = data.bundleId
            if (typeof data.rootPath === 'string') rootPath = safeCanonical(data.rootPath)
            else if (typeof data.projectPath === 'string') rootPath = safeCanonical(data.projectPath)
          } catch {
            // Unreadable manifest; fall back to id-derived timestamps.
          }
        }

        const item: DiskStorageEntry = {
          kind: isLoose ? 'loose' : 'turn',
          name: entry.name,
          id,
          canonDir,
          projectId,
          rootPath,
          bundleId,
          createdAt,
          expiresAt
        }

        if (isLoose) {
          const rootKey = rootPath ?? 'unknown'
          const map = diskLooseByRoot.get(rootKey) ?? new Map<string, DiskStorageEntry>()
          map.set(canonDir, item)
          diskLooseByRoot.set(rootKey, map)
          const matchesProject = !options.projectId || projectId === options.projectId
          if (matchesProject) scopedLooseRoots.add(rootKey)
        } else {
          diskTurnEntries.push(item)
        }
      }
    } catch (error) {
      result.errors.push(`Failed reading private checkpoint storage: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 3. Prune loose-* directories chronologically under per-root `withRepositoryLock` locks.
  const sortedLooseRoots = [...scopedLooseRoots].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const rootAbs of sortedLooseRoots) {
    const ownersByDir = dbLooseOwnersByRoot.get(rootAbs) ?? new Map<string, DbCheckpointOwner[]>()
    const diskByDir = diskLooseByRoot.get(rootAbs) ?? new Map<string, DiskStorageEntry>()
    if (ownersByDir.size === 0 && diskByDir.size === 0) continue

    const runLoosePrune = async (): Promise<void> => {
      const dirsToDelete = new Set<string>()
      const cpIdsToInvalidate = new Set<string>()
      const liveLoose: { canonDir: string; id: string; createdAt: number; cpIds: string[]; bundleId: string | null }[] = []

      const allDirs = new Set<string>([...diskByDir.keys(), ...ownersByDir.keys()])
      for (const canonDir of allDirs) {
        const disk = diskByDir.get(canonDir)
        const owners = ownersByDir.get(canonDir) ?? []
        const id = disk?.id ?? owners[0]?.cp.id ?? ''
        const createdAt = Math.max(disk?.createdAt ?? 0, ...owners.map((o) => o.createdAt))
        const expiresAt = owners.length > 0
          ? Math.max(...owners.map((o) => o.cp.expiresAt))
          : (disk?.expiresAt ?? (createdAt ? createdAt + ttlMs : 0))
        const expired = (expiresAt > 0 && expiresAt <= now) || (createdAt > 0 && now - createdAt >= ttlMs)

        if (expired) {
          if (disk) dirsToDelete.add(canonDir)
          for (const o of owners) cpIdsToInvalidate.add(o.cp.id)
          if (disk?.bundleId) candidateTurnDirsToClean.add(safeCanonical(join(canonStorageRoot, `turn-${disk.bundleId}`)))
        } else {
          for (const o of owners) {
            if (o.cp.expiresAt <= now) cpIdsToInvalidate.add(o.cp.id)
          }
          liveLoose.push({
            canonDir,
            id,
            createdAt,
            cpIds: owners.filter((o) => o.cp.expiresAt > now).map((o) => o.cp.id),
            bundleId: disk?.bundleId ?? null
          })
        }
      }

      // Strictly newest-first chronological sort so in-flight loose snapshots are never evicted ahead of older ones.
      if (liveLoose.length > maxPerRepo) {
        liveLoose.sort((a, b) => {
          if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
          return b.id < a.id ? -1 : b.id > a.id ? 1 : 0
        })
        for (let i = maxPerRepo; i < liveLoose.length; i++) {
          if (diskByDir.has(liveLoose[i].canonDir)) dirsToDelete.add(liveLoose[i].canonDir)
          for (const cpId of liveLoose[i].cpIds) cpIdsToInvalidate.add(cpId)
          if (liveLoose[i].bundleId) {
            candidateTurnDirsToClean.add(safeCanonical(join(canonStorageRoot, `turn-${liveLoose[i].bundleId}`)))
          }
        }
      }

      // Invalidate DB turns BEFORE deleting loose snapshot files while holding the root lock.
      invalidateCheckpointIds(cpIdsToInvalidate)

      for (const canonDir of dirsToDelete) {
        if (!isStrictlyInside(canonStorageRoot, canonDir) || !existsSync(canonDir)) continue
        rmSync(canonDir, { recursive: true, force: true })
        result.prunedLooseSnapshots += 1
      }
    }

    try {
      if (rootAbs !== 'unknown') {
        await withRepositoryLock(rootAbs, runLoosePrune)
      } else {
        await runLoosePrune()
      }
    } catch (error) {
      result.errors.push(`Failed pruning loose snapshots for ${rootAbs}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 4. Clean up orphaned / expired / excess turn-* manifest directories not referenced by any retained DB checkpoint.
  const retainedTurnDirs = new Set<string>()
  for (const activeList of messageActive.values()) {
    for (const cp of activeList) {
      if (!isTurnCheckpoint(cp)) continue
      if (cp.kind === 'git' && cp.manifestPath) retainedTurnDirs.add(safeCanonical(dirname(cp.manifestPath)))
      if (cp.kind === 'loose' && cp.bundleId) retainedTurnDirs.add(safeCanonical(join(dirname(cp.storageDir), `turn-${cp.bundleId}`)))
    }
  }

  const liveTurnsByScope = new Map<string, DiskStorageEntry[]>()
  for (const item of diskTurnEntries) {
    if (retainedTurnDirs.has(item.canonDir)) continue
    const matchesProject = !options.projectId || item.projectId === options.projectId
    const wasPrunedBundle = candidateTurnDirsToClean.has(item.canonDir)
    if (!matchesProject && !wasPrunedBundle) continue

    const expired = (item.expiresAt > 0 && item.expiresAt <= now) || (item.createdAt > 0 && now - item.createdAt >= ttlMs)
    if (wasPrunedBundle || expired) {
      if (isStrictlyInside(canonStorageRoot, item.canonDir) && existsSync(item.canonDir)) {
        rmSync(item.canonDir, { recursive: true, force: true })
      }
      continue
    }

    const scopeKey = item.projectId ?? item.rootPath ?? 'unknown'
    const list = liveTurnsByScope.get(scopeKey) ?? []
    list.push(item)
    liveTurnsByScope.set(scopeKey, list)
  }

  for (const list of liveTurnsByScope.values()) {
    if (list.length <= maxPerRepo) continue
    list.sort((a, b) => (b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.id < a.id ? -1 : b.id > a.id ? 1 : 0))
    for (let i = maxPerRepo; i < list.length; i++) {
      if (isStrictlyInside(canonStorageRoot, list[i].canonDir) && existsSync(list[i].canonDir)) {
        rmSync(list[i].canonDir, { recursive: true, force: true })
      }
    }
  }

  return result
}

function safeCanonical(path: string): string {
  try {
    return canonicalPath(path)
  } catch {
    return resolve(path)
  }
}
