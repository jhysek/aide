import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Project } from '../src/shared/types'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'
import { extractQuestion, parseDispatch } from '../src/main/orchestration/prompts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const ok = (structured: unknown, finalText = ''): AgentResult => ({ exitCode: 0, sessionId: 's', finalText, structured, isError: false, cancelled: false })

let dir: string
let project: Project
let roles: string[]
let plan: Record<string, unknown>
let workerText: string

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-ni-'))
  initDb(join(dir, 'data'))
  initAttachments(join(dir, 'attachments'))
  const root = join(dir, 'repo')
  mkdirSync(root)
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.email', 't@example.com')
  sh(root, 'config', 'user.name', 'T')
  writeFileSync(join(root, 'README.md'), '# r\n')
  sh(root, 'add', '-A')
  sh(root, 'commit', '-q', '-m', 'init')
  project = repo.createProject('p', root)
  roles = []
  plan = { tier: 'light', workerIndex: 0, summary: 'plan', instructions: 'do it', question: '' }
  workerText = 'done'
  vi.mocked(getAdapter).mockImplementation(() => ({
    provider: 'claude',
    run(opts: AgentRunOptions, _event: (e: AgentEvent) => void) {
      const props = (opts.jsonSchema as any)?.properties ?? {}
      let result: AgentResult
      if (props.verdict) {
        roles.push('reviewer')
        result = ok({ verdict: 'approve', summary: 'fine', comments: [] })
      } else if (props.tier) {
        roles.push('orchestrator')
        result = ok(plan)
      } else {
        roles.push('worker')
        writeFileSync(join(opts.cwd, 'change.txt'), 'x\n')
        result = ok(null, workerText)
      }
      return { result: Promise.resolve(result), cancel: vi.fn() }
    }
  }))
})
afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

async function run() {
  const task = repo.createTask({ projectId: project.id, title: 't', description: 'd', column: 'in_progress' })
  startTask(task.id)
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 25))
    if (!isRunning(task.id)) break
  }
  return repo.getTask(task.id)
}

describe('needs input', () => {
  it('stops when the orchestrator asks', async () => {
    plan = { ...plan, question: 'Which database?' }
    const t = await run()
    expect(t).toMatchObject({ column: 'in_progress', runState: 'needs_input' })
    expect(t.statusText).toContain('Which database?')
    expect(roles).toEqual(['orchestrator'])
  })
  it('stops when the worker asks, without a review', async () => {
    workerText = 'hmm <needs_input>Which color?</needs_input>'
    const t = await run()
    expect(t).toMatchObject({ column: 'in_progress', runState: 'needs_input', statusText: 'Which color?' })
    expect(roles).toEqual(['orchestrator', 'worker'])
  })
  it('goes to review normally', async () => {
    const t = await run()
    expect(t).toMatchObject({ column: 'review', runState: 'waiting' })
    expect(roles).toEqual(['orchestrator', 'worker', 'reviewer'])
  })
})

describe('extractQuestion', () => {
  it('handles missing, empty and multiple tags', () => {
    expect(extractQuestion('nothing')).toBeNull()
    expect(extractQuestion('<needs_input>  </needs_input>')).toBeNull()
    expect(extractQuestion('<needs_input>a</needs_input> x <needs_input>\nb\n</needs_input>')).toBe('b')
  })
})

describe('parseDispatch question', () => {
  it('returns the question, tolerating its absence', () => {
    expect(parseDispatch({ structured: { summary: '', assignments: [], question: ' Which? ' }, finalText: '' }, ['a']).question).toBe('Which?')
    expect(parseDispatch({ structured: { summary: '', assignments: [] }, finalText: '' }, ['a']).question).toBe('')
  })
})
