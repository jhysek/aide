import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { FitAddon } from '@xterm/addon-fit'
import { LogIn, Pencil, Plus, X } from 'lucide-react'
import {
  MAX_ACCOUNT_LABEL,
  type SubscriptionAccount,
  type SubscriptionAccounts,
  type SubscriptionLogin,
  type SubscriptionProvider,
  type SubscriptionStatus
} from '@shared/subscriptions'
import { Button, Input } from '@/components/ui'
import { cn } from '@/lib/cn'
import { createXterm, openXterm, TERMINAL_BG } from '@/features/terminal/xterm'

const api = () => window.aide.subscriptions
const PREFIX = 'subscription-login-'
const MAX_OUTPUT = 256 * 1024

const PROVIDERS: { id: SubscriptionProvider; title: string; cli: string; singleAccountNote?: string }[] = [
  { id: 'claude', title: 'Claude (Claude Code)', cli: 'claude' },
  { id: 'codex', title: 'Codex (ChatGPT)', cli: 'codex' },
  { id: 'gemini', title: 'Gemini (Antigravity CLI)', cli: 'agy', singleAccountNote: 'Uses a single system login' },
  { id: 'cursor', title: 'Cursor (cursor-agent)', cli: 'cursor-agent', singleAccountNote: 'Uses a single system login' }
]

const STATUS: Record<SubscriptionStatus, { label: string; className: string; title?: string }> = {
  ok: { label: 'Logged in', className: 'text-running' },
  'logged-out': { label: 'Logged out', className: 'text-muted' },
  expired: { label: 'Login expired', className: 'text-waiting' },
  unknown: { label: 'Unknown', className: 'text-muted', title: 'Could not read the credentials. The keychain may be locked.' }
}

// Login output is collected from app start, so nothing is lost between starting a login and
// mounting its view (and React StrictMode never starts a login twice).
const output = new Map<string, string>()
const exits = new Map<string, number>()
const watchers = new Set<(id: string, data: string | null, code?: number) => void>()
window.aide.on.terminalData(({ id, data }) => {
  if (!id.startsWith(PREFIX)) return
  output.set(id, ((output.get(id) ?? '') + data).slice(-MAX_OUTPUT))
  for (const w of watchers) w(id, data)
})
window.aide.on.terminalExit(({ id, code }) => {
  if (!id.startsWith(PREFIX)) return
  exits.set(id, code)
  for (const w of watchers) w(id, null, code)
})

/** Resets the local copy of a login's output to what the main process reports. */
function startedLogin(login: SubscriptionLogin): void {
  // A finished earlier login's output must not show up in the new one.
  const finished = exits.delete(login.terminalId)
  if (login.buffer || finished || !output.has(login.terminalId)) output.set(login.terminalId, login.buffer)
}

interface ActiveLogin {
  terminalId: string
  title: string
}

