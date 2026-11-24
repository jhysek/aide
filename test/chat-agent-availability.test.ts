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

  it('is available with any installed provider CLI, including unguarded Gemini', () => {
    probe.mockImplementation((cmd: string) => { if (cmd === 'agy') return '1.5.16'; throw Error('not installed') })
    expect(agentModeAvailability(project())).toEqual({ available: true })
    resetAgentAvailabilityCache()
    probe.mockImplementation((cmd: string) => { if (cmd === 'claude') return '2.1.999 (Claude Code)'; throw Error('not installed') })
    expect(agentModeAvailability(project())).toEqual({ available: true })
  })

  it('probes each provider CLI once per evaluation although the chain lists several models per provider', () => {
    const p = project()
    const chain = chatAgentChain(p, { structuredOutput: true, imageInput: false })
    expect(chain.filter((a) => a.provider === 'claude').length).toBeGreaterThan(1)
    probe.mockImplementation((cmd: string) => { if (cmd === 'cursor-agent') return '2026.11.22'; throw Error('not installed') })
    expect(agentModeAvailability(p)).toEqual({ available: true })
    const counts = probe.mock.calls.reduce<Record<string, number>>((acc, [cmd]) => ({ ...acc, [cmd]: (acc[cmd] ?? 0) + 1 }), {})
    expect(counts).toEqual({ claude: 1, codex: 1, agy: 1, 'cursor-agent': 1 })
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
