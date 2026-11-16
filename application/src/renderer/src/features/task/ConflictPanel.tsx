import { useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, Bot, ClipboardCopy, Loader2, TerminalSquare } from 'lucide-react'
import { Button } from '@/components/ui'
import { useStore } from '@/store/useStore'
import type { Task } from '@shared/types'

export type ConflictAction = 'agent' | 'manual' | 'copy'

/** Shared actions for conflict handling. `onDone` runs after an action succeeded. */
export function useConflictActions(task: Task | null | undefined, onDone?: () => void) {
  const openWorktreeTerminal = useStore((s) => s.openWorktreeTerminal)
  const selectTask = useStore((s) => s.selectTask)
  const [busy, setBusy] = useState<ConflictAction | null>(null)

  const run = async (kind: ConflictAction, fn: () => Promise<boolean>) => {
    setBusy(kind)
    try {
      if (await fn()) onDone?.()
    } catch (e: any) {
      toast.error(e?.message ?? String(e))
    } finally {
      setBusy(null)
    }
  }

  const resolveWithAi = () =>
    task &&
    run('agent', async () => {
      await window.aide.tasks.resolveConflicts(task.id, 'agent')
      toast('Worker is resolving conflicts', { description: task.title })
      return true
    })

  const resolveInTerminal = () =>
    task &&
    run('manual', async () => {
      await window.aide.tasks.resolveConflicts(task.id, 'manual')
      openWorktreeTerminal(task)
      selectTask(task.id)
      return true
    })

  const copyToMain = () =>
    task &&
    run('copy', async () => {
      let res = await window.aide.tasks.copyToMain(task.id)
      if (!res.ok && res.reason === 'dirty') {
        const list = res.files.slice(0, 8).join('\n')
        if (!confirm(`Main checkout has uncommitted changes:\n\n${list}\n\nStash them, copy the task changes, then restore?`)) return false
        res = await window.aide.tasks.copyToMain(task.id, { stash: true })
      }
      if (!res.ok) {
        if (res.reason === 'error') toast.error(res.message)
        return false
      }
      const n = res.conflicts.length
      toast.success('Copied to main (uncommitted)', {
        description: n ? `${n} file(s) have conflict markers — resolve and commit in your main repo` : 'Review and commit in your main repo'
      })
      if (res.warning) toast.warning(res.warning)
      return true
    })

  return { busy, resolveWithAi, resolveInTerminal, copyToMain }
}

export function ConflictButtons({ task, withMain, onDone }: { task: Task; withMain: boolean; onDone?: () => void }) {
  const openWorktreeTerminal = useStore((s) => s.openWorktreeTerminal)
  const { busy, resolveWithAi, resolveInTerminal, copyToMain } = useConflictActions(task, onDone)
  const spin = (k: ConflictAction, icon: React.ReactNode) => (busy === k ? <Loader2 size={14} className="animate-spin" /> : icon)
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      <Button variant="gradient" disabled={!!busy} onClick={() => void resolveWithAi()}>
        {spin('agent', <Bot size={14} />)} {withMain ? 'Resolve with AI' : 'Let AI finish'}
      </Button>
      {withMain ? (
        <Button variant="secondary" disabled={!!busy} onClick={() => void resolveInTerminal()}>
          {spin('manual', <TerminalSquare size={14} />)} Resolve in terminal
        </Button>
      ) : (
        <Button variant="secondary" disabled={!!busy} onClick={() => openWorktreeTerminal(task)}>
          <TerminalSquare size={14} /> Open terminal
        </Button>
      )}
      {withMain && (
        <Button variant="secondary" disabled={!!busy} onClick={() => void copyToMain()}>
          {spin('copy', <ClipboardCopy size={14} />)} Copy to main (uncommitted)
        </Button>
      )}
    </div>
  )
}

export function ConflictBox({ title, files }: { title: string; files: string[] }) {
  return (
    <div className="text-[12px]">
      <div className="flex items-center gap-2 font-medium text-waiting">
        <AlertTriangle size={14} />
        {title}
      </div>
      <ul className="selectable mt-2 max-h-28 overflow-y-auto font-mono text-[11px] text-muted">
        {files.map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>
    </div>
  )
}

export function ConflictPanel({ task, conflicts }: { task: Task; conflicts: { withMain: string[]; inWorktree: string[] } }) {
  const inWorktree = conflicts.inWorktree.length > 0
  if (!inWorktree && !conflicts.withMain.length) return null
  return (
    <div className="mt-3 rounded-xl border border-waiting/30 bg-waiting/[0.07] p-3 text-[12px]">
      <ConflictBox
        title={inWorktree ? 'Unresolved merge in worktree' : 'Conflicts with main'}
        files={inWorktree ? conflicts.inWorktree : conflicts.withMain}
      />
      <ConflictButtons task={task} withMain={!inWorktree} />
    </div>
  )
}
