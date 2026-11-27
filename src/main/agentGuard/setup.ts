import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { codexRules, type GuardContext } from '../../shared/irreversible'
import type { Provider } from '../../shared/types'
import { canonicalPath } from '../git/paths'
import { requireGuardCompatibility } from './compatibility'
import { GUARD_INPUT_LIMIT, validateGuardContext } from './paths'
import { agentGuardScript } from './script'
import { systemTempRoots } from './temp'

export interface PrepareGuardOptions {
  provider: Provider
  cliVersion: string
  profile: string
  context: GuardContext
  execPath?: string
}

/**
 * The Claude sandbox lets Bash write the cwd's .git and, from a worktree, the main repository's
 * shared .git. The CLI smoke test proved that `npm test` could commit and that a worker script could
 * move the main checkout's branch ref. Guarded shells therefore never write any git metadata: the
 * worktree's own git dir and the common dir. aIDE itself commits task worktrees outside the sandbox.
 */
export function gitMetadataDirs(repo: string): string[] {
  const dotGit = join(repo, '.git')
  let stat
  try { stat = lstatSync(dotGit) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  if (stat.isDirectory()) return [canonicalPath(dotGit)]
  if (!stat.isFile()) throw Error('Unsupported git metadata for a guarded repository')
  const match = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'))
  if (!match) throw Error('Unreadable git metadata for a guarded repository')
  const gitDir = canonicalPath(resolve(repo, match[1].trim()))
  let common = gitDir
  try { common = canonicalPath(resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim())) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return [...new Set([gitDir, common])]
}

/** Must complete before launching an agent. The adapter owns cleanup until process exit. */
export function prepareGuard(options: PrepareGuardOptions): {
  contextFile: string; script: string; execPath: string; codexRules: string; sandboxDenyWrite: string[]; sandboxAllowWrite: string[]; roots: string[]; cleanup: () => void
} {
  const ctx = validateGuardContext(options.context)
  const script = agentGuardScript()
  if (!script || !lstatSync(script).isFile() || !lstatSync(script).size) throw Error('Agent guard artifact is missing; build the application first')
  requireGuardCompatibility(options.provider, options.cliVersion, options.profile)
  const dir = mkdtempSync(join(tmpdir(), 'aide-agent-guard-'))
  try {
    chmodSync(dir, 0o700)
    const contextFile = join(dir, 'context.json')
    const context: GuardContext = {
      roots: ctx.roots.map(canonicalPath), repos: ctx.repos.map(canonicalPath),
      forbiddenRoots: [...ctx.forbiddenRoots.map(canonicalPath), canonicalPath(dir), canonicalPath(script), canonicalPath(dirname(script))],
      uncoveredPaths: ctx.uncoveredPaths.map(canonicalPath),
      allowGitCommit: ctx.allowGitCommit, looseSnapshot: ctx.looseSnapshot,
      // Lexical and canonical forms: the hook and lexical analyzer check both path spellings.
      tempRoots: [...new Set([...(ctx.tempRoots ?? []), ...systemTempRoots()].flatMap((path) => [resolve(path), canonicalPath(path)]))]
    }
    const sandboxDenyWrite = [...new Set(context.repos.flatMap(gitMetadataDirs))]
    const sandboxAllowWrite = [...new Set(context.tempRoots!.map(canonicalPath))]
    const json = JSON.stringify(context)
    if (Buffer.byteLength(json) > GUARD_INPUT_LIMIT) throw Error('Guard context is too large')
    writeFileSync(contextFile, json, { mode: 0o600, flag: 'wx' })
    let done = false
    return {
      contextFile, script, execPath: options.execPath ?? process.execPath, codexRules: codexRules(ctx), sandboxDenyWrite, sandboxAllowWrite, roots: context.roots,
      cleanup: () => { if (!done) { rmSync(dir, { recursive: true, force: true }); done = true } }
    }
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
