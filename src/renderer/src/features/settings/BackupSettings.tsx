import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, ArchiveRestore, DatabaseBackup, Loader2 } from 'lucide-react'
import type { RestoreSummary } from '@shared/backup'
import { Button } from '@/components/ui'

const api = () => window.aide.backup

export function BackupSettingsPanel() {
  const [dataPath, setDataPath] = useState('')
  const [busy, setBusy] = useState<'backup' | 'pick' | 'apply' | null>(null)
  const [summary, setSummary] = useState<RestoreSummary | null>(null)
  const mounted = useRef(true)
  const pending = useRef<string | null>(null)

  useEffect(() => {
    mounted.current = true
    void api().dataPath().then((p) => { if (mounted.current) setDataPath(p) }).catch(() => {})
    return () => {
      mounted.current = false
      // A staged backup that was neither applied nor cancelled is discarded.
      if (pending.current) void api().cancelRestore(pending.current).catch(() => {})
    }
  }, [])

  const stage = (next: RestoreSummary | null) => {
    pending.current = next?.stagingId ?? null
    setSummary(next)
  }

  const createBackup = async () => {
    setBusy('backup')
    try {
      const result = await api().create()
      if (result) toast.success('Backup created', { description: `${result.path} (${formatBytes(result.sizeBytes)})` })
    } catch (e) {
      toast.error('Backup failed', { description: message(e) })
    } finally {
      if (mounted.current) setBusy(null)
    }
  }

  const pickRestore = async () => {
    setBusy('pick')
    try {
      if (pending.current) { await api().cancelRestore(pending.current).catch(() => {}); stage(null) }
      const next = await api().pickRestore()
      if (!mounted.current) { if (next) void api().cancelRestore(next.stagingId).catch(() => {}); return }
      if (next) stage(next)
    } catch (e) {
      toast.error('Cannot restore this backup', { description: message(e) })
    } finally {
      if (mounted.current) setBusy(null)
    }
  }

  const apply = async () => {
    if (!summary) return
    setBusy('apply')
    try {
      await api().applyRestore(summary.stagingId)
      // The staging folder now belongs to the pending restore; never cancel it on unmount.
      pending.current = null
      toast.success('Restoring backup', { description: 'aIDE is restarting…' })
    } catch (e) {
      toast.error('Restore failed', { description: message(e) })
      if (mounted.current) setBusy(null)
    }
  }

  const cancel = async () => {
    const id = summary?.stagingId
    stage(null)
    if (id) await api().cancelRestore(id).catch((e) => toast.error('Could not discard the staged backup', { description: message(e) }))
  }

  return (
    <div className="space-y-6">
      <section className="space-y-2" aria-labelledby="backup-create">
        <h3 id="backup-create" className="text-[13px] font-semibold">Backup</h3>
        <p className="text-muted">
          Saves all aIDE data to one <code className="font-mono">.tar.gz</code> file: projects, tasks, chat history, settings,
          attachments and subscription accounts. Chat undo checkpoints and caches are not included.
        </p>
        <p className="flex items-start gap-1.5 text-xs text-waiting">
          <AlertTriangle size={13} className="mt-px shrink-0" />
          The backup contains credentials (subscription logins and encrypted keys). Store it somewhere safe.
        </p>
        <Button size="sm" disabled={busy !== null} onClick={() => void createBackup()}>
          {busy === 'backup' ? <Loader2 size={13} className="animate-spin" /> : <DatabaseBackup size={13} />}
          {busy === 'backup' ? 'Creating backup…' : 'Create backup…'}
        </Button>
      </section>

      <section className="space-y-2" aria-labelledby="backup-restore">
        <h3 id="backup-restore" className="text-[13px] font-semibold">Restore</h3>
        <p className="text-muted">Replaces the current aIDE data with a backup made on this or another computer.</p>
        {summary ? (
          <RestoreConfirm summary={summary} dataPath={dataPath} busy={busy === 'apply'} onApply={() => void apply()} onCancel={() => void cancel()} />
        ) : (
          <Button size="sm" disabled={busy !== null} onClick={() => void pickRestore()}>
            {busy === 'pick' ? <Loader2 size={13} className="animate-spin" /> : <ArchiveRestore size={13} />}
            {busy === 'pick' ? 'Checking backup…' : 'Restore from backup…'}
          </Button>
        )}
      </section>

      {dataPath && <p className="break-all text-xs text-faint">Data folder: <span className="font-mono">{dataPath}</span></p>}
    </div>
  )
}

function RestoreConfirm({ summary, dataPath, busy, onApply, onCancel }: {
  summary: RestoreSummary
  dataPath: string
  busy: boolean
  onApply: () => void
  onCancel: () => void
}) {
  const { counts } = summary
  return (
    <div className="space-y-3 rounded-xl border border-failed/30 bg-failed/5 p-3 text-[12.5px]" role="alertdialog" aria-label="Confirm restore">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
        <dt className="text-muted">Created</dt>
        <dd>{summary.createdAt ? new Date(summary.createdAt).toLocaleString() : 'Unknown'}</dd>
        <dt className="text-muted">aIDE version</dt>
        <dd>{summary.appVersion} <span className="text-faint">({summary.platform}{summary.sameMachine ? ', this computer' : ', another computer'})</span></dd>
        <dt className="text-muted">Contents</dt>
        <dd>{plural(counts.projects, 'project')}, {plural(counts.tasks, 'task')}, {plural(counts.chatMessages, 'chat message')}</dd>
        <dt className="text-muted">File size</dt>
        <dd>{formatBytes(summary.sizeBytes)}</dd>
      </dl>
      {summary.warnings.length > 0 && (
        <ul className="space-y-1">
          {summary.warnings.map((w) => (
            <li key={w} className="flex items-start gap-1.5 text-waiting"><AlertTriangle size={13} className="mt-px shrink-0" />{w}</li>
          ))}
        </ul>
      )}
      <p>
        Restoring replaces all current aIDE data. Running agents will be stopped and aIDE will restart. Your current data is
        kept in <span className="break-all font-mono">{dataPath ? `${dataPath}/` : ''}pre-restore-&lt;time&gt;</span>.
      </p>
      <div className="flex gap-2">
        <Button size="sm" variant="danger" disabled={busy} onClick={onApply}>
          {busy && <Loader2 size={13} className="animate-spin" />} Restore and restart
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  )
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
