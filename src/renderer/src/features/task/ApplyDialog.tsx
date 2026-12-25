import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, ArrowUpRight, Bot, CheckCircle2, ClipboardCopy, FileDiff, Loader2, Rocket, TerminalSquare, Upload } from 'lucide-react'
import { Button, Dialog } from '@/components/ui'
import { useStore } from '@/store/useStore'
import { useConflictActions } from './ConflictPanel'
import { applyFollowUp } from '@shared/applyFollowUp'
import type { ApplyResult, DiffSummary } from '@shared/types'

const MAX_OUTPUT = 200 * 1024

export function ApplyDialog() {
  const taskId = useStore((s) => s.applyTaskId)
  const task = useStore((s) => (s.applyTaskId ? s.tasks[s.applyTaskId] : null))
  const project = useStore((s) => s.projects.find((p) => p.id === task?.projectId))
  const set = useStore((s) => s.set)

  const [summary, setSummary] = useState<DiffSummary | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ApplyResult | null>(null)
  const [existing, setExisting] = useState<string[]>([])
  const [inWorktree, setInWorktree] = useState(false)
  const [applied, setApplied] = useState<{ commit: string } | null>(null)
  const [pushState, setPushState] = useState<'idle' | 'running' | 'done'>('idle')
  const [deployState, setDeployState] = useState<'idle' | 'running' | 'done'>('idle')
  const [deployOutput, setDeployOutput] = useState('')

  const followUp = applyFollowUp(task?.repo, project?.settings)
  const projectId = project?.id
  const repoPath = followUp.repoPath

  useEffect(() => {
    setApplied(null)
    setPushState('idle')
    setDeployState('idle')
    setDeployOutput('')
    setSummary(null)
    setResult(null)
    setExisting([])
    setInWorktree(false)
    if (!taskId) return
    window.aide.tasks.diffSummary(taskId).then(setSummary, () => setSummary(null))
    window.aide.tasks.conflicts(taskId).then(
      (c) => {
        setInWorktree(c.inWorktree.length > 0)
        setExisting(c.inWorktree.length ? c.inWorktree : c.withMain)
      },
      () => {}
    )
  }, [taskId])

  useEffect(() => {
    if (!projectId || !repoPath) return
    return window.aide.on.deployOutput((p) => {
      if (p.projectId !== projectId || p.repoPath !== repoPath) return
      setDeployOutput((o) => (o + p.data).slice(-MAX_OUTPUT))
    })
  }, [projectId, repoPath])

  const push = async () => {
    if (!projectId || !repoPath) return
    setPushState('running')
    try {
      const r = await window.aide.repos.push(projectId, repoPath)
      if (r.ok) {
        setPushState('done')
        toast.success('Pushed', { description: r.message })
      } else {
        setPushState('idle')
        toast.error('Push failed', { description: r.message })
      }
    } catch (e) {
      setPushState('idle')
      toast.error('Push failed', { description: String(e) })
    }
  }

  const deploy = async () => {
    if (!projectId || !repoPath) return
    setDeployState('running')
    setDeployOutput('')
    try {
      const r = await window.aide.repos.deploy(projectId, repoPath)
      if (r.ok) {
        setDeployState('done')
        toast.success('Deployed')
      } else {
        setDeployState('idle')
        toast.error('Deployment failed')
      }
      if (r.message) setDeployOutput(r.message.slice(-MAX_OUTPUT))
    } catch (e) {
      setDeployState('idle')
      setDeployOutput(String(e))
      toast.error('Deployment failed')
    }
  }

  const close = () => set({ applyTaskId: null })
  const { busy: cBusy, resolveWithAi, resolveInTerminal, copyToMain } = useConflictActions(task, close)
  const conflictFiles = result && !result.ok && result.reason === 'conflict' ? result.files : existing
  const hasConflict = conflictFiles.length > 0
  // The prediction ignores uncommitted worktree changes, so applying may still work.
  const predictedOnly = !inWorktree && !(result && !result.ok && result.reason === 'conflict')

  const apply = async (stash = false) => {
    if (!taskId || !task) return
    setBusy(true)
    const res = await window.aide.tasks.apply(taskId, { stash })
    setBusy(false)
    if (res.ok) {
      setApplied({ commit: res.commit })
    } else {
      setResult(res)
    }
  }

  const strategy = project?.settings.applyStrategy === 'merge' ? 'merge commit' : 'squash commit'

  return (
    <Dialog open={!!taskId} onClose={close} title="Apply to main" description={task?.title} className="w-[560px]">
      {applied ? (
        <>
          <div className="flex items-center gap-2 text-[13px] text-success">
            <CheckCircle2 size={16} />
            Applied to main as <span className="font-mono">{applied.commit}</span>
          </div>
          {deployOutput && (
            <pre className="selectable mt-3 max-h-48 overflow-auto rounded-xl border border-line bg-black/20 p-3 font-mono text-[11px] whitespace-pre-wrap text-muted">{deployOutput}</pre>
          )}
          <div className="mt-4 flex justify-end gap-2">
            {followUp.canPush && (
              <Button variant="secondary" disabled={pushState !== 'idle'} onClick={() => void push()}>
                {pushState === 'running' ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} {pushState === 'done' ? 'Pushed' : 'Push'}
              </Button>
            )}
            {followUp.canDeploy && (
              <Button variant="secondary" disabled={deployState !== 'idle'} onClick={() => void deploy()}>
                {deployState === 'running' ? <Loader2 size={14} className="animate-spin" /> : <Rocket size={14} />} {deployState === 'done' ? 'Deployed' : 'Deploy'}
              </Button>
            )}
            <Button variant="gradient" onClick={close}>
              Close
            </Button>
          </div>
        </>
      ) : !summary ? (
        <div className="flex h-24 items-center justify-center text-muted">
          <Loader2 className="animate-spin" size={18} />
        </div>
      ) : !summary.hasChanges ? (
        <p className="text-[13px] text-muted">There are no changes in this task's worktree.</p>
      ) : (
        <>
          <div className="glass overflow-hidden rounded-xl">
            <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-[12px] text-muted">
              <FileDiff size={13} />
              {summary.files.length} file{summary.files.length === 1 ? '' : 's'}
              <span className="ml-auto font-mono">
                <span className="text-success">+{summary.insertions}</span> <span className="text-failed">−{summary.deletions}</span>
              </span>
            </div>
            <ul className="max-h-56 overflow-y-auto py-1 font-mono text-[12px]">
              {summary.files.map((f) => (
                <li key={f.path} className="flex items-center gap-2 px-3 py-1 hover:bg-white/[0.03]">
                  <span className="min-w-0 flex-1 truncate text-fg/90">{f.path}</span>
                  <span className="text-success">+{f.insertions}</span>
                  <span className="text-failed">−{f.deletions}</span>
                </li>
              ))}
            </ul>
          </div>

          {hasConflict && !(result && !result.ok && result.reason === 'dirty') && (
            <div className="mt-3 rounded-xl border border-waiting/30 bg-waiting/[0.07] p-3 text-[12px]">
              <div className="flex items-center gap-2 font-medium text-waiting">
                <AlertTriangle size={14} />
                Conflicts with the main branch
              </div>
              <ul className="mt-2 max-h-28 overflow-y-auto font-mono text-[11px] text-muted">
                {conflictFiles.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
              <p className="mt-2 text-muted">Main is left untouched until you pick an option below.</p>
            </div>
          )}

          {result && !result.ok && !(result.reason === 'conflict') && (
            <div className="mt-3 rounded-xl border border-waiting/30 bg-waiting/[0.07] p-3 text-[12px]">
              <div className="flex items-center gap-2 font-medium text-waiting">
                <AlertTriangle size={14} />
                {result.reason === 'dirty' && 'Main checkout has uncommitted changes'}
                {result.reason === 'error' && 'Could not apply'}
              </div>
              {result.reason === 'dirty' && (
                <ul className="mt-2 max-h-28 overflow-y-auto font-mono text-[11px] text-muted">
                  {result.files.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              )}
              {result.reason === 'error' && <p className="selectable mt-1.5 font-mono text-[11px] whitespace-pre-wrap text-muted">{result.message}</p>}
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <span className="shrink-0 whitespace-nowrap text-[11px] text-faint">As a {strategy} on the current branch</span>
            <div className="ml-auto flex flex-wrap justify-end gap-2">
              {result && !result.ok && result.reason === 'dirty' ? (
                <Button variant="gradient" disabled={busy} onClick={() => void apply(true)}>
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <ArrowUpRight size={14} />} Stash my changes & apply
                </Button>
              ) : hasConflict ? (
                <>
                  {!inWorktree && (
                    <Button variant="secondary" disabled={!!cBusy} onClick={() => void copyToMain()}>
                      {cBusy === 'copy' ? <Loader2 size={14} className="animate-spin" /> : <ClipboardCopy size={14} />} Copy to main (uncommitted)
                    </Button>
                  )}
                  <Button variant="secondary" disabled={!!cBusy} onClick={() => void resolveInTerminal()}>
                    <TerminalSquare size={14} /> Resolve in terminal
                  </Button>
                  <Button variant={predictedOnly ? 'secondary' : 'gradient'} disabled={!!cBusy} onClick={() => void resolveWithAi()}>
                    <Bot size={14} /> {inWorktree ? 'Let AI finish' : 'Resolve with AI'}
                  </Button>
                  {predictedOnly && (
                    <Button variant="gradient" disabled={busy || !!cBusy} onClick={() => void apply(false)}>
                      {busy ? <Loader2 size={14} className="animate-spin" /> : <ArrowUpRight size={14} />} Apply anyway
                    </Button>
                  )}
                </>
              ) : (
                <Button variant="gradient" disabled={busy} onClick={() => void apply(false)} className="h-9 px-4">
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <ArrowUpRight size={14} />} Apply to main
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </Dialog>
  )
}
