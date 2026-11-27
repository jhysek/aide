import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ApplyResult, CopyResult, DiffSummary } from '@shared/types'
import { projectPath } from './paths'

const exec = promisify(execFile)

export class GitError extends Error {
  constructor(
    message: string,
    readonly stdout = '',
    readonly stderr = ''
  ) {
    super(message)
  }
}

/** A merge commit was refused because these files still contain conflict markers. */
export class ConflictMarkersError extends GitError {
  constructor(readonly files: string[]) {
    super(`Refusing to commit the merge: conflict markers remain in ${files.join(', ')}. Resolve them in the task worktree first.`)
  }
}

export type GitOptions = { env?: Record<string, string> }

/** Read-only calls must not take optional locks (e.g. the index refresh in `git status`/`diff`). */
const READ_ONLY_ENV = { GIT_OPTIONAL_LOCKS: '0' }
const LOCK_EXISTS_RE = /index\.lock'?:? File exists|Unable to create '.*\.lock': File exists/i
/** ~2 s in total: another git process normally releases the lock within milliseconds. */
const LOCK_RETRY_DELAYS_MS = [100, 200, 400, 600, 700]

export async function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await exec('git', args, {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env }
      })
      return stdout
    } catch (e: any) {
      const detail = String(e.stderr || e.message).trim()
      if (LOCK_EXISTS_RE.test(detail)) {
        if (attempt < LOCK_RETRY_DELAYS_MS.length) {
          await new Promise((r) => setTimeout(r, LOCK_RETRY_DELAYS_MS[attempt]))
          continue
        }
        // Never delete the lock: its owner may still be writing the index.
        throw new GitError(
          `git ${args.join(' ')} failed in ${cwd}: another git process is still using the index after ${attempt + 1} attempts; the lock file was left in place. ${detail}`,
          e.stdout ?? '',
          e.stderr ?? ''
        )
      }
      throw new GitError(`git ${args.join(' ')} failed in ${cwd}: ${detail}`, e.stdout ?? '', e.stderr ?? '')
    }
  }
}

const worktreeQueues = new Map<string, Promise<unknown>>()
const heldWorktreeLocks = new AsyncLocalStorage<ReadonlySet<string>>()

/** Realpath of a worktree or repo's own git dir, avoiding a git spawn when `.git` is at `cwd`. */
async function resolveGitDir(cwd: string): Promise<string> {
  const abs = resolve(cwd)
  if (!process.env.GIT_DIR) {
    try {
      const dotGit = join(abs, '.git')
      const st = statSync(dotGit)
      if (st.isDirectory()) return realpathSync(dotGit)
      if (st.isFile()) {
        const m = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)
        if (m) return realpathSync(resolve(abs, m[1]))
      }
    } catch { /* fall through to git */ }
  }
  return realpathSync((await git(abs, ['rev-parse', '--absolute-git-dir'], { env: READ_ONLY_ENV })).trim())
}

/** Realpath of the worktree's own git dir, so different spellings of one worktree share a lock. */
async function worktreeLockKey(worktree: string): Promise<string> {
  const path = resolve(worktree)
  try {
    return await resolveGitDir(path)
  } catch {
    try { return realpathSync(path) } catch { return path }
  }
}

/**
 * Serializes index/HEAD writes in one worktree. Reentrant within an async call chain, so a
 * locked caller may call other locked helpers. Never hold it while an agent runs. When the main
 * checkout is involved, take `withRepositoryLock` first, then this lock.
 */
export async function withWorktreeLock<T>(worktree: string, fn: () => T | Promise<T>): Promise<T> {
  const key = await worktreeLockKey(worktree)
  const held = heldWorktreeLocks.getStore()
  if (held?.has(key)) return fn()
  const previous = worktreeQueues.get(key) ?? Promise.resolve()
  // A rejected holder must not poison the queue.
  const next = previous.catch(() => {}).then(() => heldWorktreeLocks.run(new Set([...(held ?? []), key]), fn))
  worktreeQueues.set(key, next)
  try {
    return await next
  } finally {
    if (worktreeQueues.get(key) === next) worktreeQueues.delete(key)
  }
}

async function isMerging(cwd: string): Promise<boolean> {
  const dir = await resolveGitDir(cwd).catch(() => '')
  return !!dir && existsSync(join(dir, 'MERGE_HEAD'))
}

