import { describe, expect, it } from 'vitest'
import { getRepoDescription } from '../src/shared/repoDescriptions'
import { dispatchPrompt, reviewerPrompt, workerPrompt } from '../src/main/orchestration/prompts'
import type { Task } from '../src/shared/types'

const task = { title: 'T', description: 'D', attachments: [] } as unknown as Task
const repo = (path: string) => ({ path, branch: 'main', origin: null, hasCommits: true, manifests: [], description: null }) as never

describe('getRepoDescription', () => {
  it('reads own string keys only', () => {
    const d = JSON.parse('{"a":"text","bad":42,"__proto__":"p"}') as Record<string, string>
    expect(getRepoDescription(d, 'a')).toBe('text')
    expect(getRepoDescription(d, 'bad')).toBe('')
    expect(getRepoDescription(d, '__proto__')).toBe('p')
    expect(getRepoDescription({ a: 'x' }, 'constructor')).toBe('')
    expect(getRepoDescription({ a: 'x' }, '__proto__')).toBe('')
    expect(getRepoDescription(undefined, 'a')).toBe('')
  })
})

describe('description prompts', () => {
  it('dispatch prompt lists descriptions, indented, skipping empty ones', () => {
    const p = dispatchPrompt(task, [repo('relay'), repo('mobile')], [], undefined, undefined, { relay: 'line one\nline two', mobile: '  ' })
    expect(p).toContain('    Description: line one\n    line two')
    expect(p).not.toContain('Description:   ')
    expect(p.match(/Description:/g)).toHaveLength(1)
  })
  it('worker and reviewer include the block only when given', () => {
    const d = { repo: 'relay', text: 'WSS relay' }
    expect(workerPrompt(task, null, undefined, undefined, null, d)).toContain('<repository_description repo="relay">')
    expect(workerPrompt(task, null)).not.toContain('repository_description')
    expect(reviewerPrompt(task, 'diff', 's', undefined, false, undefined, null, d)).toContain('WSS relay')
    expect(reviewerPrompt(task, 'diff', 's')).not.toContain('repository_description')
  })
})
