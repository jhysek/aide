import { describe, expect, it } from 'vitest'
import { pickWorker } from '../src/main/orchestration/routing'
import { DEFAULT_SETTINGS, type AgentConfig } from '../src/shared/types'

const workers = DEFAULT_SETTINGS.agents.workers

describe('pickWorker', () => {
  it('routes each tier to its worker', () => {
    expect(pickWorker(workers, 'hard').worker.model).toBe('gpt-6.1-sol')
    expect(pickWorker(workers, 'standard').worker.model).toBe('claude-sonnet-5-5')
    expect(pickWorker(workers, 'light').worker.model).toBe('gpt-6.1-terra')
    expect(pickWorker(workers, 'trivial').worker.model).toBe('claude-haiku-5-5')
  })

  it('honors the orchestrator suggestion within the tier', () => {
    const luna = workers.findIndex((w) => w.model === 'gpt-6-luna')
    expect(pickWorker(workers, 'trivial', luna).worker.model).toBe('gpt-6-luna')
  })

  it('ignores a suggestion from a different tier', () => {
    const sol = workers.findIndex((w) => w.model === 'gpt-6.1-sol')
    expect(pickWorker(workers, 'trivial', sol).worker.model).toBe('claude-haiku-5-5')
  })

  it('falls back to a more capable tier first', () => {
    const onlyStdAndHard: AgentConfig[] = [
      { provider: 'codex', model: 'sol', tier: 'hard' },
      { provider: 'claude', model: 'sonnet', tier: 'standard' }
    ]
    expect(pickWorker(onlyStdAndHard, 'trivial').worker.model).toBe('sonnet')
    expect(pickWorker([{ provider: 'claude', model: 'haiku', tier: 'trivial' }], 'hard').worker.model).toBe('haiku')
  })

  it('throws without workers', () => {
    expect(() => pickWorker([], 'standard')).toThrow()
  })
})