export function SubscriptionsSettingsPanel() {
  const [accounts, setAccounts] = useState<SubscriptionAccounts | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [login, setLogin] = useState<ActiveLogin | null>(null)
  const mounted = useRef(true)

  const reload = useCallback(async () => {
    try {
      const list = await api().list()
      if (mounted.current) setAccounts(list)
    } catch (e) {
      if (mounted.current) setError(message(e))
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void reload()
    const off = api().onChanged(() => void reload())
    return () => { mounted.current = false; off() }
  }, [reload])

  const action = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true); setError('')
    try { return await fn() }
    catch (e) { if (mounted.current) { setError(message(e)); toast.error('Subscription action failed', { description: message(e) }) } }
    finally { if (mounted.current) setBusy(false) }
  }

  const startLogin = (account: Pick<SubscriptionAccount, 'id' | 'label'>, providerTitle: string) => action(async () => {
    const started = await api().login(account.id)
    startedLogin(started)
    setLogin({ terminalId: started.terminalId, title: `${providerTitle} · ${account.label}` })
  })

  const add = (provider: SubscriptionProvider, providerTitle: string) => action(async () => {
    const { account, login: started } = await api().add(provider)
    startedLogin(started)
    setLogin({ terminalId: started.terminalId, title: `${providerTitle} · ${account.label}` })
    await reload()
  })

  return (
    <div className="space-y-5">
      <p className="text-muted">
        Subscriptions are used through the Claude Code, Codex, Antigravity (`agy`) and Cursor Agent (`cursor-agent`) CLIs, never through an API key. Extra
        Claude and Codex accounts are stored in isolated config dirs inside aIDE. The active account is used for all new agent
        runs; a resumed session keeps the account it started with.
      </p>
      {error && <p role="alert" className="break-words text-failed">{error}</p>}
      {login && <LoginTerminal key={login.terminalId} login={login} onClose={() => setLogin(null)} />}
      {PROVIDERS.map((p) => (
        <section key={p.id} className="space-y-2" aria-labelledby={`subscriptions-${p.id}`}>
          <div className="flex items-center justify-between gap-2">
            <h3 id={`subscriptions-${p.id}`} className="text-[13px] font-semibold">{p.title}</h3>
            {p.singleAccountNote
              ? <span className="text-xs text-faint">{p.singleAccountNote}</span>
              : <Button size="sm" disabled={busy} onClick={() => void add(p.id, p.title)}><Plus size={13} /> Add account</Button>}
          </div>
          {!accounts && <p className="text-muted">Loading…</p>}
          {accounts?.[p.id].map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              cli={p.cli}
              busy={busy}
              onLogin={() => void startLogin(account, p.title)}
              onActivate={() => void action(async () => { setAccounts(await api().setActive(p.id, account.id)) })}
              onRename={(label) => action(async () => { setAccounts(await api().rename(account.id, label)) })}
              onRemove={() => action(async () => {
                setAccounts(await api().remove(account.id))
                if (login?.terminalId === `${PREFIX}${account.id}`) setLogin(null)
                toast.success(account.isDefault ? 'Signed out' : 'Account removed')
              })}
            />
          ))}
        </section>
      ))}
    </div>
  )
}

function AccountRow({ account, cli, busy, onLogin, onActivate, onRename, onRemove }: {
  account: SubscriptionAccount
  cli: string
  busy: boolean
  onLogin: () => void
  onActivate: () => void
  onRename: (label: string) => Promise<unknown>
  onRemove: () => Promise<unknown>
}) {
  const [renaming, setRenaming] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const status = STATUS[account.status]
  const canLogin = account.status !== 'ok'
  return (
    <div className={cn('space-y-2 rounded-xl border p-3', account.active ? 'border-accent/50 bg-accent/[0.04]' : 'border-line')}>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 items-center gap-2" title="Use this account for new agent runs">
          <input
            type="radio"
            name={`active-${account.provider}`}
            checked={account.active}
            disabled={busy}
            onChange={onActivate}
            aria-label={`Use ${account.label} for new runs`}
          />
          {renaming === null && <strong className="truncate">{account.label}</strong>}
        </label>
        {renaming !== null && (
          <form className="flex flex-1 items-center gap-2" onSubmit={(e) => { e.preventDefault(); void onRename(renaming).then(() => setRenaming(null)) }}>
            <Input autoFocus aria-label="Account name" maxLength={MAX_ACCOUNT_LABEL} value={renaming} placeholder="Name (empty = email)" onChange={(e) => setRenaming(e.target.value)} className="h-7 flex-1" />
            <Button size="sm" type="submit" disabled={busy}>Save</Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setRenaming(null)}>Cancel</Button>
          </form>
        )}
        {account.active && <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] text-accent">Active</span>}
        <span className={cn('ml-auto rounded-full border border-line px-2 py-0.5 text-[11px]', status.className)} title={status.title}>{status.label}</span>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
        {account.email && <span>{account.email}</span>}
        {account.plan && <span className="capitalize">{account.plan}</span>}
        <span className="truncate text-faint" title={account.configDir ?? undefined}>{account.isDefault ? <>Shared with the <code className="font-mono">{cli}</code> CLI in your terminal</> : 'Isolated config dir in aIDE'}</span>
      </div>
      {confirming ? (
        <div className="space-y-2 rounded-lg border border-failed/30 bg-failed/5 p-2.5 text-[12px]" role="alertdialog" aria-label="Confirm">
          <p>
            {account.isDefault
              ? <>Sign out of the system login? This also signs out the <code>{cli}</code> CLI in your terminal. The account stays listed so you can log in again.</>
              : <>Remove <strong>{account.label}</strong>? It is logged out and its config dir, including its CLI sessions, is deleted.{account.active ? ' New runs switch to the default login.' : ''} Runs in progress are not affected.</>}
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void onRemove().then(() => setConfirming(false))}>{account.isDefault ? 'Sign out' : 'Remove'}</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {canLogin && <Button size="sm" variant={account.active ? 'primary' : 'secondary'} disabled={busy} onClick={onLogin}><LogIn size={13} /> Log in</Button>}
          {!account.isDefault && renaming === null && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRenaming(account.label)}><Pencil size={12} /> Rename</Button>}
          {(!account.isDefault || account.status !== 'logged-out') && (
            <Button size="sm" variant="danger" disabled={busy} onClick={() => setConfirming(true)}>{account.isDefault ? 'Sign out' : 'Remove'}</Button>
          )}
        </div>
      )}
    </div>
  )
}

