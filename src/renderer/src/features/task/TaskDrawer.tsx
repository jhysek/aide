import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { toast } from 'sonner'
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleHelp,
  FileText,
  Flame,
  FolderGit2,
  GitBranch,
  Maximize2,
  Minimize2,
  Play,
  RotateCcw,
  ShieldQuestion,
  Square,
  TerminalSquare,
  Trash2,
  X
} from 'lucide-react'
import { cn } from '@/lib/cn'
import { Button, Dialog, ProviderDot, RunStateBadge } from '@/components/ui'
import { Markdown } from '@/components/Markdown'
import { FileMentionTextarea } from '@/components/FileMentionTextarea'
import { AttachButton, downloadDataUrl, filesToUploads, filterAttachments, ThumbStrip, useAttachmentDropHandlers } from '@/components/ImageAttachments'
import { useStore } from '@/store/useStore'
import { isImageAttachment, WORKSPACE_TARGET, type Task } from '@shared/types'
import { Timeline } from './Timeline'
import { TaskSummary } from './TaskSummary'
import { FollowUpComposer, errorText } from './FollowUpComposer'
import { NeedsInputPanel } from './NeedsInputPanel'
import { isTaskPermissionRequest } from './needsInput'
import { DiffView } from './DiffView'
import { ConflictPanel } from './ConflictPanel'
import { approveTask, getReviewAction, useTaskDiffSummary } from './useTaskDiffSummary'

type DrawerTab = 'input' | 'output' | 'summary' | 'changes'

const defaultTab = (needsInput: boolean, finished: boolean): DrawerTab =>
  needsInput ? 'input' : finished ? 'summary' : 'output'

const COLUMN_LABEL = { backlog: 'Backlog', in_progress: 'In Progress', review: 'Review', done: 'Done' } as const

export function TaskDrawer() {
  const task = useStore((s) => (s.selectedTaskId ? s.tasks[s.selectedTaskId] : null))
  const expanded = useStore((s) => s.drawerExpanded)
  return (
    <AnimatePresence>
      {task && (
        <motion.aside
          key="drawer"
          initial={{ x: 40, opacity: 0 }}
          animate={{ x: 0, opacity: 1 }}
          exit={{ x: 40, opacity: 0 }}
          transition={{ type: 'spring', stiffness: 380, damping: 36 }}
          className={cn(
            'glass flex flex-col overflow-hidden rounded-2xl',
            expanded
              ? 'absolute inset-0 z-20 mx-3 mb-3 bg-surface/95'
              : 'mr-3 mb-3 w-[460px] shrink-0 bg-surface/80'
          )}
        >
          <DrawerContent task={task} expanded={expanded} />
        </motion.aside>
      )}
    </AnimatePresence>
  )
}

