import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  LimitResets,
  ProviderUsage,
  SubscriptionUsage,
  UsageQuotaGroup,
  UsageWindow
} from '@shared/types'
import type { SubscriptionProvider } from '@shared/subscriptions'
import { parseCliVersion } from './agentGuard/compatibility'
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

/** Claude reports `ends_at` as an ISO string or as epoch seconds / ms. */
function claudeResetExpiry(v: unknown): number | null {
  const n = num(v)
  if (n !== null) return n < 1e12 ? n * 1000 : n
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isNaN(t) ? null : t
}

/** Banked limit resets from the undocumented `cedar_ember` (and `juniper_tide`) blocks; null when none or unknown. */
export function normalizeClaudeResets(json: unknown, now = Date.now()): LimitResets | null {
  const o = obj(json)
  const ce = obj(o?.cedar_ember)
  if (!ce) return null
  let available = 0
  let expiresAt: number | null = null
  const usable: unknown[] = []
  for (const raw of Array.isArray(ce.grants) ? ce.grants : []) {
    const g = obj(raw)
    const left = g && num(g.resets_left)
    if (!g || left === null || left <= 0) continue
    const endsAt = claudeResetExpiry(g.ends_at)
    if (endsAt !== null && endsAt <= now) continue
    available += left
    usable.push(g.usable_now)
    if (endsAt !== null && (expiresAt === null || endsAt < expiresAt)) expiresAt = endsAt
  }
  let usableNow = usable.some((u) => u === true)
    ? true
    : usable.length && usable.every((u) => u === false)
      ? false
      : undefined
  const extra = obj(o?.juniper_tide)?.available
  const extraCount = extra === true ? 1 : typeof extra === 'number' && Number.isFinite(extra) && extra > 0 ? extra : 0
  if (extraCount) {
    available += extraCount
    // Its usability is unknown, so it can no longer be said that nothing is usable.
    if (usableNow === false) usableNow = undefined
  }
  if (!Number.isFinite(available) || available <= 0) return null
  return { available, ...(usableNow === undefined ? {} : { usableNow }), expiresAt }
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

export function normalizeCodexResets(json: unknown): LimitResets | null {
  const count = num(obj(obj(json)?.rate_limit_reset_credits)?.available_count)
  return count !== null && count > 0 ? { available: count, expiresAt: null } : null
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
const CLAUDE_MIN_GAP_MS = 60_000
const CLAUDE_RETRY_BASE_MS = 60_000
const CLAUDE_RETRY_MAX_MS = 15 * 60_000
const CLAUDE_TRANSIENT_BACKOFF_MS = 30_000
const CLAUDE_CACHE_FILENAME = 'claude-usage-cache.json'

// The OAuth usage endpoint rate-limits clients other than Claude Code much more aggressively,
// and reports limit-reset eligibility only to a recent Claude Code CLI.
const CLAUDE_FALLBACK_VERSION = '2.1.329'
let claudeUserAgentMemo: Promise<string> | null = null

function claudeUserAgent(): Promise<string> {
  return (claudeUserAgentMemo ??= new Promise<string>((resolve, reject) =>
    execFile('claude', ['--version'], { env: agentEnv(), timeout: 3_000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
  )
    .then((out) => parseCliVersion('claude', out))
    .catch(() => null)
    .then((version) => `claude-cli/${version ?? CLAUDE_FALLBACK_VERSION} (external, cli)`))
}

/** Seeds the memoised User-Agent (for tests); pass `undefined` to detect it again. */
export function setClaudeUserAgentForTests(ua: string | undefined): void {
  claudeUserAgentMemo = ua === undefined ? null : Promise.resolve(ua)
}

type BackoffState = {
  nextAllowedAt: number
  consecutive429: number
  reason: 'rate-limit' | 'error'
}

const lastGoodClaude = new Map<string, ProviderUsage>()
const claudePassive = new Map<string, ProviderUsage>()
const claudeBackoff = new Map<string, BackoffState>()
const claudeLastCallAt = new Map<string, number>()

let cacheDirOverride: string | null | undefined = undefined
let claudeCacheLoaded = false
let claudeCacheLoading: Promise<void> | null = null
let claudeSaveTimer: ReturnType<typeof setTimeout> | null = null
let claudeSaveDirty = false

function claudeAccountKey(): string {
  try {
    return activeAccountId('claude') || 'default'
  } catch {
    return 'default'
  }
}

const refreshWindow = (w: UsageWindow | null, now: number): UsageWindow | null =>
  w && w.resetsAt !== null && w.resetsAt <= now ? { ...w, usedPercent: 0, resetsAt: null } : w

function formatAge(ageMs: number): string {
  const mins = Math.floor(Math.max(0, ageMs) / 60_000)
  if (mins < 1) return '<1 min ago'
  if (mins < 60) return `${mins} min ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs} hr ago`
  return `${Math.floor(hrs / 24)}d ago`
}

/** Parses HTTP Retry-After (seconds or HTTP-date); returns null when missing, <= 0, or invalid. */
export function parseRetryAfter(header: string | null | undefined, now = Date.now()): number | null {
  if (typeof header !== 'string') return null
  const trimmed = header.trim()
  if (!trimmed) return null
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed)
    return Number.isFinite(secs) && secs > 0 ? Math.round(secs * 1000) : null
  }
  const ts = Date.parse(trimmed)
  if (!Number.isFinite(ts)) return null
  const diff = ts - now
  return diff > 0 ? diff : null
}

function sanitizeWindow(v: unknown): UsageWindow | null {
  const o = obj(v)
  const used = o && num(o.usedPercent)
  if (!o || used === null) return null
  const resetsAt = o.resetsAt === null || o.resetsAt === undefined ? null : num(o.resetsAt)
  return { usedPercent: clamp(used), resetsAt }
}

function sanitizeResets(v: unknown): LimitResets | null {
  const o = obj(v)
  if (!o || typeof o.available !== 'number' || !Number.isFinite(o.available) || o.available <= 0) return null
  if (o.usableNow !== undefined && typeof o.usableNow !== 'boolean') return null
  if (o.expiresAt !== null && !(typeof o.expiresAt === 'number' && Number.isFinite(o.expiresAt))) return null
  return { available: o.available, ...(typeof o.usableNow === 'boolean' ? { usableNow: o.usableNow } : {}), expiresAt: o.expiresAt }
}

function sanitizeUsageForCache(u: ProviderUsage, source: 'api' | 'stream'): ProviderUsage {
  const resets = sanitizeResets(u.resets)
  return {
    provider: 'claude',
    status: 'ok',
    fiveHour: sanitizeWindow(u.fiveHour),
    weekly: sanitizeWindow(u.weekly),
    ...(typeof u.plan === 'string' && u.plan ? { plan: u.plan } : {}),
    source,
    fetchedAt: u.fetchedAt,
    ...(typeof u.accountLabel === 'string' && u.accountLabel ? { accountLabel: u.accountLabel } : {}),
    ...(resets ? { resets } : {})
  }
}

function parseCachedUsage(v: unknown, source: 'api' | 'stream'): ProviderUsage | null {
  const o = obj(v)
  const fetchedAt = o && num(o.fetchedAt)
  if (!o || fetchedAt === null) return null
  const fiveHour = sanitizeWindow(o.fiveHour)
  const weekly = sanitizeWindow(o.weekly)
  if (!fiveHour && !weekly) return null
  const resets = sanitizeResets(o.resets)
  return {
    provider: 'claude',
    status: 'ok',
    fiveHour,
    weekly,
    ...(typeof o.plan === 'string' && o.plan ? { plan: o.plan } : {}),
    source,
    fetchedAt,
    ...(typeof o.accountLabel === 'string' && o.accountLabel ? { accountLabel: o.accountLabel } : {}),
    ...(resets ? { resets } : {})
  }
}

async function resolveClaudeCacheFile(): Promise<string | null> {
  if (cacheDirOverride !== undefined) {
    return cacheDirOverride ? join(cacheDirOverride, CLAUDE_CACHE_FILENAME) : null
  }
  try {
    const mod = await import('electron')
    const dir = mod?.app?.getPath?.('userData')
    return typeof dir === 'string' && dir ? join(dir, CLAUDE_CACHE_FILENAME) : null
  } catch {
    return null
  }
}

async function ensureClaudeCacheLoaded(): Promise<void> {
  if (claudeCacheLoaded) return
  if (claudeCacheLoading) return claudeCacheLoading
  claudeCacheLoading = (async () => {
    try {
      const file = await resolveClaudeCacheFile()
      if (!file || !existsSync(file)) return
      const parsed = obj(JSON.parse(readFileSync(file, 'utf8')))
      const accounts = obj(parsed?.accounts)
      if (!accounts) return
      for (const [k, raw] of Object.entries(accounts)) {
        const entry = obj(raw)
        if (!entry) continue
        const api = parseCachedUsage(entry.api, 'api')
        if (api) {
          const cur = lastGoodClaude.get(k)
          if (!cur || api.fetchedAt > cur.fetchedAt) lastGoodClaude.set(k, api)
        }
        const passive = parseCachedUsage(entry.passive, 'stream')
        if (passive) {
          const cur = claudePassive.get(k)
          if (!cur) claudePassive.set(k, passive)
          else if (passive.fetchedAt > cur.fetchedAt) {
            claudePassive.set(k, {
              ...passive,
              fiveHour: passive.fiveHour ?? cur.fiveHour,
              weekly: passive.weekly ?? cur.weekly
            })
          } else {
            claudePassive.set(k, {
              ...cur,
              fiveHour: cur.fiveHour ?? passive.fiveHour,
              weekly: cur.weekly ?? passive.weekly
            })
          }
        }
      }
    } catch {
      /* corrupt or unreadable cache never breaks usage reading */
    } finally {
      claudeCacheLoaded = true
      claudeCacheLoading = null
    }
  })()
  return claudeCacheLoading
}

/** Persists any pending Claude usage cache updates immediately (used by debounce timer and tests). */
export async function flushClaudeUsageCache(): Promise<void> {
  if (claudeSaveTimer) {
    clearTimeout(claudeSaveTimer)
    claudeSaveTimer = null
  }
  if (!claudeSaveDirty) return
  claudeSaveDirty = false
  try {
    await ensureClaudeCacheLoaded()
    const file = await resolveClaudeCacheFile()
    if (!file) return
    const accounts: Record<string, { api?: ProviderUsage; passive?: ProviderUsage }> = {}
    for (const [k, v] of lastGoodClaude) {
      accounts[k] = { ...accounts[k], api: sanitizeUsageForCache(v, 'api') }
    }
    for (const [k, v] of claudePassive) {
      accounts[k] = { ...accounts[k], passive: sanitizeUsageForCache(v, 'stream') }
    }
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ version: 1, accounts }), 'utf8')
  } catch {
    /* ignore cache write errors */
  }
}

