import { chmodSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { codexRules, type GuardContext } from '../../shared/irreversible'
import type { Provider } from '../../shared/types'
import { canonicalPath } from '../git/paths'
import { requireGuardCompatibility } from './compatibility'
import { GUARD_INPUT_LIMIT, validateGuardContext } from './paths'
import { agentGuardScript } from './script'

export interface PrepareGuardOptions {
  provider: Provider
  cliVersion: string
  profile: string
  context: GuardContext
  execPath?: string
}

/** Must complete before launching an agent. The adapter owns cleanup until process exit. */
export function prepareGuard(options: PrepareGuardOptions): {
  contextFile: string; script: string; execPath: string; codexRules: string; cleanup: () => void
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
      allowGitCommit: ctx.allowGitCommit, looseSnapshot: ctx.looseSnapshot
    }
    const json = JSON.stringify(context)
    if (Buffer.byteLength(json) > GUARD_INPUT_LIMIT) throw Error('Guard context is too large')
    writeFileSync(contextFile, json, { mode: 0o600, flag: 'wx' })
    let done = false
    return {
      contextFile, script, execPath: options.execPath ?? process.execPath, codexRules: codexRules(ctx),
      cleanup: () => { if (!done) { rmSync(dir, { recursive: true, force: true }); done = true } }
    }
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
