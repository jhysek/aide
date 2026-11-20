export type SubscriptionProvider = 'claude' | 'codex' | 'gemini'

export type SubscriptionStatus = 'ok' | 'logged-out' | 'expired' | 'unknown'

/** A Claude Code, Codex CLI or Antigravity CLI (`agy`) login. Tokens never leave the main process. */
export interface SubscriptionAccount {
  id: string
  provider: SubscriptionProvider
  label: string
  /** null = the CLI's default config dir (~/.claude, ~/.codex or ~/.gemini/antigravity-cli). */
  configDir: string | null
  email?: string
  plan?: string
  status: SubscriptionStatus
  active: boolean
  isDefault: boolean
}

export interface SubscriptionAccounts {
  claude: SubscriptionAccount[]
  codex: SubscriptionAccount[]
  gemini: SubscriptionAccount[]
}

export interface SubscriptionLogin {
  /** PTY id; output streams through the terminal data/exit events. */
  terminalId: string
  /** Output buffered so far, for replay when reattaching. */
  buffer: string
}

export const DEFAULT_ACCOUNT_ID: Record<SubscriptionProvider, string> = {
  claude: 'claude-default',
  codex: 'codex-default',
  gemini: 'gemini-default'
}
export const MAX_ACCOUNT_LABEL = 60
export const subscriptionLoginTerminalId = (accountId: string): string => `subscription-login-${accountId}`

export interface SubscriptionsApi {
  list(): Promise<SubscriptionAccounts>
  /** Creates an isolated account and starts its login. */
  add(provider: SubscriptionProvider, label?: string): Promise<{ account: SubscriptionAccount; login: SubscriptionLogin }>
  login(id: string): Promise<SubscriptionLogin>
  /** Deletes an added account; signs the default account out (it stays listed). */
  remove(id: string): Promise<SubscriptionAccounts>
  setActive(provider: SubscriptionProvider, id: string): Promise<SubscriptionAccounts>
  rename(id: string, label: string): Promise<SubscriptionAccounts>
  onChanged(cb: () => void): () => void
}
