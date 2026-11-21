import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { MessageSquareReply } from 'lucide-react'
import { Button } from '@/components/ui'
import { FileMentionTextarea } from '@/components/FileMentionTextarea'
import { AttachButton, ThumbStrip, useImageDropHandlers, usePendingImages } from '@/components/ImageAttachments'
import type { Task } from '@shared/types'

export function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e)
  return m.replace(/^Error invoking remote method '[^']*': (Error: )?/, '')
}

export function FollowUpComposer({
  task,
  placeholder,
  onSent,
  autoFocus
}: {
  task: Task
  placeholder?: string
  onSent?: () => void
  autoFocus?: boolean
}) {
  const [text, setText] = useState('')
  const pending = usePendingImages()
  const drop = useImageDropHandlers(pending.add)
  const running = task.runState === 'running'

  useEffect(() => {
    setText('')
    pending.clear()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id])

  const send = async (): Promise<void> => {
    const trimmed = text.trim()
    if (!trimmed && !pending.items.length) return
    try {
      const uploads = await pending.toUploads()
      if (running) await window.aide.tasks.steer(task.id, trimmed, uploads)
      else await window.aide.tasks.requestChanges(task.id, trimmed, uploads)
    } catch (e) {
      toast.error(errorText(e))
      return
    }
    setText('')
    pending.clear()
    onSent?.()
  }

  return (
    <div onDragOver={drop.onDragOver} onDrop={drop.onDrop}>
      <ThumbStrip items={pending.items} onRemove={pending.remove} className="mb-2" />
      <div className="flex gap-1.5">
        <FileMentionTextarea
          projectId={task.projectId}
          value={text}
          onValueChange={setText}
          onPaste={drop.onPaste}
          rows={1}
          autoFocus={autoFocus}
          placeholder={placeholder}
          className="min-h-8 py-1.5"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send()
          }}
        />
        <AttachButton onFiles={pending.add} title="Attach images or documents (or paste images / drop files)" />
        <Button
          disabled={!text.trim() && !pending.items.length}
          onClick={() => void send()}
          title={running ? 'Send to the running agent (⌘↵)' : task.runState === 'needs_input' ? 'Send answer (⌘↵)' : 'Send to the agent (⌘↵)'}
        >
          <MessageSquareReply size={14} />
        </Button>
      </div>
    </div>
  )
}
