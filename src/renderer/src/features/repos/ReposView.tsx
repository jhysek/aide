import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Check, EyeOff, GitBranch, Loader2, RefreshCw, ScrollText, Search } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui'
import { cn } from '@/lib/cn'
import { useStore } from '@/store/useStore'
import { repoScanDepth, type Project, type RepoStatus } from '@shared/types'
import { getDeployCommand } from '@shared/deployCommands'
import { RepoDetail } from './RepoDetail'
import { DeployOutputDialog, type DeployState } from './DeployOutputDialog'

const MAX_OUTPUT = 1024 * 1024

export const needsAttention = (r: RepoStatus) =>
  !r.error && (r.files.length > 0 || r.ahead > 0 || (!r.upstream && r.hasCommits && !r.detached && r.hasOrigin))

export function ReposView({ project }: { project: Project }) {
  const [repos, setRepos] = useState<RepoStatus[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [deploys, setDeploys] = useState<Record<string, DeployState>>({})
  const [outputRepo, setOutputRepo] = useState<string | null>(null)
  const inFlight = useRef(false)
  const pending = useRef(false)
  const pendingRescan = useRef(false)

  const hiddenRepos = project.settings.hiddenRepos
  const visibleRepos = repos?.filter((r) => !hiddenRepos?.includes(r.path)) ?? null

  useEffect(() => {
    if (!visibleRepos) return
    useStore.setState((s) => ({
      repoAttention: { ...s.repoAttention, [project.id]: visibleRepos.filter(needsAttention).length }
    }))
  }, [repos, hiddenRepos, project.id])

  const syncProject = useCallback(async () => {
    const current = (await window.aide.projects.list()).find((p) => p.id === project.id)
    if (current) {
      useStore.setState((s) => ({
        projects: s.projects.map((p) => p.id === project.id
          ? { ...p, settings: { ...p.settings, repos: current.settings.repos, hiddenRepos: current.settings.hiddenRepos } }
          : p)
      }))
    }
  }, [project.id])

  const refresh = useCallback(
    async (opts?: { silent?: boolean; rescan?: boolean }) => {
      if (inFlight.current) {
        // A running refresh may predate the caller's change: run once more when it finishes.
        pending.current = true
        if (opts?.rescan) pendingRescan.current = true
        return
      }
      inFlight.current = true
      if (!opts?.silent) setBusy(true)
      try {
        const doRescan = opts?.rescan || pendingRescan.current
        pendingRescan.current = false
        const list = await (doRescan ? window.aide.repos.rescan(project.id) : window.aide.repos.list(project.id))
        setRepos(list)
        const settings = useStore.getState().projects.find((p) => p.id === project.id)?.settings
        const known = (settings?.repos ?? []).filter((r) => !settings?.hiddenRepos?.includes(r))
        // A rescan can change hidden repositories too, which are absent from the status list.
        if (doRescan || known.length !== list.length || list.some((r) => !known.includes(r.path))) await syncProject()
      } catch (e) {
        if (!opts?.silent || opts?.rescan) toast.error(opts?.rescan ? 'Rescan failed' : 'Could not read repositories', { description: String(e) })
      } finally {
        inFlight.current = false
        setBusy(false)
        if (pending.current) {
          pending.current = false
          void refresh({ silent: true })
        }
      }
    },
    [project.id]
  )

  const hide = async (r: RepoStatus) => {
    try {
      const updated = await window.aide.repos.setHidden(project.id, r.path, true)
      useStore.setState((s) => ({ projects: s.projects.map((x) => (x.id === updated.id ? updated : x)) }))
      toast(`Hid ${r.name}`, {
        description: 'Show it again in Project settings → Repositories.',
        action: {
          label: 'Undo',
          onClick: () =>
            void window.aide.repos.setHidden(project.id, r.path, false).then((p) => {
              useStore.setState((s) => ({ projects: s.projects.map((x) => (x.id === p.id ? p : x)) }))
              void refresh()
            }).catch((e) => toast.error('Could not show repository', { description: String(e) }))
        }
      })
    } catch (e) {
      toast.error('Could not hide repository', { description: String(e) })
    }
  }

  const rescan = () => refresh({ rescan: true })

  useEffect(() => window.aide.on.deployOutput(({ projectId, repoPath, data }) => {
    if (projectId !== project.id) return
    setDeploys((d) => {
      const cur = d[repoPath]
      if (!cur || cur.status !== 'running') return d
      const output = cur.output + data
      return { ...d, [repoPath]: { ...cur, output: output.length > MAX_OUTPUT ? output.slice(-MAX_OUTPUT) : output } }
    })
  }), [project.id])

  const deploy = async (r: RepoStatus) => {
    setDeploys((d) => ({ ...d, [r.path]: { output: '', status: 'running' } }))
    setOutputRepo(r.path)
    const show = { label: 'Show output', onClick: () => setOutputRepo(r.path) }
    const finish = (status: 'ok' | 'failed', message: string) => setDeploys((d) => ({ ...d, [r.path]: { output: message, status } }))
    try {
      const result = await window.aide.repos.deploy(project.id, r.path)
      finish(result.ok ? 'ok' : 'failed', result.message ?? '')
      if (result.ok) toast.success(`Deployed ${r.name}`, { action: show })
      else toast.error(`Deployment failed for ${r.name}`, { action: show })
    } catch (e) {
      finish('failed', String(e))
      toast.error(`Deployment failed for ${r.name}`, { action: show })
    } finally {
      void refresh({ silent: true })
    }
  }

  useEffect(() => {
    void refresh()
    const onFocus = () => void refresh({ silent: true })
    window.addEventListener('focus', onFocus)
    const t = setInterval(() => {
      if (!document.hidden) void refresh({ silent: true })
    }, 10_000)
    return () => {
      window.removeEventListener('focus', onFocus)
      clearInterval(t)
    }
  }, [refresh, hiddenRepos])

  const current = visibleRepos?.find((r) => r.path === selected) ?? null
  useEffect(() => {
    if (visibleRepos && selected && !current) setSelected(null)
    if (visibleRepos && !selected && visibleRepos.length === 1) setSelected(visibleRepos[0].path)
  }, [repos, hiddenRepos, selected, current])

  return (
    <div className="flex h-full min-h-0">
      <div className={cn('flex min-h-0 flex-col border-r border-line', current ? 'w-[320px] shrink-0' : 'flex-1')}>
        <div className="flex items-center justify-between px-4 py-3">
          <h2 className="text-[13px] font-semibold tracking-tight">Repositories</h2>
          <div className="flex gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => void refresh()} disabled={busy} title="Refresh status">
              <RefreshCw size={12} className={cn(busy && 'animate-spin')} /> Refresh
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void rescan()} disabled={busy} title="Scan the project folder for git repos">
              <Search size={12} /> Rescan
            </Button>
          </div>
        </div>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 pb-4">
          {repos === null && (
            <div className="flex h-24 items-center justify-center text-muted">
              <Loader2 size={16} className="animate-spin" />
            </div>
          )}
          {visibleRepos?.length === 0 && (
            <div className="rounded-xl border border-line bg-white/[0.02] p-5 text-[12.5px] leading-relaxed text-muted">
              No visible git repositories in <span className="font-mono text-fg">{project.path}</span> (searched {repoScanDepth(project.settings)} {repoScanDepth(project.settings) === 1 ? 'level' : 'levels'} deep; change the search depth or see hidden repos in Project settings → Repositories).
              If the project folder itself should be a repo, initialize git from project settings, then press Rescan.
              <div className="mt-3">
                <Button size="sm" onClick={() => void rescan()}>
                  <Search size={12} /> Rescan
                </Button>
              </div>
            </div>
          )}
          {visibleRepos?.map((r) => (
            <RepoCard key={r.path} repo={r} active={r.path === selected} onClick={() => setSelected(r.path === selected ? null : r.path)} onHide={() => void hide(r)} canDeploy={!!getDeployCommand(project.settings.deployCommands, r.path).trim()} deploying={deploys[r.path]?.status === 'running'} hasOutput={!!deploys[r.path]} onShowOutput={() => setOutputRepo(r.path)} onDeploy={() => void deploy(r)} />
          ))}
        </div>
      </div>
      {current && (
        <div className="min-w-0 flex-1">
          <RepoDetail key={current.path} projectId={project.id} repo={current} onChanged={refresh} />
        </div>
      )}
      <DeployOutputDialog name={visibleRepos?.find((r) => r.path === outputRepo)?.name ?? outputRepo} state={outputRepo ? deploys[outputRepo] : undefined} onClose={() => setOutputRepo(null)} />
    </div>
  )
}

