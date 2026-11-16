import { describe, expect, it } from 'vitest'
import { fallbackTitle, isBlankTitle, sanitizeTitle } from '../src/main/orchestration/titleText'

describe('isBlankTitle', () => {
  it('recognizes empty and whitespace-only titles', () => {
    expect(isBlankTitle('')).toBe(true)
    expect(isBlankTitle('   ')).toBe(true)
    expect(isBlankTitle(null)).toBe(true)
    expect(isBlankTitle(undefined)).toBe(true)
    expect(isBlankTitle('Fix bug')).toBe(false)
  })
})

describe('fallbackTitle', () => {
  it('uses the first non-empty line', () => {
    expect(fallbackTitle('\n\n  Fix the bug\nmore details')).toBe('Fix the bug')
  })
  it('strips markdown heading characters', () => {
    expect(fallbackTitle('# Fix login')).toBe('Fix login')
    expect(fallbackTitle('- * > item')).toBe('item')
  })
  it('cuts long lines at a word boundary', () => {
    const t = fallbackTitle('word '.repeat(40))
    expect(t.endsWith('…')).toBe(true)
    expect(t.length).toBeLessThanOrEqual(61)
    expect(t).toBe('word word word word word word word word word word word word…')
  })
  it('falls back for empty input', () => {
    expect(fallbackTitle('')).toBe('Untitled task')
    expect(fallbackTitle('  \n # \n')).toBe('Untitled task')
  })
})

describe('sanitizeTitle', () => {
  it('strips quotes and trailing period', () => {
    expect(sanitizeTitle('  "Add   dark mode."  ')).toBe('Add dark mode')
  })
})
