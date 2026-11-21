import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKSPACE_TARGET, type DiffSummary, type Task } from '@shared/types'

const mocks = vi.hoisted(() => ({
  move: vi.fn(),
  list: vi.fn(),
  apply: vi.fn(),
  diffSummary: vi.fn(),
  error: vi.fn()
}))

vi.mock('sonner', () => ({ toast: { error: mocks.error } }))
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  dialog: {},
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))
vi.mock('../src/main/terminal/ptyManager', () => ({
  killTerminal: vi.fn(),
  ensureTerminal: vi.fn(),
  resizeTerminal: vi.fn(),
  writeTerminal: vi.fn()
}))
vi.mock('../src/main/orchestration/pipeline', () => ({
  startTask: vi.fn(),
  cancelTask: vi.fn(),
  isRunning: vi.fn(() => false)
}))

import { initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { tasks as service } from '../src/main/services/tasks'

type ApprovalModule = typeof import('../src/renderer/src/features/task/useTaskDiffSummary')
type StoreModule = typeof import('../src/renderer/src/store/useStore')

let approval: ApprovalModule
let useStore: StoreModule['useStore']

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    mode: 'implement',
    documentPath: null,
    projectId: 'p1',
    title: overrides.id,
    description: '',
    column: 'review',
    runState: 'waiting',
    statusText: null,
    order: 0,
    repo: '.',
    dispatchPlan: null,
    parentId: null,
    agentGuard: false,
    skipReview: false,
    direct: false,
    branch: 'aide/task',
    worktreePath: '/tmp/wt',
    appliedCommit: null,
    attachments: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const emptySummary: DiffSummary = { files: [], insertions: 0, deletions: 0, hasChanges: false }
const textSummary: DiffSummary = {
  files: [{ path: 'src/app.ts', insertions: 3, deletions: 1 }],
  insertions: 3,
  deletions: 1,
  hasChanges: true
}
const binaryOnlySummary: DiffSummary = {
  files: [{ path: 'assets/logo.png', insertions: 0, deletions: 0 }],
  insertions: 0,
  deletions: 0,
  hasChanges: true
}

beforeAll(async () => {
  vi.stubGlobal('window', {
    aide: {
      tasks: {
        move: mocks.move,
        list: mocks.list,
        apply: mocks.apply,
        diffSummary: mocks.diffSummary
      }
    }
  })
  vi.stubGlobal('localStorage', { getItem: () => null })
  useStore = (await import('../src/renderer/src/store/useStore')).useStore
  approval = await import('../src/renderer/src/features/task/useTaskDiffSummary')
})

afterAll(() => {
  vi.unstubAllGlobals()
})

beforeEach(() => {
  mocks.move.mockReset().mockResolvedValue(undefined)
  mocks.list.mockReset()
  mocks.apply.mockReset()
  mocks.diffSummary.mockReset()
  mocks.error.mockClear()
  useStore.setState({ applyTaskId: null, tasks: {} })
})

describe('review action eligibility', () => {
  it('shows Approve only when diff summary resolved with hasChanges === false', () => {
    const task = makeTask({ id: 't1' })
    expect(approval.getReviewAction(task, approval.IDLE_DIFF_SUMMARY)).toBeNull()
    expect(approval.getReviewAction(task, approval.LOADING_DIFF_SUMMARY)).toBeNull()
    expect(approval.getReviewAction(task, approval.ERROR_DIFF_SUMMARY)).toBeNull()
    expect(approval.getReviewAction(task, { status: 'ready', summary: emptySummary })).toBe('approve')
  })

  it('shows Apply to main when hasChanges === true, including binary files with zero line counts', () => {
    const task = makeTask({ id: 't1' })
    expect(approval.getReviewAction(task, { status: 'ready', summary: textSummary })).toBe('apply')
    expect(approval.getReviewAction(task, { status: 'ready', summary: binaryOnlySummary })).toBe('apply')
  })

  it('preserves workspace Mark done and excludes plan, running, non-review, and worktree-less tasks', () => {
    const readyEmpty = { status: 'ready', summary: emptySummary } as const
    expect(approval.getReviewAction(makeTask({ id: 'ws', repo: WORKSPACE_TARGET, worktreePath: null }), approval.IDLE_DIFF_SUMMARY)).toBe('mark_done')
    expect(approval.getReviewAction(makeTask({ id: 'plan', mode: 'plan' }), readyEmpty)).toBeNull()
    expect(approval.getReviewAction(makeTask({ id: 'run', runState: 'running' }), readyEmpty)).toBeNull()
    expect(approval.getReviewAction(makeTask({ id: 'prog', column: 'in_progress' }), readyEmpty)).toBeNull()
    expect(approval.getReviewAction(makeTask({ id: 'done', column: 'done', runState: 'idle' }), readyEmpty)).toBeNull()
    expect(approval.getReviewAction(makeTask({ id: 'nowt', worktreePath: null }), readyEmpty)).toBeNull()
  })
})

describe('diff summary invalidation and stale response cancellation', () => {
  it('changes request key on task id, worktree, runState, column, or updatedAt changes and disables when ineligible', () => {
    const base = makeTask({ id: 't1', worktreePath: '/wt/1', runState: 'waiting', column: 'review', updatedAt: 10 })
    const kBase = approval.diffSummaryRequestKey(base, true)
    expect(kBase).not.toBeNull()
    expect(approval.diffSummaryRequestKey({ ...base, id: 't2' }, true)).not.toBe(kBase)
    expect(approval.diffSummaryRequestKey({ ...base, worktreePath: '/wt/2' }, true)).not.toBe(kBase)
    expect(approval.diffSummaryRequestKey({ ...base, runState: 'running' }, true)).not.toBe(kBase)
    expect(approval.diffSummaryRequestKey({ ...base, column: 'in_progress' }, true)).not.toBe(kBase)
    expect(approval.diffSummaryRequestKey({ ...base, updatedAt: 11 }, true)).not.toBe(kBase)

    expect(approval.diffSummaryRequestKey(base, false)).toBeNull()
    expect(approval.diffSummaryRequestKey({ ...base, mode: 'plan' }, true)).toBeNull()
    expect(approval.diffSummaryRequestKey({ ...base, repo: WORKSPACE_TARGET }, true)).toBeNull()
    expect(approval.diffSummaryRequestKey({ ...base, worktreePath: null }, true)).toBeNull()
  })

  it('never leaks stale ready state across key changes on render', () => {
    const taskA = makeTask({ id: 'a', updatedAt: 1 })
    const taskB = makeTask({ id: 'b', updatedAt: 1 })
    const keyA = approval.diffSummaryRequestKey(taskA, true)!
    const keyB = approval.diffSummaryRequestKey(taskB, true)!

    const readyA = { key: keyA, status: 'ready' as const, summary: emptySummary }
    expect(approval.resolveDiffSummaryState(readyA, keyA)).toEqual({ status: 'ready', summary: emptySummary })
    expect(approval.resolveDiffSummaryState(readyA, keyB)).toEqual(approval.LOADING_DIFF_SUMMARY)
    expect(approval.resolveDiffSummaryState(readyA, null)).toEqual(approval.IDLE_DIFF_SUMMARY)
  })

  it('cancels obsolete async responses and records errors distinctly from empty diffs', async () => {
    const req1 = deferred<DiffSummary>()
    const req2 = deferred<DiffSummary>()
    mocks.diffSummary.mockReturnValueOnce(req1.promise).mockReturnValueOnce(req2.promise)

    const t1 = makeTask({ id: 't1', updatedAt: 1 })
    const t2 = makeTask({ id: 't1', updatedAt: 2 })
    const k1 = approval.diffSummaryRequestKey(t1, true)!
    const k2 = approval.diffSummaryRequestKey(t2, true)!

    let state: import('../src/renderer/src/features/task/useTaskDiffSummary').KeyedDiffSummaryState = {
      key: null,
      ...approval.IDLE_DIFF_SUMMARY
    }
    const setState = (next: typeof state) => {
      state = next
    }

    const cancel1 = approval.startDiffSummaryRequest(t1.id, k1, setState)
    expect(state.status).toBe('loading')

    // A newer run/update invalidates the earlier request before it resolves.
    cancel1()
    const cancel2 = approval.startDiffSummaryRequest(t2.id, k2, setState)

    req1.resolve(emptySummary)
    await Promise.resolve()
    expect(state).toEqual({ key: k2, ...approval.LOADING_DIFF_SUMMARY })
    expect(approval.getReviewAction(t2, approval.resolveDiffSummaryState(state, k2))).toBeNull()

    req2.reject(new Error('git failed'))
    await Promise.resolve()
    expect(state).toEqual({ key: k2, ...approval.ERROR_DIFF_SUMMARY })
    expect(approval.getReviewAction(t2, approval.resolveDiffSummaryState(state, k2))).toBeNull()

    cancel2()
  })
})

describe('approveTask completion and Done ordering', () => {
  it('moves the approved task to the top of its project Done column without calling apply or opening ApplyDialog', async () => {
    const target = makeTask({ id: 'rev', projectId: 'p1', column: 'review', runState: 'waiting', order: 0 })
    const doneOld = makeTask({ id: 'd2', projectId: 'p1', column: 'done', runState: 'idle', order: 1, createdAt: 20 })
    const doneFirst = makeTask({ id: 'd1', projectId: 'p1', column: 'done', runState: 'idle', order: 0, createdAt: 10 })
    const backlog = makeTask({ id: 'b1', projectId: 'p1', column: 'backlog', runState: 'idle', order: 0 })
    const otherProjectDone = makeTask({ id: 'other-done', projectId: 'p2', column: 'done', runState: 'idle', order: 0 })

    useStore.setState({
      tasks: {
        [target.id]: target,
        [doneOld.id]: doneOld,
        [doneFirst.id]: doneFirst,
        [backlog.id]: backlog,
        [otherProjectDone.id]: otherProjectDone
      }
    })

    // Simulate a new Done task arriving after initial render, before click.
    const arrivedBeforeClick = makeTask({ id: 'd0', projectId: 'p1', column: 'done', runState: 'idle', order: -1, createdAt: 5 })
    useStore.setState((s) => ({ tasks: { ...s.tasks, [arrivedBeforeClick.id]: arrivedBeforeClick } }))

    await approval.approveTask(target.id)

    expect(mocks.move).toHaveBeenCalledWith('rev', 'done', ['rev', 'd0', 'd1', 'd2'])
    expect(mocks.apply).not.toHaveBeenCalled()
    expect(useStore.getState().applyTaskId).toBeNull()
    expect(useStore.getState().tasks.rev.column).toBe('done')
    expect(useStore.getState().tasks.rev.order).toBe(0)
    expect(useStore.getState().tasks.d0.order).toBe(1)
    expect(useStore.getState().tasks['other-done'].order).toBe(0)
  })

  it('recovers through useStore.moveTask when the backend rejects the move', async () => {
    const target = makeTask({ id: 'rev', projectId: 'p1', column: 'review', runState: 'waiting', order: 0 })
    const existingDone = makeTask({ id: 'd1', projectId: 'p1', column: 'done', runState: 'idle', order: 0 })
    const serverSnapshot = [
      { ...target, column: 'review' as const },
      existingDone,
      makeTask({ id: 'd-remote', projectId: 'p1', column: 'done', runState: 'idle', order: 1 })
    ]

    mocks.move.mockRejectedValueOnce(new Error('Column has changed'))
    mocks.list.mockResolvedValueOnce(serverSnapshot)
    useStore.setState({ tasks: { [target.id]: target, [existingDone.id]: existingDone } })

    await approval.approveTask(target.id)

    expect(mocks.error).toHaveBeenCalledWith('Could not move task', expect.any(Object))
    expect(mocks.list).toHaveBeenCalledWith('p1')
    expect(useStore.getState().tasks.rev.column).toBe('review')
    expect(useStore.getState().tasks['d-remote'].column).toBe('done')
  })
})

describe('backend move to Done from Approve flow', () => {
  let dir: string
  let pid: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aide-approve-'))
    initDb(dir)
    pid = repo.createProject('P', join(dir, 'p')).id
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('places the approved review task first in Done and sets runState to idle', async () => {
    const oldDone = repo.createTask({ projectId: pid, title: 'old done', description: '', column: 'done' })
    const review = repo.createTask({ projectId: pid, title: 'unchanged', description: '', column: 'review' })
    repo.updateTask(review.id, { runState: 'waiting', worktreePath: '/tmp/wt', branch: 'aide/unchanged' })

    const updated = await service.move(review.id, 'done', [review.id, oldDone.id])
    expect(updated.column).toBe('done')
    expect(updated.runState).toBe('idle')

    const doneTasks = repo
      .listTasks(pid)
      .filter((t) => t.column === 'done')
      .sort((a, b) => a.order - b.order)
      .map((t) => t.id)
    expect(doneTasks).toEqual([review.id, oldDone.id])
  })
})
