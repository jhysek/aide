import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { OpenRouterBudget, OpenRouterConnection } from '@shared/openrouter'
import { Button, Dialog, Input, Label } from '@/components/ui'

const usd = (amount: number) => `$${amount.toFixed(6)}`
export function useOpenRouter() {
  const [connection, setConnection] = useState<OpenRouterConnection | null>(null)
  const [budget, setBudget] = useState<OpenRouterBudget | null>(null)
  const reload = useCallback(async () => {
    const [c, b] = await Promise.all([window.aide.openrouter.connection(), window.aide.openrouter.budget()])
    setConnection(c); setBudget(b)
  }, [])
  useEffect(() => {
    let mounted = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = () => { if (mounted) void reload().catch(() => {}) }
    load()
    const off = window.aide.openrouter.onChanged(() => { clearTimeout(timer); timer = setTimeout(load, 50) })
    const poll = setInterval(load, 60_000)
    window.addEventListener('focus', load)
    return () => { mounted = false; off(); clearTimeout(timer); clearInterval(poll); window.removeEventListener('focus', load) }
  }, [reload])
  return { connection, budget, reload }
}

export function OpenRouterSpend({ budget }: { budget: OpenRouterBudget }) {
  const exhausted = budget.limitUsd !== null && budget.remainingUsd === 0
  return <div className="space-y-1 text-xs" aria-label="OpenRouter weekly spending">
    <p>Billed USD this week: <strong>{usd(budget.spentUsd)}</strong></p>
    <p>Reserved: {usd(budget.reservedUsd)} · {budget.pendingRequests} pending</p>
    <p className={exhausted ? 'text-failed' : undefined} role={exhausted ? 'status' : undefined}>
      {budget.limitUsd === null ? 'Weekly limit: unlimited' : `Remaining: ${usd(budget.remainingUsd ?? 0)} of $${budget.limitUsd.toFixed(2)}`}
      {exhausted && ' · Budget exhausted; new OpenRouter requests are blocked.'}
    </p>
    <p className="text-muted">Resets {new Date(budget.resetsAt).toISOString().replace('T', ' ').replace('.000Z', ' UTC')}</p>
    {budget.pendingRequests > 0 && <p className="text-muted">Reservations cover each request’s maximum charge. Missing usage stays reserved until OpenRouter confirms the cost.</p>}
    {budget.priorReservedUsd > 0 && <p className="text-waiting">Earlier weeks still have {usd(budget.priorReservedUsd)} awaiting reconciliation.</p>}
  </div>
}

export function OpenRouterSettings({ onClose }: { onClose: () => void }) {
  const { connection, budget, reload } = useOpenRouter()
  const [key, setKey] = useState('')
  const [limit, setLimit] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const action = async (fn: () => Promise<void>) => {
    setBusy(true); setError(''); setNotice('')
    try { await fn(); await reload() }
    catch (e) { setError(e instanceof Error ? e.message : 'OpenRouter settings could not be updated.') }
    finally { setBusy(false) }
  }
  return <Dialog open onClose={onClose} title="OpenRouter" description="One connection and weekly USD budget shared by all projects." className="max-h-[80vh] overflow-y-auto">
    <div className="space-y-4 text-[13px]">
      {error && <p role="alert" className="text-failed">{error}</p>}
      {notice && <p role="status" className="text-running">{notice}</p>}
      {connection && <>
        <p role="status" className={connection.status === 'invalid' ? 'text-failed' : 'text-muted'}>
          {connection.status === 'ok' ? 'Connection tested successfully.' : connection.status === 'untested' ? 'Key saved · not tested yet.' : connection.message}
        </p>
        {!connection.secureStorage && <p role="alert" className="text-failed">Secure storage is unavailable. Unlock your system keychain to save or use a key.</p>}
        <form className="space-y-2" onSubmit={(e) => {
          e.preventDefault()
          const replacement = key || undefined
          setKey('')
          void action(async () => { await window.aide.openrouter.saveKey({ key: replacement }); setNotice('Key saved securely.'); await window.aide.openrouter.refreshModels() })
        }}>
          <Label hint={connection.hasKey ? 'Saved · leave blank to keep' : undefined}>API key</Label>
          <Input type="password" aria-label="OpenRouter API key" autoComplete="new-password" spellCheck={false} value={key} maxLength={512} placeholder={connection.hasKey ? '•••••••• · enter a replacement' : 'sk-or-…'} onChange={(e) => setKey(e.target.value)} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || !connection.secureStorage || (!key && !connection.hasKey)}>Save key</Button>
            <Button type="button" disabled={busy || !connection.hasKey} onClick={() => void action(async () => {
              const result = await window.aide.openrouter.test()
              if (result.status !== 'ok') throw Error(result.message ?? 'Connection test unavailable.')
              setNotice('Connection tested successfully · no paid request.')
            })}>Test connection</Button>
            <Button type="button" variant="danger" disabled={busy || !connection.hasKey} onClick={() => { setKey(''); void action(async () => { await window.aide.openrouter.removeKey(); setNotice('Key removed. Spending history is preserved.') }) }}>Remove key</Button>
          </div>
        </form>
        <div className="flex items-center justify-between gap-2 text-xs text-muted">
          <span>{connection.catalogStatus === 'ready' ? 'Model catalog available' : 'Catalog/pricing unavailable · saved selections are kept'}</span>
          <Button size="sm" disabled={busy} onClick={() => void action(async () => { await window.aide.openrouter.refreshModels() })}><RefreshCw size={12} /> Refresh models</Button>
        </div>
      </>}
      <form className="space-y-2 border-t border-line pt-3" onSubmit={(e) => {
        e.preventDefault()
        const value = limit ?? (budget?.limitUsd == null ? '' : String(budget.limitUsd))
        void action(async () => { await window.aide.openrouter.setBudget({ limitUsd: value.trim() === '' ? null : Number(value) }); setLimit(null); setNotice('Weekly limit updated. Accumulated charges and reservations are preserved.') })
      }}>
        <Label hint="Blank = unlimited · 0 = blocked">Weekly limit in USD</Label>
        <Input aria-label="OpenRouter weekly limit in USD" type="number" min={0} max={1000000} step="0.01" placeholder="Unlimited" value={limit ?? (budget?.limitUsd == null ? '' : String(budget.limitUsd))} onChange={(e) => setLimit(e.target.value)} />
        <Button type="submit" disabled={busy || !budget}>Save weekly limit</Button>
      </form>
      {budget && <OpenRouterSpend budget={budget} />}
      <p className="text-xs text-muted">Includes task roles, chat, titles, retries and follow-up rounds across every project. Weeks start Monday at 00:00 UTC. Subscription quotas and API-equivalent estimates are separate.</p>
      <p className="text-xs text-muted">Requires Codex CLI. Models need tool calling; planning, review and chat also need structured output. Native image generation and paid web search are unavailable. Unbounded pricing is refused before spending.</p>
      <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer" className="text-xs text-accent underline">OpenRouter keys · optional additional key-side limit</a>
    </div>
  </Dialog>
}
