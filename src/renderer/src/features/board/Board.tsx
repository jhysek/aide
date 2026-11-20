import { useMemo, useRef, useState } from 'react'
import {
  closestCorners,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent
} from '@dnd-kit/core'
import { arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { Plus } from 'lucide-react'
import { cn } from '@/lib/cn'
import { Button } from '@/components/ui'
import { useActiveProject, useStore } from '@/store/useStore'
import { COLUMNS, type Column, type Task } from '@shared/types'
import { SortableTaskCard, TaskCardView } from './TaskCard'

type Columns = Record<Column, string[]>

const COLUMN_ACCENT: Record<Column, string> = {
  backlog: 'bg-faint',
  in_progress: 'bg-running',
  review: 'bg-waiting',
  done: 'bg-success'
}

const COLUMN_EMPTY: Record<Column, string> = {
  backlog: 'Add a task to get started',
  in_progress: 'Drop a task here to start agents',
  review: 'Finished tasks wait here for you',
  done: 'Applied and closed tasks'
}

function group(tasks: Task[]): Columns {
  const cols: Columns = { backlog: [], in_progress: [], review: [], done: [] }
  for (const t of [...tasks].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)) cols[t.column].push(t.id)
  return cols
}

export function Board() {
  const project = useActiveProject()
  const allTasks = useStore((s) => s.tasks)
  const moveTask = useStore((s) => s.moveTask)
  const set = useStore((s) => s.set)

  const tasks = useMemo(() => Object.values(allTasks).filter((t) => t.projectId === project?.id), [allTasks, project?.id])
  const base = useMemo(() => group(tasks), [tasks])
  const [dragItems, setDragItems] = useState<Columns | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  const origin = useRef<Column | null>(null)
  const cols = dragItems ?? base

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )

  const findColumn = (id: string, from: Columns = cols): Column | null => {
    if (COLUMNS.some((c) => c.id === id)) return id as Column
    return (Object.keys(from) as Column[]).find((c) => from[c].includes(id)) ?? null
  }

  const onDragStart = ({ active }: DragStartEvent) => {
    setActiveId(String(active.id))
    setDragItems(base)
    origin.current = findColumn(String(active.id), base)
  }

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!over || !dragItems) return
    const from = findColumn(String(active.id))
    const to = findColumn(String(over.id))
    if (!from || !to || from === to) return
    setDragItems((prev) => {
      if (!prev) return prev
      const fromItems = prev[from].filter((id) => id !== active.id)
      const toItems = [...prev[to]]
      const overIndex = toItems.indexOf(String(over.id))
      // Done is newest first: tasks entering it always land on top.
      toItems.splice(to === 'done' ? 0 : overIndex >= 0 ? overIndex : toItems.length, 0, String(active.id))
      return { ...prev, [from]: fromItems, [to]: toItems }
    })
  }

  const reset = () => {
    setDragItems(null)
    setActiveId(null)
    origin.current = null
  }

  const onDragEnd = async ({ active, over }: DragEndEvent) => {
    const id = String(active.id)
    const from = origin.current
    let final = dragItems
    const to = final ? findColumn(id, final) : null
    if (!final || !to || !from || !over) return reset()

    const overId = String(over.id)
    if ((from === to || to !== 'done') && final[to].includes(overId) && overId !== id) {
      final = { ...final, [to]: arrayMove(final[to], final[to].indexOf(id), final[to].indexOf(overId)) }
    }
    const orderedIds = final[to]
    const unchanged = from === to && orderedIds.join() === base[to].join()
    reset()
    if (unchanged) return

    const task = allTasks[id]
    if (from !== to) {
      if (task.runState === 'running' && to !== 'in_progress') {
        set({ pendingMove: { task, column: to, orderedIds, reason: 'running' } })
        return
      }
      if (to === 'done' && task.mode !== 'plan' && task.worktreePath) {
        const summary = await window.aide.tasks.diffSummary(id).catch(() => null)
        if (summary?.hasChanges) {
          set({ pendingMove: { task, column: to, orderedIds, reason: 'unapplied' } })
          return
        }
      }
    }
    void moveTask(id, to, orderedIds)
  }

  if (!project) return null
  const activeTask = activeId ? allTasks[activeId] : null

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCorners}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={reset}
    >
      <div className="flex h-full min-w-0 gap-3 overflow-x-auto px-4 pt-1 pb-4">
        {COLUMNS.map((c) => (
          <BoardColumn
            key={`${project.id}:${c.id}`}
            id={c.id}
            title={c.title}
            ids={cols[c.id]}
            tasks={allTasks}
            onAdd={c.id === 'backlog' ? () => set({ newTaskOpen: true }) : undefined}
          />
        ))}
      </div>
      <DragOverlay dropAnimation={{ duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' }}>
        {activeTask ? <TaskCardView task={activeTask} overlay /> : null}
      </DragOverlay>
    </DndContext>
  )
}

function BoardColumn({
  id,
  title,
  ids,
  tasks,
  onAdd
}: {
  id: Column
  title: string
  ids: string[]
  tasks: Record<string, Task>
  onAdd?: () => void
}) {
  const { setNodeRef, isOver } = useDroppable({ id })
  const [visibleLimit, setVisibleLimit] = useState(20)
  const running = ids.filter((tid) => tasks[tid]?.runState === 'running').length
  const visibleIds = id === 'done' ? ids.slice(0, visibleLimit) : ids

  return (
    <section
      className={cn(
        'flex h-full w-[300px] min-w-[260px] flex-1 flex-col rounded-2xl border border-line bg-white/[0.018] transition-colors',
        isOver && 'border-accent/30 bg-accent/[0.04]'
      )}
    >
      <header className="flex h-11 shrink-0 items-center gap-2 px-3.5">
        <span className={cn('h-2 w-2 rounded-full', COLUMN_ACCENT[id])} />
        <h2 className="text-[12px] font-semibold tracking-wide text-fg/90 uppercase">{title}</h2>
        <span className="rounded-md bg-white/[0.06] px-1.5 text-[11px] font-medium text-muted tabular-nums">{ids.length}</span>
        {running > 0 && id !== 'in_progress' && (
          <span className="text-[11px] text-running">{running} running</span>
        )}
        {onAdd && (
          <Button variant="ghost" size="icon" className="ml-auto" onClick={onAdd} title="New task">
            <Plus size={15} />
          </Button>
        )}
      </header>
      <SortableContext id={id} items={visibleIds} strategy={verticalListSortingStrategy}>
        <div ref={setNodeRef} className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2.5 pb-3">
          {visibleIds.map((tid) => tasks[tid] && <SortableTaskCard key={tid} task={tasks[tid]} />)}
          {id === 'done' && visibleIds.length < ids.length && (
            <button
              type="button"
              className="self-start px-1 text-[12px] text-muted underline hover:text-fg"
              onClick={() => setVisibleLimit((limit) => limit + 20)}
            >
              load more....
            </button>
          )}
          {ids.length === 0 && (
            <div className="mt-1 flex h-24 items-center justify-center rounded-xl border border-dashed border-line px-4 text-center text-[12px] text-faint">
              {COLUMN_EMPTY[id]}
            </div>
          )}
        </div>
      </SortableContext>
    </section>
  )
}