/** Inline view of a login PTY (`claude auth login` / `codex login`). */
function LoginTerminal({ login, onClose }: { login: ActiveLogin; onClose: () => void }) {
  const host = useRef<HTMLDivElement>(null)
  const [exitCode, setExitCode] = useState<number | null>(exits.get(login.terminalId) ?? null)

  useEffect(() => {
    const el = host.current
    if (!el) return
    const id = login.terminalId
    const term = createXterm()
    const fit = new FitAddon()
    term.loadAddon(fit)
    openXterm(term, el)
    const fitNow = () => { try { fit.fit() } catch { /* not laid out yet */ } }
    term.write(output.get(id) ?? '')
    if (exits.has(id)) term.write(exitLine(exits.get(id)!))
    const watcher = (wid: string, data: string | null, code?: number) => {
      if (wid !== id) return
      if (data !== null) term.write(data)
      else { term.write(exitLine(code ?? 0)); setExitCode(code ?? 0) }
    }
    watchers.add(watcher)
    const input = term.onData((data) => { if (!exits.has(id)) window.aide.terminal.write(id, data) })
    const resize = term.onResize(({ cols, rows }) => { if (!exits.has(id)) window.aide.terminal.resize(id, cols, rows) })
    const ro = new ResizeObserver(fitNow)
    ro.observe(el)
    requestAnimationFrame(() => { fitNow(); term.focus() })
    return () => {
      watchers.delete(watcher)
      input.dispose()
      resize.dispose()
      ro.disconnect()
      term.dispose()
    }
  }, [login.terminalId])

  const close = () => {
    if (!exits.has(login.terminalId)) void window.aide.terminal.kill(login.terminalId).catch(() => {})
    onClose()
  }

  return (
    <div className="overflow-hidden rounded-xl border border-line" style={{ background: TERMINAL_BG }}>
      <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-[12px]">
        <span className="truncate font-medium">Log in · {login.title}</span>
        <span className="truncate text-faint">{exitCode === null ? 'Follow the steps below; a browser window may open.' : exitCode === 0 ? 'Finished.' : `Exited with code ${exitCode}.`}</span>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={close} aria-label="Close login">
          <X size={13} /> {exitCode === null ? 'Cancel' : 'Close'}
        </Button>
      </div>
      <div ref={host} className="h-[260px] p-2" />
    </div>
  )
}

const exitLine = (code: number) => `\r\n\x1b[2m[login process exited with code ${code}]\x1b[0m\r\n`
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
