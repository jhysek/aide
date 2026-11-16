import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { projectPath } from '../git/paths'
import { commitArgs, git, isRepositoryRoot } from '../git/worktrees'
import { withRepositoryLock } from '../services/taskLock'

/** A rejected target requires a new decision rather than replaying the saved plan. */
export class RepositoryPreparationError extends Error {}

/** Durable callers save the chosen path before entering this idempotent preparation step. */
export async function prepareRepository(root: string, path: string): Promise<string> {
  const resolveTarget = () => {
    try { return projectPath(root, path) } catch (error) {
      throw new RepositoryPreparationError(error instanceof Error ? error.message : String(error))
    }
  }
  const abs = resolveTarget()
  if (abs === projectPath(root, '.') || !/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(path)) {
    throw new RepositoryPreparationError(`Prepare repository failed in ${abs}: choose a new folder inside the project.`)
  }
  return withRepositoryLock(abs, async () => {
    try {
      resolveTarget()
      // Repositories inside the project cannot contain another task target. A checkout above
      // the project (e.g. a dotfiles repo) does not determine the project's repository layout.
      for (let parent = dirname(abs); ; parent = dirname(parent)) {
        if (await isRepositoryRoot(parent)) throw new RepositoryPreparationError(`Parent ${parent} is already a repository; choose an existing repository or another folder outside that repository.`)
        if (parent === resolve(root)) break
      }
      if (existsSync(abs)) {
        if (!statSync(abs).isDirectory()) throw new RepositoryPreparationError('Target path is not a directory; choose another name.')
        if (!existsSync(join(abs, '.git'))) {
          if (readdirSync(abs).length) throw new RepositoryPreparationError('Target folder contains files; choose another name or an existing repository from Repos in a follow-up.')
        } else if (!(await isRepositoryRoot(abs))) {
          throw new RepositoryPreparationError('Target has invalid Git metadata or belongs to a different repository; restore it or choose another repository in a follow-up.')
        }
      }
      if (!existsSync(join(abs, '.git'))) {
        mkdirSync(abs, { recursive: true })
        try {
          await git(abs, ['init', '-b', 'main'])
        } catch (error) {
          if (!(error instanceof Error) || !/unknown (option|switch).*b|usage: git init/i.test(error.message)) throw error
          await git(abs, ['init'])
          await git(abs, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
        }
      }
      const hasCommit = await git(abs, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false)
      if (!hasCommit) {
        if (readdirSync(abs).some((name) => name !== '.git') || (await git(abs, ['ls-files', '--stage'])).trim()) {
          throw new RepositoryPreparationError('Repository has no commits but contains files or staged changes. Commit them manually before retrying, or choose another repository in a follow-up; contents were kept.')
        }
        await git(abs, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
        await git(abs, [...(await commitArgs(abs)), 'commit', '--no-verify', '--allow-empty', '-m', 'Initial commit'])
      }
      return abs
    } catch (error) {
      const message = `Prepare repository failed in ${abs}: ${error instanceof Error ? error.message : String(error)}`
      throw error instanceof RepositoryPreparationError ? new RepositoryPreparationError(message) : new Error(message)
    }
  })
}
