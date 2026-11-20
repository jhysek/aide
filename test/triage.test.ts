import { describe, expect, it } from 'vitest'
import { followUpRoute } from '../src/main/orchestration/triage'

describe('followUpRoute', () => {
  it.each(['', 'Fix the typo in README.md', '  Adjust the button padding  ', 'architectureless', 'migrated'])('resumes targeted feedback: %j', (text) => {
    expect(followUpRoute(text, 0)).toBe('resume')
  })
  it('uses trimmed length and allows up to 1200 characters', () => {
    expect(followUpRoute(`  ${'x'.repeat(1200)}  `, 0)).toBe('resume')
    expect(followUpRoute('x'.repeat(1201), 0)).toBe('orchestrate')
  })
  it('allows two images and orchestrates more', () => {
    expect(followUpRoute('', 2)).toBe('resume')
    expect(followUpRoute('', 3)).toBe('orchestrate')
  })
  it.each([
    'start over', 'from scratch', 'different approach', 'another approach', 'instead of',
    'rewrite', 'redesign', 'rearchitect', 're-architect', 'architecture', 'replan', 're-plan',
    'split this into', 'split it into', 'new repo', 'other repo', 'another repo', 'migrate'
  ])('orchestrates pivots with word boundaries, ignoring case: %s', (pivot) => {
    expect(followUpRoute(`Please ${pivot.toUpperCase()} this.`, 0)).toBe('orchestrate')
  })
  it('recognizes /plan at the beginning after trimming', () => {
    expect(followUpRoute('  /PLAN add a new API', 0)).toBe('orchestrate')
    expect(followUpRoute('Update the /plan link', 0)).toBe('resume')
  })
})
