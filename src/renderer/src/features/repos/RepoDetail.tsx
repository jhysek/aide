import { useEffect, useMemo, useState } from 'react'
import { ArrowUp, GitBranch, GitCommitHorizontal, Loader2, Minus, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Button, Textarea } from '@/components/ui'
import { cn } from '@/lib/cn'
import { FileDiffCard, parse } from '@/features/task/DiffView'
import type { RepoFile, RepoStatus } from '@shared/types'
import { RepoBadges } from './ReposView'

interface Props {
  projectId: string
  repo: RepoStatus
  onChanged: (opts?: { silent?: boolean }) => Promise<void>
}

export function RepoDetail({ projectId, repo, onChanged }: Props) {
  const api = window.aide.repos
  const [message, setMessage] = useState('')
  const [acting, setActing] = useState<string | null>(null)
  const [sel, setSel] = useState<{ path: string; staged: boolean } | null>(null)
  const [diff, setDiff] = useState<string | null>(null)

  const staged = repo.files.filter((f) => f.staged)
  const changes = repo.files.filter((f) => f.unstaged)
  // Changes tab signature: refetch the diff whenever the file list changes.
  const sig = useMemo(() => repo.files.map((f) => `${f.path}:${f.index}${f.worktree}`).join('|'), [repo.files])

  useEffect(() => {
    let cancelled = false
    const file = sel ? repo.files.find((f) => f.path === sel.path) : null
    if (sel && !file) {
      setSel(null)
      return
    }
    api
      .diff(projectId, repo.path, { file: sel?.path, staged: sel?.staged, untracked: file?.untracked && !sel?.staged })
      .then(
        (d) => !cancelled && setDiff(d),
        () => !cancelled && setDiff('')
      )
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, repo.path, sel, sig])

  const run = async (label: string, fn: () => Promise<void>) => {
    setActing(label)
    try {
      await fn()
    } catch (e) {
      toast.error(`${label} failed`, { description: String(e).replace(/^Error: (Error invoking remote method '[^']+': )?/, '') })
    } finally {
      await onChanged({ silent: true })
      setActing(null)
    }
  }

  const toggle = (f: RepoFile, stage: boolean) =>
    run(stage ? 'Stage' : 'Unstage', () => (stage ? api.stage(projectId, repo.path, [f.path]) : api.unstage(projectId, repo.path, [f.path])))

  const commit = () =>
    run('Commit', async () => {
      const r = await api.commit(projectId, repo.path, message)
      if (r.ok) {
        toast.success('Committed', { description: r.message })
        setMessage('')
      } else toast.error('Commit failed', { description: r.message })
    })

  const push = () =>
    run('Push', async () => {
      const r = await api.push(projectId, repo.path)
      if (r.ok) toast.success('Pushed', { description: r.message })
      else toast.error('Push failed', { description: r.message })
    })

  const canPush = !repo.error && repo.hasCommits && !repo.detached && (repo.ahead > 0 || (!repo.upstream && repo.hasOrigin))
  const canCommit = staged.length > 0 && message.trim().length > 0 && !acting
  const files = useMemo(() => (diff ? parse(diff) : []), [diff])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-baseline gap-2">
            <span className="text-[14px] font-semibold">{repo.name}</span>
            <span className="truncate font-mono text-[11px] text-faint">{repo.path}</span>
          </div>
          <div className="mt-1 flex items-center gap-2 text-[11.5px] text-muted">
            <GitBranch size={11} /> {repo.detached ? '(detached HEAD)' : repo.branch}
            <RepoBadges repo={repo} />
          </div>
        </div>
        <Button
          variant={canPush ? 'secondary' : 'ghost'}
          disabled={!canPush || !!acting}
          onClick={() => void push()}
          title={repo.upstream ? `Push to ${repo.upstream}` : 'Push and set upstream on origin'}
        >
          {acting === 'Push' ? <Loader2 size={13} className="animate-spin" /> : <ArrowUp size={13} />}
          Push{repo.ahead > 0 ? ` (${repo.ahead})` : !repo.upstream && canPush ? ' (new branch)' : ''}
        </Button>
      </div>
      {repo.error ? (
        <div className="p-4 text-[12.5px] text-failed">{repo.error}</div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="flex w-[300px] shrink-0 flex-col border-r border-line">
            <div className="min-h-0 flex-1 overflow-y-auto py-2">
              <FileGroup
                title="Staged"
                files={staged}
                action="Unstage all"
                onAll={() => void run('Unstage', () => api.unstage(projectId, repo.path, 'all'))}
                sel={sel?.staged ? sel.path : null}
                onSelect={(f) => setSel({ path: f.path, staged: true })}
                onToggle={(f) => void toggle(f, false)}
                staged
                disabled={!!acting}
              />
              <FileGroup
                title="Changes"
                files={changes}
                action="Stage all"
                onAll={() => void run('Stage', () => api.stage(projectId, repo.path, 'all'))}
                sel={sel && !sel.staged ? sel.path : null}
                onSelect={(f) => setSel({ path: f.path, staged: false })}
                onToggle={(f) => void toggle(f, true)}
                disabled={!!acting}
              />
              {!repo.files.length && <div className="px-4 py-6 text-center text-[12px] text-faint">Working tree clean.</div>}
            </div>
            <div className="space-y-2 border-t border-line p-3">
              <Textarea
                rows={3}
                value={message}
                placeholder={staged.length ? 'Commit message' : 'Stage files to commit'}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canCommit) {
                    e.preventDefault()
                    void commit()
                  }
                }}
              />
              <Button variant="gradient" className="w-full" disabled={!canCommit} onClick={() => void commit()}>
                {acting === 'Commit' ? <Loader2 size={13} className="animate-spin" /> : <GitCommitHorizontal size={13} />}
                Commit {staged.length > 0 && `${staged.length} file${staged.length > 1 ? 's' : ''}`}
              </Button>
            </div>
          </div>
          <div className="min-w-0 flex-1 overflow-y-auto p-3">
            {sel === null && (
              <div className="mb-2 flex items-center justify-between text-[11.5px] text-faint">
                <span>Unstaged changes (select a file to focus)</span>
                {staged.length > 0 && (
                  <button className="text-muted hover:text-fg" onClick={() => setSel({ path: staged[0].path, staged: true })}>
                    View staged
                  </button>
                )}
              </div>
            )}
            {diff === null ? (
              <div className="flex h-24 items-center justify-center text-muted">
                <Loader2 size={16} className="animate-spin" />
              </div>
            ) : files.length ? (
              <div className="space-y-3">
                {files.map((f) => (
                  <FileDiffCard key={f.path} file={f} />
                ))}
              </div>
            ) : (
              <div className="flex h-32 items-center justify-center text-[12px] text-faint">No diff to show.</div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function FileGroup(props: {
  title: string
  files: RepoFile[]
  action: string
  onAll: () => void
  sel: string | null
  onSelect: (f: RepoFile) => void
  onToggle: (f: RepoFile) => void
  staged?: boolean
  disabled: boolean
}) {
  if (!props.files.length) return null
  return (
    <div className="mb-2">
      <div className="flex items-center justify-between px-4 py-1 text-[10.5px] font-semibold tracking-wide text-faint uppercase">
        <span>
          {props.title} ({props.files.length})
        </span>
        <button className="font-medium normal-case hover:text-fg disabled:opacity-40" disabled={props.disabled} onClick={props.onAll}>
          {props.action}
        </button>
      </div>
      {props.files.map((f) => {
        const letter = props.staged ? f.index : f.untracked ? 'U' : f.conflicted ? '!' : f.worktree
        return (
          <div
            key={f.path}
            onClick={() => props.onSelect(f)}
            className={cn(
              'group mx-2 flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-[12px] hover:bg-white/[0.05]',
              props.sel === f.path && 'bg-white/[0.07]'
            )}
          >
            <span
              className={cn(
                'w-3 shrink-0 text-center font-mono text-[10.5px]',
                letter === 'D' ? 'text-failed' : letter === 'A' || letter === 'U' ? 'text-success' : 'text-waiting'
              )}
            >
              {letter}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono" title={f.path}>
              {f.path}
            </span>
            <button
              disabled={props.disabled}
              onClick={(e) => {
                e.stopPropagation()
                props.onToggle(f)
              }}
              className="rounded p-0.5 text-muted opacity-0 group-hover:opacity-100 hover:bg-white/[0.1] hover:text-fg disabled:opacity-30"
              title={props.staged ? 'Unstage' : 'Stage'}
            >
              {props.staged ? <Minus size={13} /> : <Plus size={13} />}
            </button>
          </div>
        )
      })}
    </div>
  )
}
