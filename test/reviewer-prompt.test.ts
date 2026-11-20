import { describe, expect, it } from 'vitest'
import type { AgentConfig, Task } from '@shared/types'
import { ORCHESTRATOR_SCHEMA, dispatchSchema, parseDispatch, reviewerPrompt } from '../src/main/orchestration/prompts'
import { parsePlan } from '../src/main/orchestration/pipeline'
import { reviewerFor } from '../src/main/orchestration/routing'

const task = { id: 't', title: 'Title', description: 'Desc' } as unknown as Task
const render = (info: Parameters<typeof reviewerPrompt>[9], mode?: Parameters<typeof reviewerPrompt>[8]) =>
  reviewerPrompt(task, 'DIFFTEXT', 'all good', undefined, false, undefined, null, null, mode, info)

describe('reviewerPrompt', () => {
  it('puts diff and verification before the unverified worker report', () => {
    const p = render({ planInstructions: 'PLAN', acceptanceCriteria: ['a', 'b'], changedFiles: [{ path: 'x.ts', insertions: 2, deletions: 1 }] })
    expect(p.indexOf('<plan from="orchestrator">')).toBeLessThan(p.indexOf('<diff>'))
    expect(p.indexOf('<diff>')).toBeLessThan(p.indexOf('<verification_results>'))
    expect(p.indexOf('<verification_results>')).toBeLessThan(p.indexOf('<worker_report trust="unverified">'))
    expect(p).toContain('AC1. a\nAC2. b')
    expect(p).toContain('x.ts (+2/-1)')
    expect(p).not.toContain('<worker_summary>')
  })
  it('omits empty blocks and clips long plans', () => {
    const p = render({ planInstructions: '  ', acceptanceCriteria: [] })
    expect(p).not.toContain('<plan')
    expect(p).not.toContain('<acceptance_criteria>')
    expect(p).not.toContain('<verification_results>')
    const long = render({ planInstructions: 'x'.repeat(5000) }, { tools: true } as never)
    expect(long).toContain('task_details(sections:["plan"])')
    expect(long).not.toContain('x'.repeat(4001))
    expect(render({ planInstructions: 'x'.repeat(5000) })).toContain('[truncated]')
  })
})

describe('acceptance criteria parsing', () => {
  it('parsePlan defaults, trims and caps', () => {
    expect(parsePlan({ structured: { instructions: 'i' }, finalText: '' }).acceptanceCriteria).toEqual([])
    expect(parsePlan({ structured: { instructions: 'i', acceptanceCriteria: 'no' }, finalText: '' }).acceptanceCriteria).toEqual([])
    const many = ['  a  ', '', 5, ...Array.from({ length: 20 }, (_, i) => `c${i}`), 'y'.repeat(600)]
    const out = parsePlan({ structured: { instructions: 'i', acceptanceCriteria: many }, finalText: '' }).acceptanceCriteria
    expect(out).toHaveLength(12)
    expect(out[0]).toBe('a')
    expect(parsePlan({ structured: { instructions: 'i', acceptanceCriteria: ['y'.repeat(600)] }, finalText: '' }).acceptanceCriteria[0]).toHaveLength(500)
    expect(parsePlan({ structured: null, finalText: 'raw' }).acceptanceCriteria).toEqual([])
  })
  it('parseDispatch handles assignments with and without criteria', () => {
    const base = { repo: 'app', newRepo: false, instructions: 'do' }
    const res = parseDispatch({ structured: { summary: '', question: '', assignments: [{ ...base, acceptanceCriteria: [' ok '] }, { ...base, repo: 'api' }] }, finalText: '' }, ['app', 'api'])
    expect(res.assignments.map((a) => a.acceptanceCriteria)).toEqual([['ok'], []])
  })
  it('schemas require acceptanceCriteria', () => {
    expect(ORCHESTRATOR_SCHEMA.required).toContain('acceptanceCriteria')
    const item = (dispatchSchema().properties.assignments as { items: { required: string[] } }).items
    expect(item.required).toContain('acceptanceCriteria')
  })
})

describe('reviewerFor', () => {
  const a = (provider: string, tier?: string): AgentConfig => ({ provider, model: `${provider}-${tier}`, tier, label: `${provider}-${tier}` }) as AgentConfig
  const claudeRev = a('claude')
  const workers = [a('codex', 'light'), a('claude', 'standard'), a('codex', 'standard'), a('codex', 'hard')]
  it('swaps same-provider to hard worker of another family', () => {
    expect(reviewerFor(claudeRev, a('claude', 'standard'), workers, true)).toBe(workers[3])
  })
  it('falls back to standard when no hard exists', () => {
    expect(reviewerFor(claudeRev, a('claude'), workers.slice(0, 3), true)).toBe(workers[2])
  })
  it('keeps reviewer when disabled, different, non-native, or no candidate', () => {
    expect(reviewerFor(claudeRev, a('claude'), workers, false)).toBe(claudeRev)
    expect(reviewerFor(claudeRev, a('codex'), workers, true)).toBe(claudeRev)
    expect(reviewerFor(claudeRev, a('openrouter'), workers, true)).toBe(claudeRev)
    expect(reviewerFor(a('openrouter'), a('openrouter'), workers, true).provider).toBe('openrouter')
    expect(reviewerFor(claudeRev, a('claude'), [a('claude', 'hard'), a('codex', 'light')], true)).toBe(claudeRev)
  })
})
