import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ApplyResult, DiffSummary } from '@shared/types'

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
    throw new GitError(String(e.stderr || e.message).trim(), e.stdout ?? '', e.stderr ?? '')
  }
}

/** Fallback identity so commits work even when the user has no global git config. */
async function commitArgs(cwd: string): Promise<string[]> {
  const email = await git(cwd, ['config', 'user.email']).catch(() => '')
  return email.trim() ? [] : ['-c', 'user.name=aide', '-c', 'user.email=aide@localhost']
}

export async function isGitRepo(path: string): Promise<boolean> {
  return git(path, ['rev-parse', '--is-inside-work-tree'])
    .then((s) => s.trim() === 'true')
    .catch(() => false)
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
  title: string
): Promise<{ path: string; branch: string }> {
  if (!(await isGitRepo(repo))) throw new GitError('Project folder is not a git repository. Run `git init` and make a first commit.')
  const hasCommit = await git(repo, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false)
  if (!hasCommit) throw new GitError('Repository has no commits yet. Make a first commit so tasks can branch from it.')

  ensureExcluded(repo)
  const path = join(repo, '.aide', 'worktrees', taskId)
  const branch = `aide/${slugify(title)}-${taskId.slice(0, 5).toLowerCase()}`
  if (existsSync(path)) return { path, branch: (await currentBranch(path)) || branch }
  mkdirSync(join(repo, '.aide', 'worktrees'), { recursive: true })
  await git(repo, ['worktree', 'add', '-b', branch, path, 'HEAD'])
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

export async function diffSummary(repo: string, worktree: string): Promise<DiffSummary> {
  const empty: DiffSummary = { files: [], insertions: 0, deletions: 0, hasChanges: false }
  if (!existsSync(worktree)) return empty
  await git(worktree, ['add', '-A'])
  const base = await mergeBase(worktree, await currentBranch(repo))
  // --cached against the base covers both committed and pending changes.
  const out = await git(worktree, ['diff', '--cached', '--numstat', base])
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
  if (!existsSync(worktree)) return ''
  await git(worktree, ['add', '-A'])
  const base = await mergeBase(worktree, await currentBranch(repo))
  return git(worktree, ['diff', '--cached', base])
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
  if (worktree && existsSync(worktree)) {
    await git(repo, ['worktree', 'remove', '--force', worktree]).catch(() => rmSync(worktree, { recursive: true, force: true }))
  }
  await git(repo, ['worktree', 'prune']).catch(() => {})
  if (deleteBranch && branch) await git(repo, ['branch', '-D', branch]).catch(() => {})
}
