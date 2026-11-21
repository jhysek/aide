import { describe, expect, it, vi } from 'vitest'
import type { AideApi } from '../src/shared/api'
import type { ChatMessage, ChatSnapshot } from '../src/shared/types'
import { createChatStore } from '../src/renderer/src/features/chat/state'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function message(id: string, projectId = 'p', revision = 0, status: ChatMessage['status'] = 'completed'): ChatMessage {
  return { source: 'user', mode: 'consult', scheduleId: null, approvalId: null, actions: [], changes: [], changesTruncated: false, undoable: false, undoneAt: null, id, projectId, revision, status, sequence: Number(id), role: 'assistant', content: id, provider: 'claude', model: 'model', createdAt: 1, updatedAt: 1, activity: [], createdTaskIds: [], error: null }
}
function setup() {
  const snapshots: ReturnType<typeof deferred<ChatSnapshot>>[] = []
  const clears: ReturnType<typeof deferred<ChatSnapshot>>[] = []
  const listeners = new Set<(m: ChatMessage) => void>()
  const clearedListeners = new Set<(payload: { projectId: string }) => void>()
  const sent = deferred<ChatSnapshot>()
  const api = {
    chat: {
      history: vi.fn(() => { const d = deferred<ChatSnapshot>(); snapshots.push(d); return d.promise }),
      send: vi.fn(() => sent.promise),
      cancel: vi.fn(async () => {}),
      clear: vi.fn(() => { const d = deferred<ChatSnapshot>(); clears.push(d); return d.promise })
    },
    on: {
      chatChanged: (cb: (m: ChatMessage) => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
      chatCleared: (cb: (payload: { projectId: string }) => void) => { clearedListeners.add(cb); return () => { clearedListeners.delete(cb) } }
    }
  } satisfies Pick<AideApi, 'chat'> & { on: Pick<AideApi['on'], 'chatChanged' | 'chatCleared'> }
  return {
    ...createChatStore(api),
    api,
    snapshots,
    clears,
    sent,
    listeners,
    clearedListeners,
    event: (m: ChatMessage) => listeners.forEach((l) => l(m)),
    cleared: (projectId: string) => clearedListeners.forEach((l) => l({ projectId }))
  }
}

describe('chat renderer state', () => {
  it('subscribes before loading, merges by revision, and ignores stale project snapshots', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    chat.event(message('2', 'p', 2))
    chat.event(message('3', 'other'))
    chat.snapshots[0].resolve({ activeMessageId: '2', messages: [message('1'), message('2', 'p', 0, 'running')] })
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages.map((m) => [m.id, m.revision])).toEqual([['1', 0], ['2', 2]])
    stop()
    expect(chat.listeners.size).toBe(0)
    expect(chat.clearedListeners.size).toBe(0)
    const staleStop = chat.connect('other')
    staleStop()
    chat.snapshots[1].resolve({ activeMessageId: null, messages: [message('4', 'other')] })
    await Promise.resolve()
    expect(chat.store.getState().projects.other.messages).toEqual([])
  })

  it('prevents duplicate sends and retains separate drafts while switching projects', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [] })
    await Promise.resolve()
    chat.draft('p', 'hello')
    chat.draft('other', 'other draft')
    const pending = chat.send('p')
    await chat.send('p')
    expect(chat.api.chat.send).toHaveBeenCalledOnce()
    stop()
    chat.draft('p', 'next draft')
    chat.sent.resolve({ activeMessageId: '1', messages: [message('1', 'p', 0, 'running')] })
    await pending
    expect(chat.store.getState().projects.p.draft).toBe('next draft')
    expect(chat.store.getState().projects.other.draft).toBe('other draft')
    await chat.send('p')
    expect(chat.api.chat.send).toHaveBeenCalledOnce()
  })

  it('restores completed background replies on remount and clears only an accepted draft', async () => {
    const chat = setup()
    const disconnect = chat.connect('p')
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [] })
    await Promise.resolve()
    chat.draft('p', 'hello')
    const pending = chat.send('p')
    chat.sent.resolve({ activeMessageId: '1', messages: [message('1', 'p', 0, 'running')] })
    await pending
    expect(chat.store.getState().projects.p.draft).toBe('')
    disconnect()
    const stop = chat.connect('p')
    chat.snapshots[1].resolve({ activeMessageId: null, messages: [message('1', 'p', 1)] })
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages[0].status).toBe('completed')
    stop()
  })

  it('clears messages while preserving draft and prevents duplicate or busy clears', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    await chat.clear('p')
    expect(chat.api.chat.clear).not.toHaveBeenCalled()

    chat.snapshots[0].resolve({ activeMessageId: null, messages: [message('1')] })
    await Promise.resolve()
    chat.draft('p', 'unsent text')

    const pending = chat.clear('p')
    expect(chat.store.getState().projects.p.clearing).toBe(true)
    await chat.clear('p')
    await chat.send('p')
    expect(chat.api.chat.clear).toHaveBeenCalledOnce()
    expect(chat.api.chat.send).not.toHaveBeenCalled()

    chat.clears[0].resolve({ activeMessageId: null, messages: [] })
    await pending
    expect(chat.store.getState().projects.p).toMatchObject({ messages: [], draft: 'unsent text', clearing: false, error: null })

    await chat.clear('p')
    expect(chat.api.chat.clear).toHaveBeenCalledOnce()

    chat.event(message('2', 'p', 0, 'running'))
    await chat.clear('p')
    expect(chat.api.chat.clear).toHaveBeenCalledOnce()
    stop()
  })

  it('applies live project-scoped chatCleared and buffers clear + subsequent message during connect', async () => {
    const chat = setup()
    const stop = chat.connect('p')
    chat.cleared('p')
    chat.event(message('2', 'p', 0))
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [message('1', 'p', 0)] })
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages.map((m) => m.id)).toEqual(['2'])

    chat.cleared('other')
    expect(chat.store.getState().projects.p.messages.map((m) => m.id)).toEqual(['2'])

    chat.cleared('p')
    expect(chat.store.getState().projects.p.messages).toEqual([])
    stop()
  })

  it('replaces stale messages on remount after a remote clear while unmounted and surfaces clear errors', async () => {
    const chat = setup()
    const firstStop = chat.connect('p')
    chat.snapshots[0].resolve({ activeMessageId: null, messages: [message('1', 'p', 0)] })
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages).toHaveLength(1)
    firstStop()

    const secondStop = chat.connect('p')
    chat.snapshots[1].resolve({ activeMessageId: null, messages: [] })
    await Promise.resolve()
    expect(chat.store.getState().projects.p.messages).toEqual([])

    chat.event(message('2', 'p', 0))
    const failed = chat.clear('p')
    chat.clears[0].reject(new Error('Clear failed'))
    await failed
    expect(chat.store.getState().projects.p).toMatchObject({
      clearing: false,
      error: 'Error: Clear failed'
    })
    expect(chat.store.getState().projects.p.messages.map((m) => m.id)).toEqual(['2'])
    secondStop()
  })
})
