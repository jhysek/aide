import { useEffect, useRef, useState } from 'react'
import { Plug, X } from 'lucide-react'
import { toast } from 'sonner'
import type { McpAuth, McpServerConfig, McpServerView } from '@shared/mcp'
import { Button, Input, Label, Select, Textarea } from '@/components/ui'

const api = () => window.aide.mcp
const newServer = (): McpServerConfig => ({ id: '', name: '', transport: 'http', url: '', auth: { kind: 'oauth' }, enabledByDefault: true, allowReadOnlyRoles: false })
const statusLabel = { ok: 'Connected', needs_login: 'Credentials needed', expired: 'Token expired', 'n/a': 'No authentication' }

export function McpSettings({ onClose }: { onClose: () => void }) {
  const [servers, setServers] = useState<McpServerView[]>([])
  const [draft, setDraft] = useState<McpServerConfig | null>(null)
  const [secret, setSecret] = useState('')
  const [args, setArgs] = useState('')
  const [env, setEnv] = useState('{}')
  const [busy, setBusy] = useState(false)
  const [loginId, setLoginId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const pendingLogin = useRef<string | null>(null)
  const mounted = useRef(true)
  const reload = async () => { const list = await api().list(); if (mounted.current) setServers(list) }
  useEffect(() => {
    mounted.current = true
    void reload().catch(() => setError('Could not load MCP servers.'))
    return () => {
      mounted.current = false
      if (pendingLogin.current) void api().cancelLogin(pendingLogin.current).catch(() => {})
    }
  }, [])
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose])
  const edit = (server: McpServerConfig) => {
    setDraft(structuredClone(server)); setSecret(''); setArgs((server.args ?? []).join('\n')); setEnv(JSON.stringify(server.env ?? {}, null, 2)); setError('')
  }
  const action = async (fn: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await fn(); await reload() }
    catch (e) { if (mounted.current) { setError(String(e)); toast.error('MCP action failed', { description: String(e) }) } }
    finally { if (mounted.current) setBusy(false) }
  }
  const login = async (id: string) => {
    pendingLogin.current = id; setLoginId(id)
    try { await api().login(id); if (mounted.current) toast.success('MCP server connected') }
    finally { pendingLogin.current = null; if (mounted.current) setLoginId(null) }
  }
  const save = (andLogin: boolean) => action(async () => {
    if (!draft) return
    let environment: Record<string, string> | undefined
    if (draft.transport === 'stdio') {
      try { environment = JSON.parse(env) } catch { throw Error('Environment must be a JSON object of non-secret string values.') }
    }
    const saved = await api().save({ ...draft, ...(draft.transport === 'stdio' ? { args: args ? args.split('\n') : [], env: environment } : {}) }, secret || undefined)
    setSecret(''); setDraft(null)
    await reload()
    if (andLogin && mounted.current) await login(saved.id)
    else toast.success('MCP server saved')
  })
  const setAuth = (kind: string) => {
    if (!draft) return
    const auth: McpAuth = kind === 'header' ? { kind, headerName: 'X-API-Key' } : kind === 'oauth' ? { kind } : { kind: kind as 'none' | 'bearer' }
    setDraft({ ...draft, auth }); setSecret('')
  }
  const original = draft && servers.find((s) => s.id === draft.id)
  const savedSecret = draft && original?.hasSecret && original.url === draft.url && original.transport === draft.transport && JSON.stringify(original.auth) === JSON.stringify(draft.auth)
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-5 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="MCP servers" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="glass flex max-h-[90vh] w-[680px] max-w-full flex-col overflow-hidden rounded-2xl bg-surface/95">
        <div className="flex items-center justify-between border-b border-line p-5">
          <h2 className="flex items-center gap-2 text-lg font-semibold"><Plug size={19} /> MCP servers</h2>
          <Button variant="ghost" size="icon" aria-label="Close MCP settings" onClick={onClose}><X size={16} /></Button>
        </div>
        <div className="space-y-4 overflow-y-auto p-5 text-[13px]">
          <p className="text-muted">Connect tools once and choose which projects can use them. New agent runs use these connections.</p>
          {error && <p role="alert" className="break-words text-failed">{error}</p>}
          {loginId && <div className="flex items-center justify-between gap-3 rounded-xl border border-line p-3" role="status">
            <span>Finish logging in in your browser…</span>
            <Button onClick={() => void api().cancelLogin(loginId).catch(() => {})}>Cancel login</Button>
          </div>}
          {!draft && <Button disabled={busy} variant="primary" onClick={() => edit(newServer())}>Add MCP server</Button>}
          {servers.length === 0 && !draft && <p className="text-muted">No MCP servers yet. Add a server URL to get started.</p>}
          {!draft && servers.map((server) => <div className="space-y-3 rounded-xl border border-line p-3" key={server.id}>
            <div className="flex flex-wrap items-center gap-2">
              <strong className="font-mono">{server.name}</strong>
              <span className="text-xs text-muted">{server.transport === 'http' ? 'HTTP' : server.transport === 'sse' ? 'SSE · Claude only' : 'stdio'}</span>
              <span className={`ml-auto rounded-full border border-line px-2 py-0.5 text-[11px] ${server.authStatus === 'ok' ? 'text-running' : 'text-muted'}`}>{statusLabel[server.authStatus]}</span>
            </div>
            <p className="break-all text-xs text-faint">{server.url ?? server.command}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy} onClick={() => void action(async () => {
                const result = await api().test(server.id)
                if (!result.ok) throw Error(result.error)
                toast.success(`Connected · ${result.toolCount} tools`, { description: result.toolNames?.slice(0, 8).join(', ') })
              })}>Test</Button>
              {server.auth.kind === 'oauth' && <Button size="sm" disabled={busy} onClick={() => void action(() => login(server.id))}>Log in</Button>}
              {server.hasSecret && server.auth.kind !== 'none' && <Button size="sm" disabled={busy} onClick={() => void action(() => api().logout(server.id))}>{server.auth.kind === 'oauth' ? 'Log out' : 'Clear token'}</Button>}
              <Button size="sm" disabled={busy} onClick={() => edit(server)}>Edit</Button>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void action(() => api().delete(server.id))}>Delete</Button>
            </div>
          </div>)}
          {draft && <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(false) }}>
            <div><Label>Name</Label><Input required aria-label="MCP server name" pattern="[a-zA-Z0-9_-]{1,40}" maxLength={40} value={draft.name} placeholder="my-tools" onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></div>
            <div><Label>Transport</Label><Select aria-label="Transport" value={draft.transport} onChange={(transport) => {
              setDraft({ ...draft, transport: transport as McpServerConfig['transport'], auth: transport === 'stdio' ? { kind: 'none' } : draft.auth })
            }}><option value="http">Streamable HTTP</option><option value="sse">Legacy SSE (Claude only)</option><option value="stdio">Local command (stdio)</option></Select></div>
            {draft.transport === 'stdio' ? <>
              <div><Label>Command</Label><Input required aria-label="Command" placeholder="npx" value={draft.command ?? ''} onChange={(e) => setDraft({ ...draft, command: e.target.value })} /></div>
              <div><Label>Arguments · one per line</Label><Textarea aria-label="Arguments" rows={3} placeholder={'-y\n@vendor/mcp-server'} value={args} onChange={(e) => setArgs(e.target.value)} /></div>
              <div><Label>Environment · non-secret JSON values only</Label><Textarea aria-label="Environment" rows={3} value={env} onChange={(e) => setEnv(e.target.value)} /></div>
            </> : <>
              <div><Label>Server URL</Label><Input required type="url" aria-label="Server URL" placeholder="https://example.com/mcp" value={draft.url ?? ''} onChange={(e) => setDraft({ ...draft, url: e.target.value })} /></div>
              <div><Label>Authentication</Label><Select aria-label="Authentication" value={draft.auth.kind} onChange={setAuth}><option value="oauth">OAuth · log in with your browser</option><option value="bearer">Bearer token</option><option value="header">Custom header</option><option value="none">None</option></Select></div>
              {draft.auth.kind === 'header' && <div><Label>Header name</Label><Input required aria-label="Header name" value={draft.auth.headerName} onChange={(e) => setDraft({ ...draft, auth: { kind: 'header', headerName: e.target.value } })} /></div>}
              {(draft.auth.kind === 'bearer' || draft.auth.kind === 'header') && <div><Label hint={savedSecret ? 'Saved · leave blank to keep' : undefined}>Token / header value</Label><Input aria-label="Token or header value" type="password" autoComplete="new-password" placeholder={savedSecret ? 'Saved' : 'Paste token'} value={secret} onChange={(e) => setSecret(e.target.value)} /></div>}
              {draft.auth.kind === 'oauth' && <>
                <div><Label>Client ID · optional</Label><Input aria-label="OAuth client ID" placeholder="Automatically registered when supported" value={draft.auth.clientId ?? ''} onChange={(e) => setDraft({ ...draft, auth: { ...draft.auth as Extract<McpAuth, { kind: 'oauth' }>, clientId: e.target.value || undefined } })} /></div>
                <div><Label>Scopes · optional, space separated</Label><Input aria-label="OAuth scopes" value={draft.auth.scopes ?? ''} onChange={(e) => setDraft({ ...draft, auth: { ...draft.auth as Extract<McpAuth, { kind: 'oauth' }>, scopes: e.target.value || undefined } })} /></div>
              </>}
            </>}
            <label className="flex items-center gap-2"><input type="checkbox" checked={draft.enabledByDefault} onChange={(e) => setDraft({ ...draft, enabledByDefault: e.target.checked })} />Enable for projects by default</label>
            <div><label className="flex items-center gap-2"><input type="checkbox" checked={draft.allowReadOnlyRoles} onChange={(e) => setDraft({ ...draft, allowReadOnlyRoles: e.target.checked })} />Allow chat, orchestrator and reviewer to use this server</label><p className="mt-1 text-xs text-muted">MCP tools can change external services even when the agent cannot edit local files.</p></div>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" disabled={busy}>Save</Button>
              {draft.auth.kind === 'oauth' && <Button type="button" disabled={busy || !draft.name || !draft.url} onClick={() => void save(true)}>Save and log in</Button>}
              <Button type="button" variant="ghost" disabled={busy} onClick={() => { setDraft(null); setSecret('') }}>Cancel</Button>
            </div>
          </form>}
        </div>
      </div>
    </div>
  )
}
