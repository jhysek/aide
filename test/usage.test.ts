import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({
  userDataDir: '' as string,
  creds: { accessToken: 'test-token', refreshToken: 'refresh-token', expiresAt: Number.MAX_SAFE_INTEGER, subscriptionType: 'max' } as Record<string, unknown> | null
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? state.userDataDir : '') }
}))
const cli = vi.hoisted(() => ({
  claudeVersionOutput: null as string | null,
  versionCalls: [] as { timeout?: number }[]
}))
vi.mock('node:child_process', () => ({
  execFile: (cmd: string, args: string[], opts: { timeout?: number }, callback: (error: Error | null, stdout?: string) => void) => {
    if (cmd === 'claude' && args[0] === '--version') {
      cli.versionCalls.push(opts)
      if (cli.claudeVersionOutput !== null) return callback(null, cli.claudeVersionOutput)
    }
    callback(new Error('No keychain'))
  }
}))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    readFile: vi.fn(async (path: string, ...rest: unknown[]) => {
      if (String(path).endsWith('.credentials.json')) {
        if (!state.creds) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return JSON.stringify({ claudeAiOauth: state.creds })
      }
      if (String(path).endsWith('auth.json')) {
        return JSON.stringify({ tokens: { access_token: 'codex-test' } })
      }
      return (fs.readFile as any)(path, ...rest)
    })
  }
})

import {
  claudeTokenState,
  configureUsageCache,
  flushClaudeUsageCache,
  getSubscriptionUsage,
  normalizeAgyUsage,
  normalizeClaudeResets,
  normalizeClaudeUsage,
  normalizeCodexApiUsage,
  normalizeCodexRateLimits,
  normalizeCodexResets,
  parseRetryAfter,
  recordClaudeRateLimitEvent,
  resetClaudeUsageState,
  setClaudeUserAgentForTests
} from '../src/main/usage'
import { usage as systemUsage } from '../src/main/services/system'

describe('normalizeClaudeUsage', () => {
  it('maps windows, handles missing resets_at and clamps', () => {
    const w = normalizeClaudeUsage({
      five_hour: { utilization: 42.5, resets_at: '2026-01-01T10:00:00Z' },
      seven_day: { utilization: '130', resets_at: null }
    })
    expect(w.fiveHour).toEqual({ usedPercent: 42.5, resetsAt: Date.parse('2026-01-01T10:00:00Z') })
    expect(w.weekly).toEqual({ usedPercent: 100, resetsAt: null })
  })
})

describe('normalizeCodexApiUsage', () => {
  it('assigns windows by limit_window_seconds', () => {
    const w = normalizeCodexApiUsage(
      {
        plan_type: 'plus',
        rate_limit: {
          primary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: 2000 },
          secondary_window: { used_percent: 55, limit_window_seconds: 18000, reset_after_seconds: 60 }
        }
      },
      1_000_000
    )
    expect(w.plan).toBe('plus')
    expect(w.weekly?.usedPercent).toBe(10)
    expect(w.weekly?.resetsAt).toBe(2_000_000)
    expect(w.fiveHour?.usedPercent).toBe(55)
    expect(w.fiveHour?.resetsAt).toBe(1_060_000)
  })
})

describe('normalizeCodexRateLimits', () => {
  const ts = Date.parse('2026-01-01T00:00:00Z')
  it('anchors resets_in_seconds to the event timestamp', () => {
    const w = normalizeCodexRateLimits(
      { primary: { used_percent: 20, window_minutes: 300, resets_in_seconds: 3600 }, secondary: { used_percent: 5, window_minutes: 10080, resets_in_seconds: 86400 } },
      ts,
      ts + 1000
    )
    expect(w.fiveHour?.resetsAt).toBe(ts + 3_600_000)
    expect(w.weekly?.resetsAt).toBe(ts + 86_400_000)
  })
  it('shows rolled-over windows as 0%', () => {
    const w = normalizeCodexRateLimits({ primary: { used_percent: 80, window_minutes: 300, resets_in_seconds: 60 } }, ts, ts + 3_600_000)
    expect(w.fiveHour).toMatchObject({ usedPercent: 0, resetsAt: null })
    expect(w.weekly).toBeNull()
  })
})

