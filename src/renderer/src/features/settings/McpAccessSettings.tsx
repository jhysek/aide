import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { McpAccessSettings as Settings, McpAccessStatus, McpAuditEntry } from '@shared/mcpAccess'
import { Button, Input, Label } from '@/components/ui'
import { useStore } from '@/store/useStore'

const api = () => window.aide.mcpAccess
const errors: Record<NonNullable<McpAccessStatus['errorCode']>, string> = {
  secure_storage_unavailable: 'System secure storage is unavailable, so the server does not start. Unlock your keychain and retry.',
  no_token: 'Generate a token to start the server.',
  port_in_use: 'The port is already in use. Choose another port.',
  start_failed: 'The server could not start.'
}
const linkYaml = (port: number) => `- name: aide\n  url: http://127.0.0.1:${port}/mcp\n  bearer_env: AIDE_MCP_TOKEN`

export function McpAccessSettingsPanel() {
  const projects = useStore((s) => s.projects)
  const [settings, setSettings] = useState<Settings | null>(null)
  const [port, setPort] = useState('')
  const [status, setStatus] = useState<McpAccessStatus | null>(null)
  const [audit, setAudit] = useState<McpAuditEntry[]>([])
  const [token, setToken] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)

  const refreshAudit = () => { void api().getAudit().then((entries) => { if (mounted.current) setAudit(entries) }).catch(() => {}) }
  useEffect(() => {
    mounted.current = true
    const off = api().onStatus((value) => { setStatus(value); refreshAudit() })
    void Promise.all([api().getSettings(), api().getStatus(), api().getAudit()]).then(([s, state, entries]) => {
      if (!mounted.current) return
      setSettings(s); setPort(String(s.port)); setStatus(state); setAudit(entries)
    }).catch(() => setError('Could not load MCP access settings.'))
    const poll = setInterval(refreshAudit, 5000)
    return () => { mounted.current = false; off(); clearInterval(poll) }
  }, [])

  const save = async (value: Settings) => {
    setBusy(true); setError('')
    try { const s = await api().setSettings(value); setSettings(s); setPort(String(s.port)) }
    catch (e) { setError(String(e).includes('invalid_port') ? 'Use a port between 1024 and 65535.' : 'Could not save MCP access settings.') }
    finally { if (mounted.current) setBusy(false) }
  }
  const rotate = async () => {
    setBusy(true); setError('')
    try { const value = await api().rotateToken(); if (mounted.current) setToken(value) }
    catch (e) { setError(String(e).includes('secure_storage_unavailable') ? errors.secure_storage_unavailable : 'Could not generate a token.') }
    finally { if (mounted.current) setBusy(false) }
  }
  const toggleProject = (id: string, on: boolean) => {
    if (!settings) return
    void save({ ...settings, projectIds: on ? [...settings.projectIds, id] : settings.projectIds.filter((p) => p !== id) })
  }
  const portNumber = Number(port)
  const portChanged = settings !== null && port !== String(settings.port)

  return (
    <div className="space-y-5">
      <p className="text-muted">Lets Marvin (through marvin-link) work with Aide over a local MCP server: list projects, create and start tasks, review, commit, push and deploy. The server listens on 127.0.0.1 only and accepts requests with the bearer token. Marvin cannot use the terminal or change settings.</p>
      {settings && <>
        <label className="flex items-center justify-between gap-3 font-medium">
          Enable MCP access
          <input type="checkbox" className="h-4 w-4 accent-accent" checked={settings.enabled} disabled={busy} onChange={(e) => void save({ ...settings, enabled: e.target.checked })} />
        </label>
        <div className="space-y-2">
          <Label>Port</Label>
          <div className="flex items-center gap-2">
            <Input aria-label="MCP port" inputMode="numeric" className="w-32" value={port} disabled={busy} onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, ''))} />
            {portChanged && <Button size="sm" disabled={busy || !Number.isInteger(portNumber) || portNumber < 1024 || portNumber > 65535} onClick={() => void save({ ...settings, port: portNumber })}>Save port</Button>}
          </div>
        </div>
      </>}
      {status && <div className="space-y-2 rounded-xl border border-line p-3">
        <span className="flex items-center gap-2"><span className={`h-2 w-2 rounded-full ${status.state === 'running' ? 'bg-running' : status.state === 'error' ? 'bg-failed' : 'bg-faint'}`} />
          {status.state === 'running' ? `Running on 127.0.0.1:${status.port}` : status.state === 'error' ? 'Not running' : 'Disabled'}</span>
        {status.errorCode && <p className="text-failed">{errors[status.errorCode]}</p>}
      </div>}
      {error && <p role="alert" className="text-failed">{error}</p>}

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">Access token</h3>
          <Button variant={status?.hasToken ? 'secondary' : 'primary'} disabled={busy} onClick={() => void rotate()}>{status?.hasToken ? 'Rotate token' : 'Generate token'}</Button>
        </div>
        <p className="text-xs text-muted">{status?.hasToken ? 'A token exists. Rotating it disconnects Marvin until you update AIDE_MCP_TOKEN.' : 'No token yet.'}</p>
        {token && <div className="space-y-2 rounded-xl border border-waiting/40 p-3" role="status">
          <p className="text-waiting">Copy the token now. It is shown only once and stored encrypted. Anyone with it can control the allowed projects.</p>
          <div className="flex items-center gap-2">
            <Input aria-label="MCP token" readOnly className="font-mono text-[11px]" value={token} onFocus={(e) => e.target.select()} />
            <Button size="sm" onClick={() => void navigator.clipboard.writeText(token).then(() => toast.success('Copied'))}>Copy</Button>
            <Button size="sm" variant="ghost" onClick={() => setToken(null)}>Hide</Button>
          </div>
        </div>}
      </div>

      {settings && <div className="space-y-2">
        <h3 className="font-semibold">Allowed projects</h3>
        <p className="text-xs text-muted">Marvin sees only the projects checked here. None are allowed by default.</p>
        {projects.length === 0 && <p className="text-muted">No projects.</p>}
        {projects.map((project) => (
          <label key={project.id} className="flex items-center gap-2">
            <input type="checkbox" className="h-4 w-4 accent-accent" checked={settings.projectIds.includes(project.id)} disabled={busy} onChange={(e) => toggleProject(project.id, e.target.checked)} />
            {project.name}
          </label>
        ))}
      </div>}

      {settings && <div className="space-y-2">
        <h3 className="font-semibold">marvin-link configuration</h3>
        <p className="text-xs text-muted">Add this service to link.yaml and set AIDE_MCP_TOKEN to the token.</p>
        <pre className="overflow-x-auto rounded-lg border border-line p-3 font-mono text-[11px]">{linkYaml(settings.port)}</pre>
      </div>}

      <div className="space-y-2">
        <h3 className="font-semibold">Recent activity</h3>
        {audit.length === 0 && <p className="text-muted">No calls yet.</p>}
        {audit.length > 0 && <ul className="max-h-60 space-y-1 overflow-y-auto font-mono text-[11px]">
          {audit.map((entry, i) => (
            <li key={`${entry.ts}-${i}`} className="flex gap-2">
              <span className="text-faint">{new Date(entry.ts).toLocaleTimeString()}</span>
              <span className={entry.ok ? '' : 'text-failed'}>{entry.tool}</span>
              {entry.projectId && <span className="text-muted">{projects.find((p) => p.id === entry.projectId)?.name ?? entry.projectId}</span>}
              {entry.taskId && <span className="text-faint">{entry.taskId.slice(0, 8)}</span>}
              {!entry.ok && entry.errorCode && <span className="text-failed">{entry.errorCode}</span>}
            </li>
          ))}
        </ul>}
      </div>
    </div>
  )
}
