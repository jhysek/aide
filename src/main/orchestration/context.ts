import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectContextFiles, Provider } from '@shared/types'
import { scanRepos } from '../git/repos'
import { isRepositoryRoot } from '../git/worktrees'
import { WORKSPACE_RULE } from './workspace'

function readIfExists(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null
  } catch {
    return null
  }
}

export async function loadProjectContext(projectPath: string, opts: { withRepos?: boolean; scanDepth?: number } = {}): Promise<ProjectContextFiles> {
  return {
    claudeMd: readIfExists(join(projectPath, 'CLAUDE.md')),
    agentsMd: readIfExists(join(projectPath, 'AGENTS.md')),
    isGitRepo: await isRepositoryRoot(projectPath),
    ...(opts.withRepos ? { repos: scanRepos(projectPath, opts.scanDepth) } : {})
  }
}

/**
 * Claude Code reads CLAUDE.md from its cwd and Codex reads AGENTS.md. Each agent gets the
 * file its CLI would not load on its own, and also its own file when it is missing from the
 * worktree (e.g. untracked in the main checkout).
 *
 * `workspace` is the project folder above a task's repo, when the project is a folder of
 * several repos; its files usually describe how the repos fit together. Claude Code already
 * loads CLAUDE.md files from parent folders, Codex does not.
 */
export function projectInstructions(
  provider: Provider,
  ctx: ProjectContextFiles,
  cwd: string,
  workspace?: ProjectContextFiles | null
): string {
  const files = (c: ProjectContextFiles, includeNative: boolean) => {
    const parts: string[] = []
    const add = (name: string, body: string | null) => {
      if (body?.trim()) parts.push(`<project_file name="${name}">\n${body.trim()}\n</project_file>`)
    }
    const nativeFile = provider === 'claude' ? 'CLAUDE.md' : 'AGENTS.md'
    const otherFile = provider === 'claude' ? 'AGENTS.md' : 'CLAUDE.md'
    if (includeNative) add(nativeFile, provider === 'claude' ? c.claudeMd : c.agentsMd)
    add(otherFile, provider === 'claude' ? c.agentsMd : c.claudeMd)
    return parts
  }
  const sections: string[] = []
  if (!(workspace ?? ctx).isGitRepo) sections.push(WORKSPACE_RULE)
  const repoFiles = files(ctx, !existsSync(join(cwd, provider === 'claude' ? 'CLAUDE.md' : 'AGENTS.md')))
  if (repoFiles.length) sections.push(`Project instructions from the repository root:\n\n${repoFiles.join('\n\n')}`)
  if (workspace) {
    const wsFiles = files(workspace, provider !== 'claude')
    if (wsFiles.length) {
      sections.push(`Instructions from the project folder that contains this repository and its sibling repositories:\n\n${wsFiles.join('\n\n')}`)
    }
  }
  return sections.join('\n\n')
}
