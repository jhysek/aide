import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '../src/shared/types'

const mocks = vi.hoisted(() => ({ move: vi.fn(), list: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: mocks.error } }))

let useStore: typeof import('../src/renderer/src/store/useStore').useStore

function task(id: string, projectId = 'project'): Task {
  return { agentGuard: false, id, projectId, title: id, description: '', column: 'backlog', runState: 'idle', statusText: null, order: 0,
    branch: null, worktreePath: null, appliedCommit: null, attachments: [], createdAt: 1, updatedAt: 1 }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

beforeAll(async () => {
  vi.stubGlobal('window', { aide: { tasks: { move: mocks.move, list: mocks.list } } })
  vi.stubGlobal('localStorage', { getItem: () => null })
  useStore = (await import('../src/renderer/src/store/useStore')).useStore
})
afterAll(() => { vi.unstubAllGlobals() })
beforeEach(() => {
  mocks.move.mockReset().mockRejectedValue(new Error('Column has changed'))
  mocks.list.mockReset()
  mocks.error.mockClear()
  useStore.setState({ activeProjectId: 'other-project', tasks: { a: task('a'), b: task('b'), removed: task('removed'), other: task('other', 'other-project') } })
})

describe('desktop rejected moves', () => {
  it('replaces the affected project with current tasks after a stale move is rejected', async () => {
    const refreshed = [task('a'), { ...task('b'), column: 'review' as const }, task('created-on-phone')]
    mocks.list.mockResolvedValue(refreshed)
    const move = useStore.getState().moveTask('a', 'done', ['a', 'b'])
    expect(useStore.getState().tasks.a.column).toBe('done')
    await move
    expect(mocks.list).toHaveBeenCalledWith('project')
    expect(useStore.getState().tasks).toEqual({ ...Object.fromEntries(refreshed.map((t) => [t.id, t])), other: task('other', 'other-project') })
    expect(mocks.error).toHaveBeenCalledWith('Could not move task', expect.any(Object))
  })

  it('preserves newer changes, additions and removals received during the refresh', async () => {
    const refresh = deferred<Task[]>()
    mocks.list.mockReturnValue(refresh.promise)
    const move = useStore.getState().moveTask('a', 'done', ['a', 'b'])
    await Promise.resolve()
    expect(mocks.list).toHaveBeenCalledOnce()
    const newer = { ...task('a'), column: 'review' as const, runState: 'waiting' as const, updatedAt: 2 }
    useStore.setState((s) => {
      const tasks: Record<string, Task> = { ...s.tasks, a: newer, live: task('live') }
      delete tasks.b
      return { tasks }
    })
    refresh.resolve([task('a'), task('b'), task('from-snapshot')])
    await move
    expect(useStore.getState().tasks.a).toEqual(newer)
    expect(useStore.getState().tasks.b).toBeUndefined()
    expect(useStore.getState().tasks.live).toEqual(task('live'))
    expect(useStore.getState().tasks['from-snapshot']).toEqual(task('from-snapshot'))
    expect(useStore.getState().tasks.removed).toBeUndefined()
  })

  it('rolls back optimistic changes if refresh fails without overwriting newer events', async () => {
    const refresh = deferred<Task[]>()
    mocks.list.mockReturnValue(refresh.promise)
    const move = useStore.getState().moveTask('a', 'done', ['a', 'b'])
    await Promise.resolve()
    const newer = { ...task('b'), column: 'review' as const, updatedAt: 2 }
    useStore.setState((s) => ({ tasks: { ...s.tasks, b: newer } }))
    refresh.reject(new Error('Disconnected'))
    await move
    expect(useStore.getState().tasks.a).toEqual(task('a'))
    expect(useStore.getState().tasks.b).toEqual(newer)
  })
})
