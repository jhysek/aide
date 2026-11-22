import { randomUUID } from 'node:crypto'
import { join, relative, isAbsolute } from 'node:path'
import { DEFAULT_ACCOUNT_ID, MAX_ACCOUNT_LABEL, type SubscriptionProvider } from '@shared/subscriptions'
import { setting, writeSetting } from '../appSettings'

/** An added account. The built-in default account is never stored. */
export interface StoredAccount {
  id: string
  provider: SubscriptionProvider
  /** null = derived from the login email, else "Account N". */
  label: string | null
  configDir: string
  addedAt: number
}

interface StoredState {
  accounts: StoredAccount[]
  active: Record<SubscriptionProvider, string | null>
}

export const SUBSCRIPTIONS_KEY = 'subscriptions.accounts'
export const PROVIDERS: SubscriptionProvider[] = ['claude', 'codex', 'gemini', 'cursor']
export const DEFAULT_LABEL = 'Default (system CLI login)'
/** Env var each CLI reads to locate its config dir, or null when only the system login is supported (`agy`, `cursor-agent`). */
export const CONFIG_ENV: Record<SubscriptionProvider, 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME' | null> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  gemini: null,
  cursor: null
}

let baseDir: string | null = null

/** Sets the root for isolated account dirs, normally `<userData>/subscriptions`. */
export function configureSubscriptions(dir: string): void {
  baseDir = dir
}

export function subscriptionsDir(): string {
  if (!baseDir) throw Error('Subscription storage is not configured.')
  return baseDir
}

/** True when `dir` is an account dir inside our storage root (guards recursive deletes). */
export function isManagedDir(dir: string): boolean {
  if (!baseDir) return false
  const rel = relative(baseDir, dir)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel) && rel.split(/[\\/]/).length === 2
}

const isProvider = (v: unknown): v is SubscriptionProvider =>
  v === 'claude' || v === 'codex' || v === 'gemini' || v === 'cursor'

function load(): StoredState {
  let raw: unknown
  try {
    raw = setting<unknown>(SUBSCRIPTIONS_KEY, null)
  } catch {
    // No database (early startup or tests): behave as if only the system logins exist.
    raw = null
  }
  const o = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {}
  const accounts = (Array.isArray(o.accounts) ? o.accounts : []).filter(
    (a: any): a is StoredAccount => a && typeof a.id === 'string' && isProvider(a.provider) && typeof a.configDir === 'string'
  ).map((a: StoredAccount) => ({ id: a.id, provider: a.provider, label: typeof a.label === 'string' ? a.label : null, configDir: a.configDir, addedAt: typeof a.addedAt === 'number' ? a.addedAt : 0 }))
  const active = { claude: null, codex: null, gemini: null, cursor: null } as StoredState['active']
  for (const p of PROVIDERS) {
    const id = o.active?.[p]
    if (typeof id === 'string' && accounts.some((a) => a.id === id && a.provider === p)) active[p] = id
  }
  return { accounts, active }
}

const save = (state: StoredState): void => writeSetting(SUBSCRIPTIONS_KEY, state)

/** Trims, strips control characters and caps the length; empty means "automatic". */
export function normalizeLabel(label: unknown): string | null {
  if (typeof label !== 'string') return null
  // eslint-disable-next-line no-control-regex
  const clean = label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_ACCOUNT_LABEL).trim()
  return clean || null
}

export const isDefaultId = (id: string): boolean =>
  id === DEFAULT_ACCOUNT_ID.claude || id === DEFAULT_ACCOUNT_ID.codex || id === DEFAULT_ACCOUNT_ID.gemini || id === DEFAULT_ACCOUNT_ID.cursor
export const defaultProvider = (id: string): SubscriptionProvider | null =>
  id === DEFAULT_ACCOUNT_ID.claude ? 'claude'
    : id === DEFAULT_ACCOUNT_ID.codex ? 'codex'
      : id === DEFAULT_ACCOUNT_ID.gemini ? 'gemini'
        : id === DEFAULT_ACCOUNT_ID.cursor ? 'cursor'
          : null

