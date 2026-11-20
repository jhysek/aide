import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { dispatchPrompt, hasUrl, orchestratorPrompt, planPrompt, reviewerPrompt, taskHasUrl, workerPrompt } from '../src/main/orchestration/prompts'
import type { Task } from '../src/shared/types'

beforeEach(() => {
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
})

const worker = { cwd: '/p', model: 'm', prompt: 'hi', readOnly: false }

describe('worker web access in adapters', () => {
  it('Claude workers get WebSearch/WebFetch only with webSearch', async () => {
    await claudeAdapter.run({ ...worker, webSearch: true }, () => {}).result
    const a = vi.mocked(spawnLines).mock.calls[0][1]
    expect(a[a.indexOf('--allowedTools') + 1]).toBe('WebSearch,WebFetch')
    expect(a[a.indexOf('--permission-mode') + 1]).toBe('auto')
    await claudeAdapter.run(worker, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[1][1]).not.toContain('--allowedTools')
  })

  it.each([undefined, 'prev'])('Codex workers get live web search with network and no -a never (%s)', async (resumeSessionId) => {
    await codexAdapter.run({ ...worker, webSearch: true, resumeSessionId }, () => {}).result
    const a = vi.mocked(spawnLines).mock.calls[0][1]
    expect(a[0]).toBe('exec')
    expect(a).not.toContain('-a')
    expect(a.indexOf('web_search="live"')).toBeGreaterThan(a.indexOf('exec'))
    expect(a).toContain('sandbox_workspace_write.network_access=true')
  })
})

describe('URL detection and prompt note', () => {
  const mk = (description: string) => ({ title: 'T', description, attachments: [] }) as unknown as Task
  const withUrl = mk('Implement https://example.com/spec')
  const plain = mk('Implement it')
  const NOTE = 'Read relevant linked reference material'

  it('hasUrl / taskHasUrl', () => {
    expect(hasUrl('see http://a.b')).toBe(true)
    expect(hasUrl('https:// nothing')).toBe(false)
    expect(hasUrl('no link')).toBe(false)
    expect(hasUrl(undefined)).toBe(false)
    expect(taskHasUrl(plain)).toBe(false)
    expect(taskHasUrl(plain, undefined, 'read https://x.y')).toBe(true)
    expect(taskHasUrl(withUrl)).toBe(true)
  })

  it('adds the note once when the description has a URL', () => {
    for (const p of [
      workerPrompt(withUrl, null),
      orchestratorPrompt(withUrl, []),
      reviewerPrompt(withUrl, 'diff', 'summary'),
      dispatchPrompt(withUrl, [], []),
      planPrompt(withUrl, { repos: [], repoDescriptions: {} } as never)
    ]) expect(p.split(NOTE)).toHaveLength(2)
  })

  it('adds the note for a URL in feedback only, and not without URLs', () => {
    expect(workerPrompt(plain, null, 'check https://x.y/z')).toContain(NOTE)
    expect(workerPrompt(withUrl, null, 'check https://x.y/z').split(NOTE)).toHaveLength(2)
    expect(workerPrompt(plain, null)).not.toContain(NOTE)
    expect(orchestratorPrompt(plain, [])).not.toContain(NOTE)
  })
})
