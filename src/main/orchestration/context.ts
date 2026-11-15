import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectContextFiles, Provider } from '@shared/types'
import { isGitRepo } from '../git/worktrees'

function readIfExists(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null
  } catch {
    return null
  }
}

export async function loadProjectContext(projectPath: string): Promise<ProjectContextFiles> {
  return {
    claudeMd: readIfExists(join(projectPath, 'CLAUDE.md')),
    agentsMd: readIfExists(join(projectPath, 'AGENTS.md')),
    isGitRepo: await isGitRepo(projectPath)
  }
}

/**
 * Claude Code reads CLAUDE.md from its cwd and Codex reads AGENTS.md. Each agent gets the
 * file its CLI would not load on its own, and also its own file when it is missing from the
 * worktree (e.g. untracked in the main checkout).
 */
export function projectInstructions(provider: Provider, ctx: ProjectContextFiles, cwd: string): string {
  const parts: string[] = []
  const add = (name: string, body: string | null) => {
    if (body?.trim()) parts.push(`<project_file name="${name}">\n${body.trim()}\n</project_file>`)
  }
  const nativeFile = provider === 'claude' ? 'CLAUDE.md' : 'AGENTS.md'
  const otherFile = provider === 'claude' ? 'AGENTS.md' : 'CLAUDE.md'
  const nativeBody = provider === 'claude' ? ctx.claudeMd : ctx.agentsMd
  const otherBody = provider === 'claude' ? ctx.agentsMd : ctx.claudeMd
  if (!existsSync(join(cwd, nativeFile))) add(nativeFile, nativeBody)
  add(otherFile, otherBody)
  if (!parts.length) return ''
  return `Project instructions from the repository root:\n\n${parts.join('\n\n')}`
}
