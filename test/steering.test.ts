import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
import { tasks } from '../src/main/services/tasks'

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

  it('delivers documents via readablePaths without --image, preserves them on resumed steering and requestChanges, and handles plan mode', async () => {
    const specPdf = join(dir, 'spec.pdf')
    const notesMd = join(dir, 'notes.md')
    const followTxt = join(dir, 'followup.txt')
    const steerPdf = join(dir, 'steer.pdf')
    const imgA = join(dir, 'img-a.png')
    writeFileSync(specPdf, '%PDF-1.4')
    writeFileSync(notesMd, '# Notes')
    writeFileSync(followTxt, 'Follow-up text')
    writeFileSync(steerPdf, '%PDF-1.4 steer')
    writeFileSync(imgA, 'png-v1')

    // 1. Document-only task: images stay empty on orchestrator, worker, and reviewer; readablePaths + prompts include documents.
    const docCreated = repo.createTask({ projectId: project.id, title: 'Docs only', description: 'Read attached docs', column: 'in_progress' })
    const docTask = repo.updateTask(docCreated.id, {
      attachments: [
        { id: 'att-pdf', name: 'spec.pdf', path: specPdf, mimeType: 'application/pdf', size: 8, createdAt: 0 },
        { id: 'att-md', name: 'notes.md', path: notesMd, mimeType: 'text/markdown', size: 7, createdAt: 0 }
      ]
    })
    startTask(docTask.id)
    await settle(docTask.id)
    const orch = calls.find((c) => c.role === 'orchestrator')!
    const rev = calls.find((c) => c.role === 'reviewer')!
    expect(orch.opts.images ?? []).toEqual([])
    expect(orch.opts.readablePaths).toEqual([specPdf, notesMd])
    expect(orch.opts.prompt).toContain(specPdf)
    expect(workers()[0].opts.images ?? []).toEqual([])
    expect(workers()[0].opts.readablePaths).toEqual([specPdf, notesMd])
    expect(workers()[0].opts.prompt).toContain(notesMd)
    expect(rev.opts.images ?? []).toEqual([])
    expect(rev.opts.readablePaths).toEqual([specPdf, notesMd])

    // 2. Resumed follow-up with a new document only (no delta images) delivers the document in continuation prompt and readablePaths.
    calls = []
    startTask(docTask.id, { feedback: 'check followup doc', feedbackDocuments: [followTxt] })
    await settle(docTask.id)
    expect(workers()[0].opts.resumeSessionId).toBe('sess-1')
    expect(workers()[0].opts.images ?? []).toEqual([])
    expect(workers()[0].opts.readablePaths).toEqual([specPdf, notesMd, followTxt])
    expect(workers()[0].opts.prompt).toContain(followTxt)

    // 3. Mixed image + document task: steering with a document during review (after worker 1 succeeded) delivers steered doc
    // in continuation prompt while keeping confirmed unchanged image out of opts.images.
    calls = []
    workerCount = 0
    reviewerStarted = false
    hangReviewer = true
    const mixedCreated = repo.createTask({ projectId: project.id, title: 'Mixed', description: 'Img + doc', column: 'in_progress' })
    const mixedTask = repo.updateTask(mixedCreated.id, {
      attachments: [
        { id: 'm-img', name: 'img-a.png', path: imgA, mimeType: 'image/png', size: 6, createdAt: 0 },
        { id: 'm-md', name: 'notes.md', path: notesMd, mimeType: 'text/markdown', size: 7, createdAt: 0 }
      ]
    })
    startTask(mixedTask.id)
    await until(() => reviewerStarted)
    expect(workers()[0].opts.images).toEqual([imgA])
    expect(workers()[0].opts.readablePaths).toEqual([notesMd])
    expect(steerTask(mixedTask.id, 'use this pdf too', [], [steerPdf])).toBe(true)
    hangReviewer = false
    releaseReviewer()
    await settle(mixedTask.id)
    expect(workers()).toHaveLength(2)
    expect(workers()[1].opts.resumeSessionId).toBe('sess-1')
    expect(workers()[1].opts.images).toEqual([])
    expect(workers()[1].opts.readablePaths).toEqual([imgA, notesMd, steerPdf])
    expect(workers()[1].opts.prompt).toContain(steerPdf)

    // 4. Plan mode with attached document passes readablePaths without images.
    calls = []
    const planCreated = repo.createTask({ projectId: project.id, title: 'Plan with PDF', description: 'Plan it', mode: 'plan', column: 'in_progress' })
    const planTask = repo.updateTask(planCreated.id, {
      attachments: [{ id: 'p-pdf', name: 'spec.pdf', path: specPdf, mimeType: 'application/pdf', size: 8, createdAt: 0 }]
    })
    startTask(planTask.id)
    await settle(planTask.id)
    expect(repo.listRuns(planTask.id)[0].role).toBe('orchestrator')
    expect(calls[0].opts.images ?? []).toEqual([])
    expect(calls[0].opts.readablePaths).toEqual([specPdf])
    expect(calls[0].opts.prompt).toContain(specPdf)
  }, 15_000)

  it('includes steered documents in subsequent reviewerPrompt and fresh worker fallback bootstrapFor', async () => {
    const steerPdf = join(dir, 'steered-spec.pdf')
    writeFileSync(steerPdf, '%PDF-1.4 steered')

    // Ensure fallback worker exists on another provider (codex) for rate-limit fallback.
    project = repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        agents: {
          ...project.settings.agents,
          workers: [
            { provider: 'claude', model: 'm-light', tier: 'light', label: 'Light' },
            { provider: 'codex', model: 'm-fallback', tier: 'light', label: 'Fallback' }
          ]
        }
      }
    })

    let revCount = 0
    let wCount = 0
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run(opts: AgentRunOptions, event: (e: AgentEvent) => void) {
        const props = (opts.jsonSchema as any)?.properties ?? {}
        if (props.verdict) {
          calls.push({ role: 'reviewer', opts })
          revCount++
          const verdict = revCount === 1
            ? { verdict: 'changes', summary: 'need fix', comments: ['apply steered spec'] }
            : { verdict: 'approve', summary: 'ok', comments: [] }
          return { result: Promise.resolve(res({ structured: verdict })), cancel: vi.fn() }
        }
        if (props.tier) {
          calls.push({ role: 'orchestrator', opts })
          return { result: Promise.resolve(res({ structured: { tier: 'light', workerIndex: 0, summary: 'plan', instructions: 'do it', question: '' } })), cancel: vi.fn() }
        }
        calls.push({ role: 'worker', opts })
        const n = ++wCount
        if (n === 1) {
          let resolve!: (r: AgentResult) => void
          const result = new Promise<AgentResult>((r) => { resolve = r })
          event({ type: 'session', sessionId: 'sess-1' } as AgentEvent)
          return { result, cancel: () => resolve(res({ cancelled: true, sessionId: null, finalText: '' })) }
        }
        if (n === 3 && provider === 'claude') {
          // Simulate quota exhaustion on fix round so pipeline falls back to fresh codex worker.
          return { result: Promise.resolve(res({ isError: true, rateLimited: true, errorMessage: 'usage limit reached', sessionId: null })), cancel: vi.fn() }
        }
        writeFileSync(join(opts.cwd, `f${n}.txt`), 'x\n')
        event({ type: 'session', sessionId: `sess-${n}` } as AgentEvent)
        return { result: Promise.resolve(res({ sessionId: `sess-${n}` })), cancel: vi.fn() }
      }
    }))

    const task = newTask()
    startTask(task.id)
    await until(() => workers().length === 1)
    await sleep(50)
    expect(steerTask(task.id, 'follow steered spec', [], [steerPdf])).toBe(true)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')

    const reviewers = calls.filter((c) => c.role === 'reviewer')
    expect(reviewers).toHaveLength(2)
    expect(reviewers[0].opts.images ?? []).toEqual([])
    expect(reviewers[0].opts.readablePaths).toContain(steerPdf)
    expect(reviewers[0].opts.prompt).toContain(steerPdf)

    // Worker 4 is the fresh fallback codex worker on the fix round; its bootstrap prompt must retain steerPdf.
    const fallbackWorker = workers().at(-1)!
    expect(fallbackWorker.opts.resumeSessionId ?? null).toBeNull()
    expect(fallbackWorker.opts.images ?? []).toEqual([])
    expect(fallbackWorker.opts.readablePaths).toContain(steerPdf)
    expect(fallbackWorker.opts.prompt).toContain(steerPdf)
  }, 15_000)

  it('includes a document arriving during review in the resumed reviewer fix prompt', async () => {
    hangReviewer = true
    const baseAdapter = vi.mocked(getAdapter).getMockImplementation()!
    vi.mocked(getAdapter).mockImplementation((provider) => {
      const adapter = baseAdapter(provider)
      return { ...adapter, run(opts, event) {
        const process = adapter.run(opts, event)
        if (!(opts.jsonSchema as any)?.properties?.verdict) return process
        return { ...process, result: process.result.then((result) => ({ ...result, sessionId: 'review-session' })) }
      } }
    })
    const task = tasks.create({ projectId: project.id, title: 'Review steering', description: 'Use specifications', images: [
      { name: 'original.md', mimeType: 'text/markdown', data: new TextEncoder().encode('# Original spec') }
    ] })
    startTask(task.id, { reviewerReuse: true })
    await until(() => reviewerStarted)
    await tasks.steer(task.id, 'Use the revised specification', [
      { name: 'revised.pdf', mimeType: 'application/pdf', data: new TextEncoder().encode('%PDF-1.4 revised') }
    ])
    hangReviewer = false
    releaseReviewer()
    expect((await settle(task.id)).runState).toBe('waiting')

    const reviewers = calls.filter((c) => c.role === 'reviewer')
    expect(reviewers).toHaveLength(2)
    const revisedPath = workers()[1].opts.readablePaths!.find((p) => p.endsWith('.pdf'))!
    expect(revisedPath).toBeDefined()
    expect(reviewers[0].opts.prompt).not.toContain(revisedPath)
    expect(reviewers[1].opts.resumeSessionId).toBe('review-session')
    expect(reviewers[1].opts.prompt).toContain('Fix round review')
    for (const call of [workers()[1], reviewers[1]]) {
      expect(call.opts.images ?? []).toEqual([])
      expect(call.opts.readablePaths).toContain(revisedPath)
      expect(call.opts.prompt).toContain(revisedPath)
    }
    expect(reviewers[1].opts.prompt).toContain(task.attachments[0].path)
  }, 15_000)

  it.each([0, 19, 20])('validates dispatcher inheritance before splitting and preserves requestChanges documents (%i parent attachments)', async (count) => {
    const multiDir = mkdtempSync(join(tmpdir(), 'aide-multi-split-'))
    try {
      for (const name of ['api', 'web']) {
        const r = join(multiDir, name)
        mkdirSync(r, { recursive: true })
        sh(r, 'init', '-q', '-b', 'main')
        sh(r, 'config', 'user.email', 't@example.com')
        sh(r, 'config', 'user.name', 'T')
        writeFileSync(join(r, 'README.md'), `# ${name}\n`)
        sh(r, 'add', '-A')
        sh(r, 'commit', '-q', '-m', 'init')
      }
      const multiProject = repo.createProject('Multi', multiDir)
      repo.updateProject(multiProject.id, { settings: { ...multiProject.settings, repos: ['api', 'web'] } })

      let dispatchCalls = 0
      vi.mocked(getAdapter).mockImplementation((provider) => ({
        provider,
        run(opts: AgentRunOptions, event: (e: AgentEvent) => void) {
          const props = (opts.jsonSchema as any)?.properties ?? {}
          if (props.assignments) {
            calls.push({ role: 'orchestrator', opts })
            dispatchCalls++
            if (dispatchCalls === 1) {
              return { result: Promise.resolve(res({ structured: { summary: '', assignments: [], question: 'Which spec applies?' } })), cancel: vi.fn() }
            }
            return {
              result: Promise.resolve(res({
                structured: {
                  summary: 'Split work',
                  question: '',
                  assignments: [
                    { repo: 'api', newRepo: false, title: 'API task', tier: 'light', workerIndex: 0, review: false, executor: 'worker', summary: 'API', instructions: 'Update API', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [] },
                    { repo: 'web', newRepo: false, title: 'Web task', tier: 'light', workerIndex: 0, review: false, executor: 'worker', summary: 'Web', instructions: 'Update Web', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [] }
                  ]
                }
              })),
              cancel: vi.fn()
            }
          }
          calls.push({ role: 'worker', opts })
          writeFileSync(join(opts.cwd, 'changed.txt'), 'ok\n')
          event({ type: 'session', sessionId: 'child-sess' } as AgentEvent)
          return { result: Promise.resolve(res({ sessionId: 'child-sess' })), cancel: vi.fn() }
        }
      }))

      let parent = repo.createTask({ projectId: multiProject.id, title: 'Cross-repo', description: 'Build feature', column: 'in_progress' })
      const uploads = Array.from({ length: count }, (_, i) => ({ name: `spec-${i}.txt`, mimeType: 'text/plain', data: new TextEncoder().encode(`spec ${i}`) }))
      for (let i = 0; i < uploads.length; i += 10) parent = await tasks.addAttachments(parent.id, uploads.slice(i, i + 10))
      startTask(parent.id)
      const needsInput = await settle(parent.id)
      expect(needsInput.runState).toBe('needs_input')

      calls = []
      await tasks.requestChanges(parent.id, 'Follow this PDF spec', [
        { name: 'cross-spec.pdf', mimeType: 'application/pdf', data: new TextEncoder().encode('%PDF-1.4 cross') }
      ])
      if (count === 20) {
        const failed = await settle(parent.id)
        expect(failed.runState).toBe('failed')
        expect(failed.statusText).toContain('at most 20 attachments')
        expect(failed.attachments).toEqual(parent.attachments)
        expect(repo.listTasks(multiProject.id)).toHaveLength(1)
        expect(readdirSync(join(dir, 'attachments'))).toEqual([parent.id])
        expect(readdirSync(join(dir, 'attachments', parent.id))).toHaveLength(21)
        expect(workers()).toEqual([])
        return
      }
      await until(() => {
        const children = repo.listTasks(multiProject.id).filter((t) => t.parentId === parent.id)
        return children.length === 2 && children.every((c) => !isRunning(c.id)) && !isRunning(parent.id)
      })

      const children = repo.listTasks(multiProject.id).filter((t) => t.parentId === parent.id)
      expect(children).toHaveLength(2)
      for (const child of children) {
        expect(child.attachments).toHaveLength(count + 1)
        expect(child.attachments.at(-1)).toMatchObject({ name: 'cross-spec.pdf', mimeType: 'application/pdf' })
        expect(child.attachments[0].path).toContain(child.id)
      }

      // Each child worker received its copied PDF path in readablePaths and prompt, never in opts.images.
      expect(workers()).toHaveLength(2)
      for (let i = 0; i < 2; i++) {
        const child = children[i]
        const w = workers().find((c) => c.opts.prompt.includes(child.attachments.at(-1)!.path))
        expect(w).toBeDefined()
        expect(w!.opts.images ?? []).toEqual([])
        expect(w!.opts.readablePaths).toEqual(child.attachments.map((a) => a.path))
      }

      // Deleting the parent task preserves each child's copied attachment on disk and via attachmentData.
      await tasks.remove(parent.id)
      for (const child of children) {
        expect(tasks.attachmentData(child.id, child.attachments.at(-1)!.id)).toMatch(/^data:application\/pdf;base64,/)
      }
    } finally {
      rmSync(multiDir, { recursive: true, force: true })
    }
  }, 15_000)
})
