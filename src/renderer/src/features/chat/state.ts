import { createStore } from 'zustand/vanilla'
import type { AideApi } from '@shared/api'
import type { ChatMessage } from '@shared/types'

export interface ProjectChat {
  messages: ChatMessage[]
  draft: string
  loading: boolean
  loaded: boolean
  sending: boolean
  clearing: boolean
  error: string | null
}

export const EMPTY_CHAT: ProjectChat = { messages: [], draft: '', loading: true, loaded: false, sending: false, clearing: false, error: null }

export function mergeChatMessages(current: ChatMessage[], incoming: ChatMessage[], projectId: string): ChatMessage[] {
  const byId = new Map(current.filter((m) => m.projectId === projectId).map((m) => [m.id, m]))
  for (const message of incoming) {
    if (message.projectId !== projectId) continue
    const previous = byId.get(message.id)
    if (!previous || previous.revision < message.revision) byId.set(message.id, message)
  }
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence)
}

/** Kept outside the view so drafts and pending sends survive tab/project switches. */
export function createChatStore(api: Pick<AideApi, 'chat'> & { on: Pick<AideApi['on'], 'chatChanged' | 'chatCleared'> }) {
  const store = createStore<{ projects: Record<string, ProjectChat> }>(() => ({ projects: {} }))
  const get = (id: string) => store.getState().projects[id] ?? EMPTY_CHAT
  const update = (id: string, patch: Partial<ProjectChat>) => store.setState((s) => ({ projects: { ...s.projects, [id]: { ...get(id), ...patch } } }))
  const merge = (id: string, messages: ChatMessage[]) => update(id, { messages: mergeChatMessages(get(id).messages, messages, id) })
  return {
    store,
    draft(id: string, draft: string) { update(id, { draft }) },
    connect(id: string) {
      let alive = true
      let settled = false
      const pending: Array<{ type: 'changed'; message: ChatMessage } | { type: 'cleared' }> = []
      update(id, { loading: true, error: null })
      // Subscribe first and buffer until initial history resolves so clears/updates replay in order.
      const unsubChanged = api.on.chatChanged((message) => {
        if (!alive || message.projectId !== id) return
        if (!settled) pending.push({ type: 'changed', message })
        else merge(id, [message])
      })
      const unsubCleared = api.on.chatCleared((payload) => {
        if (!alive || payload.projectId !== id) return
        if (!settled) pending.push({ type: 'cleared' })
        else update(id, { messages: [] })
      })
      void api.chat.history(id).then((snapshot) => {
        if (!alive) return
        settled = true
        let messages = mergeChatMessages([], snapshot.messages, id)
        for (const ev of pending) {
          messages = ev.type === 'cleared' ? [] : mergeChatMessages(messages, [ev.message], id)
        }
        update(id, { messages, loading: false, loaded: true })
      }, (error) => { if (alive) update(id, { loading: false, loaded: false, error: String(error) }) })
      return () => { alive = false; unsubChanged(); unsubCleared() }
    },
    async send(id: string) {
      const before = get(id)
      if (!before.loaded || before.loading || before.sending || before.clearing || before.messages.some((m) => m.status === 'running') || !before.draft.trim()) return
      const content = before.draft
      update(id, { sending: true, error: null })
      try {
        const snapshot = await api.chat.send(id, content)
        merge(id, snapshot.messages)
        update(id, { draft: get(id).draft === content ? '' : get(id).draft })
      } catch (error) {
        update(id, { error: String(error) })
      } finally {
        update(id, { sending: false })
      }
    },
    async clear(id: string) {
      const before = get(id)
      if (!before.loaded || before.loading || before.sending || before.clearing || before.messages.length === 0 || before.messages.some((m) => m.status === 'running')) return
      const beforeIds = new Set(before.messages.map((m) => m.id))
      update(id, { clearing: true, error: null })
      try {
        await api.chat.clear(id)
        update(id, { messages: get(id).messages.filter((m) => !beforeIds.has(m.id)) })
      } catch (error) {
        update(id, { error: String(error) })
      } finally {
        update(id, { clearing: false })
      }
    },
    async stop(id: string, messageId: string) {
      try { await api.chat.cancel(id, messageId) } catch (error) { update(id, { error: String(error) }) }
    }
  }
}
