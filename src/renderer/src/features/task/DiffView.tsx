import { useEffect, useMemo, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/cn'
import { WORKSPACE_TARGET, type Task } from '@shared/types'

export interface FileDiff {
  path: string
  lines: string[]
}

export function parse(diff: string): FileDiff[] {
  const files: FileDiff[] = []
  let current: FileDiff | null = null
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git')) {
      const m = line.match(/ b\/(.+)$/)
      current = { path: m?.[1] ?? line, lines: [] }
      files.push(current)
    } else if (current && !/^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity|rename )/.test(line)) {
      current.lines.push(line)
    }
  }
  return files
}

export function DiffView({ task }: { task: Task }) {
  const [diff, setDiff] = useState<string | null>(null)

  useEffect(() => {
    setDiff(null)
    if (task.repo === WORKSPACE_TARGET) return
    window.aide.tasks.diff(task.id).then(setDiff, () => setDiff(''))
    // refresh when the task changes state (e.g. a worker round finished)
  }, [task.id, task.repo, task.runState, task.column])

  const files = useMemo(() => (diff ? parse(diff) : []), [diff])

  if (task.repo === WORKSPACE_TARGET) {
    return <div className="flex h-32 items-center justify-center px-4 text-center text-[12px] text-faint">Workspace (no git). Files are edited in place; see the agent’s summary in Activity.</div>
  }

  if (diff === null) {
    return (
      <div className="flex h-32 items-center justify-center text-muted">
        <Loader2 size={16} className="animate-spin" />
      </div>
    )
  }
  if (!files.length) {
    return <div className="flex h-32 items-center justify-center text-[12px] text-faint">No changes yet.</div>
  }

  return (
    <div className="h-full space-y-3 overflow-y-auto px-4 pb-6">
      {files.map((f) => (
        <FileDiffCard key={f.path} file={f} />
      ))}
    </div>
  )
}

export function FileDiffCard({ file: f }: { file: FileDiff }) {
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-black/30">
      <div className="sticky top-0 border-b border-line bg-raised/95 px-3 py-1.5 font-mono text-[11.5px] text-fg/90 backdrop-blur">
        {f.path}
      </div>
      <pre className="selectable overflow-x-auto py-1 font-mono text-[11px] leading-[1.6]">
        {f.lines.map((l, i) => (
          <div
            key={i}
            className={cn(
              'px-3',
              l.startsWith('+') && 'bg-success/[0.08] text-[#9ff0c8]',
              l.startsWith('-') && 'bg-failed/[0.08] text-[#ffb3b5]',
              l.startsWith('@@') && 'bg-accent/[0.07] text-[#b9b0ff]',
              !/^[+\-@]/.test(l) && 'text-muted'
            )}
          >
            {l || ' '}
          </div>
        ))}
      </pre>
    </div>
  )
}