/** Fallback identity so commits work even when the user has no global git config. */
export async function commitArgs(cwd: string): Promise<string[]> {
  const email = await git(cwd, ['config', 'user.email'], { env: READ_ONLY_ENV }).catch(() => '')
  return email.trim() ? [] : ['-c', 'user.name=aide', '-c', 'user.email=aide@localhost']
}

export async function isGitRepo(path: string): Promise<boolean> {
  return git(path, ['rev-parse', '--is-inside-work-tree'], { env: READ_ONLY_ENV })
    .then((s) => s.trim() === 'true')
    .catch(() => false)
}

export async function isRepositoryRoot(path: string): Promise<boolean> {
  try {
    return realpathSync((await git(path, ['rev-parse', '--show-toplevel'], { env: READ_ONLY_ENV })).trim()) === realpathSync(path)
  } catch { return false }
}

async function repoIdentity(cwd: string): Promise<{ isRoot: boolean; commonDir: string } | null> {
  try {
    const [top, common] = (await git(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir'], { env: READ_ONLY_ENV })).trim().split('\n')
    if (!top || !common) return null
    return {
      isRoot: realpathSync(top) === realpathSync(cwd),
      commonDir: realpathSync(resolve(cwd, common))
    }
  } catch {
    return null
  }
}

export type WorktreeValidation =
  | { ok: true; path: string; branch: string }
  | { ok: false; reason: 'missing' | 'not-a-worktree' | 'foreign-repo' | 'branch-mismatch' | 'repo-missing'; path: string; message: string }

export async function validateWorktree(repo: string, path: string, branch?: string | null): Promise<WorktreeValidation> {
  const fail = (reason: Extract<WorktreeValidation, { ok: false }>['reason'], detail: string): WorktreeValidation =>
    ({ ok: false, reason, path, message: `Validate worktree ${path} for repository ${repo} failed: ${detail}` })
  const pathExists = existsSync(path)
  const [repoId, pathId, listed, probedBranch] = await Promise.all([
    repoIdentity(repo),
    pathExists ? repoIdentity(path) : Promise.resolve(null),
    git(repo, ['worktree', 'list', '--porcelain', '-z'], { env: READ_ONLY_ENV }).catch(() => null),
    pathExists ? currentBranch(path).catch(() => null) : Promise.resolve(null)
  ])
  if (!repoId?.isRoot) return fail('repo-missing', `${repo} is not a git repository root.`)
  if (!pathExists) return fail('missing', 'Worktree directory is missing.')
  if (!pathId?.isRoot) return fail('not-a-worktree', 'Path is not a git worktree root.')
  if (pathId.commonDir !== repoId.commonDir) {
    return fail('foreign-repo', `Worktree is registered to ${pathId.commonDir}, expected ${repoId.commonDir}.`)
  }
  const worktreeList = listed ?? (await git(repo, ['worktree', 'list', '--porcelain', '-z'], { env: READ_ONLY_ENV }))
  const realPath = realpathSync(path)
  const realRepo = realpathSync(repo)
  const registered = worktreeList.split('\0\0').some((entry) => {
    const fields = entry.split('\0')
    const dir = fields.find((f) => f.startsWith('worktree '))?.slice(9)
    return dir && existsSync(dir) && realpathSync(dir) === realPath && realPath !== realRepo
  })
  if (!registered) return fail('not-a-worktree', 'Path is not a registered linked worktree of this repository.')
  const actualBranch = probedBranch ?? (await currentBranch(path))
  if (actualBranch === 'HEAD' || (branch && actualBranch !== branch)) {
    return fail('branch-mismatch', `Branch is ${actualBranch}, expected ${branch || 'a task branch'}.`)
  }
  return { ok: true, path, branch: actualBranch }
}

export async function assertWorktree(repo: string, path: string, branch?: string | null): Promise<void> {
  const result = await validateWorktree(repo, path, branch)
  if (!result.ok) throw new GitError(`${result.message} Files and history were kept. Restore the repository/worktree binding and retry.`)
}

export async function currentBranch(repo: string): Promise<string> {
  return (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { env: READ_ONLY_ENV })).trim()
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_]+/g, '-')
      .slice(0, 40)
      .replace(/-+$/, '') || 'task'
  )
}