function scheduleSaveClaudeCache(): void {
  claudeSaveDirty = true
  if (claudeSaveTimer) return
  claudeSaveTimer = setTimeout(() => {
    claudeSaveTimer = null
    void flushClaudeUsageCache()
  }, 250)
  claudeSaveTimer.unref?.()
}

/** Overrides the Claude usage cache directory (for tests); pass `undefined` to restore Electron userData lookup. */
export function configureUsageCache(dir: string | null | undefined): void {
  cacheDirOverride = dir
  claudeCacheLoaded = false
  claudeCacheLoading = null
}

/** Clears all in-memory Claude backoff, rate-limit, and usage cache state (for tests). */
export function resetClaudeUsageState(): void {
  if (claudeSaveTimer) {
    clearTimeout(claudeSaveTimer)
    claudeSaveTimer = null
  }
  claudeSaveDirty = false
  claudeCacheLoaded = false
  claudeCacheLoading = null
  lastGoodClaude.clear()
  claudePassive.clear()
  claudeBackoff.clear()
  claudeLastCallAt.clear()
  invalidateUsageCache()
}

const toPercent = (u: number): number => Math.round(clamp(u <= 1 ? u * 100 : u) * 100) / 100

/**
 * Records a `rate_limit_event.rate_limit_info` payload emitted by Claude Code `stream-json`
 * into the per-account passive snapshot.
 */
