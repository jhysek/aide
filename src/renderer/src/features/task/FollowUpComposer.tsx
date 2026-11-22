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
  autoFocus,
  variant = 'compact',
  submitLabel
}: {
  task: Task
  placeholder?: string
  onSent?: () => void
  autoFocus?: boolean
  variant?: 'compact' | 'answer'
  submitLabel?: string
}) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const pending = usePendingImages()
  const drop = useImageDropHandlers(pending.add)
  const running = task.runState === 'running'

  useEffect(() => {
    setText('')
    setSending(false)
    pending.clear()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id])

  const send = async (): Promise<void> => {
    if (sending) return
    const trimmed = text.trim()
    if (!trimmed && !pending.items.length) return
    setSending(true)
    try {
      const uploads = await pending.toUploads()
      if (running) await window.aide.tasks.steer(task.id, trimmed, uploads)
      else await window.aide.tasks.requestChanges(task.id, trimmed, uploads)
      setText('')
      pending.clear()
      onSent?.()
    } catch (e) {
      toast.error(errorText(e))
    } finally {
      setSending(false)
    }
  }

  const canSend = !sending && (!!text.trim() || pending.items.length > 0)

  if (variant === 'answer') {
    return (
      <div onDragOver={drop.onDragOver} onDrop={drop.onDrop}>
        <ThumbStrip items={pending.items} onRemove={pending.remove} className="mb-2" />
        <FileMentionTextarea
          projectId={task.projectId}
          value={text}
          onValueChange={setText}
          onPaste={drop.onPaste}
          rows={3}
          autoFocus={autoFocus}
          placeholder={placeholder}
          className="min-h-[80px] max-h-48 py-2"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <div className="mt-2 flex items-center gap-2">
          <AttachButton
            disabled={sending}
            onFiles={pending.add}
            title="Attach images or documents (or paste images / drop files)"
          />
          <Button
            variant="primary"
            className="ml-auto"
            disabled={!canSend}
            onClick={() => void send()}
            title="Send answer (⌘↵)"
          >
            <MessageSquareReply size={14} />
            {submitLabel ?? 'Send answer'}
          </Button>
        </div>
      </div>
    )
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
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <AttachButton disabled={sending} onFiles={pending.add} title="Attach images or documents (or paste images / drop files)" />
        <Button
          disabled={!canSend}
          onClick={() => void send()}
          title={running ? 'Send to the running agent (⌘↵)' : task.runState === 'needs_input' ? 'Send answer (⌘↵)' : 'Send to the agent (⌘↵)'}
        >
          <MessageSquareReply size={14} />
        </Button>
      </div>
    </div>
  )
}