export function storedAccounts(provider?: SubscriptionProvider): StoredAccount[] {
  const all = load().accounts
  return provider ? all.filter((a) => a.provider === provider) : all
}

export function findStored(id: string): StoredAccount | null {
  return load().accounts.find((a) => a.id === id) ?? null
}

/** True for the default account ids and for stored accounts. */
export function accountExists(id: string, provider?: SubscriptionProvider): boolean {
  const p = defaultProvider(id) ?? findStored(id)?.provider
  return !!p && (!provider || p === provider)
}

export function activeAccountId(provider: SubscriptionProvider): string {
  return load().active[provider] ?? DEFAULT_ACCOUNT_ID[provider]
}

export function createAccount(provider: SubscriptionProvider, label?: unknown): StoredAccount {
  if (!isProvider(provider)) throw Error('Unknown subscription provider.')
  const state = load()
  const id = randomUUID()
  const account: StoredAccount = { id, provider, label: normalizeLabel(label), configDir: join(subscriptionsDir(), provider, id), addedAt: Date.now() }
  save({ ...state, accounts: [...state.accounts, account] })
  return account
}

/** Removes an added account; when it was active, the provider falls back to its default. */
export function deleteAccount(id: string): StoredAccount | null {
  const state = load()
  const account = state.accounts.find((a) => a.id === id)
  if (!account) return null
  const active = { ...state.active }
  if (active[account.provider] === id) active[account.provider] = null
  save({ accounts: state.accounts.filter((a) => a.id !== id), active })
  return account
}

export function setActiveAccount(provider: SubscriptionProvider, id: string): void {
  if (!isProvider(provider)) throw Error('Unknown subscription provider.')
  if (!accountExists(id, provider)) throw Error('This account no longer exists.')
  const state = load()
  save({ ...state, active: { ...state.active, [provider]: isDefaultId(id) ? null : id } })
}

export function renameAccount(id: string, label: unknown): void {
  if (isDefaultId(id)) throw Error('The default account cannot be renamed.')
  const state = load()
  if (!state.accounts.some((a) => a.id === id)) throw Error('This account no longer exists.')
  save({ ...state, accounts: state.accounts.map((a) => (a.id === id ? { ...a, label: normalizeLabel(label) } : a)) })
}

/** Config dir of an account; null for the default (the CLI decides). */
export function accountConfigDir(id: string): string | null {
  return isDefaultId(id) ? null : findStored(id)?.configDir ?? null
}

/**
 * Env overrides that make the CLI use an account: `{ CLAUDE_CONFIG_DIR }` / `{ CODEX_HOME }`
 * for an added account, `{}` for the default. `id` pins a specific account of this provider
 * (session resume); otherwise the active account is used.
 */
export function accountEnv(provider: SubscriptionProvider, id?: string | null): Record<string, string> {
  const envKey = CONFIG_ENV[provider]
  if (!envKey) return {}
  const state = load()
  const pinned = id ? state.accounts.find((a) => a.id === id && a.provider === provider) : undefined
  const useId = pinned ? pinned.id : id && id === DEFAULT_ACCOUNT_ID[provider] ? null : state.active[provider]
  const account = useId ? state.accounts.find((a) => a.id === useId) : undefined
  return account ? { [envKey]: account.configDir } : {}
}

/** Display label: the user's label, else the login email, else "Account N" (the default is account 1). */
export function accountLabel(stored: StoredAccount, index: number, email?: string): string {
  return stored.label ?? email ?? `Account ${index + 2}`
}

/** Label of the active added account, for usage display; undefined for the default. Never throws. */
export function activeAccountLabel(provider: SubscriptionProvider, email?: string): string | undefined {
  try {
    const id = activeAccountId(provider)
    const stored = storedAccounts(provider)
    const index = stored.findIndex((a) => a.id === id)
    return index < 0 ? undefined : accountLabel(stored[index], index, email)
  } catch {
    return undefined
  }
}
