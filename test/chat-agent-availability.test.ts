import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '../src/shared/types'
import { cliVersionProbe } from '../src/main/agentGuard/compatibility'
import {
  AGENT_AVAILABILITY_TTL_MS, agentModeAvailability, chatAgentChain, guardRefusalMessage, resetAgentAvailabilityCache
} from '../src/main/chat/agentAvailability'
import { DEFAULT_SETTINGS } from '../src/shared/types'
import { changed } from '../src/main/openrouter/settings'
import { setGlobalWorkers } from '../src/main/agents/workers'
import { getDb, initDb } from '../src/main/db'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const project = (provider: 'claude' | 'codex' = 'claude'): Project => ({
  id: 'p1', name: 'P', path: '/tmp/p', createdAt: 0,
  settings: { ...DEFAULT_SETTINGS, agents: { ...DEFAULT_SETTINGS.agents, orchestrator: { provider, model: 'x' } } }
} as unknown as Project)

describe('agentModeAvailability', () => {
  const probe = vi.fn()
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aide-avail-')); initDb(dir); resetAgentAvailabilityCache(); probe.mockReset(); probe.mockImplementation(() => { throw Error('not installed') }); cliVersionProbe.current = probe })
  afterEach(() => { vi.useRealTimers(); getDb().$client.close(); rmSync(dir, { recursive: true, force: true }) })

  it('reports unavailable with the exact reason execute() would throw', () => {
    const p = project()
    const result = agentModeAvailability(p)
    expect(result.available).toBe(false)
    expect(result).toEqual({ available: false, reason: guardRefusalMessage(chatAgentChain(p, { structuredOutput: true, imageInput: false })) })
  })

  it('drops cached results when global OpenRouter or worker settings change', () => {
    const p = project()
    agentModeAvailability(p, 1000)
    const calls = probe.mock.calls.length
    changed()
    agentModeAvailability(p, 1001)
    const afterOr = probe.mock.calls.length
    expect(afterOr).toBeGreaterThan(calls)
    setGlobalWorkers([{ provider: 'codex', model: 'gpt-5' }])
    agentModeAvailability(p, 1002)
    expect(probe.mock.calls.length).toBeGreaterThan(afterOr)
  })

  it('caches within the TTL and probes again afterwards', () => {
    const p = project()
    agentModeAvailability(p, 1000)
    const calls = probe.mock.calls.length
    expect(calls).toBeGreaterThan(0)
    agentModeAvailability(p, 1000 + AGENT_AVAILABILITY_TTL_MS - 1)
    expect(probe.mock.calls.length).toBe(calls)
    agentModeAvailability(p, 1000 + AGENT_AVAILABILITY_TTL_MS)
    expect(probe.mock.calls.length).toBeGreaterThan(calls)
  })
})
