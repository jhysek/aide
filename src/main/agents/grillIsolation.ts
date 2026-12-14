import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { agentEnv } from '../env'
import { withProjectRuby } from '../toolchain/ruby'
import type { AgentProcess } from './types'

const exec = promisify(execFile)
type ProbeOptions = { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeout: number }

export class GrillIsolationError extends Error {}

const CLAUDE_GRILL_SETTINGS = ['--setting-sources', '', '--settings', JSON.stringify({ disableAllHooks: true, disableClaudeAiConnectors: true })]
export const CLAUDE_GRILL_FLAGS = [
  ...CLAUDE_GRILL_SETTINGS,
  '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'
]
export const CODEX_GRILL_CONFIG = [
  '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.remote_plugin=false',
  '-c', 'features.hooks=false', '-c', 'features.skill_mcp_dependency_install=false'
]

/** Local managed policy can take precedence over CLI settings. Treat unreadable paths as present. */
async function requireAbsent(paths: string[]): Promise<void> {
  for (const path of paths) {
    try { await lstat(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
    }
    throw new Error('Local managed configuration is present or unreadable')
  }
}

async function requireNoMacPolicy(domain: string, opts: ProbeOptions, keys: (string | undefined)[] = [undefined]): Promise<void> {
  if (process.platform !== 'darwin') return
  const file = `${domain}.plist`
  await requireAbsent([join('/Library/Managed Preferences', file), join('/Library/Managed Preferences', userInfo().username, file)])
  for (const key of keys) {
    try {
      await exec('/usr/bin/defaults', ['read', domain, ...(key ? [key] : [])], { ...opts, env: { ...opts.env, LC_ALL: 'C' } })
    } catch (error) {
      const failure = error as { code?: number; stderr?: string }
      const missing = key ? `The domain/default pair of (${domain}, ${key}) does not exist` : `Domain ${domain} does not exist`
      if (failure.code === 1 && failure.stderr?.includes(missing)) continue
      throw error
    }
    throw new Error('Local managed preferences are present')
  }
}

function probeOptions(cwd: string, env: Record<string, string>, signal: AbortSignal): ProbeOptions {
  return { cwd, env: { ...withProjectRuby(cwd, agentEnv()).env, ...env }, signal, timeout: 5000 }
}

export async function verifyClaudeGrill(cwd: string, env: Record<string, string>, signal: AbortSignal): Promise<void> {
  const opts = probeOptions(cwd, env, signal)
  try {
    if (process.platform === 'win32' || process.env.WSL_DISTRO_NAME) throw new Error('Cannot verify registry policy')
    const system = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code'
    const configDir = opts.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
    await requireAbsent([
      ...['managed-settings.json', 'managed-settings.d', 'managed-mcp.json'].map((file) => join(system, file)),
      join(configDir, 'remote-settings.json')
    ])
    await requireNoMacPolicy('com.anthropic.claudecode', opts)
    const { stdout } = await exec('claude', [...CLAUDE_GRILL_SETTINGS, 'auth', 'status', '--json'], opts)
    const auth = JSON.parse(stdout)
    // Managed hooks cannot be disabled by --settings. Admit only personal logins with no managed policy sources.
    if (!auth.loggedIn || auth.authMethod !== 'claude.ai' || auth.apiProvider !== 'firstParty' || !['pro', 'max'].includes(auth.subscriptionType)) {
      throw new Error('Cannot rule out server-managed settings')
    }
  } catch {
    throw new GrillIsolationError('Grill me could not verify Claude’s hook and MCP isolation. It requires an unmanaged personal Claude Code login.')
  }
}

export async function verifyCodexGrill(cwd: string, env: Record<string, string>, signal: AbortSignal): Promise<void> {
  const opts = probeOptions(cwd, env, signal)
  try {
    if (process.platform === 'win32') throw new Error('Cannot verify Windows policy')
    // An empty mcp_servers override merges with inherited tables. Refuse system layers and inspect
    // the CLI's effective roster in the same directory and isolated account as the upcoming run.
    await requireAbsent(['config.toml', 'requirements.toml', 'managed_config.toml'].map((file) => join('/etc/codex', file)))
    await requireNoMacPolicy('com.openai.codex', opts, ['config_toml_base64', 'requirements_toml_base64'])
    const { stdout } = await exec('codex', ['mcp', 'list', '--json', ...CODEX_GRILL_CONFIG], opts)
    const servers: unknown = JSON.parse(stdout)
    if (!Array.isArray(servers) || servers.some((server) => server?.enabled !== false)) throw new Error('Effective MCP roster is not empty')
  } catch {
    throw new GrillIsolationError('Grill me could not verify that Codex disables inherited MCP servers and hooks in this environment.')
  }
}

export function afterGrillIsolation(check: (signal: AbortSignal) => Promise<void>, launch: () => AgentProcess): AgentProcess {
  const controller = new AbortController()
  let agent: AgentProcess | undefined
  const result = check(controller.signal).then(() => {
    controller.signal.throwIfAborted()
    agent = launch()
    return agent.result
  })
  return { result, cancel: () => { controller.abort(); agent?.cancel() } }
}
