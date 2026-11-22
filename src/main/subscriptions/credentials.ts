import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SubscriptionStatus } from '@shared/subscriptions'

/** Reads local CLI logins. Tokens stay in this process: callers get status, email and plan only. */

const obj = (v: unknown): Record<string, any> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

export const run = (cmd: string, args: string[], timeout = 5000) =>
  new Promise<string>((resolve, reject) =>
    execFile(cmd, args, { timeout }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
  )

export interface AccountInfo {
  status: SubscriptionStatus
  email?: string
  plan?: string
}

// ---------- Claude ----------

/** The dir Claude Code uses without our override (it honors an inherited CLAUDE_CONFIG_DIR). */
export const claudeDefaultDir = (): string => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
export const claudeDir = (configDir: string | null): string => configDir ?? claudeDefaultDir()

/**
 * macOS keychain service Claude Code stores its OAuth login under. With CLAUDE_CONFIG_DIR set,
 * Claude Code suffixes it with the first 8 hex chars of sha256(NFC-normalized config dir).
 */
export function claudeKeychainService(configDir: string | null): string {
  const dir = configDir ?? process.env.CLAUDE_CONFIG_DIR
  if (!dir) return 'Claude Code-credentials'
  return `Claude Code-credentials-${createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8)}`
}

/** Claude Code's global state file (holds `oauthAccount`): `~/.claude.json`, or inside CLAUDE_CONFIG_DIR. */
export function claudeStateFile(configDir: string | null): string {
  const dir = configDir ?? process.env.CLAUDE_CONFIG_DIR
  return join(dir || homedir(), '.claude.json')
}

/**
 * The `claudeAiOauth` credentials of an account, or null. `uncertain` is set when the keychain
 * could not be read (locked, denied, timed out), so "no credentials" may be wrong.
 */
export async function claudeCredentials(configDir: string | null): Promise<{ creds: Record<string, any> | null; uncertain: boolean }> {
  let uncertain = false
  if (process.platform === 'darwin') {
    try {
      const o = obj(JSON.parse(await run('security', ['find-generic-password', '-s', claudeKeychainService(configDir), '-w'])))
      const creds = obj(o?.claudeAiOauth)
      if (creds?.accessToken) return { creds, uncertain: false }
    } catch (e) {
      // 44 = errSecItemNotFound: simply not logged in through the keychain.
      if ((e as { code?: unknown })?.code !== 44) uncertain = true
    }
  }
  try {
    const o = obj(JSON.parse(await readFile(join(claudeDir(configDir), '.credentials.json'), 'utf8')))
    const creds = obj(o?.claudeAiOauth)
    if (creds?.accessToken) return { creds, uncertain: false }
  } catch {
    /* no file */
  }
  return { creds: null, uncertain }
}

export async function claudeAccountInfo(configDir: string | null, now = Date.now()): Promise<AccountInfo> {
  const { creds, uncertain } = await claudeCredentials(configDir)
  let email: string | undefined
  try {
    email = str(obj(obj(JSON.parse(await readFile(claudeStateFile(configDir), 'utf8')))?.oauthAccount)?.emailAddress)
  } catch {
    /* no state file yet */
  }
  if (!creds) return { status: uncertain ? 'unknown' : 'logged-out', ...(email && uncertain ? { email } : {}) }
  const plan = str(creds.subscriptionType)
  const exp = typeof creds.expiresAt === 'number' ? creds.expiresAt : null
  // Access tokens are short-lived; the CLI refreshes them as long as a refresh token exists.
  const status: SubscriptionStatus = exp !== null && exp < now && !creds.refreshToken ? 'expired' : 'ok'
  return { status, ...(email ? { email } : {}), ...(plan ? { plan } : {}) }
}

/** Best-effort removal of an added account's keychain entry (macOS). */
export async function deleteClaudeKeychainEntry(configDir: string): Promise<void> {
  if (process.platform !== 'darwin') return
  for (let i = 0; i < 3; i++) {
    try {
      await run('security', ['delete-generic-password', '-s', claudeKeychainService(configDir)])
    } catch {
      return
    }
  }
}

// ---------- Codex ----------

export const codexDefaultHome = (): string => process.env.CODEX_HOME || join(homedir(), '.codex')
export const codexHome = (configDir: string | null): string => configDir ?? codexDefaultHome()

/** Decodes a JWT payload without verifying it (display only). */
export function decodeJwtPayload(token: unknown): Record<string, any> | null {
  if (typeof token !== 'string') return null
  const part = token.split('.')[1]
  if (!part) return null
  try {
    return obj(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')))
  } catch {
    return null
  }
}

/** Email and ChatGPT plan from Codex's `auth.json` (`tokens.id_token`). */
export function codexIdentity(auth: unknown): { email?: string; plan?: string } {
  const payload = decodeJwtPayload(obj(obj(auth)?.tokens)?.id_token)
  const email = str(payload?.email)
  const plan = str(obj(payload?.['https://api.openai.com/auth'])?.chatgpt_plan_type)
  return { ...(email ? { email } : {}), ...(plan ? { plan } : {}) }
}

export async function codexAccountInfo(configDir: string | null): Promise<AccountInfo> {
  let text: string
  try {
    text = await readFile(join(codexHome(configDir), 'auth.json'), 'utf8')
  } catch (e) {
    return { status: (e as { code?: unknown })?.code === 'ENOENT' ? 'logged-out' : 'unknown' }
  }
  let auth: Record<string, any> | null
  try {
    auth = obj(JSON.parse(text))
  } catch {
    return { status: 'unknown' }
  }
  const tokens = obj(auth?.tokens)
  if (tokens && (str(tokens.access_token) || str(tokens.refresh_token))) return { status: 'ok', ...codexIdentity(auth) }
  if (str(auth?.OPENAI_API_KEY)) return { status: 'ok', plan: 'API key' }
  return { status: 'logged-out' }
}

// ---------- Gemini (Antigravity CLI `agy`) ----------

const AGY_AUTH_ERR = /auth|login|log in|sign in|not logged|credential|unauthenticated/i

/**
 * Checks Antigravity CLI (`agy`) login status via `agy -p /usage --output-format json`
 * (verified with agy 1.5.13: local CLI command, zero model tokens).
 * `agy` stores credentials in the OS keyring and supports a single system login.
 */
export async function agyAccountInfo(): Promise<AccountInfo> {
  try {
    const stdout = await run('agy', ['-p', '/usage', '--output-format', 'json'], 10_000)
    const parsed = obj(JSON.parse(stdout))
    if (parsed?.status === 'SUCCESS') return { status: 'ok' }
    const err = str(parsed?.error) ?? ''
    return { status: AGY_AUTH_ERR.test(err) ? 'logged-out' : 'unknown' }
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { status: 'logged-out' }
    const msg = `${e?.stderr ?? ''} ${e?.stdout ?? ''} ${e?.message ?? ''}`
    return { status: AGY_AUTH_ERR.test(msg) ? 'logged-out' : 'unknown' }
  }
}

// ---------- Cursor (Cursor Agent CLI `cursor-agent`) ----------

/**
 * Checks Cursor Agent login via `cursor-agent status --format json`.
 * Auth is a single system login (no isolated config dirs).
 */
export async function cursorAccountInfo(): Promise<AccountInfo> {
  try {
    const stdout = await run('cursor-agent', ['status', '--format', 'json'], 10_000)
    const parsed = obj(JSON.parse(stdout))
    const email = str(obj(parsed?.userInfo)?.email)
    if (parsed?.isAuthenticated === true || parsed?.status === 'authenticated') {
      let plan: string | undefined
      try {
        const about = obj(JSON.parse(await run('cursor-agent', ['about', '--format', 'json'], 10_000)))
        plan = str(about?.subscriptionTier)
      } catch {
        /* status alone is enough */
      }
      return { status: 'ok', ...(email ? { email } : {}), ...(plan ? { plan } : {}) }
    }
    return { status: 'logged-out', ...(email ? { email } : {}) }
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { status: 'logged-out' }
    const msg = `${e?.stderr ?? ''} ${e?.stdout ?? ''} ${e?.message ?? ''}`
    return { status: AGY_AUTH_ERR.test(msg) ? 'logged-out' : 'unknown' }
  }
}