/** Keeps `.aide/` out of the user's repo without touching their .gitignore. */
function ensureExcluded(repo: string): void {
  const gitDir = join(repo, '.git')
  if (!existsSync(gitDir)) return
  const infoDir = join(gitDir, 'info')
  const exclude = join(infoDir, 'exclude')
  mkdirSync(infoDir, { recursive: true })
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
  if (!current.split('\n').some((l) => l.trim() === '.aide/')) {
    appendFileSync(exclude, `${current.endsWith('\n') || !current ? '' : '\n'}.aide/\n`)
  }
}

export async function createWorktree(
  repo: string,
  taskId: string,
  title: string,
  binding: { path?: string | null; branch?: string | null } = {}
): Promise<{ path: string; branch: string }> {
  if (!(await isRepositoryRoot(repo))) throw new GitError(`Prepare worktree failed in ${repo}: not a git repository root. Restore the task's repository binding and retry.`)
  const hasCommit = await git(repo, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false)
  if (!hasCommit) throw new GitError(`Prepare worktree failed in ${repo}: repository has no commits yet. Make a first commit so tasks can branch from it.`)

  ensureExcluded(repo)
  const path = binding.path || projectPath(repo, `.aide/worktrees/${taskId}`)
  const branch = binding.branch || `aide/${slugify(title)}-${taskId.slice(0, 5).toLowerCase()}`
  if (existsSync(path)) {
    await assertWorktree(repo, path, branch)
    return { path, branch }
  }
  const branchExists = await git(repo, ['show-ref', '--verify', `refs/heads/${branch}`]).then(() => true, () => false)
  if (binding.branch && !branchExists) throw new GitError(`Restore worktree ${path} failed in ${repo}: saved branch ${branch} is missing. Restore the branch or select the correct repository; history was kept.`)
  mkdirSync(resolve(path, '..'), { recursive: true })
  await git(repo, ['worktree', 'prune'])
  await git(repo, ['worktree', 'add', ...(branchExists ? [path, branch] : ['-b', branch, path, 'HEAD'])])
  await assertWorktree(repo, path, branch)
  return { path, branch }
}

/**
 * Commits everything in the worktree. Returns false when there was nothing to commit.
 * While a merge is in progress, files that still contain conflict markers are refused with
 * ConflictMarkersError before anything is staged. Resolved files are committed even when they
 * were not `git add`ed (agents are told not to run git).
 */
export async function commitAll(worktree: string, message: string): Promise<boolean> {
  return withWorktreeLock(worktree, async () => {
    const merging = await isMerging(worktree)
    if (merging) {
      const marked = await pendingFilesWithMarkers(worktree)
      if (marked.length) throw new ConflictMarkersError(marked)
    }
    await git(worktree, ['add', '-A'])
    const staged = await git(worktree, ['diff', '--cached', '--name-only'], { env: READ_ONLY_ENV })
    if (!staged.trim() && !merging) return false
    await git(worktree, [...(await commitArgs(worktree)), 'commit', '--no-verify', '-m', message])
    return true
  })
}

async function mergeBase(worktree: string, mainBranch: string): Promise<string> {
  return (await git(worktree, ['merge-base', 'HEAD', mainBranch], { env: READ_ONLY_ENV })).trim()
}

/**
 * Stages everything into a throwaway copy of the index, so diffs include untracked files
 * without writing the real worktree index. The temp index is always deleted.
 */
