import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProviderUsage, SubscriptionUsage, UsageWindow } from '@shared/types'
import type { SubscriptionProvider } from '@shared/subscriptions'
import { agentEnv } from './env'
import { claudeCredentials, codexHome } from './subscriptions/credentials'
import { accountConfigDir, activeAccountId, activeAccountLabel } from './subscriptions/store'

type Windows = { fiveHour: UsageWindow | null; weekly: UsageWindow | null; plan?: string }

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}
const obj = (v: unknown): Record<string, any> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null
const clamp = (n: number) => Math.min(100, Math.max(0, n))

// ---------- Claude ----------

function claudeWindow(v: unknown): UsageWindow | null {
  const o = obj(v)
  const used = o && num(o.utilization)
  if (!o || used === null) return null
  const t = typeof o.resets_at === 'string' ? Date.parse(o.resets_at) : NaN
  return { usedPercent: clamp(used), resetsAt: Number.isNaN(t) ? null : t }
}

export function normalizeClaudeUsage(json: unknown): Windows {
  const o = obj(json)
  return { fiveHour: claudeWindow(o?.five_hour), weekly: claudeWindow(o?.seven_day) }
}

// ---------- Codex ----------

function codexWindow(w: unknown, now: number): { win: UsageWindow; minutes: number | null } | null {
  const o = obj(w)
  const used = o && num(o.used_percent)
  if (!o || used === null) return null
  const secs = num(o.limit_window_seconds)
  const minutes = num(o.window_minutes) ?? (secs !== null ? secs / 60 : null)
  const at = num(o.reset_at)
  const after = num(o.reset_after_seconds)
  const resetsAt = at !== null ? at * 1000 : after !== null ? now + after * 1000 : null
  const win: UsageWindow = { usedPercent: clamp(used), resetsAt }
  if (minutes !== null) win.windowMinutes = minutes
  return { win, minutes }
}

function assign(primary: ReturnType<typeof codexWindow>, secondary: ReturnType<typeof codexWindow>): Windows {
  const out: Windows = { fiveHour: null, weekly: null }
  const list = [
    { w: primary, fallback: 'fiveHour' as const },
    { w: secondary, fallback: 'weekly' as const }
  ]
  for (const { w, fallback } of list) {
    if (!w) continue
    const key = w.minutes === null ? fallback : w.minutes <= 24 * 60 ? 'fiveHour' : 'weekly'
    if (!out[key]) out[key] = w.win
  }
  return out
}

export function normalizeCodexApiUsage(json: unknown, now = Date.now()): Windows {
  const o = obj(json)
  const rl = obj(o?.rate_limit)
  const out = assign(codexWindow(rl?.primary_window, now), codexWindow(rl?.secondary_window, now))
  if (typeof o?.plan_type === 'string') out.plan = o.plan_type
  return out
}

/** `eventTs` is the session-log line timestamp; relative resets are anchored to it. */
export function normalizeCodexRateLimits(rateLimits: unknown, eventTs: number, now = Date.now()): Windows {
  const o = obj(rateLimits)
  const conv = (w: unknown) => {
    const x = obj(w)
    if (!x) return null
    const rel = num(x.resets_in_seconds)
    const r = codexWindow({ ...x, reset_after_seconds: undefined, reset_at: x.resets_at }, eventTs)
    if (!r) return null
    if (r.win.resetsAt === null && rel !== null) r.win.resetsAt = eventTs + rel * 1000
    if (r.win.resetsAt !== null && r.win.resetsAt <= now) r.win = { ...r.win, usedPercent: 0, resetsAt: null }
    return r
  }
  return assign(conv(o?.primary), conv(o?.secondary))
}

// ---------- IO ----------

const LOGIN_HINT = 'Settings → Subscriptions'

/** Config dir of the provider's active account; null = the CLI default. Never throws. */
function activeDir(provider: SubscriptionProvider): string | null {
  try {
    return accountConfigDir(activeAccountId(provider))
  } catch {
    return null
  }
}

