import { describe, expect, it } from 'vitest'
import { escalatedTier, findingsLedger, pickEscalatedWorker, resolvedFindings, shouldEscalate } from '../src/main/orchestration/escalation'
import { escalationFixPrompt } from '../src/main/orchestration/prompts'
import type { AgentConfig } from '../src/shared/types'

const w = (model: string, tier: AgentConfig['tier']): AgentConfig => ({ provider: 'claude', model, tier })
const all = [w('t', 'trivial'), w('l', 'light'), w('s', 'standard'), w('h', 'hard')]

describe('escalatedTier', () => {
  it('moves one step up', () => {
    expect(escalatedTier('trivial')).toBe('standard')
    expect(escalatedTier('light')).toBe('standard')
    expect(escalatedTier('standard')).toBe('hard')
    expect(escalatedTier('hard')).toBeNull()
  })
})

describe('pickEscalatedWorker', () => {
  it('escalates through tiers', () => {
    expect(pickEscalatedWorker(all, all[1])?.worker.model).toBe('s')
    expect(pickEscalatedWorker(all, all[0])?.worker.model).toBe('s')
    expect(pickEscalatedWorker(all, all[2])).toMatchObject({ from: 'standard', to: 'hard' })
    expect(pickEscalatedWorker(all, all[3])).toBeNull()
  })
  it('returns null when only lower tiers exist', () => {
    const low = [w('t', 'trivial'), w('l', 'light')]
    expect(pickEscalatedWorker(low, low[1])).toBeNull()
  })
  it('falls back to hard when no standard exists', () => {
    const ws = [w('l', 'light'), w('h', 'hard')]
    expect(pickEscalatedWorker(ws, ws[0])).toMatchObject({ to: 'hard' })
  })
})

describe('findingsLedger', () => {
  const history = [['Missing null check in parse()', 'Add tests'], ['Handle empty input gracefully']]
  it('flags exact and near repeats with 1-based round', () => {
    const l = findingsLedger(history, ['missing null check in parse!', 'Handle empty input gracefully now', 'Brand new issue'])
    expect(l[0]).toMatchObject({ status: 'repeated', firstSeenRound: 1 })
    expect(l[1]).toMatchObject({ status: 'repeated', firstSeenRound: 2 })
    expect(l[2]).toEqual({ text: 'Brand new issue', status: 'new' })
  })
  it('lists resolved findings from previous round', () => {
    expect(resolvedFindings(history, ['Handle empty input gracefully'])).toEqual([])
    expect(resolvedFindings(history, ['Other'])).toEqual(['Handle empty input gracefully'])
  })
})

describe('shouldEscalate', () => {
  const base = { enabled: true, fixesCompleted: 1, manualWorker: false, orchestratorExecutor: false }
  it('gates correctly', () => {
    expect(shouldEscalate(base)).toBe(true)
    expect(shouldEscalate({ ...base, fixesCompleted: 0 })).toBe(false)
    expect(shouldEscalate({ ...base, enabled: false })).toBe(false)
    expect(shouldEscalate({ ...base, manualWorker: true })).toBe(false)
    expect(shouldEscalate({ ...base, orchestratorExecutor: true })).toBe(false)
  })
})

describe('escalationFixPrompt', () => {
  it('renders the handoff packet', () => {
    const p = escalationFixPrompt(
      { verdict: 'changes', summary: 'Still wrong', comments: ['a', 'b'] },
      {
        fromLabel: 'x',
        fromTier: 'light',
        toTier: 'standard',
        fixRounds: 1,
        changedFiles: [{ path: 'src/a.ts', insertions: 3, deletions: 1 }],
        verification: 'v'.repeat(5000),
        ledger: [{ text: 'a', status: 'repeated', firstSeenRound: 1 }, { text: 'b', status: 'new' }],
        resolved: ['old']
      }
    )
    expect(p).toContain('light')
    expect(p).toContain('standard')
    expect(p).toContain('src/a.ts +3 -1')
    expect(p).toContain('[truncated]')
    expect(p).toContain('1. [repeated since round 1] a')
    expect(p).toContain('2. [new] b')
    expect(p).toContain('Still wrong')
    expect(p).toContain('old')
  })
})

describe('pickEscalatedWorker unconfigured agent', () => {
  it('does not escalate an agent that is not a configured worker', () => {
    expect(pickEscalatedWorker(all, { provider: 'claude', model: 'orchestrator-model' })).toBeNull()
  })
})
