import { useEffect, useRef, useState } from 'react'
import { useStore as useZustandStore } from 'zustand'
import { ArrowUp, MessageSquare, Square, LoaderCircle, ArrowUpRight, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { AgentConfig, ChatMessage, Project } from '@shared/types'
import { Button } from '@/components/ui'
import { FileMentionTextarea } from '@/components/FileMentionTextarea'
import { ModelPicker } from '@/components/ModelPicker'
import { useStore } from '@/store/useStore'
import { cn } from '@/lib/cn'
import { createChatStore, EMPTY_CHAT } from './state'

const chat = createChatStore(window.aide)

export function ChatView({ project }: { project: Project }) {
  const state = useZustandStore(chat.store, (s) => s.projects[project.id] ?? EMPTY_CHAT)
  const [retry, setRetry] = useState(0)
  const [savingModel, setSavingModel] = useState(false)
  const savingModelRef = useRef(false)
  const models = useStore((s) => s.models)
  const updateProject = useStore((s) => s.updateProject)
  const scroll = useRef<HTMLDivElement>(null)
  const nearBottom = useRef(true)
  const composing = useRef(false)
  const agent = project.settings.chatAgent ?? project.settings.agents.orchestrator
  const running = state.messages.find((m) => m.status === 'running')

  useEffect(() => chat.connect(project.id), [project.id, retry])
  useEffect(() => {
    if (nearBottom.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [state.messages])

  function openTask(id: string) {
    const store = useStore.getState()
    store.setProjectTab(project.id, 'tasks')
    store.selectTask(id)
  }

  async function selectModel(selected: AgentConfig) {
    if (savingModelRef.current) return
    savingModelRef.current = true
    setSavingModel(true)
    try {
      await updateProject({ ...project, settings: { ...project.settings, chatAgent: selected } })
    } catch (error) {
      toast.error('Could not change chat model', { description: String(error) })
    } finally {
      savingModelRef.current = false
      setSavingModel(false)
    }
  }

  function send() {
    if (!savingModelRef.current && !state.clearing) void chat.send(project.id)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-4 border-b border-line px-6 py-3">
        <div>
          <h1 className="text-[14px] font-medium">Project chat</h1>
          <p className="mt-0.5 text-[11px] text-muted">Read project files, research the web, and turn ideas into tasks.</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <div className="flex w-60">
            <ModelPicker models={models} value={agent} label="Chat model" requires={{ structuredOutput: true }}
              disabled={savingModel || state.sending || state.clearing || !!running}
              onChange={(selected) => void selectModel(selected)} />
          </div>
          <Button variant="ghost" size="sm" title="Clear chat history" aria-label="Clear chat history"
            disabled={!state.loaded || state.loading || state.sending || state.clearing || !!running || state.messages.length === 0}
            onClick={() => {
              if (!window.confirm('Clear chat history for this project? Tasks created from chat are kept.')) return
              void chat.clear(project.id)
            }}>
            <Trash2 size={13} /> {state.clearing ? 'Clearing…' : 'Clear'}
          </Button>
        </div>
      </div>
      <div ref={scroll} onScroll={() => {
        const el = scroll.current
        if (el) nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100
      }} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-3xl space-y-5" role="log" aria-label="Project conversation">
          {state.loading && <p className="text-[12px] text-muted">Loading conversation…</p>}
          {!state.loading && state.messages.length === 0 && (
            <div className="mx-auto max-w-md py-12 text-center">
              <MessageSquare size={28} className="mx-auto mb-4 text-accent" />
              <h2 className="text-[16px] font-medium">Think it through with AI</h2>
              <p className="mt-2 text-[13px] leading-relaxed text-muted">
                Ask about {project.name}. Your agent can read files in this project, use its CLAUDE.md and AGENTS.md instructions,
                and search the web. Ask it to create tasks when you’re ready to put ideas on the board.
                This conversation is saved with the project.
              </p>
            </div>
          )}
          {state.messages.map((message) => <Message key={message.id} message={message} openTask={openTask} />)}
        </div>
      </div>
      <div className="shrink-0 border-t border-line px-6 py-3">
        <div className="mx-auto max-w-3xl">
          {state.error && <div role="alert" className="mb-2 text-[12px] text-failed">
            {state.error}
            {!state.loaded && <button className="ml-2 underline" onClick={() => setRetry((v) => v + 1)}>Retry</button>}
          </div>}
          <FileMentionTextarea projectId={project.id} aria-label="Message" placeholder={`Ask about ${project.name}…`} rows={3} maxLength={32_000}
            value={state.draft} onValueChange={(v) => chat.draft(project.id, v)}
            onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !composing.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                send()
              }
            }} />
          <div className="mt-2 flex items-center justify-between">
            <span className="text-[11px] text-faint">Enter to send · Shift+Enter for a new line</span>
            {running ? <Button onClick={() => void chat.stop(project.id, running.id)} size="sm"><Square size={12} /> Stop</Button> :
              <Button variant="primary" size="sm" onClick={send}
                disabled={!state.loaded || state.loading || state.sending || state.clearing || savingModel || !state.draft.trim()}>
                <ArrowUp size={13} /> {state.sending ? 'Sending…' : 'Send'}
              </Button>}
          </div>
        </div>
      </div>
    </div>
  )
}

