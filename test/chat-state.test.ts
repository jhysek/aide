import { describe, expect, it, vi } from 'vitest'
import type { AideApi } from '../src/shared/api'
import type { ChatMessage, ChatSnapshot } from '../src/shared/types'
import { createChatStore } from '../src/renderer/src/features/chat/state'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}
function message(id: string, projectId = 'p', revision = 0, status: ChatMessage['status'] = 'completed'): ChatMessage {
  return { id, projectId, revision, status, sequence: Number(id), role: 'assistant', content: id, provider: 'claude', model: 'model', createdAt: 1, updatedAt: 1, activity: [], createdTaskIds: [], error: null }
}
function setup() {
  const snapshots: ReturnType<typeof deferred<ChatSnapshot>>[] = []
  const listeners = new Set<(m: ChatMessage) => void>()
  const sent = deferred<ChatSnapshot>()
  const api = {
    chat: {
      history: vi.fn(() => { const d = deferred<ChatSnapshot>(); snapshots.push(d); return d.promise }),
      send: vi.fn(() => sent.promise), cancel: vi.fn(async () => {})
    },
    on: { chatChanged: (cb: (m: ChatMessage) => void) => { listeners.add(cb); return () => { listeners.delete(cb) } } }
  } satisfies Pick<AideApi, 'chat'> & { on: Pick<AideApi['on'], 'chatChanged'> }
  return { ...createChatStore(api), api, snapshots, sent, listeners, event: (m: ChatMessage) => listeners.forEach((l) => l(m)) }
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
})
