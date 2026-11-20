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
import { cancelTask, isRunning, startTask, steerTask } from '../src/main/orchestration/pipeline'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const res = (over: Partial<AgentResult> = {}): AgentResult => ({ exitCode: 0, sessionId: 'sess-1', finalText: 'done', structured: null, isError: false, cancelled: false, ...over })

interface Call { role: 'orchestrator' | 'worker' | 'reviewer'; opts: AgentRunOptions }

let dir: string
let project: Project
let calls: Call[]
let cancels: number
/** When set, the first worker call hangs until cancelled. */
let hangFirstWorker: boolean
let hangReviewer: boolean
let reviewerStarted: boolean
let releaseReviewer: () => void
let workerCount: number

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-steer-'))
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
  calls = []
  cancels = 0
  hangFirstWorker = false
  hangReviewer = false
  reviewerStarted = false
  releaseReviewer = () => {}
  workerCount = 0
  vi.mocked(getAdapter).mockImplementation(() => ({
    provider: 'claude',
    run(opts: AgentRunOptions, event: (e: AgentEvent) => void) {
      const props = (opts.jsonSchema as any)?.properties ?? {}
      if (props.verdict) {
        calls.push({ role: 'reviewer', opts })
        reviewerStarted = true
        const approve = res({ structured: { verdict: 'approve', summary: 'fine', comments: [] } })
        if (!hangReviewer) return { result: Promise.resolve(approve), cancel: vi.fn() }
        return { result: new Promise<AgentResult>((r) => { releaseReviewer = () => r(approve) }), cancel: vi.fn() }
      }
      if (props.tier) {
        calls.push({ role: 'orchestrator', opts })
        return { result: Promise.resolve(res({ structured: { tier: 'light', workerIndex: 0, summary: 'plan', instructions: 'do it', question: '' } })), cancel: vi.fn() }
      }
      calls.push({ role: 'worker', opts })
      const n = ++workerCount
      writeFileSync(join(opts.cwd, `change${n}.txt`), 'x\n')
      event({ type: 'session', sessionId: 'sess-1' } as AgentEvent)
      if (hangFirstWorker && n === 1) {
        let resolve!: (r: AgentResult) => void
        const result = new Promise<AgentResult>((r) => { resolve = r })
        return { result, cancel: () => { cancels++; resolve(res({ cancelled: true, sessionId: null, finalText: '' })) } }
      }
      return { result: Promise.resolve(res()), cancel: vi.fn() }
    }
  }))
})
afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await sleep(25)
  expect(cond()).toBe(true)
}
async function settle(id: string) {
  await until(() => !isRunning(id))
  return repo.getTask(id)
}
const newTask = () => repo.createTask({ projectId: project.id, title: 't', description: 'd', column: 'in_progress' })
const workers = () => calls.filter((c) => c.role === 'worker')

