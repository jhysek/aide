import type { AgentConfig } from '@shared/types'
import { ExhaustionTracker, failureExhaustionKey, type QuotaExhaustion } from '@shared/fallback'
import type { AgentResult } from './types'

export {
  AGY_CLAUDE_QUOTA_KEY, isAgyClaudeModel, agentExhaustionKeys, exhaustionKey, failureExhaustionKey, isExhausted, modelExhaustionKey,
  quotaExhaustedProviders, quotaExhaustedUntil, fallbackAgent, fallbackChain, nextFallbackIndex, nextUsableIndex, ExhaustionTracker,
  type ExhaustionLookup, type FallbackOptions, type QuotaExhaustion
} from '@shared/fallback'

const LIMIT_RE =
  /usage limit|rate[ _-]?limit|hit your (?:usage )?limit|limit reached|limit will reset|out of (?:credits|tokens)|quota|resource[ _-]?exhausted|\b429\b|too many requests/i

/** True when a failed run looks like it hit the provider's usage / rate limit. */
export function isUsageLimitError(
  res: Pick<AgentResult, 'isError' | 'cancelled' | 'errorMessage' | 'finalText'> & { rateLimited?: boolean; budgetRefused?: boolean }
): boolean {
  if (res.cancelled || !res.isError || res.budgetRefused || /aide_budget_exhausted|OpenRouter weekly budget/i.test(res.errorMessage ?? '')) return false
  if (res.rateLimited) return true
  // finalText is the agent's own prose on Codex, so only consult it when there is no error message.
  return LIMIT_RE.test(res.errorMessage || res.finalText || '')
}

const UNAVAILABLE_RE =
  /failed to start .*enoent|\benoent\b|execvp\(\) of '[^']+' failed:\s*no such file or directory|not logged in|not authenticated|authentication required|login required|please log ?in|unauthenticated/i

/** True when a fallback candidate is not installed or not signed in, so fallback can continue to the next provider. */
export function isUnavailableError(
  res: Pick<AgentResult, 'isError' | 'cancelled' | 'errorMessage' | 'finalText'> & { budgetRefused?: boolean }
): boolean {
  if (res.cancelled || !res.isError || res.budgetRefused) return false
  return UNAVAILABLE_RE.test(res.errorMessage || res.finalText || '')
}

const MODEL_UNAVAILABLE_RE =
  /model (?:\S+ )?(?:was |is )?not found|model [^\n]{0,80}does not exist|(?:not supported|unsupported)[^\n]{0,60}\bmodel\b|model (?:\S+ )?is (?:currently )?(?:not available|unavailable|not supported|unsupported)|model unavailable|do(?:es)? not have access to[^\n]{0,60}\bmodel\b|unknown model|invalid model|model_not_found|switch to an included model/i

/** True when only the requested model is unavailable (unknown, retired or not entitled), so another model may still work. */
export function isModelUnavailableError(
  res: Pick<AgentResult, 'isError' | 'cancelled' | 'errorMessage' | 'finalText'> & { budgetRefused?: boolean }
): boolean {
  if (res.cancelled || !res.isError || res.budgetRefused) return false
  return MODEL_UNAVAILABLE_RE.test(res.errorMessage || res.finalText || '')
}

export type FallbackFailure = { scope: 'provider' | 'model' | 'openrouter'; reason: string }

/** Classifies a failed run as a reason to move down the fallback chain, or null when it is a normal failure. */
export function classifyFallbackFailure(
  res: Parameters<typeof isUsageLimitError>[0] & { budgetRefused?: boolean }
): FallbackFailure | null {
  if (res.cancelled || !res.isError) return null
  if (res.budgetRefused || /aide_budget_exhausted|OpenRouter weekly budget/i.test(res.errorMessage ?? '')) {
    return { scope: 'openrouter', reason: 'OpenRouter budget is exhausted' }
  }
  if (isUsageLimitError(res)) return { scope: 'provider', reason: 'hit its usage limit' }
  if (isUnavailableError(res)) return { scope: 'provider', reason: 'is unavailable' }
  if (isModelUnavailableError(res)) return { scope: 'model', reason: 'model is unavailable' }
  return null
}

// ---------- reset times ----------

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const ISO_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/
const WALL_CLOCK_RE =
  /\breset(?:s|ting)?\s+(?:on\s+)?(?:at\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?m\b\.?)?(?:\s*\(([^)\n]+)\))?/gi