export function RepoBadges({ repo }: { repo: RepoStatus }) {
  if (repo.error) return <span className="rounded-md bg-failed/10 px-1.5 py-0.5 text-[10.5px] text-failed">error</span>
  const chip = 'inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium'
  const clean = !repo.files.length && !repo.ahead && !repo.behind
  const staged = repo.files.filter((f) => f.staged).length
  return (
    <div className="flex flex-wrap gap-1">
      {repo.files.length > 0 && (
        <span className={cn(chip, 'bg-waiting/15 text-waiting')} title={`${staged} staged, ${repo.files.filter((f) => f.unstaged).length} not staged`}>
          {repo.files.length} uncommitted
        </span>
      )}
      {repo.ahead > 0 && (
        <span className={cn(chip, 'bg-accent/15 text-accent')}>
          <ArrowUp size={10} />
          {repo.ahead} unpushed
        </span>
      )}
      {repo.behind > 0 && (
        <span className={cn(chip, 'bg-white/[0.06] text-muted')}>
          <ArrowDown size={10} />
          {repo.behind}
        </span>
      )}
      {!repo.upstream && repo.hasCommits && !repo.detached && (
        <span className={cn(chip, 'bg-white/[0.06] text-muted')}>{repo.hasOrigin ? 'no upstream' : 'no remote'}</span>
      )}
      {!repo.hasCommits && <span className={cn(chip, 'bg-white/[0.06] text-muted')}>no commits</span>}
      {repo.detached && <span className={cn(chip, 'bg-white/[0.06] text-muted')}>detached</span>}
      {clean && (
        <span className={cn(chip, 'bg-success/15 text-success')}>
          clean <Check size={10} />
        </span>
      )}
    </div>
  )
}

