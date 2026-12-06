import { forwardRef, type HTMLAttributes } from 'react'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { motion } from 'motion/react'
import { ArrowUpRight, Check, CircleHelp, FileText, FolderGit2, GitBranch, GitCommitHorizontal, Play, ShieldQuestion, Square } from 'lucide-react'
import { cn } from '@/lib/cn'
import { timeAgo } from '@/lib/format'
import { Button, RunStateBadge } from '@/components/ui'
import { useStore } from '@/store/useStore'
import { WORKSPACE_TARGET, type Task } from '@shared/types'
import { isTaskPermissionRequest, needsInputPreview } from '../task/needsInput'
import { approveTask, getReviewAction, useTaskDiffSummary } from '../task/useTaskDiffSummary'

const stop = (e: React.PointerEvent | React.MouseEvent) => e.stopPropagation()

export const TaskCardView = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement> & { task: Task; selected?: boolean; overlay?: boolean; dragging?: boolean }
>(function TaskCardView({ task, selected, overlay, dragging, className, ...props }, ref) {
  const set = useStore((s) => s.set)
  const running = task.runState === 'running'
  const isPermission = isTaskPermissionRequest(task)
  const needsDiff = task.mode !== 'plan' && task.repo !== WORKSPACE_TARGET && !!task.worktreePath && task.column === 'review' && !running
  const diff = useTaskDiffSummary(task, needsDiff)
  const reviewAction = getReviewAction(task, diff)

  return (
    <div
      ref={ref}
      {...props}
      className={cn(
        'group relative rounded-xl border border-line bg-raised/80 p-3 transition-[border-color,background-color,box-shadow,opacity] duration-150',
        'hover:border-line-strong hover:bg-raised',
        running && 'running-ring border-transparent',
        task.runState === 'waiting' && 'border-success/30',
        task.runState === 'needs_input' && 'border-waiting/50',
        task.runState === 'failed' && 'border-failed/30',
        task.column === 'done' && !running && 'opacity-70 hover:opacity-100',
        selected && 'border-accent/60 bg-raised shadow-[0_0_0_1px_rgb(139_123_255_/_0.35)]',
        dragging && 'opacity-30',
        overlay && 'rotate-[1.5deg] scale-[1.03] cursor-grabbing border-line-strong shadow-2xl shadow-black/60',
        className
      )}
    >
      {running && <div className="shimmer-bar absolute inset-x-3 top-0 h-px rounded-full" />}

      <div className="flex items-start gap-2">
        <h3 className="line-clamp-2 flex-1 text-[13px] leading-snug font-medium text-fg">{task.title}</h3>
        {task.runState === 'needs_input' && (
          <span
            title={isPermission ? 'Permission requested' : 'The agent needs your input'}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-waiting/20 text-waiting"
          >
            {isPermission ? <ShieldQuestion size={13} /> : <CircleHelp size={13} />}
          </span>
        )}
      </div>
      {task.description && task.column === 'backlog' && (
        <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-muted">{task.description}</p>
      )}

      {task.statusText && task.column !== 'backlog' && (
        <p
          className={cn(
            'mt-2 line-clamp-2 leading-relaxed',
            task.runState === 'needs_input' ? 'text-[11.5px] text-waiting/90' : 'font-mono text-[11px]',
            running ? 'text-[#b9b0ff]' : task.runState === 'failed' ? 'text-failed/90' : task.runState !== 'needs_input' && 'text-muted'
          )}
        >
          {task.runState === 'needs_input' ? needsInputPreview(task.statusText, 160) : task.statusText}
        </p>
      )}

      <div className="mt-2.5 flex items-center gap-2 text-[11px] text-faint">
        {task.mode === 'plan' && <span className="flex items-center gap-1 rounded bg-accent/15 px-1.5 py-0.5 text-accent"><FileText size={11} /> Plan</span>}
        {task.mode !== 'plan' && task.skipReview && <span className="shrink-0 rounded bg-muted/10 px-1.5 py-0.5 text-muted">No AI review</span>}
        {task.mode !== 'plan' && task.direct && <span className="shrink-0 rounded bg-muted/10 px-1.5 py-0.5 text-muted">Direct</span>}
        {task.mode !== 'plan' && task.dispatchPlan?.assignments.length === 1 && !task.repo && <span className="shrink-0 rounded bg-muted/10 px-1.5 py-0.5 text-muted">Preplanned · {task.dispatchPlan.assignments[0].tier}</span>}
        {task.runState !== 'idle' && <RunStateBadge state={task.runState} />}
        {task.repo && task.repo !== '.' && (
          <span className="flex shrink-0 items-center gap-1 font-mono" title={task.repo === WORKSPACE_TARGET ? 'Workspace files outside repositories' : `Repository: ${task.repo}`}>
            <FolderGit2 size={11} /> {task.repo === WORKSPACE_TARGET ? 'Workspace (no git)' : task.repo}
          </span>
        )}
        {task.branch && task.runState === 'idle' && (
          <span className="flex min-w-0 items-center gap-1 truncate font-mono">
            <GitBranch size={11} /> {task.branch.replace(/^aide\//, '')}
          </span>
        )}
        {task.appliedCommit && (
          <span className="flex items-center gap-1 font-mono text-success/80">
            <GitCommitHorizontal size={12} /> {task.appliedCommit}
          </span>
        )}
        <span className="ml-auto shrink-0">{timeAgo(task.updatedAt)}</span>
      </div>

      {reviewAction && (
        <div className="mt-3 flex gap-1.5" onPointerDown={stop}>
          <Button
            variant="gradient"
            size="sm"
            className="flex-1"
            onClick={(e) => {
              stop(e)
              if (reviewAction === 'mark_done') void window.aide.tasks.apply(task.id)
              else if (reviewAction === 'approve') void approveTask(task.id, task)
              else set({ applyTaskId: task.id })
            }}
          >
            {reviewAction === 'approve' ? (
              <>
                <Check size={13} /> Approve
              </>
            ) : (
              <>
                <ArrowUpRight size={13} /> {reviewAction === 'mark_done' ? 'Mark done' : 'Apply to main'}
              </>
            )}
          </Button>
        </div>
      )}

      {/* quick actions on hover */}
      {!overlay && (task.column === 'backlog' || running) && (
        <div className="absolute top-2 right-2 opacity-0 transition-opacity group-hover:opacity-100" onPointerDown={stop}>
          {running ? (
            <Button size="icon" variant="ghost" title="Stop agents" onClick={(e) => (stop(e), void window.aide.tasks.cancel(task.id))}>
              <Square size={12} />
            </Button>
          ) : (
            <Button size="icon" variant="ghost" title="Run" onClick={(e) => (stop(e), void window.aide.tasks.start(task.id))}>
              <Play size={12} />
            </Button>
          )}
        </div>
      )}
    </div>
  )
})

export function SortableTaskCard({ task }: { task: Task }) {
  const selectedTaskId = useStore((s) => s.selectedTaskId)
  const selectTask = useStore((s) => s.selectTask)
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: task.id })

  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }}>
      <TaskCardView
        ref={setNodeRef}
        task={task}
        selected={selectedTaskId === task.id}
        dragging={isDragging}
        style={{ transform: CSS.Translate.toString(transform), transition }}
        onClick={() => selectTask(task.id)}
        {...attributes}
        {...listeners}
      />
    </motion.div>
  )
}