function Message({ message, openTask }: { message: ChatMessage; openTask: (id: string) => void }) {
  const tasks = useStore((s) => s.tasks)
  const user = message.role === 'user'
  return (
    <article className={cn('rounded-xl border px-4 py-3', user ? 'ml-12 border-line bg-white/[0.04]' : 'mr-4 border-line bg-black/10')}>
      <div className="mb-2 flex items-center gap-2 text-[11px] text-muted">
        <span className="font-medium text-fg">{user ? 'You' : 'Assistant'}</span>
        {!user && <span>{message.provider} · {message.model}</span>}
        <time className="ml-auto" dateTime={new Date(message.createdAt).toISOString()}>{new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
      </div>
      {message.content && <Answer content={message.content} />}
      {!user && message.status === 'running' && <div role="status" className="flex items-center gap-2 text-[12px] text-muted">
        <LoaderCircle size={13} className="shrink-0 animate-spin" /> <span className="min-w-0 break-words">{message.activity.at(-1)?.text || 'Starting agent…'}</span>
      </div>}
      {!user && message.activity.length > 0 && <details className="mt-2 text-[11px] text-muted">
        <summary className="cursor-pointer">Activity ({message.activity.length})</summary>
        <ul className="mt-1 max-h-48 space-y-1 overflow-auto">
          {message.activity.map((item, i) => <li key={i} className={cn('break-words whitespace-pre-wrap', item.kind === 'error' && 'text-failed')}>{item.text}</li>)}
        </ul>
      </details>}
      {message.error && <p role="status" className={cn('mt-2 text-[12px] whitespace-pre-wrap', message.status === 'failed' ? 'text-failed' : 'text-muted')}>
        {message.status === 'failed' ? 'Failed: ' : ''}{message.error}
      </p>}
      {message.createdTaskIds.length > 0 && <div className="mt-3 space-y-1 border-t border-line pt-2">
        <p className="text-[11px] text-muted">Created tasks</p>
        {message.createdTaskIds.map((id) => <button key={id} disabled={!tasks[id]} onClick={() => openTask(id)}
          className="flex items-center gap-1 text-left text-[12px] text-accent hover:underline disabled:text-faint">
          <ArrowUpRight size={12} /> {tasks[id]?.title || 'Task removed'}
        </button>)}
      </div>}
    </article>
  )
}

/** Render text and fenced code as React text nodes; never inject model HTML. */
function Answer({ content }: { content: string }) {
  return <div className="selectable space-y-2 text-[13px] leading-relaxed break-words">
    {content.split(/(```[\s\S]*?```)/g).map((part, i) => part.startsWith('```') && part.endsWith('```') && part.length >= 6 ?
      <pre key={i} className="overflow-x-auto rounded-lg border border-line bg-black/30 p-3 font-mono text-[12px]"><code>{part.slice(3, -3).replace(/^[\w+-]*\n/, '')}</code></pre> :
      <div key={i} className="whitespace-pre-wrap"><Inline text={part} /></div>)}
  </div>
}

function Inline({ text }: { text: string }) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>]+)/g).map((part, i) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={i} className="rounded bg-white/[0.07] px-1 font-mono text-[12px]">{part.slice(1, -1)}</code>
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/)
    if (link || /^https?:\/\//.test(part)) return <a key={i} href={link ? link[2] : part} target="_blank" rel="noreferrer" className="text-accent underline">{link ? link[1] : part}</a>
    return part
  })
}