async function withTempIndex<T>(worktree: string, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const indexPath = process.env.GIT_INDEX_FILE || process.env.GIT_DIR
    ? resolve(worktree, (await git(worktree, ['rev-parse', '--git-path', 'index'], { env: READ_ONLY_ENV })).trim())
    : join(await resolveGitDir(worktree), 'index')
  const dir = mkdtempSync(join(tmpdir(), 'aide-index-'))
  const tempIndex = join(dir, 'index')
  try {
    if (existsSync(indexPath)) copyFileSync(indexPath, tempIndex)
    await git(worktree, ['add', '-A'], { env: { GIT_INDEX_FILE: tempIndex } })
    return await fn({ GIT_INDEX_FILE: tempIndex, ...READ_ONLY_ENV })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function diffSummary(repo: string, worktree: string): Promise<DiffSummary> {
  return withWorktreeLock(worktree, async () => {
    const [, mainBranch] = await Promise.all([assertWorktree(repo, worktree), currentBranch(repo).catch(() => null)])
    const base = await mergeBase(worktree, mainBranch ?? (await currentBranch(repo)))
    // --cached against the base covers both committed and pending changes.
    return parseNumstat(await withTempIndex(worktree, (env) => git(worktree, ['diff', '--cached', '--numstat', base], { env })))
  })
}

export async function fullDiff(repo: string, worktree: string): Promise<string> {
  return withWorktreeLock(worktree, async () => {
    const [, mainBranch] = await Promise.all([assertWorktree(repo, worktree), currentBranch(repo).catch(() => null)])
    const base = await mergeBase(worktree, mainBranch ?? (await currentBranch(repo)))
    return withTempIndex(worktree, (env) => git(worktree, ['diff', '--cached', base], { env }))
  })
}

/** Diff of an already applied task: the commit on main against its first parent. */
export async function appliedDiff(repo: string, commit: string, numstat = false): Promise<string> {
  if (!(await isRepositoryRoot(repo))) throw new GitError(`Read applied diff failed in ${repo}: repository root is missing. Restore the task's repository binding.`)
  try {
    return await git(repo, ['diff', ...(numstat ? ['--numstat'] : []), `${commit}^1`, commit], { env: READ_ONLY_ENV })
  } catch {
    return ''
  }
}

export function parseNumstat(out: string): DiffSummary {
  const files = out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [ins, del, ...rest] = l.split('\t')
      return { path: rest.join('\t'), insertions: Number(ins) || 0, deletions: Number(del) || 0 }
    })
  return {
    files,
    insertions: files.reduce((n, f) => n + f.insertions, 0),
    deletions: files.reduce((n, f) => n + f.deletions, 0),
    hasChanges: files.length > 0
  }
}

/** Uncommitted changes in the main checkout, ignoring aide's own folder. */
async function dirtyFiles(repo: string): Promise<string[]> {
  const out = await git(repo, ['status', '--porcelain'], { env: READ_ONLY_ENV })
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((f) => !f.startsWith('.aide/'))
}

const splitZ = (out: string) => out.split('\0').filter(Boolean)

/** Paths with unmerged index entries (`ls-files -u`) plus those `diff --diff-filter=U` reports. */
async function unmergedFiles(cwd: string): Promise<string[]> {
  const [entries, filtered] = await Promise.all([
    git(cwd, ['ls-files', '-u', '-z'], { env: READ_ONLY_ENV }).then(splitZ, () => [] as string[]),
    git(cwd, ['diff', '--name-only', '-z', '--diff-filter=U'], { env: READ_ONLY_ENV }).then(splitZ, () => [] as string[])
  ])
  const staged = entries.map((entry) => entry.slice(entry.indexOf('\t') + 1))
  return [...new Set([...staged, ...filtered])]
}

/** Files (relative to the worktree) containing both `<<<<<<< ` and `>>>>>>> ` at a line start. */
function scanForMarkers(worktree: string, files: Iterable<string>): string[] {
  const found: string[] = []
  for (const f of new Set(files)) {
    if (!f) continue
    const path = join(worktree, f)
    try {
      if (!existsSync(path) || statSync(path).size > 2_000_000) continue
      const text = readFileSync(path, 'utf8')
      if (/^<<<<<<< /m.test(text) && /^>>>>>>> /m.test(text)) found.push(f)
    } catch {
      // unreadable or a directory: ignore
    }
  }
  return found
}

/** Changed files in the worktree (vs. main's merge base) that still contain conflict markers. */
async function filesWithMarkers(repo: string, worktree: string): Promise<string[]> {
  const base = await mergeBase(worktree, await currentBranch(repo))
  const [changed, untracked] = await Promise.all([
    git(worktree, ['diff', '--name-only', '-z', base], { env: READ_ONLY_ENV }).then(splitZ),
    git(worktree, ['ls-files', '-o', '-z', '--exclude-standard'], { env: READ_ONLY_ENV }).then(splitZ)
  ])
  return scanForMarkers(worktree, [...changed, ...untracked])
}

/** Unmerged, modified (vs. HEAD) and untracked files that still contain conflict markers. */
async function pendingFilesWithMarkers(worktree: string): Promise<string[]> {
  const [unmerged, changed, untracked] = await Promise.all([
    unmergedFiles(worktree),
    git(worktree, ['diff', '--name-only', '-z', 'HEAD'], { env: READ_ONLY_ENV }).then(splitZ),
    git(worktree, ['ls-files', '-o', '-z', '--exclude-standard'], { env: READ_ONLY_ENV }).then(splitZ)
  ])
  return scanForMarkers(worktree, [...unmerged, ...changed, ...untracked])
}