describe('normalizeAgyUsage', () => {
  it('converts Gemini Models remaining_fraction buckets into usedPercent windows', () => {
    const w = normalizeAgyUsage({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.96, reset_time: '2026-11-27T08:54:14Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: '2026-11-20T13:54:14Z' }
              ]
            }
          ]
        }
      }
    })
    expect(w.fiveHour?.usedPercent).toBeCloseTo(15)
    expect(w.fiveHour?.resetsAt).toBe(Date.parse('2026-11-20T13:54:14Z'))
    expect(w.weekly?.usedPercent).toBeCloseTo(4)
    expect(w.weekly?.resetsAt).toBe(Date.parse('2026-11-27T08:54:14Z'))
  })
})

describe('normalizeAgyUsage Claude quota group', () => {
  const group = (name: string, fiveHour: number, weekly: number, fiveHourReset = '2026-11-27T12:00:00Z') => ({
    name,
    buckets: [
      { window: 'weekly', remaining_fraction: weekly, reset_time: '2026-12-03T00:00:00Z' },
      { window: '5h', remaining_fraction: fiveHour, reset_time: fiveHourReset }
    ]
  })
  const parse = (...groups: unknown[]) => normalizeAgyUsage({ command: { data: { groups } } })
  const gemini = group('Gemini Models', 0.9, 0.8)
  const claude = group('Claude and GPT models', 0.5, 0.25)

  it.each([
    ['Gemini first', [gemini, claude]],
    ['Claude first', [claude, gemini]],
    ['Claude first, unknown Gemini group name', [claude, { ...gemini, name: 'Google' }]]
  ])('separates the pools (%s)', (_, groups) => {
    const w = parse(...groups)
    expect(w.fiveHour?.usedPercent).toBeCloseTo(10)
    expect(w.weekly?.usedPercent).toBeCloseTo(20)
    expect(w.quotaGroups).toMatchObject([{ id: 'claude', label: 'Claude (agy)' }])
    expect(w.quotaGroups?.[0].fiveHour?.usedPercent).toBeCloseTo(50)
    expect(w.quotaGroups?.[0].weekly?.usedPercent).toBeCloseTo(75)
  })

  it('never uses a lone Claude group as the Gemini windows', () => {
    const w = parse(claude)
    expect(w.fiveHour).toBeNull()
    expect(w.weekly).toBeNull()
    expect(w.quotaGroups).toHaveLength(1)
  })

  it('omits quotaGroups without a Claude group or windows', () => {
    expect(parse(gemini)).not.toHaveProperty('quotaGroups')
    expect(parse(gemini, { name: 'Claude and GPT models', buckets: [] })).not.toHaveProperty('quotaGroups')
  })

  it('treats the epoch reset time as no pending reset', () => {
    const w = parse(gemini, group('Claude and GPT models', 0, 1, '1970-01-01T00:00:00Z'))
    expect(w.quotaGroups?.[0].fiveHour).toEqual({ usedPercent: 100, resetsAt: null })
  })
})

describe('garbage input', () => {
  it('returns nulls', () => {
    for (const g of [null, undefined, 'x', 5, [], {}]) {
      expect(normalizeClaudeUsage(g)).toEqual({ fiveHour: null, weekly: null })
      expect(normalizeCodexApiUsage(g)).toEqual({ fiveHour: null, weekly: null })
      expect(normalizeCodexRateLimits(g, 0)).toEqual({ fiveHour: null, weekly: null })
      expect(normalizeAgyUsage(g)).toEqual({ fiveHour: null, weekly: null })
      expect(normalizeClaudeResets(g)).toBeNull()
      expect(normalizeCodexResets(g)).toBeNull()
    }
  })
})

