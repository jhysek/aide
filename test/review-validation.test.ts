import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { isRunning, parseReview, startTask } from '../src/main/orchestration/pipeline'
import { WORKSPACE_TARGET } from '../src/shared/types'

describe('parseReview contract validation', () => {
  it.each([
    null,
    {},
    { verdict: 'approve' },
    { verdict: 'other', summary: '', comments: [] },
    { verdict: 'approve', summary: 1, comments: [] },
    { verdict: 'changes', summary: 'fix', comments: [] },
    { verdict: 'changes', summary: 'fix', comments: [' '] },
    { verdict: 'approve', summary: 'ok', comments: [1] }
  ])('rejects invalid reviews: %j', (structured) => {
    expect(() => parseReview({ structured, finalText: 'malformed' })).toThrow('Invalid review')
  })

  it('accepts valid structured and final JSON without coercion', () => {
    const review = { verdict: 'changes', summary: 'bug', comments: ['src/a.ts: handle empty input'] }
    expect(parseReview({ structured: review, finalText: '' })).toEqual(review)
    expect(parseReview({ structured: null, finalText: JSON.stringify(review) })).toEqual(review)
    expect(() => parseReview({ structured: {}, finalText: JSON.stringify(review) })).toThrow()
  })
})

describe('pipeline fails closed on invalid reviewer output without auto-retry', () => {
  let dir: string
  let repoDir: string
  let reviewerCalls: number
  let reviewOutput: AgentResult

  const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

  beforeEach(() => {
    vi.clearAllMocks()
    dir = mkdtempSync(join(tmpdir(), 'aide-rev-val-'))
    initDb(join(dir, 'data'))
    initAttachments(join(dir, 'attachments'))
    repoDir = join(dir, 'repo')
    mkdirSync(repoDir)
    sh(repoDir, 'init', '-q', '-b', 'main')
    sh(repoDir, 'config', 'user.email', 't@example.com')
    sh(repoDir, 'config', 'user.name', 'T')
    writeFileSync(join(repoDir, 'README.md'), '# init\n')
    sh(repoDir, 'add', '-A')
    sh(repoDir, 'commit', '-q', '-m', 'init')

    reviewerCalls = 0
    reviewOutput = { exitCode: 0, sessionId: 'r', finalText: 'looks good', structured: null, isError: false, cancelled: false }
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run(opts: AgentRunOptions) {
        const props = (opts.jsonSchema as any)?.properties ?? {}
        if (props.tier) {
          return {
            result: Promise.resolve({ exitCode: 0, sessionId: 'o', finalText: '', structured: { tier: 'light', workerIndex: 0, summary: 'p', instructions: 'edit', images: [], question: '' }, isError: false, cancelled: false }),
            cancel: vi.fn()
          }
        }
        if (props.verdict) {
          reviewerCalls++
          return { result: Promise.resolve(reviewOutput), cancel: vi.fn() }
        }
        writeFileSync(join(opts.cwd, 'work.txt'), 'committed change\n')
        const report = opts.prompt.includes('<workspace>') ? 'Edited\n<changed_files>["work.txt"]</changed_files>' : 'done'
        return {
          result: Promise.resolve({ exitCode: 0, sessionId: 'w', finalText: report, structured: null, isError: false, cancelled: false }),
          cancel: vi.fn()
        }
      }
    }))
  })

  afterEach(() => {
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function settle(id: string) {
    for (let i = 0; i < 200; i++) {
      if (!isRunning(id)) return repo.getTask(id)
      await new Promise((r) => setTimeout(r, 20))
    }
    throw new Error('did not settle')
  }

  it('marks git task failed, does not retry reviewer, and preserves committed worker worktree', async () => {
    const project = repo.createProject('GitProj', repoDir)
    const task = repo.createTask({ projectId: project.id, title: 'Fix', description: 'Do work' })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('failed')
    expect(done.column).toBe('in_progress')
    expect(done.statusText).toContain('Invalid review')
    expect(reviewerCalls).toBe(1)
    expect(done.worktreePath).toBeTruthy()
    expect(existsSync(join(done.worktreePath!, 'work.txt'))).toBe(true)
    expect(sh(done.worktreePath!, 'status', '--porcelain')).toBe('')
    expect(readFileSync(join(done.worktreePath!, 'work.txt'), 'utf8')).toBe('committed change\n')
  })

  it('never completes a @workspace task when reviewer returns invalid output', async () => {
    const wsDir = join(dir, 'ws')
    mkdirSync(wsDir)
    const project = repo.createProject('WsProj', wsDir)
    reviewOutput = { exitCode: 0, sessionId: 'r', finalText: '', structured: { verdict: 'changes', summary: 'bad', comments: [] }, isError: false, cancelled: false }
    const task = repo.createTask({ projectId: project.id, title: 'Workspace edit', description: 'Edit note', repo: WORKSPACE_TARGET })
    startTask(task.id, { workerIndex: 0 })
    const done = await settle(task.id)
    expect(done.runState).toBe('failed')
    expect(done.column).not.toBe('done')
    expect(done.statusText).toContain('Invalid review')
    expect(reviewerCalls).toBe(1)
    expect(readFileSync(join(wsDir, 'work.txt'), 'utf8')).toBe('committed change\n')
  })
})
