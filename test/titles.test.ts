import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))

import { getDb, initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { awaitTitle, fallbackTitle, generateTitle } from '../src/main/orchestration/titles'
import { isBlankTitle, sanitizeTitle } from '../src/main/orchestration/titleText'
import type { AgentRunOptions } from '../src/main/agents/types'
import { resetSessionUnavailableModels } from '../src/main/agents/fallback'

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

describe('title launch profile and lifecycle', () => {
  let dir: string
  afterEach(() => {
    try { getDb().$client.close() } catch { /* ignore */ }
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('launches with minimal title profile, supports fallback, and preserves user-edited titles', async () => {
    dir = mkdtempSync(join(tmpdir(), 'aide-titles-'))
    initDb(dir)
    const project = repo.createProject('P', dir)
    const desc = 'Add audit logging for user sign-in events'
    const task = repo.createTask({ projectId: project.id, title: fallbackTitle(desc), description: desc })
    const userTask = repo.createTask({ projectId: project.id, title: fallbackTitle(desc), description: desc })

    const calls: { provider: string; opts: AgentRunOptions }[] = []
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run(opts) {
        calls.push({ provider, opts })
        if (calls.length === 1) {
          return {
            cancel: vi.fn(),
            result: Promise.resolve({ isError: true, cancelled: false, exitCode: 1, finalText: '', structured: null, sessionId: null, errorMessage: 'usage limit reached' })
          }
        }
        return {
          cancel: vi.fn(),
          result: Promise.resolve({ isError: false, cancelled: false, exitCode: 0, finalText: '', structured: { title: 'Add sign-in audit logging' }, sessionId: null })
        }
      }
    }))

    generateTitle(task.id)
    await awaitTitle(task.id)
    expect(calls.length).toBe(2)
    for (const c of calls) {
      expect(c.opts).toMatchObject({
        profile: 'title',
        readOnly: true,
        webSearch: false,
        skipProjectDocs: true,
        codexApps: false,
        effort: 'low'
      })
      expect(c.opts.mcpServers).toBeUndefined()
    }
    expect(repo.getTask(task.id).title).toBe('Add sign-in audit logging')

    // User edits title while generation is in flight -> generated title must not overwrite it.
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run() {
        repo.updateTask(userTask.id, { title: 'Custom user title' })
        return {
          cancel: vi.fn(),
          result: Promise.resolve({ isError: false, cancelled: false, exitCode: 0, finalText: '', structured: { title: 'Generated title' }, sessionId: null })
        }
      }
    }))
    generateTitle(userTask.id)
    await awaitTitle(userTask.id)
    expect(repo.getTask(userTask.id).title).toBe('Custom user title')
  })

  it('retries a provider whose limit has reset instead of treating it as exhausted', async () => {
    resetSessionUnavailableModels()
    dir = mkdtempSync(join(tmpdir(), 'aide-titles-'))
    initDb(dir)
    const project = repo.createProject('P', dir)
    const desc = 'Retry the provider whose limit reset'
    const task = repo.createTask({ projectId: project.id, title: fallbackTitle(desc), description: desc })
    let offset = 0
    const realNow = Date.now.bind(Date)
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    const providers: string[] = []
    const fail = (errorMessage: string) => ({ isError: true, cancelled: false, exitCode: 1, finalText: '', structured: null, sessionId: null, errorMessage })
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run() {
        providers.push(provider)
        const n = providers.length
        // First run hits a limit that resets in 1 minute; the last fallback fails after that minute passed.
        const res = n === 1 ? fail('usage limit reached, resets in 1m')
          : n < 4 ? fail('usage limit reached')
          : n === 4 ? (offset = 2 * 60_000, fail('usage limit reached'))
          : { isError: false, cancelled: false, exitCode: 0, finalText: '', structured: { title: 'Retried title' }, sessionId: null }
        return { cancel: vi.fn(), result: Promise.resolve(res) }
      }
    }))
    try {
      generateTitle(task.id)
      await awaitTitle(task.id)
    } finally {
      now.mockRestore()
    }
    expect(providers).toHaveLength(5)
    expect(providers[4]).toBe(providers[0])
    expect(repo.getTask(task.id).title).toBe('Retried title')
  })
})
