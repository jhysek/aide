import { execFile } from 'node:child_process'
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import {
  DEFAULT_ACCOUNT_ID,
  subscriptionLoginTerminalId,
  type SubscriptionAccount,
  type SubscriptionAccounts,
  type SubscriptionLogin,
  type SubscriptionProvider
} from '@shared/subscriptions'
import { agentEnv } from '../env'
import { ensureTerminal, killTerminal } from '../terminal/ptyManager'
import { invalidateUsageCache } from '../usage'
import { agyAccountInfo, claudeAccountInfo, claudeDefaultDir, codexAccountInfo, codexDefaultHome, cursorAccountInfo, deleteClaudeKeychainEntry, type AccountInfo } from './credentials'
import {
  CONFIG_ENV,
  DEFAULT_LABEL,
  PROVIDERS,
  accountEnv,
  accountLabel,
  activeAccountId,
  createAccount,
  defaultProvider,
  deleteAccount,
  findStored,
  isManagedDir,
  renameAccount as renameStored,
  setActiveAccount as setActiveStored,
  storedAccounts,
  type StoredAccount
} from './store'

const listeners = new Set<() => void>()
export const onSubscriptionsChanged = (fn: () => void): (() => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
function changed(): void {
  invalidateUsageCache()
  for (const fn of listeners) { try { fn() } catch { /* a closed window must not fail the action */ } }
}

// Verified with Antigravity CLI (`agy`) 1.5.13 and Cursor Agent CLI (`cursor-agent`) 2026.11.13.
const CLI: Record<SubscriptionProvider, { command: string; name: string; login: string[]; logout: string[] }> = {
  claude: { command: 'claude', name: 'Claude Code', login: ['auth', 'login', '--claudeai'], logout: ['auth', 'logout'] },
  codex: { command: 'codex', name: 'Codex', login: ['login'], logout: ['logout'] },
  gemini: { command: 'agy', name: 'Antigravity CLI', login: [], logout: ['-p', '/logout'] },
  cursor: { command: 'cursor-agent', name: 'Cursor Agent', login: ['login'], logout: ['logout'] }
}

const info = (provider: SubscriptionProvider, configDir: string | null): Promise<AccountInfo> =>
  (provider === 'claude' ? claudeAccountInfo(configDir)
    : provider === 'codex' ? codexAccountInfo(configDir)
      : provider === 'cursor' ? cursorAccountInfo()
        : agyAccountInfo())
    .catch((): AccountInfo => ({ status: 'unknown' }))

export async function listAccounts(): Promise<SubscriptionAccounts> {
  const out: SubscriptionAccounts = { claude: [], codex: [], gemini: [], cursor: [] }
  await Promise.all(PROVIDERS.map(async (provider) => {
    const active = activeAccountId(provider)
    const stored = storedAccounts(provider)
    const infos = await Promise.all([info(provider, null), ...stored.map((a) => info(provider, a.configDir))])
    const def: SubscriptionAccount = { id: DEFAULT_ACCOUNT_ID[provider], provider, label: DEFAULT_LABEL, configDir: null, ...infos[0], active: active === DEFAULT_ACCOUNT_ID[provider], isDefault: true }
    out[provider] = [def, ...stored.map((a, i): SubscriptionAccount => ({
      id: a.id, provider, label: accountLabel(a, i, infos[i + 1].email), configDir: a.configDir, ...infos[i + 1], active: active === a.id, isDefault: false
    }))]
  }))
  return out
}

function resolveAccount(id: string): { provider: SubscriptionProvider; stored: StoredAccount | null } {
  const provider = defaultProvider(id)
  if (provider) return { provider, stored: null }
  const stored = findStored(id)
  if (!stored) throw Error('This account no longer exists.')
  return { provider: stored.provider, stored }
}

/** Resolves `command` on PATH, so a missing CLI shows a clear error instead of a dead PTY. */
function onPath(command: string): string | null {
  if (isAbsolute(command)) return existsSync(command) ? command : null
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const file = join(dir, command)
    try { accessSync(file, constants.X_OK); return file } catch { /* keep looking */ }
  }
  return null
}