function DrawerContent({ task, expanded }: { task: Task; expanded: boolean }) {
  const selectTask = useStore((s) => s.selectTask)
  const toggleDrawerExpanded = useStore((s) => s.toggleDrawerExpanded)
  const set = useStore((s) => s.set)
  const openWorktreeTerminal = useStore((s) => s.openWorktreeTerminal)
  const project = useStore((s) => s.projects.find((p) => p.id === task.projectId))
  const [conflicts, setConflicts] = useState({ withMain: [] as string[], inWorktree: [] as string[] })
  const [title, setTitle] = useState(task.title)
  const [description, setDescription] = useState(task.description)
  const [editingDesc, setEditingDesc] = useState(false)
  const syncedTitle = useRef(task.title)
  const syncedDescription = useRef(task.description)
  const [workerMenu, setWorkerMenu] = useState(false)
  const isPlan = task.mode === 'plan'
  const running = task.runState === 'running'
  const diff = useTaskDiffSummary(task, !isPlan && task.repo !== WORKSPACE_TARGET && !!task.worktreePath)
  const summary = diff.summary
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [viewing, setViewing] = useState<string | null>(null)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const addToTask = async (files: File[]) => {
    const ok = filterAttachments(files)
    if (!ok.length) return
    try {
      await window.aide.tasks.addAttachments(task.id, await filesToUploads(ok))
    } catch (e) {
      toast.error(errorText(e))
    }
  }
  const downloadDocument = async (attachmentId: string) => {
    const att = task.attachments.find((a) => a.id === attachmentId)
    if (!att || isImageAttachment(att)) return
    setDownloadingId(att.id)
    try {
      const dataUrl = await window.aide.tasks.attachmentData(task.id, att.id)
      downloadDataUrl(dataUrl, att.name, att.mimeType)
    } catch (e) {
      toast.error(errorText(e))
    } finally {
      setDownloadingId((cur) => (cur === att.id ? null : cur))
    }
  }
  const descDrop = useAttachmentDropHandlers((files) => !running && void addToTask(files))
  const done = task.column === 'done'
  const needsInput = task.runState === 'needs_input'
  const grillCandidate = !running && !needsInput && !done && task.column !== 'review' && !task.worktreePath && !task.documentPath
  const [grillEligibleTask, setGrillEligibleTask] = useState<Task | null>(null)
  useEffect(() => {
    if (!grillCandidate) return
    let active = true
    void window.aide.grill.eligible(task.projectId, task.id).then((eligible) => {
      if (active) setGrillEligibleTask(eligible ? task : null)
    }).catch(() => {
      if (active) setGrillEligibleTask(null)
    })
    return () => { active = false }
  }, [grillCandidate, task])
  const isPermission = isTaskPermissionRequest(task)
  const finished = !running && (task.column === 'review' || task.column === 'done' || task.runState === 'failed')
  const [tab, setTab] = useState<DrawerTab>(() => defaultTab(needsInput, finished))
  const prevState = useRef<{ id: string; finished: boolean; needsInput: boolean }>({ id: task.id, finished, needsInput })
  useEffect(() => {
    const prev = prevState.current
    if (prev.id !== task.id || prev.needsInput !== needsInput || prev.finished !== finished) {
      setTab(defaultTab(needsInput, finished))
    }
    prevState.current = { id: task.id, finished, needsInput }
  }, [task.id, finished, needsInput])

  useEffect(() => {
    setTitle(task.title)
    syncedTitle.current = task.title
    setDescription(task.description)
    syncedDescription.current = task.description
    setEditingDesc(false)
    setViewing(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id])

  useEffect(() => {
    // Follow external title changes unless the user has typed something different.
    if (title === syncedTitle.current) setTitle(task.title)
    syncedTitle.current = task.title
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.title])

  useEffect(() => {
    // Same for the description, e.g. after saving a Grill me specification.
    if (description === syncedDescription.current) setDescription(task.description)
    syncedDescription.current = task.description
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.description])

  useEffect(() => {
    const empty = { withMain: [], inWorktree: [] }
    if (isPlan || !task.worktreePath || running || done) return setConflicts(empty)
    let live = true
    window.aide.tasks.conflicts(task.id).then(
      (c) => live && setConflicts(c),
      () => live && setConflicts(empty)
    )
    return () => {
      live = false
    }
  }, [task.id, task.worktreePath, task.runState, task.column, task.statusText, running, done])

  useEffect(() => {
    // Load thumbnails for image attachments we have not fetched yet; documents load only on download click.
    let live = true
    for (const a of task.attachments) {
      if (!isImageAttachment(a) || thumbs[a.id] !== undefined) continue
      window.aide.tasks.attachmentData(task.id, a.id).then(
        (url) => live && setThumbs((t) => ({ ...t, [a.id]: url })),
        () => live && setThumbs((t) => ({ ...t, [a.id]: '' }))
      )
    }
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, task.attachments])

  /** A blank title is never saved, but it must not hold back the description. */
  const saveText = async () => {
    const patch = {
      ...(title.trim() && title !== task.title ? { title: title.trim() } : {}),
      ...(description !== task.description ? { description } : {})
    }
    return Object.keys(patch).length ? window.aide.tasks.update(task.id, patch) : task
  }

  const grill = async () => {
    try {
      // Start from the confirmed task, so no local draft can later overwrite the saved specification.
      const saved = await saveText()
      if (!await window.aide.grill.eligible(saved.projectId, saved.id)) {
        toast.error('Grill me is only available before work on the task begins.')
        return
      }
      setTitle(saved.title)
      setDescription(saved.description)
      syncedTitle.current = saved.title
      syncedDescription.current = saved.description
      set({ grillTaskId: task.id })
    } catch (e) {
      toast.error(errorText(e))
    }
  }

  const hasChanges = !!summary?.hasChanges
  const reviewAction = getReviewAction(task, diff)
  const globalWorkers = useStore((s) => s.workers)
  const workers = globalWorkers.length ? globalWorkers : (project?.settings.agents.workers ?? [])
  const showApplyAction = reviewAction === 'apply' || (!isPlan && !done && !running && task.column !== 'review' && hasChanges)
  const showHeaderActions = !needsInput || (isPlan && !!task.documentPath) || showApplyAction
  const secondaryUtilityButtons = (
    <>
      {!isPlan && !done && task.worktreePath && (
        <Button variant="ghost" size="icon" onClick={() => openWorktreeTerminal(task)} title="Open a terminal in this task's worktree">
          <TerminalSquare size={14} />
        </Button>
      )}
      {!isPlan && !done && task.worktreePath && !running && (
        <Button
          variant="ghost"
          size="icon"
          title="Discard worktree and changes"
          onClick={async () => {
            if (!confirm('Discard this task’s worktree and all its changes?')) return
            await window.aide.tasks.discard(task.id)
            toast('Changes discarded')
          }}
        >
          <RotateCcw size={14} className="text-failed/80" />
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon"
        title="Delete task"
        onClick={async () => {
          if (!confirm(isPlan ? 'Delete this plan task? Its document is kept.' : 'Delete this task? Its worktree and branch are removed too.')) return
          await window.aide.tasks.remove(task.id)
        }}
      >
        <Trash2 size={14} />
      </Button>
    </>
  )

  return (
    <>
      {/* header */}
      <div className="border-b border-line p-4 pb-3">
        <div className={cn(expanded && 'mx-auto w-full max-w-5xl')}>
          <div className="flex items-center gap-2 text-[11px] text-muted">
            <span className="rounded-md border border-line px-1.5 py-0.5">{COLUMN_LABEL[task.column]}</span>
            {task.runState !== 'idle' && <RunStateBadge state={task.runState} />}
            {task.repo && task.repo !== '.' && (
              <span className="flex shrink-0 items-center gap-1 font-mono text-faint" title={task.repo === WORKSPACE_TARGET ? 'Workspace files outside repositories' : `Repository: ${task.repo}`}>
                <FolderGit2 size={11} />
                {task.repo === WORKSPACE_TARGET ? 'Workspace (no git)' : task.repo}
              </span>
            )}
            {!isPlan && task.branch && (
              <span className="flex min-w-0 items-center gap-1 truncate font-mono text-faint">
                <GitBranch size={11} />
                {task.branch}
              </span>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="ml-auto"
              title={expanded ? 'Collapse to sidebar (⌘⇧E)' : 'Expand (⌘⇧E)'}
              onClick={() => toggleDrawerExpanded()}
            >
              {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </Button>
            <Button variant="ghost" size="icon" onClick={() => selectTask(null)} title="Close task details">
              <X size={15} />
            </Button>
          </div>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => void saveText()}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className={cn('mt-2 w-full bg-transparent font-semibold tracking-tight text-fg outline-none', expanded ? 'text-[20px]' : 'text-[16px]')}
          />
          {!editingDesc && description.trim() ? (
            <div
              role="button"
              tabIndex={0}
              title="Click to edit"
              onClick={(e) => {
                if ((e.target as HTMLElement).closest('a')) return
                if (window.getSelection()?.toString()) return
                setEditingDesc(true)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.target === e.currentTarget) {
                  e.preventDefault()
                  setEditingDesc(true)
                }
              }}
              onPaste={descDrop.onPaste}
              onDragOver={descDrop.onDragOver}
              onDrop={descDrop.onDrop}
              className={cn(
                'mt-1 cursor-text overflow-y-auto rounded-md outline-none hover:bg-white/[0.03] focus-visible:bg-white/[0.03]',
                needsInput ? 'max-h-24' : expanded ? 'max-h-80' : 'max-h-48'
              )}
            >
              <Markdown className="markdown-compact selectable text-muted">{description}</Markdown>
            </div>
          ) : (
            <FileMentionTextarea
              projectId={task.projectId}
              value={description}
              onValueChange={setDescription}
              onBlur={() => {
                void saveText()
                setEditingDesc(false)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  e.currentTarget.blur()
                }
              }}
              autoFocus={editingDesc}
              onFocus={() => setEditingDesc(true)}
              onPaste={descDrop.onPaste}
              onDragOver={descDrop.onDragOver}
              onDrop={descDrop.onDrop}
              placeholder="Add a description…"
              rows={Math.min(expanded ? 12 : 6, Math.max(2, description.split('\n').length))}
              className="mt-1 border-transparent bg-transparent px-0 text-muted focus:border-transparent focus:bg-transparent"
            />
          )}
          {(task.attachments.length > 0 || !running) && (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <ThumbStrip
                items={task.attachments.map((a) => ({
                  id: a.id,
                  url: isImageAttachment(a) ? (thumbs[a.id] ?? '') : '',
                  name: a.name,
                  mimeType: a.mimeType,
                  isImage: isImageAttachment(a)
                }))}
                onOpen={(id) => {
                  const att = task.attachments.find((a) => a.id === id)
                  if (att && isImageAttachment(att)) setViewing(id)
                }}
                onDownload={(id) => void downloadDocument(id)}
                downloadingId={downloadingId}
                onRemove={
                  running
                    ? undefined
                    : (id) => void window.aide.tasks.removeAttachment(task.id, id).catch((e) => toast.error(errorText(e)))
                }
              />
              {!running && <AttachButton onFiles={(f) => void addToTask(f)} title="Attach images or documents to the task (or paste images / drop files)" />}
            </div>
          )}
          {task.statusText && !needsInput && (
            <p
              title={task.statusText}
              className={cn(
                'selectable mt-1 font-mono text-[11px] leading-relaxed',
                expanded ? 'max-h-32 overflow-y-auto' : 'line-clamp-3',
                running ? 'text-[#b9b0ff]' : task.runState === 'failed' ? 'text-failed' : 'text-muted'
              )}
            >
              {task.statusText}
            </p>
          )}

          {!isPlan && !running && !done && <ConflictPanel task={task} conflicts={conflicts} />}

          {/* actions */}
          {showHeaderActions && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {isPlan && task.documentPath && (
                <Button variant="secondary" onClick={() => {
                  useStore.setState((s) => ({ selectedDocument: { ...s.selectedDocument, [task.projectId]: task.documentPath } }))
                  useStore.getState().setProjectTab(task.projectId, 'documents')
                }}><FileText size={14} /> Open document</Button>
              )}
              {!needsInput && reviewAction === 'mark_done' && (
                <Button variant="gradient" onClick={() => void window.aide.tasks.apply(task.id)}>Mark done</Button>
              )}
              {!needsInput && reviewAction === 'approve' && (
                <Button variant="gradient" onClick={() => void approveTask(task.id, task)}>
                  <Check size={14} /> Approve
                </Button>
              )}
              {showApplyAction && (
                <Button variant="gradient" onClick={() => set({ applyTaskId: task.id })}>
                  <ArrowUpRight size={14} /> Apply to main
                  {summary?.hasChanges && (
                    <span className="ml-1 font-mono text-[11px] text-white/75">
                      +{summary.insertions} −{summary.deletions}
                    </span>
                  )}
                </Button>
              )}
              {!needsInput && (
                running ? (
                  <Button variant="danger" onClick={() => void window.aide.tasks.cancel(task.id)}>
                    <Square size={12} /> Stop
                  </Button>
                ) : !done && task.column !== 'review' && (
                  <div className="relative flex">
                    <Button
                      variant={hasChanges ? 'secondary' : 'primary'}
                      className={isPlan ? undefined : 'rounded-r-none'}
                      onClick={() => void window.aide.tasks.start(task.id)}
                    >
                      {task.worktreePath ? <RotateCcw size={13} /> : <Play size={13} />}
                      {task.worktreePath ? 'Run again' : 'Run'}
                    </Button>
                    {!isPlan && <Button
                      variant={hasChanges ? 'secondary' : 'primary'}
                      className="rounded-l-none border-l border-l-black/20 px-1.5"
                      onClick={() => setWorkerMenu(!workerMenu)}
                      title="Run with a specific worker"
                    >
                      <ChevronDown size={13} />
                    </Button>}
                    {!isPlan && workerMenu && (
                      <WorkerMenu
                        onClose={() => setWorkerMenu(false)}
                        workers={workers}
                        onPick={(i) => {
                          setWorkerMenu(false)
                          void window.aide.tasks.start(task.id, { workerIndex: i })
                        }}
                      />
                    )}
                  </div>
                )
              )}
              {grillCandidate && grillEligibleTask === task && (
                <Button
                  variant="secondary"
                  onClick={() => void grill()}
                  disabled={!title.trim() && !description.trim()}
                  title="Let AI interview you to sharpen this task before work starts"
                >
                  <Flame size={13} /> Grill me
                </Button>
              )}
              {!needsInput && <div className="ml-auto flex gap-1">{secondaryUtilityButtons}</div>}
            </div>
          )}

          {!needsInput && (running || task.column !== 'backlog' || !!task.worktreePath || !!task.appliedCommit) && (
            <div className="mt-3">
              <FollowUpComposer
                task={task}
                onSent={() => setTab('output')}
                placeholder={
                  running
                    ? 'Steer the agent — your message is delivered right away…'
                    : isPlan
                    ? 'Tell the planner how to revise the document, or ask it to split the plan into tasks…'
                    : task.column === 'done'
                    ? 'Something wrong? Tell the agent what to fix…'
                    : 'Tell the agent what to change…'
                }
              />
            </div>
          )}
        </div>
      </div>

      {(() => {
        const viewingAtt = viewing ? task.attachments.find((a) => a.id === viewing) : null
        const canPreview = !!viewingAtt && isImageAttachment(viewingAtt) && !!thumbs[viewingAtt.id]
        return (
          <Dialog open={canPreview} onClose={() => setViewing(null)} className="w-auto max-w-[90vw]">
            {canPreview && viewingAtt && (
              <img src={thumbs[viewingAtt.id]} alt={viewingAtt.name || 'attachment'} className="max-h-[75vh] max-w-full rounded-lg object-contain" />
            )}
          </Dialog>
        )
      })()}

      {isPlan ? (
        needsInput ? (
          <>
            <div className={cn('flex items-center gap-1 px-4 pt-3 pb-2', expanded && 'mx-auto w-full max-w-5xl')}>
              {(['input', 'output'] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={cn(
                    'relative rounded-md px-2.5 py-1 text-[12px] font-medium capitalize transition-colors',
                    tab === t ? 'text-fg' : 'text-muted hover:text-fg'
                  )}
                >
                  {tab === t && <motion.span layoutId="drawer-tab" className="absolute inset-0 rounded-md bg-white/[0.07]" />}
                  <span className={cn('relative flex items-center gap-1.5', t === 'input' && 'text-waiting')}>
                    {t === 'input' && (isPermission ? <ShieldQuestion size={12} /> : <CircleHelp size={12} />)}
                    {t === 'input' ? (isPermission ? 'Permission' : 'Question') : 'Output'}
                  </span>
                </button>
              ))}
              <div className="ml-auto flex items-center gap-1">{secondaryUtilityButtons}</div>
            </div>
            <div className={cn('min-h-0 flex-1', expanded && 'mx-auto w-full max-w-5xl')}>
              {tab === 'output' ? (
                <Timeline taskId={task.id} />
              ) : (
                <div className="flex h-full flex-col px-4 pt-1 pb-4">
                  <NeedsInputPanel task={task} layout="panel" onAnswered={() => setTab('output')} />
                </div>
              )}
            </div>
          </>
        ) : (
          <div className={cn('min-h-0 flex-1', expanded && 'mx-auto w-full max-w-5xl')}><Timeline taskId={task.id} /></div>
        )
      ) : (
        <>
          <div className={cn('flex items-center gap-1 px-4 pt-3 pb-2', expanded && 'mx-auto w-full max-w-5xl')}>
            {(needsInput ? (['input', 'output', 'summary', 'changes'] as const) : (['output', 'summary', 'changes'] as const)).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={cn(
                  'relative rounded-md px-2.5 py-1 text-[12px] font-medium capitalize transition-colors',
                  tab === t ? 'text-fg' : 'text-muted hover:text-fg'
                )}
              >
                {tab === t && <motion.span layoutId="drawer-tab" className="absolute inset-0 rounded-md bg-white/[0.07]" />}
                <span className={cn('relative flex items-center gap-1.5', t === 'input' && 'text-waiting')}>
                  {t === 'input' && (isPermission ? <ShieldQuestion size={12} /> : <CircleHelp size={12} />)}
                  {t === 'input' ? (isPermission ? 'Permission' : 'Question') : t}
                  {t === 'changes' && summary?.hasChanges && (
                    <span className="ml-1 font-mono text-[10px] text-muted">{summary.files.length}</span>
                  )}
                </span>
              </button>
            ))}
            {needsInput && <div className="ml-auto flex items-center gap-1">{secondaryUtilityButtons}</div>}
          </div>
          <div className={cn('min-h-0 flex-1', expanded && 'mx-auto w-full max-w-5xl')}>
            {tab === 'input' && needsInput ? (
              <div className="flex h-full flex-col px-4 pt-1 pb-4">
                <NeedsInputPanel task={task} layout="panel" onAnswered={() => setTab('output')} />
              </div>
            ) : tab === 'summary' ? (
              <TaskSummary
                task={task}
                diff={summary}
                onShowChanges={() => setTab('changes')}
                onShowQuestion={needsInput ? () => setTab('input') : undefined}
              />
            ) : tab === 'changes' ? (
              <DiffView task={task} />
            ) : (
              <Timeline taskId={task.id} />
            )}
          </div>
        </>
      )}
    </>
  )
}

function WorkerMenu({
  workers,
  onPick,
  onClose
}: {
  workers: { provider: import('@shared/types').Provider; model: string; label?: string; tier?: string }[]
  onPick: (i: number) => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose()
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [onClose])
  return (
    <div ref={ref} className="glass absolute top-9 left-0 z-30 w-56 rounded-xl bg-surface/95 p-1 shadow-2xl shadow-black/60">
      <div className="px-2 py-1.5 text-[10.5px] font-medium tracking-wide text-faint uppercase">Skip orchestrator, run with</div>
      {workers.map((w, i) => (
        <button
          key={i}
          onClick={() => onPick(i)}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] hover:bg-white/[0.06]"
        >
          <ProviderDot provider={w.provider} />
          <span className="flex-1">{w.label ?? w.model}</span>
          <span className="text-[11px] text-faint">{w.tier}</span>
        </button>
      ))}
    </div>
  )
}
