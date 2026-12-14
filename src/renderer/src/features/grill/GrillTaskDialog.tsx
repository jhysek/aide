import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { Dialog } from '@/components/ui'
import { errorText } from '@/features/task/FollowUpComposer'
import { useStore } from '@/store/useStore'
import { GrillPanel, type GrillSpec } from './GrillPanel'

/** "Grill me" for an existing task; the task changes only when the user saves the specification. */
export function GrillTaskDialog() {
  const taskId = useStore((s) => s.grillTaskId)
  const task = useStore((s) => (s.grillTaskId ? s.tasks[s.grillTaskId] : null))
  const set = useStore((s) => s.set)
  const dirty = useRef(false)

  useEffect(() => {
    dirty.current = false
  }, [taskId])
  useEffect(() => {
    if (taskId && !task) set({ grillTaskId: null })
  }, [taskId, task, set])

  const close = () => set({ grillTaskId: null })
  const dismiss = () => {
    if (!dirty.current || confirm('Discard this interview?')) close()
  }
  const save = async (target: { id: string; projectId: string }, spec: GrillSpec) => {
    try {
      await window.aide.grill.save({
        projectId: target.projectId, taskId: target.id,
        ...(spec.title ? { title: spec.title } : {}), description: spec.description
      })
      close()
      toast.success('Specification saved to the task')
    } catch (e) {
      toast.error(errorText(e))
    }
  }

  return (
    <Dialog open={!!task} onClose={dismiss} title="Grill me" description={task?.title} className="w-[680px] max-w-[calc(100vw-32px)]">
      {task && (
        <GrillPanel
          key={task.id}
          projectId={task.projectId}
          taskId={task.id}
          title={task.title}
          description={task.description}
          acceptLabel="Save to task"
          onAccept={(spec) => save(task, spec)}
          onCancel={dismiss}
          onDirtyChange={(value) => (dirty.current = value)}
        />
      )}
    </Dialog>
  )
}