/**
 * Reports conflicts without touching the main checkout or the worktree.
 * `withMain` is computed from the committed branch only (merge-tree), so uncommitted
 * worktree changes are not considered.
 */
export async function checkConflicts(
  repo: string,
  worktree: string,
  branch: string
): Promise<{ withMain: string[]; inWorktree: string[] }> {
  return withWorktreeLock(worktree, () => checkConflictsLocked(repo, worktree, branch))
}

async function checkConflictsLocked(
  repo: string,
  worktree: string,
  branch: string
): Promise<{ withMain: string[]; inWorktree: string[] }> {
  const result = { withMain: [] as string[], inWorktree: [] as string[] }
  await assertWorktree(repo, worktree, branch)
  result.inWorktree = await unmergedFiles(worktree)
  // Merge of main is in progress and fully resolved (just needs committing): nothing left to predict.
  if (!result.inWorktree.length && (await isMerging(worktree))) return result
  try {
    const main = await currentBranch(repo)
    await git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', main, branch])
  } catch (e) {
    if (!(e instanceof GitError)) return result
    const text = `${e.stderr} ${e.message}`
    if (/unknown option|usage:/i.test(text) || !e.stdout.trim()) return result
    result.withMain = e.stdout.split('\n').slice(1).map((l) => l.trim()).filter(Boolean)
  }
  return result
}

type CopyOptions = { repo: string; worktree: string; branch: string; title: string; stash: boolean }

/** Squash-merges the task branch into the main checkout and leaves it uncommitted. */
export async function copyToMain(opts: CopyOptions): Promise<CopyResult> {
  try {
    return await withWorktreeLock(opts.worktree, () => copyToMainLocked(opts))
  } catch (e: any) {
    return { ok: false, reason: 'error', message: e.message ?? String(e) }
  }
}

async function copyToMainLocked(opts: CopyOptions): Promise<CopyResult> {
  const { repo, worktree, branch, title } = opts
  try {
    await assertWorktree(repo, worktree, branch)
    if ((await unmergedFiles(worktree)).length) {
      return { ok: false, reason: 'error', message: 'Finish resolving the merge in the task worktree first.' }
    }
    const marked = await filesWithMarkers(repo, worktree)
    if (marked.length) {
      return { ok: false, reason: 'error', message: `Conflict markers remain in: ${marked.join(', ')}. Resolve them in the task worktree first.` }
    }
    await commitAll(worktree, `aide: ${title}`)
    const dirty = await dirtyFiles(repo)
    let stashed = false
    if (dirty.length) {
      if (!opts.stash) return { ok: false, reason: 'dirty', files: dirty }
      await git(repo, ['stash', 'push', '-u', '-m', `aide: before copying ${branch}`])
      stashed = true
    }
    let conflicts: string[] = []
    try {
      await git(repo, ['merge', '--squash', branch])
    } catch (e: any) {
      conflicts = await unmergedFiles(repo)
      if (!conflicts.length) {
        await git(repo, ['reset', '--merge']).catch(() => {})
        if (stashed) await git(repo, ['stash', 'pop']).catch(() => {})
        return { ok: false, reason: 'error', message: e.message ?? String(e) }
      }
    }
    let warning: string | undefined
    if (stashed) {
      await git(repo, ['stash', 'pop']).catch(() => {
        warning = 'Could not restore your stashed changes. They are still in the stash; run `git stash pop` manually.'
      })
    }
    return { ok: true, conflicts, warning }
  } catch (e: any) {
    return { ok: false, reason: 'error', message: e.message ?? String(e) }
  }
}

/**
 * Brings the task branch into the main branch. Conflicts are never left in the main checkout:
 * the merge is rolled back and the caller resolves them inside the worktree instead.
 */
type ApplyOptions = {
  repo: string
  worktree: string
  branch: string
  title: string
  taskId: string
  strategy: 'squash' | 'merge'
  stash: boolean
}

export async function applyToMain(opts: ApplyOptions): Promise<ApplyResult> {
  try {
    return await withWorktreeLock(opts.worktree, () => applyToMainLocked(opts))
  } catch (e: any) {
    return { ok: false, reason: 'error', message: e.message ?? String(e) }
  }
}

