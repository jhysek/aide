import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({ execFile: (_cmd: string, _args: string[], _opts: unknown, callback: (error: Error) => void) => callback(new Error('No keychain')) }))
vi.mock('node:fs/promises', async (original) => ({
  ...await original<typeof import('node:fs/promises')>(),
  readFile: vi.fn(async (path: string) => path.includes('.credentials.json')
    ? JSON.stringify({ claudeAiOauth: { accessToken: 'test' } })
    : JSON.stringify({ tokens: { access_token: 'test' } }))
}))

import { getSubscriptionUsage, resetClaudeUsageState } from '../src/main/usage'

afterEach(() => {
  resetClaudeUsageState()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('subscription usage cache', () => {
  it('limits remote forced refreshes while preserving the normal TTL and Claude 60s OAuth gap', async () => {
    let now = 100_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url.includes('anthropic')
        ? { five_hour: { utilization: 25 } }
        : { rate_limit: { primary_window: { used_percent: 50 } } }
    }))
    vi.stubGlobal('fetch', fetchMock)
    const count = (needle: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(needle)).length

    const first = await getSubscriptionUsage()
    expect(count('anthropic')).toBe(1)
    expect(count('chatgpt')).toBe(1)
    now += 29_999
    expect(await getSubscriptionUsage({ force: true, minAge: 30_000 })).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    now += 1
    const refreshed = await getSubscriptionUsage({ force: true, minAge: 30_000 })
    expect(refreshed).not.toBe(first)
    // Codex refreshes after 30s minAge, while Claude enforces its 60s per-account OAuth gap.
    expect(count('chatgpt')).toBe(2)
    expect(count('anthropic')).toBe(1)
    now += 59_999
    expect(await getSubscriptionUsage()).toBe(refreshed)
    now += 1
    await getSubscriptionUsage()
    expect(count('chatgpt')).toBe(3)
    expect(count('anthropic')).toBe(2)
    await getSubscriptionUsage({ force: true })
    expect(count('chatgpt')).toBe(4)
    expect(count('anthropic')).toBe(2)
  })
})
