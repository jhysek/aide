import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
vi.mock('../src/main/usage', () => ({ recordClaudeRateLimitEvent: vi.fn() }))

import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { spawnLines } from '../src/main/agents/process'
import { getDb, initDb } from '../src/main/db'
import { configureSubscriptions, createAccount, setActiveAccount } from '../src/main/subscriptions/store'
import { recordClaudeRateLimitEvent } from '../src/main/usage'

let dir: string

beforeEach(() => {
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
  vi.mocked(recordClaudeRateLimitEvent).mockReset()
  dir = mkdtempSync(join(tmpdir(), 'aide-claude-account-'))
  initDb(dir)
  configureSubscriptions(join(dir, 'subscriptions'))
})

afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

it.each([undefined, 'deleted-account'])('attributes rate limits to the account active at launch (accountId %s)', async (accountId) => {
  const launched = createAccount('claude')
  const later = createAccount('claude')
  setActiveAccount('claude', launched.id)
  const run = claudeAdapter.run({ cwd: '/project', model: 'test-model', prompt: 'hello', accountId }, () => {})
  setActiveAccount('claude', later.id)

  const info = { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4 }
  vi.mocked(spawnLines).mock.calls[0][3](JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info }))
  await run.result

  expect(recordClaudeRateLimitEvent).toHaveBeenCalledWith(info, launched.id)
})
