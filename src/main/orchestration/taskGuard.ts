import { relative } from 'node:path'
import { WORKSPACE_TARGET, type Provider, type Task } from '@shared/types'
import { checkRuntimeGuardCompatibility, GUARD_UNAVAILABLE_MESSAGE, isUnguardedProvider } from '../agentGuard/compatibility'
import { prepareGuard } from '../agentGuard/setup'
import { canonicalPath, projectPath } from '../git/paths'
import { repoRoot } from '../git/repos'
import { assertWorktree } from '../git/worktrees'
import { getProject } from '../repo'
import type { LaunchProfile } from '../agents/types'

/** Every attempt, including fallbacks/resumes, must independently qualify before launch. Returns no guard for unguarded providers. */
export async function prepareTaskGuard(task: Task, cwd: string, provider: Provider, profile: LaunchProfile, readOnly: boolean) {
  const verified = checkRuntimeGuardCompatibility(provider, profile)
  if (!verified) throw new Error(GUARD_UNAVAILABLE_MESSAGE)
  const project = getProject(task.projectId)
  const root = canonicalPath(cwd)
  const projectRoot = canonicalPath(project.path)
  projectPath(projectRoot, relative(projectRoot, root) || '.')
  if (!readOnly) {
    if (task.mode === 'plan' || !task.repo || task.repo === WORKSPACE_TARGET || !task.worktreePath || !task.branch?.startsWith('aide/')) {
      throw new Error('Guarded workers require an existing repository and their own task worktree')
    }
    const repository = repoRoot(project.path, task.repo)
    if (root !== canonicalPath(task.worktreePath) || root === canonicalPath(repository)) throw new Error('Guarded worker must run only in its own worktree')
    await assertWorktree(repository, root, task.branch)
  }
  // Gemini/Cursor are admitted without a guard (owner decision): the same scope and worktree checks apply,
  // then they run in their task worktree with no hook, sandbox or rules.
  if (isUnguardedProvider(provider)) return undefined
  return prepareGuard({
    provider, cliVersion: verified.cliVersion, profile,
    context: {
      roots: [root], repos: readOnly ? [] : [root], forbiddenRoots: [], uncoveredPaths: [],
      allowGitCommit: !readOnly, looseSnapshot: false
    }
  })
}
