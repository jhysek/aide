import { useCallback, useEffect, useRef, useState } from 'react'
import { CircleHelp, FileText, FolderOpen, History, ListTodo, LoaderCircle, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { docsDir, type Project, type ProjectDocument } from '@shared/types'
import { Button, Dialog } from '@/components/ui'
import { Markdown } from '@/components/Markdown'
import { cn } from '@/lib/cn'
import { timeAgo } from '@/lib/format'
import { useStore } from '@/store/useStore'
import { Timeline } from '@/features/task/Timeline'
import { FollowUpComposer } from '@/features/task/FollowUpComposer'

export function DocumentsView({ project }: { project: Project }) {
  const tasks = useStore((s) => s.tasks)
  const selected = useStore((s) => s.selectedDocument[project.id] ?? null)
  const [documents, setDocuments] = useState<ProjectDocument[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [content, setContent] = useState<string | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<ProjectDocument | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [revisionsOpen, setRevisionsOpen] = useState(false)
  const generation = useRef(0)
  const choose = useCallback((path: string | null) => {
    useStore.setState((s) => ({ selectedDocument: { ...s.selectedDocument, [project.id]: path } }))
  }, [project.id])
  const refresh = useCallback(async () => {
    const request = ++generation.current
    try {
      const list = await window.aide.documents.list(project.id)
      if (request !== generation.current) return
      setDocuments(list)
      setError(null)
      const current = useStore.getState().selectedDocument[project.id]
      if (!list.some((d) => d.path === current)) choose(list[0]?.path ?? null)
    } catch (e) {
      if (request === generation.current) setError(String(e))
    } finally {
      if (request === generation.current) setLoading(false)
    }
  }, [project.id, project.settings.docsDir, choose])

  useEffect(() => {
    void refresh()
    const focus = () => { void refresh() }
    window.addEventListener('focus', focus)
    const off = window.aide.on.taskChanged((task) => {
      if (task.projectId === project.id && task.mode === 'plan' && task.runState !== 'running') void refresh()
    })
    const offRemoved = window.aide.on.taskRemoved(({ projectId }) => { if (projectId === project.id) void refresh() })
    return () => { generation.current++; off(); offRemoved(); window.removeEventListener('focus', focus) }
  }, [refresh, project.id])

  const document = documents.find((d) => d.path === selected)
  const linkedTask = document?.taskId ? tasks[document.taskId] : undefined
  const running = linkedTask?.runState === 'running'
  const needsInput = linkedTask?.runState === 'needs_input'
  const writing = Object.values(tasks).filter((t) => t.projectId === project.id && t.mode === 'plan' && t.runState === 'running' && !t.documentPath)

  useEffect(() => {
    setContent(null)
    setReadError(null)
    if (!selected) return
    let live = true
    void window.aide.documents.read(project.id, selected).then(
      (text) => { if (live) setContent(text) },
      (e) => { if (live) setReadError(String(e)) }
    )
    return () => { live = false }
  }, [project.id, selected, document?.modifiedAt])

  const newPlan = () => useStore.getState().set({ newTaskOpen: true, newTaskPrefill: { mode: 'plan' } })
  const implement = () => {
    if (!document || content === null) return
    const reference = `Implement the plan in \`${document.path}\`.`
    useStore.getState().set({ newTaskOpen: true, newTaskPrefill: {
      title: document.title,
      description: `${reference}\n\n${content.length <= 90_000 ? content : `Read the full Markdown document in the project folder at \`${project.path}\` before implementing it.`}`,
      mode: 'implement'
    } })
  }
  const remove = async () => {
    if (!deleting) return
    setDeleteBusy(true)
    try {
      await window.aide.documents.remove(project.id, deleting.path)
      setDeleting(null)
      await refresh()
    } catch (e) { toast.error('Could not delete document', { description: String(e) }) }
    finally { setDeleteBusy(false) }
  }

  return (
    <div className="flex h-full min-h-0">
      <aside className="flex w-72 shrink-0 flex-col border-r border-line">
        <div className="flex items-center justify-between border-b border-line p-3">
          <span className="text-[12px] font-medium text-muted">Documents</span>
          <Button size="sm" variant="secondary" onClick={newPlan}><Plus size={13} /> New plan</Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {writing.map((task) => <div key={task.id} className="flex items-center gap-2 p-3 text-[12px] text-muted"><LoaderCircle size={13} className="shrink-0 animate-spin" /> Planning: {task.title}</div>)}
          {loading ? <p className="p-4 text-[12px] text-muted">Loading documents…</p> : error ? (
            <div className="p-3 text-[12px] text-failed"><p>{error}</p><Button size="sm" variant="ghost" onClick={() => void refresh()}>Retry</Button></div>
          ) : !documents.length ? (
            <div className="space-y-3 p-4 text-[12px] leading-relaxed text-muted">
              <FileText size={24} className="text-faint" />
              <p>Choose “Create plan” when creating a task. The agent saves a Markdown plan in <span className="font-mono">{docsDir(project.settings)}/</span>.</p>
              <Button variant="secondary" size="sm" onClick={newPlan}>New plan</Button>
            </div>
          ) : documents.map((doc) => (
            <button key={doc.path} onClick={() => choose(doc.path)} className={cn('mb-1 w-full rounded-lg p-3 text-left transition-colors hover:bg-white/5', doc.path === selected && 'bg-white/7')}>
              <div className="flex items-center gap-2 text-[13px] font-medium text-fg">
                {doc.taskId && tasks[doc.taskId]?.runState === 'running' ? <LoaderCircle size={13} className="shrink-0 animate-spin text-accent" /> : <FileText size={13} className="shrink-0 text-muted" />}
                <span className="truncate">{doc.title}</span>
              </div>
              <p className="mt-1 truncate font-mono text-[10px] text-faint" title={doc.path}>{doc.path}</p>
              <p className="mt-1 text-[11px] text-muted">{timeAgo(doc.modifiedAt)}</p>
            </button>
          ))}
        </div>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col">
        {document ? <>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line p-3">
            <Button size="sm" variant="primary" disabled={content === null || running || needsInput} title={needsInput ? 'The planner is waiting for your answer — the plan is mid-revision' : running ? 'The planner is still revising this plan' : undefined} onClick={implement}><Plus size={13} /> Create task from plan</Button>
            {document.taskId && <Button size="sm" variant="secondary" onClick={() => {
              const store = useStore.getState()
              store.setProjectTab(project.id, 'tasks')
              store.selectTask(document.taskId)
            }}><ListTodo size={13} /> Open task</Button>}
            <Button size="sm" variant="ghost" title="Reveal in Finder" onClick={() => void window.aide.documents.reveal(project.id, document.path).catch((e) => toast.error(String(e)))}><FolderOpen size={14} /> Reveal in Finder</Button>
            {linkedTask && <Button size="sm" variant={revisionsOpen ? 'secondary' : 'ghost'} className="ml-auto" title="Show follow-up prompts and planner output" onClick={() => setRevisionsOpen((v) => !v)}><History size={14} /> Revisions</Button>}
            <Button size="icon" variant="ghost" className={linkedTask ? undefined : 'ml-auto'} title="Delete document" disabled={running} onClick={() => setDeleting(document)}><Trash2 size={14} /></Button>
          </div>
          {running && <div role="status" className="flex items-center gap-2 border-b border-line bg-accent/10 px-5 py-2 text-[12px] text-accent"><LoaderCircle size={13} className="animate-spin" /> The planner is revising this document…</div>}
          <div className="flex min-h-0 flex-1">
            <div className="flex min-w-0 flex-1 flex-col">
            <div className="selectable min-h-0 flex-1 overflow-auto p-6">
              {readError ? <p className="text-[13px] text-failed">{readError}</p> : content === null ? <p className="text-[13px] text-muted">Loading document…</p> : (
                <Markdown className="mx-auto max-w-4xl">{content}</Markdown>
              )}
            </div>
              {linkedTask ? (
                <div className="shrink-0 border-t border-line p-3">
                  <div className="mx-auto max-w-4xl">
                    {needsInput && linkedTask.statusText && (
                      <div className="mb-2 rounded-lg border border-waiting/40 bg-waiting/10 p-3">
                        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-waiting"><CircleHelp size={14} /> The planner needs your input</div>
                        <p className="selectable mt-1.5 max-h-48 overflow-y-auto text-[13px] leading-relaxed whitespace-pre-wrap text-fg/90">{linkedTask.statusText}</p>
                      </div>
                    )}
                    {linkedTask.runState === 'failed' && linkedTask.statusText && <p className="selectable mb-2 text-[12px] text-failed">{linkedTask.statusText}</p>}
                    {Object.values(tasks).some((t) => t.parentId === linkedTask.id) && (
                      <div className="mb-2 space-y-1">
                        <p className="text-[11px] text-muted">Tasks from this plan</p>
                        {Object.values(tasks).filter((t) => t.parentId === linkedTask.id).map((t) => (
                          <button key={t.id} className="block text-left text-[12px] text-accent hover:underline"
                            onClick={() => { const st = useStore.getState(); st.setProjectTab(project.id, 'tasks'); st.selectTask(t.id) }}>
                            {t.title}
                          </button>
                        ))}
                      </div>
                    )}
                    <FollowUpComposer
                      task={linkedTask}
                      autoFocus={needsInput}
                      placeholder={running ? 'Steer the planner — your message is delivered right away…' : needsInput ? 'Answer the planner’s question…' : 'Ask for changes, or ask to split it into tasks… (⌘↵ to send)'}
                    />
                  </div>
                </div>
              ) : (
                <p className="shrink-0 border-t border-line p-3 text-center text-[12px] text-muted">This document has no planner task, so it can’t be refined here. Create a new plan to revise it.</p>
              )}
            </div>
            {linkedTask && revisionsOpen && <aside className="w-[360px] shrink-0 border-l border-line"><Timeline taskId={linkedTask.id} /></aside>}
          </div>
        </> : <div className="flex flex-1 items-center justify-center text-[13px] text-faint">Select a document to read its plan.</div>}
      </section>
      <Dialog open={!!deleting} onClose={() => !deleteBusy && setDeleting(null)} title="Delete document?" description={`Delete “${deleting?.title ?? ''}” from the project folder? Its plan task is kept.`}>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={deleteBusy} onClick={() => setDeleting(null)}>Cancel</Button>
          <Button variant="danger" disabled={deleteBusy} onClick={() => void remove()}>Delete document</Button>
        </div>
      </Dialog>
    </div>
  )
}