describe('steering', () => {
  it('interrupts a running worker and resumes its session with the message', async () => {
    hangFirstWorker = true
    const task = newTask()
    startTask(task.id)
    await until(() => workers().length === 1)
    await sleep(50)
    expect(steerTask(task.id, 'use tabs, not spaces', [])).toBe(true)
    const t = await settle(task.id)
    expect(cancels).toBe(1)
    expect(workers()).toHaveLength(2)
    expect(workers()[1].opts.resumeSessionId).toBe('sess-1')
    expect(workers()[1].opts.prompt).toContain('use tabs, not spaces')
    expect(t.statusText).not.toBe('Stopped')
    expect(t).toMatchObject({ column: 'review', runState: 'waiting' })
    expect(calls.filter((c) => c.role === 'reviewer')).toHaveLength(1)
  })

  it('cancel still wins over queued steering', async () => {
    hangFirstWorker = true
    const task = newTask()
    startTask(task.id)
    await until(() => workers().length === 1)
    await sleep(50)
    steerTask(task.id, 'change course', [])
    cancelTask(task.id)
    const t = await settle(task.id)
    expect(t).toMatchObject({ runState: 'idle', statusText: 'Stopped' })
    expect(workers()).toHaveLength(1)
  })

  it('delivers steering sent during the review to the worker', async () => {
    hangReviewer = true
    const task = newTask()
    startTask(task.id)
    await until(() => reviewerStarted)
    expect(steerTask(task.id, 'also add docs', [])).toBe(true)
    hangReviewer = false
    releaseReviewer()
    const t = await settle(task.id)
    expect(workers()).toHaveLength(2)
    expect(workers()[1].opts.prompt).toContain('also add docs')
    expect(workers()[1].opts.resumeSessionId).toBe('sess-1')
    expect(t).toMatchObject({ column: 'review', runState: 'waiting' })
  })

  it('returns false for a task that is not running', () => {
    expect(steerTask('nope', 'hi', [])).toBe(false)
  })

  it('deduplicates unchanged images across compatible fix rounds, redelivers changed/steering images, keeps reviewer independent, and does not confirm cancelled delivery', async () => {
    const imgA = join(dir, 'img-a.png')
    const imgB = join(dir, 'img-b.png')
    writeFileSync(imgA, 'png-v1')
    writeFileSync(imgB, 'png-b-v1')

    let revCount = 0
    let workerAttempt = 0
    vi.mocked(getAdapter).mockImplementation(() => ({
      provider: 'codex',
      run(opts: AgentRunOptions, event: (e: AgentEvent) => void) {
        const props = (opts.jsonSchema as any)?.properties ?? {}
        if (props.verdict) {
          calls.push({ role: 'reviewer', opts })
          revCount++
          const verdict = revCount === 1
            ? { verdict: 'changes', summary: 'need fix', comments: ['fix img usage'] }
            : { verdict: 'approve', summary: 'good', comments: [] }
          return { result: Promise.resolve(res({ structured: verdict })), cancel: vi.fn() }
        }
        if (props.tier) {
          calls.push({ role: 'orchestrator', opts })
          return { result: Promise.resolve(res({ structured: { tier: 'light', workerIndex: 0, summary: 'plan', instructions: 'do it', question: '' } })), cancel: vi.fn() }
        }
        calls.push({ role: 'worker', opts })
        const n = ++workerAttempt
        writeFileSync(join(opts.cwd, `w${n}.txt`), `v${n}\n`)
        event({ type: 'session', sessionId: 'sess-1' } as AgentEvent)
        if (n === 1) {
          // Mutate imgA before fix round 2? First test unchanged fix round 2, so wait for reviewer.
        }
        return { result: Promise.resolve(res()), cancel: vi.fn() }
      }
    }))

    const created = repo.createTask({
      projectId: project.id,
      title: 'Images',
      description: 'Use attached image',
      column: 'in_progress'
    })
    const task = repo.updateTask(created.id, {
      attachments: [{ id: 'att-a', name: 'img-a.png', path: imgA, mimeType: 'image/png', size: 6, createdAt: 0 }]
    })
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')
    expect(workers()).toHaveLength(2)
    expect(workers()[0].opts.images).toEqual([imgA])
    // Fix round 2: compatible resumed worker omits unchanged imgA from images but retains readablePaths.
    expect(workers()[1].opts.resumeSessionId).toBe('sess-1')
    expect(workers()[1].opts.images).toEqual([])
    expect(workers()[1].opts.readablePaths).toEqual([imgA])
    // Fresh reviewers independently receive full relevant images on every round.
    const reviewers = calls.filter((c) => c.role === 'reviewer')
    expect(reviewers).toHaveLength(2)
    expect(reviewers[0].opts.images).toEqual([imgA])
    expect(reviewers[1].opts.images).toEqual([imgA])

    // Metrics privacy: confirmedImages contains only { id, fingerprint }, never paths or image bytes.
    const metricEvents = repo.listRuns(task.id)
      .flatMap((r) => repo.listRunEvents(r.id))
      .map((e) => e.event)
      .filter((e) => e.type === 'attempt_metrics')
    expect(JSON.stringify(metricEvents)).not.toContain(imgA)
    expect(JSON.stringify(metricEvents)).not.toContain('png-v1')

    // Modify imgA on disk and send a follow-up with imgB: both changed imgA and new imgB are delivered.
    calls = []
    revCount = 1 // approve immediately
    writeFileSync(imgA, 'png-v2')
    startTask(task.id, { feedback: 'update using new images', feedbackImages: [imgB] })
    await settle(task.id)
    expect(workers()[0].opts.resumeSessionId).toBe('sess-1')
    expect(workers()[0].opts.images).toEqual([imgA, imgB])

    // Cancelled attempt does not confirm delivery.
    calls = []
    hangFirstWorker = false
    let cancelResolve!: (r: AgentResult) => void
    vi.mocked(getAdapter).mockImplementation(() => ({
      provider: 'codex',
      run(opts: AgentRunOptions) {
        const props = (opts.jsonSchema as any)?.properties ?? {}
        if (props.tier) return { result: Promise.resolve(res({ structured: { tier: 'light', workerIndex: 0, summary: 'p', instructions: 'i', question: '' } })), cancel: vi.fn() }
        if (props.verdict) return { result: Promise.resolve(res({ structured: { verdict: 'approve', summary: 'ok', comments: [] } })), cancel: vi.fn() }
        calls.push({ role: 'worker', opts })
        return {
          result: new Promise<AgentResult>((r) => { cancelResolve = r }),
          cancel: () => cancelResolve(res({ cancelled: true, sessionId: null, finalText: '' }))
        }
      }
    }))
    const cancelledCreated = repo.createTask({
      projectId: project.id,
      title: 'Cancel img',
      description: 'Cancel test',
      column: 'in_progress'
    })
    const cancelledTask = repo.updateTask(cancelledCreated.id, {
      attachments: [{ id: 'att-c', name: 'img-a.png', path: imgA, mimeType: 'image/png', size: 6, createdAt: 0 }]
    })
    startTask(cancelledTask.id)
    await until(() => workers().length === 1)
    cancelTask(cancelledTask.id)
    await settle(cancelledTask.id)
    const cancelledMetrics = repo.listRuns(cancelledTask.id)
      .flatMap((r) => repo.listRunEvents(r.id))
      .map((e) => e.event)
      .find((e) => e.type === 'attempt_metrics' && e.promptKind === 'worker') as any
    expect(cancelledMetrics).toMatchObject({ outcome: 'cancelled', deliveryConfirmed: false })
    expect(cancelledMetrics.confirmedImages).toBeUndefined()
  }, 15_000)
})
