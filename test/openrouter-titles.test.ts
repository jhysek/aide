import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
import { getAdapter } from '../src/main/agents/registry'
import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { awaitTitle, fallbackTitle, generateTitle } from '../src/main/orchestration/titles'
let dir: string

afterEach(() => { getDb().$client.close(); rmSync(dir, { recursive: true, force: true }) })
it('preserves the provisional title on an OpenRouter budget refusal without falling back', async () => {
  dir = mkdtempSync(join(tmpdir(), 'aide-openrouter-title-'))
  initDb(dir)
  const project = repo.createProject('Project', dir)
  repo.updateProject(project.id, { settings: { ...project.settings, agents: { ...project.settings.agents, workers: [{ provider: 'openrouter', model: 'vendor/exact', tier: 'trivial' }] } } })
  const description = 'Add a useful feature'
  const task = repo.createTask({ projectId: project.id, title: fallbackTitle(description), description })
  vi.mocked(getAdapter).mockReturnValue({ provider: 'openrouter', run: vi.fn(() => ({ cancel: vi.fn(), result: Promise.resolve({ isError: true, cancelled: false, budgetRefused: true, exitCode: 1, finalText: '', structured: null, sessionId: null, errorMessage: 'OpenRouter weekly budget exhausted' }) })) })
  generateTitle(task.id)
  await awaitTitle(task.id)
  expect(repo.getTask(task.id).title).toBe(fallbackTitle(description))
  expect(getAdapter).toHaveBeenCalledExactlyOnceWith('openrouter')
})
