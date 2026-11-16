import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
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

export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await exec('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
    return stdout
  } catch (e: any) {
    throw new GitError(`git ${args.join(' ')} failed in ${cwd}: ${String(e.stderr || e.message).trim()}`, e.stdout ?? '', e.stderr ?? '')
  }
}

/** Fallback identity so commits work even when the user has no global git config. */
export async function commitArgs(cwd: string): Promise<string[]> {
  const email = await git(cwd, ['config', 'user.email']).catch(() => '')
  return email.trim() ? [] : ['-c', 'user.name=aide', '-c', 'user.email=aide@localhost']
}

export async function isGitRepo(path: string): Promise<boolean> {
  return git(path, ['rev-parse', '--is-inside-work-tree'])
    .then((s) => s.trim() === 'true')
    .catch(() => false)
}

export async function isRepositoryRoot(path: string): Promise<boolean> {
  try {
    return realpathSync((await git(path, ['rev-parse', '--show-toplevel'])).trim()) === realpathSync(path)
  } catch { return false }
}

export type WorktreeValidation =
  | { ok: true; path: string; branch: string }
  | { ok: false; reason: 'missing' | 'not-a-worktree' | 'foreign-repo' | 'branch-mismatch' | 'repo-missing'; path: string; message: string }

export async function validateWorktree(repo: string, path: string, branch?: string | null): Promise<WorktreeValidation> {
  const fail = (reason: Extract<WorktreeValidation, { ok: false }>['reason'], detail: string): WorktreeValidation =>
    ({ ok: false, reason, path, message: `Validate worktree ${path} for repository ${repo} failed: ${detail}` })
  if (!(await isRepositoryRoot(repo))) return fail('repo-missing', `${repo} is not a git repository root.`)
  if (!existsSync(path)) return fail('missing', 'Worktree directory is missing.')
  if (!(await isRepositoryRoot(path))) return fail('not-a-worktree', 'Path is not a git worktree root.')
  const commonDir = async (cwd: string) => realpathSync(resolve(cwd, (await git(cwd, ['rev-parse', '--git-common-dir'])).trim()))
  const actual = await commonDir(path)
  const expected = await commonDir(repo)
  if (actual !== expected) return fail('foreign-repo', `Worktree is registered to ${actual}, expected ${expected}.`)
  const listed = await git(repo, ['worktree', 'list', '--porcelain', '-z'])
  const registered = listed.split('\0\0').some((entry) => {
    const fields = entry.split('\0')
    const dir = fields.find((f) => f.startsWith('worktree '))?.slice(9)
    return dir && existsSync(dir) && realpathSync(dir) === realpathSync(path) && realpathSync(path) !== realpathSync(repo)
  })
  if (!registered) return fail('not-a-worktree', 'Path is not a registered linked worktree of this repository.')
  const actualBranch = await currentBranch(path)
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
  return (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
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

/** Commits everything in the worktree. Returns false when there was nothing to commit. */
export async function commitAll(worktree: string, message: string): Promise<boolean> {
  await git(worktree, ['add', '-A'])
  const staged = await git(worktree, ['diff', '--cached', '--name-only'])
  const merging = existsSync(join((await git(worktree, ['rev-parse', '--git-dir'])).trim(), 'MERGE_HEAD'))
  if (!staged.trim() && !merging) return false
  await git(worktree, [...(await commitArgs(worktree)), 'commit', '--no-verify', '-m', message])
  return true
}

async function mergeBase(worktree: string, mainBranch: string): Promise<string> {
  return (await git(worktree, ['merge-base', 'HEAD', mainBranch])).trim()
}

/**
 * Stages everything for diffing, unless a merge is unfinished: `add -A` would mark conflicted
 * files as resolved with their markers still inside. Returns the args to diff against the base.
 */
async function stageForDiff(worktree: string): Promise<string[]> {
  if ((await unmergedFiles(worktree)).length) return []
  await git(worktree, ['add', '-A'])
  return ['--cached']
}

export async function diffSummary(repo: string, worktree: string): Promise<DiffSummary> {
  await assertWorktree(repo, worktree)
  const staged = await stageForDiff(worktree)
  const base = await mergeBase(worktree, await currentBranch(repo))
  // --cached against the base covers both committed and pending changes.
  const out = await git(worktree, ['diff', ...staged, '--numstat', base])
  const files = out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [ins, del, ...rest] = l.split('\t')
      return { path: rest.join('\t'), insertions: Number(ins) || 0, deletions: Number(del) || 0 }
    })
  return {
    files,
    insertions: files.reduce((a, f) => a + f.insertions, 0),
    deletions: files.reduce((a, f) => a + f.deletions, 0),
    hasChanges: files.length > 0
  }
}