export function recordClaudeRateLimitEvent(info: unknown, accountKey?: string, now = Date.now()): void {
  const o = obj(info)
  if (!o) return
  const key = accountKey || claudeAccountKey()

  type Update = { target: 'fiveHour' | 'weekly'; utilization: number | null; resetsAt: number | null; rejected: boolean }
  const updates: Update[] = []
  const parseReset = (v: unknown): number | null => {
    const s = num(v)
    return s !== null ? s * 1000 : null
  }

  const uw = obj(o.unifiedWindows)
  if (uw) {
    for (const [src, target] of [['five_hour', 'fiveHour'], ['seven_day', 'weekly']] as const) {
      const w = obj(uw[src])
      if (!w) continue
      updates.push({
        target,
        utilization: num(w.utilization),
        resetsAt: parseReset(w.resetsAt ?? o.resetsAt),
        rejected: (w.status ?? o.status) === 'rejected'
      })
    }
  }

  const topTarget = o.rateLimitType === 'five_hour' ? 'fiveHour' : o.rateLimitType === 'seven_day' ? 'weekly' : null
  if (topTarget) {
    updates.push({
      target: topTarget,
      utilization: num(o.utilization),
      resetsAt: parseReset(o.resetsAt),
      rejected: o.status === 'rejected'
    })
  }

  if (!updates.length) return

  const prev = claudePassive.get(key)
  // Windows this event omits are carried forward, unless a newer API reading supersedes them. API windows are
  // not copied here: freshestClaudeSnapshot fills them in at read time, so they still expire.
  const api = lastGoodClaude.get(key)
  const newerApi = api && prev && api.fetchedAt > prev.fetchedAt ? api : null
  let fiveHour = newerApi?.fiveHour ? null : refreshWindow(prev?.fiveHour ?? null, now)
  let weekly = newerApi?.weekly ? null : refreshWindow(prev?.weekly ?? null, now)
  let changed = false

  for (const u of updates) {
    // For a window this event updates, a newer API reading supplies any value the event leaves out.
    const cur = (u.target === 'fiveHour' ? fiveHour : weekly) ?? refreshWindow(newerApi?.[u.target] ?? null, now)
    let usedPercent: number | null = null
    if (u.utilization !== null) usedPercent = toPercent(u.utilization)
    else if (u.rejected) usedPercent = 100
    else if (cur) usedPercent = cur.usedPercent
    if (usedPercent === null) continue

    const nextResetsAt = u.resetsAt !== null ? u.resetsAt : (cur?.resetsAt ?? null)
    const nextWin: UsageWindow =
      nextResetsAt !== null && nextResetsAt <= now
        ? { usedPercent: 0, resetsAt: null }
        : { usedPercent, resetsAt: nextResetsAt }
    if (u.target === 'fiveHour') fiveHour = nextWin
    else weekly = nextWin
    changed = true
  }

  if (!changed) return

  claudePassive.set(key, {
    provider: 'claude',
    status: 'ok',
    fiveHour,
    weekly,
    source: 'stream',
    fetchedAt: now
  })
  scheduleSaveClaudeCache()
  patchCachedClaudeUsage(key, now)
}

