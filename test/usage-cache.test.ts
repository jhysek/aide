import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({ execFile: (_cmd: string, _args: string[], _opts: unknown, callback: (error: Error) => void) => callback(new Error('No keychain')) }))
vi.mock('node:fs/promises', async (original) => ({
  ...await original<typeof import('node:fs/promises')>(),
  readFile: vi.fn(async (path: string) => path.includes('.credentials.json')
    ? JSON.stringify({ claudeAiOauth: { accessToken: 'test' } })
    : JSON.stringify({ tokens: { access_token: 'test' } }))
}))

import { getSubscriptionUsage } from '../src/main/usage'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('subscription usage cache', () => {
  it('limits remote forced refreshes while preserving the normal TTL and local force', async () => {
    let now = 100_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url.includes('anthropic')
        ? { five_hour: { utilization: 25 } }
        : { rate_limit: { primary_window: { used_percent: 50 } } }
    }))
    vi.stubGlobal('fetch', fetchMock)

    const first = await getSubscriptionUsage()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    now += 29_999
    expect(await getSubscriptionUsage({ force: true, minAge: 30_000 })).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    now += 1
    const refreshed = await getSubscriptionUsage({ force: true, minAge: 30_000 })
    expect(refreshed).not.toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    now += 59_999
    expect(await getSubscriptionUsage()).toBe(refreshed)
    now += 1
    await getSubscriptionUsage()
    expect(fetchMock).toHaveBeenCalledTimes(6)
    await getSubscriptionUsage({ force: true })
    expect(fetchMock).toHaveBeenCalledTimes(8)
  })
})
