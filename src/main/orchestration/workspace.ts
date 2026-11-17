import { existsSync } from 'node:fs'
import { join } from 'node:path'

export const WORKSPACE_RULE = 'The project folder is a workspace, not a git repository. Never run `git init` (or create `.git`) in the project folder. Repositories live in subfolders. Files directly in the workspace that are in no repository may be edited in place.'

export const WORKSPACE_GIT_WARNING = 'Warning: an agent created .git in the workspace root. Remove it manually if this folder should remain a workspace. aIDE has kept it and all files intact.'

/** Cheap safety check; never remove metadata the user may need. Call after the agent settles. */
export function watchWorkspaceGit(root: string): () => string | null {
  const hadGit = existsSync(join(root, '.git'))
  return () => !hadGit && existsSync(join(root, '.git')) ? WORKSPACE_GIT_WARNING : null
}
