import { describe, expect, it } from 'vitest'
import { extractTaskRequests, planPrompt } from '../src/main/orchestration/prompts'

const wrap = (s: string) => `<create_tasks>\n${s}\n</create_tasks>`
const ok = '[{"title":" A ","description":"d","x":1}]'

describe('extractTaskRequests', () => {
  it('passes text without a block through', () => {
    expect(extractTaskRequests('# Plan')).toEqual({ markdown: '# Plan', tasks: null })
  })
  it('parses and strips a block', () => {
    const r = extractTaskRequests(`# Plan\n\n${wrap(ok)}`)
    expect(r.markdown).toBe('# Plan')
    expect(r.tasks).toEqual([{ title: 'A', description: 'd' }])
  })
  it('accepts a json fence', () => {
    expect(extractTaskRequests(wrap('```json\n' + ok + '\n```')).tasks).toHaveLength(1)
  })
  it.each(['trivial', 'light', 'standard', 'hard'])('parses optional routing fields for %s tasks', (tier) => {
    const body = JSON.stringify([{ title: ' A ', description: ' d ', repo: ' app ', tier, review: false }])
    expect(extractTaskRequests(wrap(body)).tasks).toEqual([{ title: 'A', description: 'd', repo: 'app', tier, review: false }])
  })
  it.each([
    { repo: '', tier: 'expensive', review: 'false' },
    { repo: ' '.repeat(3), tier: null, review: 0 },
    { repo: 'x'.repeat(201), tier: 2, review: null },
    { repo: 123, tier: {}, review: [] }
  ])('drops invalid optional routing fields and keeps the task: %j', (fields) => {
    const body = JSON.stringify([{ title: 'A', description: 'd', ...fields }])
    expect(extractTaskRequests(wrap(body))).toEqual({ markdown: '', tasks: [{ title: 'A', description: 'd' }] })
  })
  it('uses the last block and strips all', () => {
    const r = extractTaskRequests(`# P\n${wrap('[{"title":"1","description":""}]')}\ntext\n${wrap('[{"title":"2","description":""}]')}`)
    expect(r.tasks).toEqual([{ title: '2', description: '' }])
    expect(r.markdown).not.toContain('create_tasks')
  })
  it.each([
    ['invalid JSON', '{nope'],
    ['too many', JSON.stringify(Array.from({ length: 21 }, () => ({ title: 't', description: '' })))],
    ['empty title', '[{"title":"  ","description":""}]'],
    ['long title', JSON.stringify([{ title: 'x'.repeat(201), description: '' }])]
  ])('rejects %s', (_n, body) => {
    const r = extractTaskRequests(`# P\n${wrap(body)}`)
    expect(r.tasks).toBeNull()
    expect(r.error).toBeTruthy()
    expect(r.markdown).toBe('# P')
  })
})

describe('planPrompt', () => {
  it('documents the create_tasks block and explicit-request rule', () => {
    const p = planPrompt({ title: 'T', description: 'd' } as never, { repos: [], documentPath: 'docs/x.md' })
    expect(p).toContain('<create_tasks>')
    expect(p).toContain('explicitly asks')
    expect(p).toContain('docs/x.md')
    expect(p).toContain('"repo":')
    expect(p).toContain('"tier": "trivial|light|standard|hard"')
    expect(p).toContain('"review": true')
    expect(p).toContain('exactly one repository')
    expect(p).toContain('without re-planning')
  })
  it('asks for concise, implementation-complete task descriptions', () => {
    const p = planPrompt({ title: 'T', description: 'split into tasks' } as never, { repos: [], documentPath: 'docs/x.md' })
    expect(p).toContain('high-tier AI coding agent')
    expect(p).toContain('implementation-complete')
    expect(p).toContain('Plan: docs/x.md')
    expect(p).not.toContain('..')
    const q = planPrompt({ title: 'T', description: 'split into tasks' } as never, { repos: [] })
    expect(q).not.toContain('Plan: ')
    expect(q).not.toContain('..')
  })
  it('on revision only the follow-up counts and existing tasks are listed', () => {
    const p = planPrompt({ title: 'T', description: 'split into tasks' } as never,
      { repos: [], existingPlan: '# T', revising: true, feedback: 'fix section 2', createdTasks: ['Task One'] })
    expect(p).toContain('current <user_followup> explicitly asks')
    expect(p).toContain('original task description does not count')
    expect(p).toContain('- Task One')
  })
  it('on a first run with feedback the task description still counts', () => {
    const p = planPrompt({ title: 'T', description: 'split into tasks' } as never,
      { repos: [], feedback: 'You asked: …\nThe user answered: yes', revising: false })
    expect(p).toContain('the task description explicitly asks')
    expect(p).not.toContain('original task description does not count')
  })
})