const base = (provider: SubscriptionProvider, email?: string): ProviderUsage => {
  const accountLabel = activeAccountLabel(provider, email)
  return { provider, status: 'unavailable', fiveHour: null, weekly: null, fetchedAt: Date.now(), ...(accountLabel ? { accountLabel } : {}) }
}

export type ClaudeTokenState = 'missing' | 'valid' | 'stale' | 'expired'

/** stale = access token past expiresAt but a refreshToken exists (the Claude CLI renews it on its next run). */
export function claudeTokenState(creds: Record<string, unknown> | null | undefined, now = Date.now()): ClaudeTokenState {
  if (!creds || typeof creds.accessToken !== 'string' || !creds.accessToken) return 'missing'
  const exp = num(creds.expiresAt)
  if (exp === null || exp >= now) return 'valid'
  return typeof creds.refreshToken === 'string' && creds.refreshToken.length > 0 ? 'stale' : 'expired'
}

const STALE_HINT = 'Usage updates after your next Claude run'
const lastGoodClaude = new Map<string, ProviderUsage>()

function claudeAccountKey(): string {
  try {
    return activeAccountId('claude') || 'default'
  } catch {
    return 'default'
  }
}

async function fetchClaude(): Promise<ProviderUsage> {
  const out = base('claude')
  const { creds } = await claudeCredentials(activeDir('claude'))
  const plan = creds && typeof creds.subscriptionType === 'string' ? creds.subscriptionType : undefined
  const key = claudeAccountKey()
  // Never renew the token ourselves: that would rotate the refresh token and break the CLI's login.
  const stale = (): ProviderUsage => {
    const last = lastGoodClaude.get(key)
    return last ? { ...last, message: STALE_HINT } : { ...out, status: 'unavailable', plan, message: STALE_HINT }
  }
  const state = claudeTokenState(creds)
  if (state === 'missing') return { ...out, message: `Not logged in — log in in ${LOGIN_HINT}` }
  if (state === 'expired') return { ...out, message: `Login expired — log in again in ${LOGIN_HINT}` }
  if (state === 'stale') return stale()
  const refreshable = typeof creds!.refreshToken === 'string' && creds!.refreshToken.length > 0
  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        Authorization: `Bearer ${creds!.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'Content-Type': 'application/json',
        'User-Agent': 'aide'
      },
      signal: AbortSignal.timeout(8000)
    })
    if (res.status === 401 || res.status === 403) {
      return refreshable ? stale() : { ...out, message: `Login expired — log in again in ${LOGIN_HINT}` }
    }
    if (!res.ok) return { ...out, status: 'error', message: `HTTP ${res.status}` }
    const w = normalizeClaudeUsage(await res.json())
    const result: ProviderUsage = { ...out, status: 'ok', ...w, plan, source: 'api' }
    lastGoodClaude.set(key, result)
    return result
  } catch (e) {
    return { ...out, status: 'error', message: e instanceof Error && e.name === 'TimeoutError' ? 'Timed out' : 'Request failed' }
  }
}

async function codexFromApi(home: string): Promise<ProviderUsage | null> {
  try {
    const auth = obj(JSON.parse(await readFile(join(home, 'auth.json'), 'utf8')))
    const t = obj(auth?.tokens)
    if (!t || typeof t.access_token !== 'string') return null
    const headers: Record<string, string> = { Authorization: `Bearer ${t.access_token}`, 'User-Agent': 'aide' }
    if (typeof t.account_id === 'string' && t.account_id) headers['ChatGPT-Account-Id'] = t.account_id
    const res = await fetch('https://chatgpt.com/backend-api/wham/usage', { headers, signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    const w = normalizeCodexApiUsage(await res.json())
    if (!w.fiveHour && !w.weekly) return null
    return { ...base('codex'), status: 'ok', ...w, source: 'api' }
  } catch {
    return null
  }
}

async function newestRollout(dir: string, depth = 0): Promise<string | null> {
  let names: string[]
  try {
    names = (await readdir(dir)).sort().reverse()
  } catch {
    return null
  }
  for (const n of names) {
    const p = join(dir, n)
    if (depth === 3) {
      if (n.startsWith('rollout-') && n.endsWith('.jsonl')) return p
    } else if (/^\d+$/.test(n)) {
      const r = await newestRollout(p, depth + 1)
      if (r) return r
    }
  }
  return null
}

async function readTail(path: string, max = 4 * 1024 * 1024): Promise<string> {
  const size = (await stat(path)).size
  if (size <= max) return readFile(path, 'utf8')
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(max)
    await fh.read(buf, 0, max, size - max)
    return buf.toString('utf8')
  } finally {
    await fh.close()
  }
}

async function codexFromLog(home: string): Promise<ProviderUsage | null> {
  try {
    const root = join(home, 'sessions')
    if (!existsSync(root)) return null
    const file = await newestRollout(root)
    if (!file) return null
    const lines = (await readTail(file)).split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('token_count')) continue
      let o: Record<string, any> | null
      try {
        o = obj(JSON.parse(lines[i]))
      } catch {
        continue
      }
      const p = obj(o?.payload)
      if (p?.type !== 'token_count' || !p.rate_limits) continue
      const ts = typeof o!.timestamp === 'string' ? Date.parse(o!.timestamp) : NaN
      const w = normalizeCodexRateLimits(p.rate_limits, Number.isNaN(ts) ? Date.now() : ts)
      if (!w.fiveHour && !w.weekly) continue
      return { ...base('codex'), status: 'ok', ...w, source: 'session-log' }
    }
  } catch {
    /* ignore */
  }
  return null
}

async function fetchCodex(): Promise<ProviderUsage> {
  const home = codexHome(activeDir('codex'))
  return (
    (await codexFromApi(home)) ??
    (await codexFromLog(home)) ?? {
      ...base('codex'),
      message: existsSync(join(home, 'auth.json')) ? 'No Codex usage data — run `codex` once' : `Not logged in — log in in ${LOGIN_HINT}`
    }
  )
}

// ---------- Gemini (Antigravity CLI `agy`) ----------

/** Parses `agy -p /usage --output-format json` (verified with agy 1.5.13). */
export function normalizeAgyUsage(json: unknown): Windows {
  const o = obj(json)
  const groups: any[] = Array.isArray(o?.command?.data?.groups) ? o.command.data.groups : []
  const group = groups.find((g) => typeof g?.name === 'string' && /gemini models/i.test(g.name)) ?? groups[0]
  const buckets: any[] = Array.isArray(group?.buckets) ? group.buckets : []
  const toWin = (b: any): UsageWindow | null => {
    const rem = num(b?.remaining_fraction)
    if (rem === null) return null
    const t = typeof b?.reset_time === 'string' ? Date.parse(b.reset_time) : NaN
    return { usedPercent: clamp((1 - rem) * 100), resetsAt: Number.isNaN(t) ? null : t }
  }
  const fiveHour = toWin(buckets.find((b) => b?.window === '5h'))
  const weekly = toWin(buckets.find((b) => b?.window === 'weekly'))
  return { fiveHour, weekly }
}

const AGY_AUTH_ERR = /auth|login|log in|sign in|not logged|credential|unauthenticated/i

async function fetchGemini(): Promise<ProviderUsage> {
  const out = base('gemini')
  try {
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile('agy', ['-p', '/usage', '--output-format', 'json'], { env: agentEnv(), timeout: 10_000 }, (err, outStr) =>
        err ? reject(err) : resolve(outStr)
      )
    )
    const parsed = obj(JSON.parse(stdout))
    if (parsed?.status !== 'SUCCESS') {
      const msg = typeof parsed?.error === 'string' ? parsed.error : ''
      if (AGY_AUTH_ERR.test(msg)) return { ...out, message: `Not logged in — log in in ${LOGIN_HINT}` }
      return { ...out, message: msg || 'Could not read Antigravity usage' }
    }
    const w = normalizeAgyUsage(parsed)
    if (!w.fiveHour && !w.weekly) return { ...out, message: 'No Gemini usage data available' }
    return { ...out, status: 'ok', ...w, source: 'api' }
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { ...out, message: 'Antigravity CLI (`agy`) not found' }
    const msg = `${e?.stderr ?? ''} ${e?.stdout ?? ''} ${e?.message ?? ''}`
    if (AGY_AUTH_ERR.test(msg)) return { ...out, message: `Not logged in — log in in ${LOGIN_HINT}` }
    return { ...out, message: 'Could not read Antigravity usage' }
  }
}

// ---------- Cursor (Cursor Agent CLI `cursor-agent`) ----------

/** Cursor Agent has no public rate-limit CLI; surface login + plan only. */
async function fetchCursor(): Promise<ProviderUsage> {
  const out = base('cursor')
  try {
    const statusOut = await new Promise<string>((resolve, reject) =>
      execFile('cursor-agent', ['status', '--format', 'json'], { env: agentEnv(), timeout: 10_000 }, (err, outStr) =>
        err ? reject(err) : resolve(outStr)
      )
    )
    const status = obj(JSON.parse(statusOut))
    if (!(status?.isAuthenticated === true || status?.status === 'authenticated')) {
      return { ...out, message: `Not logged in — log in in ${LOGIN_HINT}` }
    }
    let plan: string | undefined
    try {
      const aboutOut = await new Promise<string>((resolve, reject) =>
        execFile('cursor-agent', ['about', '--format', 'json'], { env: agentEnv(), timeout: 10_000 }, (err, outStr) =>
          err ? reject(err) : resolve(outStr)
        )
      )
      const tier = obj(JSON.parse(aboutOut))?.subscriptionTier
      if (typeof tier === 'string' && tier) plan = tier
    } catch {
      /* plan is optional */
    }
    return {
      ...out,
      status: 'ok',
      ...(plan ? { plan } : {}),
      message: 'Usage percent is not available from Cursor Agent CLI',
      source: 'api'
    }
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { ...out, message: 'Cursor Agent CLI (`cursor-agent`) not found' }
    const msg = `${e?.stderr ?? ''} ${e?.stdout ?? ''} ${e?.message ?? ''}`
    if (AGY_AUTH_ERR.test(msg)) return { ...out, message: `Not logged in — log in in ${LOGIN_HINT}` }
    return { ...out, message: 'Could not read Cursor Agent status' }
  }
}

// ---------- cache ----------

const TTL = 60_000
let cache: { at: number; value: SubscriptionUsage } | null = null
let generation = 0
let inflight: Partial<Record<SubscriptionProvider, Promise<ProviderUsage>>> = {}

function once(key: SubscriptionProvider, fn: () => Promise<ProviderUsage>): Promise<ProviderUsage> {
  const slot = inflight
  return (slot[key] ??= fn()
    .catch((): ProviderUsage => ({ ...base(key), status: 'error', message: 'Unexpected error' }))
    .finally(() => {
      slot[key] = undefined
    }))
}

/** Drops cached usage, e.g. after the active account changed or a login finished. */
export function invalidateUsageCache(): void {
  generation++
  cache = null
  inflight = {}
}

export async function getSubscriptionUsage(opts?: { force?: boolean; minAge?: number }): Promise<SubscriptionUsage> {
  if (cache && Date.now() - cache.at < (opts?.force ? opts.minAge ?? 0 : TTL)) return cache.value
  const gen = generation
  const [claude, codex, gemini, cursor] = await Promise.all([
    once('claude', fetchClaude),
    once('codex', fetchCodex),
    once('gemini', fetchGemini),
    once('cursor', fetchCursor)
  ])
  const value = { claude, codex, gemini, cursor }
  // A result fetched for an account that is no longer active must not be cached.
  if (gen === generation) cache = { at: Date.now(), value }
  return value
}
