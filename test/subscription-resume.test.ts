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
import { DEFAULT_ACCOUNT_ID } from '../src/shared/subscriptions'
import { configureSubscriptions, createAccount, deleteAccount, setActiveAccount } from '../src/main/subscriptions/store'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const ok = (structured: unknown, finalText = ''): AgentResult => ({ exitCode: 0, sessionId: 's', finalText, structured, isError: false, cancelled: false })

let dir: string
let project: Project
let workers: { resume: string | null | undefined; accountId: string | null | undefined; prompt: string }[]
let n: number

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-sub-resume-'))
  initDb(join(dir, 'data'))
  initAttachments(join(dir, 'attachments'))
  configureSubscriptions(join(dir, 'subscriptions'))
  const root = join(dir, 'repo')
  mkdirSync(root)
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.email', 't@example.com')
  sh(root, 'config', 'user.name', 'T')
  writeFileSync(join(root, 'README.md'), '# r\n')
  sh(root, 'add', '-A')
  sh(root, 'commit', '-q', '-m', 'init')
  project = repo.createProject('p', root)
  workers = []
  n = 0
  vi.mocked(getAdapter).mockImplementation(() => ({
    provider: 'claude',
    run(opts: AgentRunOptions, _event: (e: AgentEvent) => void) {
      const props = (opts.jsonSchema as any)?.properties ?? {}
      let result: AgentResult
      if (props.verdict) result = ok({ verdict: 'approve', summary: 'fine', comments: [] })
      else if (props.tier) result = ok({ tier: 'light', workerIndex: 0, summary: 'plan', instructions: 'do it', question: '' })
      else {
        workers.push({ resume: opts.resumeSessionId, accountId: opts.accountId, prompt: opts.prompt })
        writeFileSync(join(opts.cwd, `change${n}.txt`), 'x\n')
        result = { ...ok(null, 'done'), sessionId: `sess-${++n}` }
      }
      return { result: Promise.resolve(result), cancel: vi.fn() }
    }
  }))
})
afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

async function run(id: string, feedback?: string) {
  startTask(id, feedback ? { feedback } : undefined)
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 25))
    if (!isRunning(id)) break
  }
}

describe('subscription accounts and session resume', () => {
  it('runs on the active account and resumes with the account that created the session', async () => {
    const provider = project.settings.agents.workers[0].provider as 'claude' | 'codex'
    const work = createAccount(provider, 'Work')
    setActiveAccount(provider, work.id)
    const task = repo.createTask({ projectId: project.id, title: 't', description: 'Update README.md copy.', column: 'in_progress' })
    await run(task.id)
    expect(workers[0]).toMatchObject({ resume: null, accountId: work.id })

    // Switching the active account does not move an existing session to another account.
    setActiveAccount(provider, DEFAULT_ACCOUNT_ID[provider])
    await run(task.id, 'more')
    expect(workers[1]).toMatchObject({ resume: 'sess-1', accountId: work.id })

    // When that account is removed, the follow-up starts a fresh session on the active account
    // with complete task, request, and existing-work context, without re-planning.
    deleteAccount(work.id)
    await run(task.id, 'again')
    expect(workers[2].resume ?? null).toBeNull()
    expect(workers[2].accountId).toBe(DEFAULT_ACCOUNT_ID[provider])
    expect(workers[2].prompt).toContain('<task>')
    expect(workers[2].prompt).toContain('again')
    expect(workers[2].prompt).toContain(task.description)
    expect(workers[2].prompt).toContain('Starting fresh without earlier conversation')
    expect(repo.listRuns(task.id).filter((r) => r.role === 'orchestrator')).toHaveLength(1)
  }, 15_000)
})