function RepoCard({ repo, active, onClick, onHide, canDeploy, deploying, hasOutput, onShowOutput, onDeploy }: { repo: RepoStatus; active: boolean; onClick: () => void; onHide: () => void; canDeploy: boolean; deploying: boolean; hasOutput: boolean; onShowOutput: () => void; onDeploy: () => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && onClick()}
      className={cn(
        'group relative w-full cursor-pointer rounded-xl border bg-white/[0.02] p-3 text-left transition-colors hover:bg-white/[0.05]',
        active ? 'border-accent/60 bg-white/[0.05]' : 'border-line'
      )}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-[13px] font-semibold">{repo.name}</span>
        <span className="truncate font-mono text-[10.5px] text-faint group-hover:invisible">{repo.path}</span>
      </div>
      <div className="mt-1 mb-2 flex items-center gap-1 text-[11.5px] text-muted">
        <GitBranch size={11} />
        <span className="truncate">{repo.detached ? '(detached HEAD)' : repo.branch ?? '—'}</span>
        {repo.upstream && <span className="truncate text-faint">→ {repo.upstream}</span>}
      </div>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          {repo.error ? <div className="text-[11px] text-failed">{repo.error}</div> : <RepoBadges repo={repo} />}
        </div>
        {hasOutput && (
          <Button size="sm" variant="ghost" title="Show deploy output" onClick={(e) => { e.stopPropagation(); onShowOutput() }}>
            <ScrollText size={12} />
          </Button>
        )}
        {canDeploy && (
          <Button size="sm" disabled={deploying || !!repo.error} onClick={(e) => { e.stopPropagation(); onDeploy() }}>
            {deploying && <Loader2 size={12} className="animate-spin" />} {deploying ? 'Deploying…' : 'Deploy'}
          </Button>
        )}
      </div>
      <button
        title="Hide this repository"
        onClick={(e) => {
          e.stopPropagation()
          onHide()
        }}
        className="absolute top-2 right-2 hidden rounded p-1 text-faint group-hover:block hover:bg-white/[0.1] hover:text-fg"
      >
        <EyeOff size={12} />
      </button>
    </div>
  )
}