describe('normalizeClaudeResets', () => {
  const now = Date.parse('2026-06-01T00:00:00Z')
  const later = '2026-06-10T00:00:00Z'
  const claude = (grants: unknown) => normalizeClaudeResets({ cedar_ember: { grants } }, now)

  it('sums grants with resets left and reports the earliest expiry', () => {
    expect(claude([{ resets_left: 1, usable_now: true, ends_at: later }, { resets_left: 0, ends_at: '2026-06-02T00:00:00Z' }])).toEqual({
      available: 1,
      usableNow: true,
      expiresAt: Date.parse(later)
    })
    expect(claude([{ resets_left: 2, ends_at: later }, { resets_left: 1, ends_at: now / 1000 + 60 }])).toEqual({ available: 3, expiresAt: now + 60_000 })
    expect(claude([{ resets_left: 1, ends_at: now + 5000 }])).toEqual({ available: 1, expiresAt: now + 5000 })
  })

  it('ignores expired grants', () => {
    const expired = { resets_left: 1, usable_now: true, ends_at: '2026-05-01T00:00:00Z' }
    expect(claude([expired])).toBeNull()
    expect(claude([expired, { resets_left: 1, usable_now: false }])).toEqual({ available: 1, usableNow: false, expiresAt: null })
  })

  it('reports held but unusable resets', () => {
    expect(claude([{ resets_left: 1, usable_now: false, ends_at: later }])).toMatchObject({ available: 1, usableNow: false })
  })

  it('returns null for missing or garbage data', () => {
    for (const g of [{ cedar_ember: null }, { cedar_ember: 'x' }, { cedar_ember: {} }, { juniper_tide: null }]) {
      expect(normalizeClaudeResets(g, now)).toBeNull()
    }
    for (const grants of ['x', [null, 5, 'x', {}, { resets_left: 'many' }, { resets_left: -1 }]]) expect(claude(grants)).toBeNull()
  })

  it('adds juniper_tide availability', () => {
    expect(normalizeClaudeResets({ cedar_ember: {}, juniper_tide: { available: true } }, now)).toEqual({ available: 1, expiresAt: null })
    expect(normalizeClaudeResets({ cedar_ember: { grants: [{ resets_left: 1 }] }, juniper_tide: { available: 2 } }, now)).toMatchObject({ available: 3 })
  })
})

describe('normalizeCodexResets', () => {
  it('reads the available reset credit count', () => {
    expect(normalizeCodexResets({ rate_limit_reset_credits: { available_count: 2 } })).toEqual({ available: 2, expiresAt: null })
  })
  it('returns null for zero, missing or garbage counts', () => {
    for (const c of [{ available_count: 0 }, { available_count: 'x' }, {}, null, 'x']) {
      expect(normalizeCodexResets({ rate_limit_reset_credits: c })).toBeNull()
    }
  })
})

describe('claudeTokenState', () => {
  const now = 1_000_000
  it('classifies credentials', () => {
    expect(claudeTokenState(null, now)).toBe('missing')
    expect(claudeTokenState({}, now)).toBe('missing')
    expect(claudeTokenState({ accessToken: 't' }, now)).toBe('valid')
    expect(claudeTokenState({ accessToken: 't', expiresAt: now + 1 }, now)).toBe('valid')
    expect(claudeTokenState({ accessToken: 't', expiresAt: now - 1, refreshToken: 'r' }, now)).toBe('stale')
    expect(claudeTokenState({ accessToken: 't', expiresAt: now - 1 }, now)).toBe('expired')
    expect(claudeTokenState({ accessToken: 't', expiresAt: now - 1, refreshToken: '' }, now)).toBe('expired')
  })
})

