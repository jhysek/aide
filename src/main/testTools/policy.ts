import { sep } from 'node:path'
import { analyzeCommand, classifyCommand, type GuardContext } from '@shared/irreversible'
import type { TestToolsContext } from '@shared/testTools'
import { canonicalPath } from '../git/paths'

/** Syntactic command policy; project scripts and test code are still trusted executable code. */
export function validateTestCommand(command: string, ctx: TestToolsContext, cwd: string): void {
  const root = canonicalPath(ctx.cwd)
  const guard: GuardContext = {
    roots: [root],
    repos: [],
    forbiddenRoots: [canonicalPath(ctx.logDir)],
    uncoveredPaths: [],
    allowGitCommit: false,
    looseSnapshot: true
  }
  const verdict = classifyCommand(command, guard, cwd)
  if (!verdict.allow) throw new Error(verdict.reason.replace('Use aide_agent.request_approval.', 'Use the normal shell approval flow.'))
  const analysis = analyzeCommand(command, guard, cwd)
  if (!analysis.allow) throw new Error(analysis.reason.replace('Use aide_agent.request_approval.', 'Use the normal shell approval flow.'))
  for (const target of analysis.paths) {
    if (target.kind === 'read') continue
    // Resolve each component so both symlink parents and symlink/../ escapes are checked.
    const raw = target.path.startsWith(sep) ? target.path : `${target.cwd}${sep}${target.path}`
    let physical: string = sep
    for (const part of raw.split(sep).filter(Boolean)) physical = canonicalPath(`${physical}${sep}${part}`)
    if ((target.kind !== 'cwd' && physical === root) ||
        (physical !== root && !physical.startsWith(`${root}${sep}`)) ||
        physical.split(sep).some((part) => ['.git', '.codex', '.claude', '.aws', '.ssh', '.gnupg'].includes(part))) {
      throw new Error('Command writes or changes directory outside the run directory or into private configuration. Use the normal shell approval flow.')
    }
  }
}
