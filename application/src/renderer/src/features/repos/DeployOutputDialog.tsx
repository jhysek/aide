import { useEffect, useRef } from 'react'
import { Check, Copy, Loader2, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button, Dialog } from '@/components/ui'
import { cn } from '@/lib/cn'

export type DeployState = { output: string; status: 'running' | 'ok' | 'failed' }

export function DeployOutputDialog({ name, state, onClose }: { name: string | null; state: DeployState | undefined; onClose: () => void }) {
  const ref = useRef<HTMLPreElement>(null)
  const stick = useRef(true)
  const output = state?.output ?? ''
  useEffect(() => {
    const el = ref.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [output, name])
  useEffect(() => { stick.current = true }, [name])

  const status = state?.status
  return (
    <Dialog open={name !== null && !!state} onClose={onClose} title={`Deploy · ${name ?? ''}`} className="w-[760px]">
      <div className={cn('mt-1 flex items-center gap-1.5 text-[12.5px]', status === 'ok' ? 'text-success' : status === 'failed' ? 'text-failed' : 'text-muted')}>
        {status === 'running' && <><Loader2 size={12} className="animate-spin" /> Running…</>}
        {status === 'ok' && <><Check size={12} /> Succeeded</>}
        {status === 'failed' && <><X size={12} /> Failed</>}
      </div>
      <pre
        ref={(el) => {
          ref.current = el
          if (el && stick.current) el.scrollTop = el.scrollHeight
        }}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
        className="mt-3 max-h-[60vh] min-h-[120px] overflow-auto rounded-lg border border-line bg-black/30 p-3 font-mono text-[11.5px] break-words whitespace-pre-wrap"
      >
        {output || <span className="text-faint">Waiting for output…</span>}
      </pre>
      <div className="mt-3 flex justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={!output} onClick={() => void navigator.clipboard.writeText(output).then(() => toast.success('Copied'))}>
          <Copy size={12} /> Copy
        </Button>
        <Button size="sm" onClick={onClose}>Close</Button>
      </div>
    </Dialog>
  )
}