function requireCli(provider: SubscriptionProvider): string {
  const cli = CLI[provider]
  const file = onPath(cli.command)
  if (!file) throw Error(`${cli.name} CLI (\`${cli.command}\`) was not found on PATH. Install it, then try again.`)
  return file
}

/** Creates an isolated config dir; Codex and Claude user settings are copied so behaviour carries over. */
function prepareDir(stored: StoredAccount): void {
  mkdirSync(stored.configDir, { recursive: true, mode: 0o700 })
  const copies = stored.provider === 'codex'
    ? [[codexDefaultHome(), ['config.toml', 'AGENTS.md']] as const]
    : [[claudeDefaultDir(), ['settings.json', 'CLAUDE.md']] as const]
  for (const [from, files] of copies) {
    for (const file of files) {
      const src = join(from, file)
      const dst = join(stored.configDir, file)
      try { if (existsSync(src) && !existsSync(dst)) copyFileSync(src, dst) } catch { /* best effort, never fatal */ }
    }
  }
}

/** Starts the CLI login in a PTY. Output streams through the terminal events for `terminalId`. */
export function loginAccount(id: string): SubscriptionLogin {
  const { provider, stored } = resolveAccount(id)
  const command = requireCli(provider)
  if (stored) prepareDir(stored)
  const terminalId = subscriptionLoginTerminalId(id)
  const cli = CLI[provider]
  const envKey = CONFIG_ENV[provider]
  const buffer = ensureTerminal(terminalId, homedir(), {
    command,
    args: cli.login,
    env: stored && envKey ? { [envKey]: stored.configDir } : {},
    onExit: () => changed()
  })
  return { terminalId, buffer }
}

export async function addAccount(provider: SubscriptionProvider, label?: string): Promise<{ account: SubscriptionAccount; login: SubscriptionLogin }> {
  if (provider === 'gemini') throw Error('Antigravity CLI (`agy`) supports a single system login; multiple isolated accounts are not supported.')
  if (provider === 'cursor') throw Error('Cursor Agent (`cursor-agent`) supports a single system login; multiple isolated accounts are not supported.')
  if (provider !== 'claude' && provider !== 'codex') throw Error('Unknown subscription provider.')
  requireCli(provider)
  const stored = createAccount(provider, label)
  let login: SubscriptionLogin
  try {
    login = loginAccount(stored.id)
  } catch (e) {
    deleteAccount(stored.id)
    throw e
  }
  changed()
  const account = (await listAccounts())[provider].find((a) => a.id === stored.id)!
  return { account, login }
}

function logout(provider: SubscriptionProvider, env: Record<string, string>): Promise<void> {
  return new Promise((resolve) => {
    execFile(onPath(CLI[provider].command) ?? CLI[provider].command, CLI[provider].logout, { env: { ...agentEnv(), ...env }, timeout: 15_000 }, () => resolve())
  })
}

/**
 * Added account: logs out, deletes its keychain entry and config dir, and forgets it.
 * Default account: signs the system CLI out (also affects `claude` / `codex` / `agy` / `cursor-agent` in the user's terminal).
 * Runs already in progress keep their env; only new runs see the change.
 */
export async function removeAccount(id: string): Promise<SubscriptionAccounts> {
  const { provider, stored } = resolveAccount(id)
  killTerminal(subscriptionLoginTerminalId(id))
  if (!stored) {
    await logout(provider, {})
  } else {
    const envKey = CONFIG_ENV[provider]
    await logout(provider, envKey ? { [envKey]: stored.configDir } : {})
    if (provider === 'claude') await deleteClaudeKeychainEntry(stored.configDir)
    if (isManagedDir(stored.configDir)) {
      try { rmSync(stored.configDir, { recursive: true, force: true }) } catch { /* keep going: the account is still forgotten */ }
    }
    deleteAccount(id)
  }
  changed()
  return listAccounts()
}

export async function setActiveAccount(provider: SubscriptionProvider, id: string): Promise<SubscriptionAccounts> {
  setActiveStored(provider, id)
  changed()
  return listAccounts()
}

export async function renameAccount(id: string, label: string): Promise<SubscriptionAccounts> {
  renameStored(id, label)
  changed()
  return listAccounts()
}

export { accountEnv }