async function applyToMainLocked(opts: ApplyOptions): Promise<ApplyResult> {
  const { repo, worktree, branch, title, taskId, strategy } = opts
  try {
    await assertWorktree(repo, worktree, branch)
    const unresolved = await unmergedFiles(worktree)
    if (unresolved.length) return { ok: false, reason: 'conflict', files: unresolved }
    const marked = await filesWithMarkers(repo, worktree)
    if (marked.length) return { ok: false, reason: 'conflict', files: marked }
    await commitAll(worktree, `aide: ${title}`)
    const dirty = await dirtyFiles(repo)
    let stashed = false
    if (dirty.length) {
      if (!opts.stash) return { ok: false, reason: 'dirty', files: dirty }
      await git(repo, ['stash', 'push', '-u', '-m', `aide: before applying ${taskId}`])
      stashed = true
    }

    const message = `${title}\n\nApplied from aide task ${taskId} (${branch})`
    const cArgs = await commitArgs(repo)
    try {
      if (strategy === 'squash') {
        await git(repo, ['merge', '--squash', branch])
        await git(repo, [...cArgs, 'commit', '--no-verify', '-m', message])
      } else {
        await git(repo, [...cArgs, 'merge', '--no-ff', '-m', message, branch])
      }
    } catch (e) {
      const conflicts = await unmergedFiles(repo)
      await git(repo, ['reset', '--merge']).catch(() => {})
      await git(repo, ['merge', '--abort']).catch(() => {})
      if (stashed) await git(repo, ['stash', 'pop']).catch(() => {})
      if (conflicts.length) return { ok: false, reason: 'conflict', files: conflicts }
      // `git merge --squash` with nothing to merge makes the commit fail
      throw e
    }

    if (stashed) {
      await git(repo, ['stash', 'pop']).catch(() => {
        throw new GitError('Changes were applied, but restoring your stashed changes conflicted. Run `git stash pop` manually.')
      })
    }
    const commit = (await git(repo, ['rev-parse', '--short', 'HEAD'])).trim()
    return { ok: true, commit }
  } catch (e: any) {
    return { ok: false, reason: 'error', message: e.message ?? String(e) }
  }
}

/**
 * Merges the current main branch into the task worktree, leaving conflict markers in place
 * so a worker (or the user) can resolve them there. Returns the conflicted files; [] only when
 * the merge itself succeeded. Callers that commit afterwards must hold `withWorktreeLock` around both.
 */
export async function mergeMainIntoWorktree(repo: string, worktree: string): Promise<string[]> {
  return withWorktreeLock(worktree, async () => {
    await assertWorktree(repo, worktree)
    // An unfinished merge must not be committed (git add -A would stage the markers as resolved).
    const unresolved = await unmergedFiles(worktree)
    if (unresolved.length) return unresolved
    try {
      await commitAll(worktree, 'aide: work in progress')
    } catch (e) {
      // A resolved-but-uncommitted merge still has markers: hand those files back as conflicts.
      if (e instanceof ConflictMarkersError) return e.files
      throw e
    }
    const main = await currentBranch(repo)
    try {
      await git(worktree, [...(await commitArgs(worktree)), 'merge', '--no-edit', main])
      return []
    } catch (e) {
      const conflicts = await unmergedFiles(worktree)
      if (conflicts.length) return conflicts
      if (await isMerging(worktree)) {
        const marked = await filesWithMarkers(repo, worktree)
        if (marked.length) return marked
      }
      // Returning [] would let the caller commit a merge that never completed.
      throw e
    }
  })
}

export async function removeWorktree(repo: string, worktree: string | null, branch: string | null, deleteBranch: boolean): Promise<void> {
  if (!(await isRepositoryRoot(repo))) throw new GitError(`Remove worktree ${worktree} failed in ${repo}: repository root is missing. Files and history were kept.`)
  if (worktree && existsSync(worktree)) {
    await assertWorktree(repo, worktree, branch)
    await git(repo, ['worktree', 'remove', '--force', worktree])
  }
  await git(repo, ['worktree', 'prune']).catch(() => {})
  if (deleteBranch && branch) await git(repo, ['branch', '-D', branch]).catch(() => {})
}

const REVIEW_COMMIT_RE = /^[a-f0-9]{40,64}$/

