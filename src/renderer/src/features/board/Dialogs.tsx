import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ArrowUpRight, GitBranch, Trash2 } from 'lucide-react'
import { Button, Dialog, Input, Kbd, Label, Textarea } from '@/components/ui'
import { mod } from '@/lib/format'
import { useActiveProject, useStore } from '@/store/useStore'

export function NewTaskDialog() {
  const open = useStore((s) => s.newTaskOpen)
  const set = useStore((s) => s.set)
  const project = useActiveProject()
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [startNow, setStartNow] = useState(false)
  const titleRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setTitle('')
      setDescription('')
      setTimeout(() => titleRef.current?.focus(), 30)
    }
  }, [open])

  const close = () => set({ newTaskOpen: false })
  const submit = async () => {
    if (!project || !title.trim()) return
    const task = await window.aide.tasks.create({ projectId: project.id, title: title.trim(), description: description.trim() })
    close()
    if (startNow) void window.aide.tasks.start(task.id)
  }

  return (
    <Dialog open={open} onClose={close} title="New task" description={project ? `in ${project.name}` : undefined} className="w-[560px]">
      <div
        className="space-y-3"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit()
        }}
      >
        <div>
          <Label>Title</Label>
          <Input
            ref={titleRef}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Add dark mode toggle to settings page"
            onKeyDown={(e) => e.key === 'Enter' && !e.metaKey && !e.ctrlKey && void submit()}
          />
        </div>
        <div>
          <Label hint="Markdown, context, acceptance criteria">Description</Label>
          <Textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={7}
            placeholder="What should be done, where, and how to know it works…"
          />
        </div>
        <div className="flex items-center justify-between pt-1">
          <label className="flex items-center gap-2 text-[12px] text-muted">
            <input type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} className="accent-[#8b7bff]" />
            Start agents right away
          </label>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="gradient" onClick={() => void submit()} disabled={!title.trim()}>
              Create task <Kbd className="border-white/25 bg-white/10 text-white/80">{mod}↵</Kbd>
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  )
}

const COLUMN_TITLE = { backlog: 'Backlog', in_progress: 'In Progress', review: 'Review', done: 'Done' } as const

/** Confirms drags that would stop running agents or close a task with unapplied changes. */
export function PendingMoveDialog() {
  const pending = useStore((s) => s.pendingMove)
  const set = useStore((s) => s.set)
  const moveTask = useStore((s) => s.moveTask)
  const close = () => set({ pendingMove: null })

  if (!pending) return <Dialog open={false} onClose={close}>{null}</Dialog>
  const { task, column, orderedIds, reason } = pending

  const move = () => {
    void moveTask(task.id, column, orderedIds)
    close()
  }

  if (reason === 'running') {
    return (
      <Dialog
        open
        onClose={close}
        title="Stop running agents?"
        description={`Agents are working on “${task.title}”. Moving it to ${COLUMN_TITLE[column]} stops them. The worktree and changes so far are kept.`}
      >
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={close}>
            Keep running
          </Button>
          <Button variant="danger" onClick={move}>
            Stop and move
          </Button>
        </div>
      </Dialog>
    )
  }

  return (
    <Dialog
      open
      onClose={close}
      title="Changes not applied yet"
      description={`“${task.title}” has changes in its worktree that are not in the main branch.`}
    >
      <div className="grid gap-2">
        <Button
          variant="gradient"
          className="h-10 justify-start"
          onClick={() => {
            close()
            set({ applyTaskId: task.id })
          }}
        >
          <ArrowUpRight size={15} /> Apply changes & close
        </Button>
        <Button
          variant="secondary"
          className="h-10 justify-start"
          onClick={async () => {
            close()
            await window.aide.tasks.discard(task.id)
            void moveTask(task.id, column, orderedIds)
            toast('Changes discarded', { description: task.title })
          }}
        >
          <Trash2 size={15} className="text-failed" /> Discard worktree & close
        </Button>
        <Button variant="secondary" className="h-10 justify-start" onClick={move}>
          <GitBranch size={15} className="text-muted" /> Keep branch & close
        </Button>
      </div>
    </Dialog>
  )
}