export async function fullDiff(repo: string, worktree: string): Promise<string> {
  await assertWorktree(repo, worktree)
  const staged = await stageForDiff(worktree)
  const base = await mergeBase(worktree, await currentBranch(repo))
  return git(worktree, ['diff', ...staged, base])
}

/** Diff of an already applied task: the commit on main against its first parent. */
export async function appliedDiff(repo: string, commit: string, numstat = false): Promise<string> {
  if (!(await isRepositoryRoot(repo))) throw new GitError(`Read applied diff failed in ${repo}: repository root is missing. Restore the task's repository binding.`)
  try {
    return await git(repo, ['diff', ...(numstat ? ['--numstat'] : []), `${commit}^1`, commit])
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
  const out = await git(repo, ['status', '--porcelain'])
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((f) => !f.startsWith('.aide/'))
}

async function unmergedFiles(cwd: string): Promise<string[]> {
  return (await git(cwd, ['diff', '--name-only', '--diff-filter=U']).catch(() => '')).split('\n').filter(Boolean)
}

/** Changed files in the worktree (vs. main's merge base) that still contain conflict markers. */
async function filesWithMarkers(repo: string, worktree: string): Promise<string[]> {
  const base = await mergeBase(worktree, await currentBranch(repo))
  const changed = (await git(worktree, ['diff', '--name-only', base])).split('\n')
  const untracked = (await git(worktree, ['ls-files', '-o', '--exclude-standard'])).split('\n')
  const found: string[] = []
  for (const f of new Set([...changed, ...untracked])) {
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
  const result = { withMain: [] as string[], inWorktree: [] as string[] }
  await assertWorktree(repo, worktree, branch)
  result.inWorktree = await unmergedFiles(worktree)
  // Merge of main is in progress and fully resolved (just needs committing): nothing left to predict.
  if (!result.inWorktree.length) {
    const gitDir = (await git(worktree, ['rev-parse', '--absolute-git-dir']).catch(() => '')).trim()
    if (gitDir && existsSync(join(gitDir, 'MERGE_HEAD'))) return result
  }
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

/** Squash-merges the task branch into the main checkout and leaves it uncommitted. */
export async function copyToMain(opts: {
  repo: string
  worktree: string
  branch: string
  title: string
  stash: boolean
}): Promise<CopyResult> {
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
export async function applyToMain(opts: {
  repo: string
  worktree: string
  branch: string
  title: string
  taskId: string
  strategy: 'squash' | 'merge'
  stash: boolean
}): Promise<ApplyResult> {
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
      const conflicts = (await git(repo, ['diff', '--name-only', '--diff-filter=U']).catch(() => ''))
        .split('\n')
        .filter(Boolean)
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
 * so a worker (or the user) can resolve them there.
 */
export async function mergeMainIntoWorktree(repo: string, worktree: string): Promise<string[]> {
  await assertWorktree(repo, worktree)
  // An unfinished merge must not be committed (git add -A would stage the markers as resolved).
  const unresolved = await unmergedFiles(worktree)
  if (unresolved.length) return unresolved
  await commitAll(worktree, 'aide: work in progress')
  const main = await currentBranch(repo)
  try {
    await git(worktree, [...(await commitArgs(worktree)), 'merge', '--no-edit', main])
    return []
  } catch {
    return (await git(worktree, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean)
  }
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