/** Read-only Git output without execFile's 64 MiB maxBuffer. Nonzero exits or signals reject visibly. */
export async function reviewGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const proc = spawn('git', ['--literal-pathspecs', '-c', 'core.quotePath=false', ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const chunks: Buffer[] = []
    const errors: Buffer[] = []
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }
    proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    proc.stderr.on('data', (chunk: Buffer) => errors.push(chunk))
    proc.on('error', fail)
    proc.stdout.on('error', fail)
    proc.stderr.on('error', fail)
    proc.on('close', (code, signal) => {
      if (settled) return
      settled = true
      if (code === 0 && !signal) {
        resolveOutput(Buffer.concat(chunks).toString('utf8'))
      } else {
        const stderr = Buffer.concat(errors).toString('utf8').trim()
        reject(new GitError(`Read-only review Git failed (${code ?? signal}): ${stderr}`, '', stderr))
      }
    })
  })
}

/**
 * Streams read-only Git stdout up to `maxChars`; returns the complete string when within budget,
 * or `{ exceeds: true }` without retaining the full output in memory when it surpasses the bound.
 * Always waits for Git to exit cleanly so incomplete/failed Git execution fails visibly.
 */
export async function reviewGitUpTo(
  cwd: string,
  args: string[],
  maxChars: number
): Promise<{ exceeds: false; output: string } | { exceeds: true; totalChars: number }> {
  return new Promise((resolveOutput, reject) => {
    const proc = spawn('git', ['--literal-pathspecs', '-c', 'core.quotePath=false', ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const errors: Buffer[] = []
    let output = ''
    let totalChars = 0
    let exceeds = false
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      totalChars += chunk.length
      if (!exceeds) {
        if (totalChars > maxChars) {
          exceeds = true
          output = ''
        } else {
          output += chunk
        }
      }
    })
    proc.stderr.on('data', (chunk: Buffer) => errors.push(chunk))
    proc.on('error', fail)
    proc.stdout.on('error', fail)
    proc.stderr.on('error', fail)
    proc.on('close', (code, signal) => {
      if (settled) return
      settled = true
      if (code === 0 && !signal) {
        resolveOutput(exceeds ? { exceeds: true, totalChars } : { exceeds: false, output })
      } else {
        const stderr = Buffer.concat(errors).toString('utf8').trim()
        reject(new GitError(`Read-only review Git failed (${code ?? signal}): ${stderr}`, '', stderr))
      }
    })
  })
}

/** Streams read-only Git stdout directly onto disk (appending to a private file) without loading huge patches in memory. */
export async function reviewGitToFile(cwd: string, args: string[], filePath: string, flags: 'a' | 'w' = 'a'): Promise<void> {
  return new Promise((resolveDone, reject) => {
    const proc = spawn('git', ['--literal-pathspecs', '-c', 'core.quotePath=false', ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const out = createWriteStream(filePath, { flags, mode: 0o600 })
    const errors: Buffer[] = []
    let gitDone = false
    let streamDone = false
    let gitCode: number | null = null
    let gitSignal: NodeJS.Signals | null = null
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      try { proc.kill() } catch { /* ignore */ }
      out.destroy()
      reject(err)
    }
    const maybeFinish = () => {
      if (settled || !gitDone || !streamDone) return
      settled = true
      if (gitCode === 0 && !gitSignal) resolveDone()
      else {
        const stderr = Buffer.concat(errors).toString('utf8').trim()
        reject(new GitError(`Read-only review Git failed (${gitCode ?? gitSignal}): ${stderr}`, '', stderr))
      }
    }
    proc.stdout.pipe(out)
    proc.stderr.on('data', (chunk: Buffer) => errors.push(chunk))
    proc.on('error', fail)
    proc.stdout.on('error', fail)
    proc.stderr.on('error', fail)
    out.on('error', fail)
    out.on('finish', () => { streamDone = true; maybeFinish() })
    proc.on('close', (code, signal) => { gitDone = true; gitCode = code; gitSignal = signal; maybeFinish() })
  })
}

/**
 * Resolves immutable commit IDs for review using the merge base between the worktree HEAD and
 * the main checkout's current branch (preserving existing semantics without assuming branch name "main").
 * Strictly read-only: never stages or mutates the index or worktree.
 */
export async function reviewRange(repo: string, cwd: string): Promise<{ baseCommit: string; headCommit: string }> {
  const headCommit = (await reviewGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  const mainCommit = (await reviewGit(repo, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  const baseCommit = (await reviewGit(cwd, ['merge-base', headCommit, mainCommit])).trim()
  if (!REVIEW_COMMIT_RE.test(headCommit) || !REVIEW_COMMIT_RE.test(baseCommit)) {
    throw new GitError(`Could not resolve immutable review commits in ${cwd}`)
  }
  return { baseCommit, headCommit }
}