describe('Claude 429 backoff, fallback, passive capture, and cache persistence', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'aide-usage-'))
    state.userDataDir = tmpDir
    state.creds = { accessToken: 'test-token', refreshToken: 'refresh-token', expiresAt: Number.MAX_SAFE_INTEGER, subscriptionType: 'max' }
    configureUsageCache(undefined)
    resetClaudeUsageState()
  })

  afterEach(() => {
    resetClaudeUsageState()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  const makeFetch = (claudeHandler: () => Promise<any> | any) =>
    vi.fn(async (url: string) => {
      if (String(url).includes('anthropic')) return claudeHandler()
      return { ok: true, status: 200, json: async () => ({ rate_limit: { primary_window: { used_percent: 10 } } }) }
    })

  it('parses Retry-After seconds and HTTP dates, returning null for missing/0/invalid', () => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    expect(parseRetryAfter(null, now)).toBeNull()
    expect(parseRetryAfter('', now)).toBeNull()
    expect(parseRetryAfter('0', now)).toBeNull()
    expect(parseRetryAfter('-10', now)).toBeNull()
    expect(parseRetryAfter('invalid', now)).toBeNull()
    expect(parseRetryAfter('120', now)).toBe(120_000)
    expect(parseRetryAfter('Mon, 01 Jun 2026 12:02:00 GMT', now)).toBe(120_000)
    expect(parseRetryAfter('Mon, 01 Jun 2026 11:59:00 GMT', now)).toBeNull()
  })

  it('honours Retry-After: 120 on 429, blocks fetches during backoff, and serves last good data as ok', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    let mode: 'ok' | '429' | 'ok2' = 'ok'
    const fetchMock = makeFetch(() => {
      if (mode === 'ok') return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 32 }, seven_day: { utilization: 14 } }) }
      if (mode === '429') return { ok: false, status: 429, headers: new Headers({ 'retry-after': '120' }) }
      return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 40 }, seven_day: { utilization: 15 } }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    const anthropicCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('anthropic')).length

    const first = await getSubscriptionUsage()
    expect(first.claude).toMatchObject({ status: 'ok', source: 'api', fiveHour: { usedPercent: 32 }, weekly: { usedPercent: 14 } })
    expect(anthropicCalls()).toBe(1)

    now += 65_000
    mode = '429'
    const limited = await getSubscriptionUsage({ force: true })
    expect(anthropicCalls()).toBe(2)
    expect(limited.claude.status).toBe('ok')
    expect(limited.claude.fiveHour?.usedPercent).toBe(32)
    expect(limited.claude.message).not.toContain('HTTP 429')
    expect(limited.claude.message).toMatch(/Rate limited by Anthropic/i)

    now += 119_000
    const stillBlocked = await getSubscriptionUsage({ force: true })
    expect(anthropicCalls()).toBe(2)
    expect(stillBlocked.claude.status).toBe('ok')
    expect(stillBlocked.claude.message).not.toContain('HTTP 429')

    now += 1_000
    mode = 'ok2'
    const recovered = await getSubscriptionUsage({ force: true })
    expect(anthropicCalls()).toBe(3)
    expect(recovered.claude).toMatchObject({ status: 'ok', source: 'api', fiveHour: { usedPercent: 40 }, weekly: { usedPercent: 15 } })
    expect(recovered.claude.message).toBeUndefined()
  })

  it('returns status unavailable (never error or HTTP 429) when 429 happens with no prior data', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetchMock = makeFetch(() => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '90' }) }))
    vi.stubGlobal('fetch', fetchMock)

    const res = await getSubscriptionUsage()
    expect(res.claude.status).toBe('unavailable')
    expect(res.claude.message).toMatch(/rate-limited.*retrying in 90s/i)
    expect(res.claude.message).not.toContain('HTTP 429')
  })

  it('uses exponential backoff (60s doubling, capped at 15 min) when Retry-After is missing or 0', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let retryHeader: string | null = '0'
    const fetchMock = makeFetch(() => ({
      ok: false,
      status: 429,
      headers: retryHeader !== null ? new Headers({ 'retry-after': retryHeader }) : new Headers()
    }))
    vi.stubGlobal('fetch', fetchMock)
    const anthropicCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('anthropic')).length

    // Expected delays: 60s, 120s, 240s, 480s, 900s (capped at 15m), 900s
    const expectedDelays = [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]
    for (let i = 0; i < expectedDelays.length; i++) {
      retryHeader = i % 2 === 0 ? '0' : null
      await getSubscriptionUsage({ force: true })
      expect(anthropicCalls()).toBe(i + 1)
      now += expectedDelays[i] - 1
      await getSubscriptionUsage({ force: true })
      expect(anthropicCalls()).toBe(i + 1)
      now += 1
    }
  })

  it('uses a fixed 30s backoff without exponential growth for 5xx and network errors', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let mode: '502' | 'throw' = '502'
    const fetchMock = makeFetch(() => {
      if (mode === '502') return { ok: false, status: 502 }
      throw new Error('ECONNRESET')
    })
    vi.stubGlobal('fetch', fetchMock)
    const anthropicCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('anthropic')).length

    const first = await getSubscriptionUsage()
    expect(first.claude.status).toBe('unavailable')
    expect(first.claude.message).toMatch(/retrying in 30s/i)
    expect(anthropicCalls()).toBe(1)

    now += 29_999
    await getSubscriptionUsage({ force: true })
    expect(anthropicCalls()).toBe(1)

    now += 1
    mode = 'throw'
    await getSubscriptionUsage({ force: true })
    expect(anthropicCalls()).toBe(2)

    now += 30_000
    await getSubscriptionUsage({ force: true })
    expect(anthropicCalls()).toBe(3)
  })

  it('normalizes recordClaudeRateLimitEvent windows, fractions, rejected fallback, past resets, and ignored types', async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const futureSec = Math.floor((now + 3600_000) / 1000)
    const futureWeekSec = Math.floor((now + 86400_000) / 1000)
    const pastSec = Math.floor((now - 5000) / 1000)

    state.creds = { accessToken: 't', refreshToken: 'r', expiresAt: now - 1 }

    // Ignored types alone should not create a snapshot
    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'overage', utilization: 0.5, resetsAt: futureSec }, 'claude-default', now)
    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'seven_day_opus', utilization: 0.5, resetsAt: futureSec }, 'claude-default', now)
    expect((await getSubscriptionUsage({ force: true })).claude).toMatchObject({ status: 'unavailable' })

    // Real unifiedWindows shape (0-1 fractions, unix seconds)
    recordClaudeRateLimitEvent(
      {
        status: 'allowed',
        rateLimitType: 'five_hour',
        resetsAt: futureSec,
        unifiedWindows: {
          five_hour: { utilization: 0.11, resetsAt: futureSec, status: 'allowed' },
          seven_day: { utilization: 0.29, resetsAt: futureWeekSec, status: 'allowed' }
        }
      },
      'claude-default',
      now
    )

    // Missing utilization preserves previous value and updates resetsAt
    const nextResetSec = futureSec + 600
    recordClaudeRateLimitEvent({ status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: nextResetSec }, 'claude-default', now + 1000)
    // Ignored seven_day_sonnet leaves weekly at 29%
    recordClaudeRateLimitEvent({ status: 'rejected', rateLimitType: 'seven_day_sonnet', resetsAt: futureWeekSec }, 'claude-default', now + 1500)

    now += 1500
    const mid = await getSubscriptionUsage({ force: true })
    expect(mid.claude).toMatchObject({
      status: 'ok',
      source: 'stream',
      fiveHour: { usedPercent: 11, resetsAt: nextResetSec * 1000 },
      weekly: { usedPercent: 29, resetsAt: futureWeekSec * 1000 }
    })

    // Rejected with known window and no utilization sets usedPercent 100; past resetsAt resets window to 0% and null
    recordClaudeRateLimitEvent({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: futureWeekSec }, 'claude-default', now + 1000)
    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.8, resetsAt: pastSec }, 'claude-default', now + 2000)

    now += 2000
    const after = await getSubscriptionUsage({ force: true })
    expect(after.claude).toMatchObject({
      status: 'ok',
      source: 'stream',
      fiveHour: { usedPercent: 0, resetsAt: null },
      weekly: { usedPercent: 100, resetsAt: futureWeekSec * 1000 }
    })
  })

  it('picks the newer of API and passive snapshot and skips API when passive is fresh (<60s)', async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const futureSec = Math.floor((now + 3600_000) / 1000)
    const futureWeekSec = Math.floor((now + 86400_000) / 1000)

    const fetchMock = makeFetch(() => ({
      ok: true,
      status: 200,
      json: async () => ({
        five_hour: { utilization: 20, resets_at: new Date(futureSec * 1000).toISOString() },
        seven_day: { utilization: 10, resets_at: new Date(futureWeekSec * 1000).toISOString() }
      })
    }))
    vi.stubGlobal('fetch', fetchMock)
    const anthropicCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('anthropic')).length

    const apiFirst = await getSubscriptionUsage()
    expect(apiFirst.claude).toMatchObject({ status: 'ok', source: 'api', fiveHour: { usedPercent: 20 } })
    expect(anthropicCalls()).toBe(1)

    // Newer passive snapshot within 60s skips the API call entirely
    now += 70_000
    recordClaudeRateLimitEvent(
      {
        status: 'allowed',
        unifiedWindows: {
          five_hour: { utilization: 0.45, resetsAt: futureSec },
          seven_day: { utilization: 0.12, resetsAt: futureWeekSec }
        }
      },
      'claude-default',
      now - 10_000
    )
    const fromPassive = await getSubscriptionUsage({ force: true })
    expect(anthropicCalls()).toBe(1)
    expect(fromPassive.claude).toMatchObject({
      status: 'ok',
      source: 'stream',
      fiveHour: { usedPercent: 45, resetsAt: futureSec * 1000 },
      weekly: { usedPercent: 12, resetsAt: futureWeekSec * 1000 }
    })

    // Once passive snapshot ages past 60s and API returns 429, fallback picks the newer passive snapshot
    now += 60_000
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes('anthropic')
        ? { ok: false, status: 429, headers: new Headers({ 'retry-after': '120' }) }
        : { ok: true, status: 200, json: async () => ({}) }
    )
    const limited = await getSubscriptionUsage({ force: true })
    expect(anthropicCalls()).toBe(2)
    expect(limited.claude).toMatchObject({ status: 'ok', source: 'stream', fiveHour: { usedPercent: 45 } })
    expect(limited.claude.message).toMatch(/Rate limited by Anthropic/i)
  })

  it('persists last good API and passive data without tokens, loads lazily, and ignores corrupt files', async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const futureSec = Math.floor((now + 3600_000) / 1000)
    const fetchMock = makeFetch(() => ({
      ok: true,
      status: 200,
      json: async () => ({ five_hour: { utilization: 55, resets_at: new Date(futureSec * 1000).toISOString() } })
    }))
    vi.stubGlobal('fetch', fetchMock)

    await getSubscriptionUsage()
    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.33, resetsAt: futureSec + 3600 }, 'claude-default', now + 5000)
    await flushClaudeUsageCache()

    const cachePath = join(tmpDir, 'claude-usage-cache.json')
    const raw = readFileSync(cachePath, 'utf8')
    expect(raw).not.toContain('test-token')
    expect(raw).not.toContain('refresh-token')
    const parsed = JSON.parse(raw)
    expect(parsed.accounts['claude-default'].api.fiveHour.usedPercent).toBe(55)
    expect(parsed.accounts['claude-default'].passive.weekly.usedPercent).toBe(33)

    // Simulate app restart: clear in-memory state, return 429 on API, and verify lazy reload serves persisted passive snapshot
    resetClaudeUsageState()
    now += 10_000
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes('anthropic')
        ? { ok: false, status: 429, headers: new Headers() }
        : { ok: true, status: 200, json: async () => ({}) }
    )
    const reloaded = await getSubscriptionUsage()
    expect(reloaded.claude).toMatchObject({ status: 'ok', source: 'stream', weekly: { usedPercent: 33 } })

    // Corrupt cache file never breaks usage reading
    resetClaudeUsageState()
    writeFileSync(cachePath, '{not-json', 'utf8')
    const afterCorrupt = await getSubscriptionUsage()
    expect(afterCorrupt.claude.status).toBe('unavailable')
  })

  const sentUserAgents = (fetchMock: ReturnType<typeof vi.fn>) =>
    (fetchMock.mock.calls as unknown as [string, { headers: Record<string, string> }][])
      .filter(([u]) => u.includes('anthropic'))
      .map(([, init]) => init.headers['User-Agent'])

  it.each([
    ['2.3.4 (Claude Code)\n', 'claude-cli/2.3.4 (external, cli)'],
    ['unexpected output', 'claude-cli/2.1.329 (external, cli)'],
    [null, 'claude-cli/2.1.329 (external, cli)']
  ])('sends a Claude Code User-Agent, detected once per process (CLI output %j)', async (output, expected) => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    setClaudeUserAgentForTests(undefined)
    cli.claudeVersionOutput = output
    cli.versionCalls.length = 0
    const fetchMock = makeFetch(() => ({ ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10 } }) }))
    vi.stubGlobal('fetch', fetchMock)

    await getSubscriptionUsage()
    now += 61_000
    await getSubscriptionUsage()

    expect(sentUserAgents(fetchMock)).toEqual([expected, expected])
    expect(cli.versionCalls).toHaveLength(1)
    expect(cli.versionCalls[0].timeout).toBe(3000)
    cli.claudeVersionOutput = null
    setClaudeUserAgentForTests(undefined)
  })

  it('fills the window a newer stream-only event lacks from the API snapshot, unless it expired', async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fiveHourReset = now + 3_600_000
    const weeklyReset = now + 86_400_000
    const fetchMock = makeFetch(() => ({
      ok: true,
      status: 200,
      json: async () => ({
        five_hour: { utilization: 20, resets_at: new Date(fiveHourReset).toISOString() },
        seven_day: { utilization: 10, resets_at: new Date(weeklyReset).toISOString() }
      })
    }))
    vi.stubGlobal('fetch', fetchMock)
    await getSubscriptionUsage()

    now += 70_000
    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.45, resetsAt: weeklyReset / 1000 + 3600 }, 'claude-default', now)
    const merged = await getSubscriptionUsage({ force: true })
    expect(merged.claude).toMatchObject({
      status: 'ok',
      source: 'stream',
      fiveHour: { usedPercent: 45 },
      weekly: { usedPercent: 10, resetsAt: weeklyReset }
    })

    now = weeklyReset + 1
    fetchMock.mockImplementation(async () => ({ ok: false, status: 429, headers: new Headers() }) as any)
    const expired = await getSubscriptionUsage({ force: true })
    expect(expired.claude).toMatchObject({ status: 'ok', source: 'stream', fiveHour: { usedPercent: 45 }, weekly: null })
  })

  it('does not let an older stream window override a newer API reading after a partial event', async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const resetsAt = now / 1000 + 86_400
    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.2, resetsAt }, 'claude-default', now)
    vi.stubGlobal('fetch', makeFetch(() => ({ ok: true, status: 200, json: async () => ({ seven_day: { utilization: 40 } }) })))

    now += 70_000
    expect((await getSubscriptionUsage()).claude.weekly?.usedPercent).toBe(40)

    now += 1_000
    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.5, resetsAt }, 'claude-default', now)
    expect((await getSubscriptionUsage()).claude).toMatchObject({ fiveHour: { usedPercent: 50 }, weekly: { usedPercent: 40 } })
  })

  it('never copies API windows into the stream snapshot, so they still expire after later partial events', async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fiveHourReset = now + 86_400_000
    const weeklyReset = now + 3_600_000
    const fiveHourEvent = (utilization?: number) =>
      recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization, resetsAt: fiveHourReset / 1000 }, 'claude-default', now)
    const fetchMock = makeFetch(() => ({
      ok: true,
      status: 200,
      json: async () => ({ five_hour: { utilization: 20 }, seven_day: { utilization: 40, resets_at: new Date(weeklyReset).toISOString() } })
    }))
    vi.stubGlobal('fetch', fetchMock)

    fiveHourEvent(0.1)
    now += 70_000
    await getSubscriptionUsage()
    now += 1_000
    // An updated window without utilization takes it from the newer API reading.
    fiveHourEvent()
    expect((await getSubscriptionUsage()).claude).toMatchObject({ fiveHour: { usedPercent: 20 }, weekly: { usedPercent: 40 } })

    now = weeklyReset + 1
    fiveHourEvent(0.5)
    fetchMock.mockImplementation(async () => ({ ok: false, status: 429, headers: new Headers() }) as any)
    expect((await getSubscriptionUsage({ force: true })).claude).toMatchObject({ fiveHour: { usedPercent: 50 }, weekly: null })

    await flushClaudeUsageCache()
    const stored = JSON.parse(readFileSync(join(tmpDir, 'claude-usage-cache.json'), 'utf8'))
    expect(stored.accounts['claude-default'].passive.weekly).toBeNull()
  })

  it('patches the cached Claude entry on a stream event for the active account without refetching', async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const resetsAt = now / 1000 + 3600
    const fetchMock = makeFetch(() => ({ ok: true, status: 200, json: async () => ({ five_hour: { utilization: 20 }, seven_day: { utilization: 10 } }) }))
    vi.stubGlobal('fetch', fetchMock)
    const first = await getSubscriptionUsage()
    const fetches = fetchMock.mock.calls.length

    now += 5_000
    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.9, resetsAt }, 'other-account', now)
    expect(await getSubscriptionUsage()).toBe(first)

    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.6, resetsAt }, 'claude-default', now)
    const patched = await getSubscriptionUsage()
    expect(patched.claude).toMatchObject({ status: 'ok', source: 'stream', plan: 'max', fiveHour: { usedPercent: 60 }, weekly: { usedPercent: 10 } })
    expect(patched.claude.message).toBeUndefined()
    expect(patched.codex).toBe(first.codex)
    expect(patched.gemini).toBe(first.gemini)
    expect(patched.cursor).toBe(first.cursor)
    expect(fetchMock).toHaveBeenCalledTimes(fetches)
  })

  it('requests Claude resets in the single usage call and attaches Claude and Codex resets', async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const expiresAt = now + 3_600_000
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () =>
        url.includes('anthropic')
          ? { five_hour: { utilization: 10 }, cedar_ember: { grants: [{ resets_left: 1, usable_now: true, ends_at: new Date(expiresAt).toISOString() }] } }
          : { rate_limit: { primary_window: { used_percent: 10 } }, rate_limit_reset_credits: { available_count: 2 } }
    }))
    vi.stubGlobal('fetch', fetchMock)

    const res = await getSubscriptionUsage()
    expect(res.claude.resets).toEqual({ available: 1, usableNow: true, expiresAt })
    expect(res.codex.resets).toEqual({ available: 2, expiresAt: null })
    expect(fetchMock.mock.calls.map(([u]) => u).sort()).toEqual([
      'https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1',
      'https://chatgpt.com/backend-api/wham/usage'
    ])
    expect(fetchMock.mock.calls.every(([, init]) => !init?.method)).toBe(true)

    // A newer stream snapshot keeps the resets of the last API reading, also across an app restart.
    now += 70_000
    recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.5 }, 'claude-default', now)
    expect((await getSubscriptionUsage({ force: true })).claude).toMatchObject({ source: 'stream', resets: { available: 1 } })
    await flushClaudeUsageCache()
    resetClaudeUsageState()
    expect((await getSubscriptionUsage()).claude).toMatchObject({ source: 'stream', resets: { available: 1, usableNow: true, expiresAt } })

    // Expired resets are dropped from fallback snapshots.
    now = expiresAt
    fetchMock.mockImplementation(async () => ({ ok: false, status: 429, headers: new Headers() }) as any)
    const expired = (await getSubscriptionUsage({ force: true })).claude
    expect(expired.status).toBe('ok')
    expect(expired).not.toHaveProperty('resets')
  })

  it('system.usage passes minAge 30000 when force is set', async () => {
    let now = 100_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetchMock = makeFetch(() => ({ ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10 } }) }))
    vi.stubGlobal('fetch', fetchMock)

    const first = await systemUsage()
    now += 15_000
    const second = await systemUsage({ force: true })
    expect(second).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