const DURATION_UNIT = '(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])'
const RELATIVE_RE = new RegExp(`\\b(?:in|after)\\s+((?:\\d+(?:\\.\\d+)?\\s*${DURATION_UNIT}[\\s,]*(?:and\\s+)?)+)`, 'i')
const DURATION_PART_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${DURATION_UNIT})`, 'gi')

function validTimeZone(tz: string | undefined): string | undefined {
  if (!tz) return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    return undefined
  }
}

function zoneParts(t: number, timeZone: string | undefined) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
  }).formatToParts(new Date(t))
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') % 24, minute: get('minute'), second: get('second') }
}

/** Milliseconds the zone's wall clock is ahead of UTC at instant `t`. */
function zoneOffset(t: number, timeZone: string | undefined): number {
  const p = zoneParts(t, timeZone)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000
}

/** Epoch ms of a wall-clock time in a zone (month is 0-based; day overflow rolls over). */
function zonedTime(year: number, month: number, day: number, hour: number, minute: number, timeZone: string | undefined): number {
  const wall = Date.UTC(year, month, day, hour, minute)
  const guess = wall - zoneOffset(wall, timeZone)
  return wall - zoneOffset(guess, timeZone)
}

function parseWallClock(message: string, now: number, timeZone: string | undefined): number | null {
  for (const m of message.matchAll(WALL_CLOCK_RE)) {
    const [, mon, dayStr, hourStr, minStr, ampm, zone] = m
    if (minStr === undefined && !ampm) continue
    let hour = Number(hourStr)
    const minute = minStr === undefined ? 0 : Number(minStr)
    if (minute > 59) continue
    if (ampm) {
      if (hour < 1 || hour > 12) continue
      hour = (hour % 12) + (ampm.toLowerCase() === 'p' ? 12 : 0)
    } else if (hour > 23) continue
    const tz = validTimeZone(zone?.trim()) ?? validTimeZone(timeZone)
    const today = zoneParts(now, tz)
    if (mon) {
      const month = MONTHS.indexOf(mon.toLowerCase().slice(0, 3))
      const day = Number(dayStr)
      if (day < 1 || day > 31) continue
      const at = zonedTime(today.year, month, day, hour, minute, tz)
      return at > now ? at : zonedTime(today.year + 1, month, day, hour, minute, tz)
    }
    const at = zonedTime(today.year, today.month - 1, today.day, hour, minute, tz)
    return at > now ? at : zonedTime(today.year, today.month - 1, today.day + 1, hour, minute, tz)
  }
  return null
}

function parseRelative(message: string, now: number): number | null {
  const m = RELATIVE_RE.exec(message)
  if (!m) return null
  let ms = 0
  for (const [, n, unit] of m[1].matchAll(DURATION_PART_RE)) {
    const u = unit.toLowerCase()
    const scale = u.startsWith('d') ? 86_400_000 : u.startsWith('h') ? 3_600_000 : u.startsWith('m') ? 60_000 : 1000
    ms += Number(n) * scale
  }
  return ms > 0 ? now + Math.ceil(ms) : null
}

/**
 * Reset time announced in a usage-limit message, or null when none is found:
 * an ISO date ("wait until 2026-12-01T00:00:00.000Z"), a wall-clock time — the next occurrence after `now` in the
 * zone named in parentheses, else `timeZone`, else the local zone ("resets 12:20pm (Europe/Prague)",
 * "resets Dec 3, 5pm") — or a relative duration ("Resets in 32m48s", "try again in 1h 5m", "in 45s").
 */
export function parseResetTime(message: string | null | undefined, now: number, timeZone?: string): number | null {
  if (!message) return null
  const iso = ISO_RE.exec(message)
  if (iso) {
    const t = Date.parse(iso[1])
    if (Number.isFinite(t)) return t
  }
  return parseWallClock(message, now, timeZone) ?? parseRelative(message, now)
}

/**
 * When an exhaustion caused by `failure` ends: the cached usage reset time of that quota pool, else the reset time
 * announced in the error, else null (unknown). A missing or unsupported model never expires.
 */
export function failureExpiry(
  failure: FallbackFailure,
  agent: Pick<AgentConfig, 'provider' | 'model'>,
  res: Pick<AgentResult, 'errorMessage' | 'finalText'>,
  quota: readonly QuotaExhaustion[],
  now: number
): number | null {
  if (failure.scope === 'model') return null
  const key = failureExhaustionKey(failure, agent)
  const cached = quota.find((q) => q.key === key && q.resetsAt !== null)?.resetsAt
  if (cached != null) return cached
  return parseResetTime(res.errorMessage || res.finalText, now)
}

// ---------- app-session memory ----------

/** Models found unavailable (unknown, retired, not on the plan) during this app session; skipped by every new chain. */
const sessionUnavailableModels = new Set<string>()

/** For tests: forgets models remembered as unavailable. */
export function resetSessionUnavailableModels(): void {
  sessionUnavailableModels.clear()
}

export function sessionUnavailableModelKeys(): string[] {
  return [...sessionUnavailableModels]
}

/** A tracker for one task/turn, seeded with the models already known to be unavailable in this app session. */
export function createExhaustionTracker(now = Date.now()): ExhaustionTracker {
  return new ExhaustionTracker(sessionUnavailableModels, now)
}

/**
 * Marks the failure's exhaustion key with its expiry and refreshes the tracker with the latest cached usage.
 * Model-scope failures are also remembered for the rest of the app session. Returns the expiry.
 */
export function recordFallbackFailure(
  tracker: ExhaustionTracker,
  failure: FallbackFailure,
  agent: Pick<AgentConfig, 'provider' | 'model'>,
  res: Pick<AgentResult, 'errorMessage' | 'finalText'>,
  quota: readonly QuotaExhaustion[] = [],
  now = Date.now()
): number | null {
  const key = failureExhaustionKey(failure, agent)
  const until = failureExpiry(failure, agent, res, quota, now)
  tracker.mark(key, until, now)
  if (failure.scope === 'model') sessionUnavailableModels.add(key)
  for (const q of quota) tracker.mark(q.key, q.resetsAt, now)
  return until
}