/** Shows a stream reading without waiting for the TTL, and without refetching the other providers. */
function patchCachedClaudeUsage(key: string, now: number): void {
  if (!cache || key !== claudeAccountKey()) return
  const cached = cache.value.claude
  if (cached.status !== 'ok' && cached.status !== 'unavailable') return
  cache.value = { ...cache.value, claude: claudeFallback(cached, key, cached.plan, now, 'fresh') }
}

/** The newer of the API and stream snapshots, with a window it lacks filled from the other unless expired. */
function freshestClaudeSnapshot(key: string, now: number): ProviderUsage | null {
  const api = lastGoodClaude.get(key)
  const passive = claudePassive.get(key)
  if (!api) return passive ?? null
  if (!passive) return api
  const [newer, older] = passive.fetchedAt >= api.fetchedAt ? [passive, api] : [api, passive]
  const unexpired = (w: UsageWindow | null) => (w && (w.resetsAt === null || w.resetsAt > now) ? w : null)
  return {
    ...newer,
    fiveHour: newer.fiveHour ?? unexpired(older.fiveHour),
    weekly: newer.weekly ?? unexpired(older.weekly)
  }
}

function claudeFallback(
  out: ProviderUsage,
  key: string,
  plan: string | undefined,
  now: number,
  reason: 'rate-limit' | 'error' | 'fresh' | 'stale',
  retryAt?: number
): ProviderUsage {
  const snapshot = freshestClaudeSnapshot(key, now)
  if (snapshot) {
    // Only the API reports resets, so they come from its last reading even when the stream snapshot is newer.
    const { resets: _, ...freshest } = snapshot
    const resets = lastGoodClaude.get(key)?.resets
    const liveResets = resets && (resets.expiresAt === null || resets.expiresAt > now) ? resets : null
    const age = now - freshest.fetchedAt
    const message =
      reason === 'stale'
        ? STALE_HINT
        : reason === 'rate-limit'
          ? `Rate limited by Anthropic, showing data from ${formatAge(age)}`
          : reason === 'error' || age >= CLAUDE_MIN_GAP_MS
            ? `Updated ${formatAge(age)}`
            : undefined
    const resolvedPlan = plan ?? freshest.plan
    return {
      ...freshest,
      provider: 'claude',
      status: 'ok',
      fiveHour: refreshWindow(freshest.fiveHour, now),
      weekly: refreshWindow(freshest.weekly, now),
      ...(resolvedPlan ? { plan: resolvedPlan } : {}),
      ...(out.accountLabel ? { accountLabel: out.accountLabel } : {}),
      ...(liveResets ? { resets: liveResets } : {}),
      ...(message ? { message } : {})
    }
  }
  if (reason === 'stale') return { ...out, status: 'unavailable', plan, message: STALE_HINT }
  const secs = Math.max(1, Math.ceil(((retryAt ?? now + CLAUDE_RETRY_BASE_MS) - now) / 1000))
  const message =
    reason === 'rate-limit'
      ? `Usage temporarily rate-limited by Anthropic, retrying in ${secs}s`
      : `Usage temporarily unavailable, retrying in ${secs}s`
  return { ...out, status: 'unavailable', plan, message }
}

