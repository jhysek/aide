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
import { configureMcpStorage, saveServer, setSecret } from '../src/main/mcp/registry'
import { configureMcpOAuth } from '../src/main/mcp/oauth'
import { cancelTask, isRunning, startTask } from '../src/main/orchestration/pipeline'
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
  it('closes the run when cancelled during MCP token resolution', async () => {
    configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() })
    const server = saveServer({ id: '', name: 'oauth', transport: 'http', url: 'https://example.com/mcp', auth: { kind: 'oauth' }, enabledByDefault: true, allowReadOnlyRoles: true })
    setSecret(server.id, { accessToken: 'old', refreshToken: 'refresh', clientId: 'client', tokenEndpoint: 'https://example.com/token', expiresAt: Date.now() })
    let refresh!: (value: Response) => void
    const fetcher = vi.fn<typeof fetch>(() => new Promise((resolve) => { refresh = resolve }))
    configureMcpOAuth({ fetch: fetcher, openExternal: vi.fn() })
    const task = repo.createTask({ projectId: project.id, title: 't', description: 'd', column: 'in_progress' })
    startTask(task.id)
    for (let i = 0; i < 200 && !fetcher.mock.calls.length; i++) await new Promise((r) => setTimeout(r, 10))
    expect(fetcher).toHaveBeenCalledTimes(1)
    cancelTask(task.id)
    refresh(Response.json({ access_token: 'new', token_type: 'Bearer', expires_in: 3600 }))
    for (let i = 0; i < 200 && isRunning(task.id); i++) await new Promise((r) => setTimeout(r, 10))
    expect(isRunning(task.id)).toBe(false)
    expect(getAdapter).not.toHaveBeenCalled()
    expect(repo.listRuns(task.id)).toEqual([expect.objectContaining({ status: 'cancelled', endedAt: expect.any(Number) })])
  })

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
  it('preserves long orchestrator and worker questions (>1,000 chars) intact in statusText', async () => {
    const longOrchQuestion = `### Decision required\n\n${'Option detail for orchestrator. '.repeat(60)}\n\nPlease reply with Option 1 or Option 2.`
    expect(longOrchQuestion.length).toBeGreaterThan(1500)
    plan = { ...plan, question: longOrchQuestion }
    const orchTask = await run()
    expect(orchTask.runState).toBe('needs_input')
    expect(orchTask.statusText).toBe(longOrchQuestion)

    plan = { tier: 'light', workerIndex: 0, summary: 'plan', instructions: 'do it', question: '' }
    const longWorkerQuestion = `### Worker blocked\n\n${'Detailed context from worker. '.repeat(60)}\n\nWhich path should I take?`
    expect(longWorkerQuestion.length).toBeGreaterThan(1500)
    workerText = `<needs_input>${longWorkerQuestion}</needs_input>`
    const workerTask = await run()
    expect(workerTask.runState).toBe('needs_input')
    expect(workerTask.statusText).toBe(longWorkerQuestion)
  })
  it('keeps long orchestrator questions and follow-up feedback without an empty suffix', async () => {
    const initial = await run()
    expect(initial.runState).toBe('waiting')

    const longQuestion = `### Why OpenRouter needs a choice\n\n${'Explanation paragraph. '.repeat(55)}\n\n1. Option A\n2. Option B`
    expect(longQuestion.length).toBeGreaterThan(1000)
    plan = { ...plan, question: longQuestion }
    startTask(initial.id, { feedback: 'Redesign OpenRouter models for chat and workers' })
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 25))
      if (!isRunning(initial.id)) break
    }
    const asked = repo.getTask(initial.id)
    expect(asked.runState).toBe('needs_input')
    expect(asked.statusText).toBe(`${longQuestion}\n\nFollow-up request: Redesign OpenRouter models for chat and workers`)

    plan = { ...plan, question: '' }
    const appliedTask = await run()
    expect(appliedTask.runState).toBe('waiting')
    repo.updateTask(appliedTask.id, { worktreePath: null, appliedCommit: 'abc1234' })
    plan = { ...plan, question: longQuestion }
    startTask(appliedTask.id, { feedback: '   ' })
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 25))
      if (!isRunning(appliedTask.id)) break
    }
    const askedBlank = repo.getTask(appliedTask.id)
    expect(askedBlank.runState).toBe('needs_input')
    expect(askedBlank.statusText).toBe(longQuestion)
    expect(askedBlank.statusText).not.toContain('Follow-up request:')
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