async function fetchClaude(): Promise<ProviderUsage> {
  await ensureClaudeCacheLoaded()
  const now = Date.now()
  const out = base('claude')
  const { creds } = await claudeCredentials(activeDir('claude'))
  const plan = creds && typeof creds.subscriptionType === 'string' ? creds.subscriptionType : undefined
  const key = claudeAccountKey()
  // Never renew the token ourselves: that would rotate the refresh token and break the CLI's login.
  const state = claudeTokenState(creds, now)
  if (state === 'missing') return { ...out, message: `Not logged in — log in in ${LOGIN_HINT}` }
  if (state === 'expired') return { ...out, message: `Login expired — log in again in ${LOGIN_HINT}` }
  if (state === 'stale') return claudeFallback(out, key, plan, now, 'stale')

  const backoff = claudeBackoff.get(key)
  if (backoff && now < backoff.nextAllowedAt) {
    return claudeFallback(out, key, plan, now, backoff.reason, backoff.nextAllowedAt)
  }

  const passive = claudePassive.get(key)
  const lastApi = lastGoodClaude.get(key)
  if (passive && now - passive.fetchedAt < CLAUDE_MIN_GAP_MS && (!lastApi || passive.fetchedAt >= lastApi.fetchedAt)) {
    return claudeFallback(out, key, plan, now, 'fresh')
  }

  const lastCallAt = claudeLastCallAt.get(key)
  if (lastCallAt !== undefined && now - lastCallAt < CLAUDE_MIN_GAP_MS) {
    return claudeFallback(out, key, plan, now, 'fresh')
  }

  const refreshable = typeof creds!.refreshToken === 'string' && creds!.refreshToken.length > 0
  try {
    const userAgent = await claudeUserAgent()
    const res = await fetch('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1', {
      headers: {
        Authorization: `Bearer ${creds!.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'Content-Type': 'application/json',
        'User-Agent': userAgent
      },
      signal: AbortSignal.timeout(8000)
    })
    if (res.status === 401 || res.status === 403) {
      return refreshable ? claudeFallback(out, key, plan, now, 'stale') : { ...out, message: `Login expired — log in again in ${LOGIN_HINT}` }
    }
    if (res.status === 429) {
      const consecutive429 = (backoff?.consecutive429 ?? 0) + 1
      const retryAfterMs = parseRetryAfter(res.headers?.get?.('retry-after'), now)
      const delayMs = retryAfterMs ?? Math.min(CLAUDE_RETRY_BASE_MS * 2 ** (consecutive429 - 1), CLAUDE_RETRY_MAX_MS)
      const nextAllowedAt = now + delayMs
      claudeLastCallAt.set(key, now)
      claudeBackoff.set(key, { nextAllowedAt, consecutive429, reason: 'rate-limit' })
      return claudeFallback(out, key, plan, now, 'rate-limit', nextAllowedAt)
    }
    if (res.status >= 500) {
      const nextAllowedAt = now + CLAUDE_TRANSIENT_BACKOFF_MS
      claudeBackoff.set(key, { nextAllowedAt, consecutive429: backoff?.consecutive429 ?? 0, reason: 'error' })
      return claudeFallback(out, key, plan, now, 'error', nextAllowedAt)
    }
    if (!res.ok) return { ...out, status: 'error', message: `HTTP ${res.status}` }
    const json: unknown = await res.json()
    const w = normalizeClaudeUsage(json)
    const resets = normalizeClaudeResets(json, now)
    const result: ProviderUsage = { ...out, status: 'ok', ...w, plan, source: 'api', fetchedAt: now, ...(resets ? { resets } : {}) }
    claudeLastCallAt.set(key, now)
    claudeBackoff.delete(key)
    lastGoodClaude.set(key, result)
    scheduleSaveClaudeCache()
    return result
  } catch {
    const nextAllowedAt = now + CLAUDE_TRANSIENT_BACKOFF_MS
    claudeBackoff.set(key, { nextAllowedAt, consecutive429: backoff?.consecutive429 ?? 0, reason: 'error' })
    return claudeFallback(out, key, plan, now, 'error', nextAllowedAt)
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
    const json: unknown = await res.json()
    const w = normalizeCodexApiUsage(json)
    if (!w.fiveHour && !w.weekly) return null
    const resets = normalizeCodexResets(json)
    return { ...base('codex'), status: 'ok', ...w, source: 'api', ...(resets ? { resets } : {}) }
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

/**
 * Parses `agy -p /usage --output-format json`. The Gemini group fills the main windows; the Claude group
 * ("Claude and GPT models") is a separate quota pool returned in `quotaGroups`.
 */
export function normalizeAgyUsage(json: unknown): Windows & { quotaGroups?: UsageQuotaGroup[] } {
  const o = obj(json)
  const groups: any[] = Array.isArray(o?.command?.data?.groups) ? o.command.data.groups : []
  const named = (g: any, re: RegExp) => typeof g?.name === 'string' && re.test(g.name)
  const toWin = (b: any): UsageWindow | null => {
    const rem = num(b?.remaining_fraction)
    if (rem === null) return null
    const t = typeof b?.reset_time === 'string' ? Date.parse(b.reset_time) : NaN
    // agy reports the Unix epoch for a window that has no pending reset.
    return { usedPercent: clamp((1 - rem) * 100), resetsAt: t > 0 ? t : null }
  }
  const windows = (group: any) => {
    const buckets: any[] = Array.isArray(group?.buckets) ? group.buckets : []
    return {
      fiveHour: toWin(buckets.find((b) => b?.window === '5h')),
      weekly: toWin(buckets.find((b) => b?.window === 'weekly'))
    }
  }
  const main = windows(groups.find((g) => named(g, /gemini models/i)) ?? groups.find((g) => !named(g, /claude/i)))
  const claude = windows(groups.find((g) => named(g, /claude/i)))
  if (!claude.fiveHour && !claude.weekly) return main
  return { ...main, quotaGroups: [{ id: 'claude', label: 'Claude (agy)', ...claude }] }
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
    if (!w.fiveHour && !w.weekly && !w.quotaGroups) return { ...out, message: 'No Antigravity usage data available' }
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
