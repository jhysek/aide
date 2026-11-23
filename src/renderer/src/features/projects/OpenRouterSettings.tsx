import { useCallback, useEffect, useState } from 'react'
import { Check, Plus, RefreshCw, X } from 'lucide-react'
import { type ModelOption, type Tier } from '@shared/types'
import type { OpenRouterBudget, OpenRouterConnection } from '@shared/openrouter'
import { Button, Input, Label } from '@/components/ui'
import { useStore } from '@/store/useStore'

type OpenRouterCatalog = { models: ModelOption[]; enabled: string[]; tiers: Record<string, Tier>; fallback: boolean; migratedModels?: string[] }
const usd = (amount: number) => `$${amount.toFixed(6)}`
export function useOpenRouter({ withCatalog = false }: { withCatalog?: boolean } = {}) {
  const [connection, setConnection] = useState<OpenRouterConnection | null>(null)
  const [budget, setBudget] = useState<OpenRouterBudget | null>(null)
  const [catalog, setCatalog] = useState<OpenRouterCatalog>({ models: [], enabled: [], tiers: {}, fallback: true, migratedModels: [] })
  const reload = useCallback(async () => {
    const [c, b, cat] = await Promise.all([window.aide.openrouter.connection(), window.aide.openrouter.budget(), withCatalog ? window.aide.openrouter.catalog() : undefined])
    setConnection(c); setBudget(b); if (cat) setCatalog(cat)
  }, [withCatalog])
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
  return { connection, budget, catalog, reload }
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

const compact = (n: number) => n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
const Badge = ({ children }: { children: string }) => <span className="rounded border border-line px-1 text-[10px] text-muted">{children}</span>

function OpenRouterModelChooser({ catalog, connection, busy, onChange, onFallback, onRefresh }: { catalog: OpenRouterCatalog; connection: OpenRouterConnection | null; busy: boolean; onChange: (models: string[]) => void; onFallback: (enabled: boolean) => void; onRefresh: () => void }) {
  const [query, setQuery] = useState('')
  const [onlyCompatible, setOnlyCompatible] = useState(true)
  const [picking, setPicking] = useState(false)
  const workers = useStore((s) => s.workers)
  const setStore = useStore((s) => s.set)
  const enabled = new Set(catalog.enabled)
  const hasTieredOpenRouter = workers.some((w) => w.provider === 'openrouter' && enabled.has(w.model))
  const byId = new Map(catalog.models.map((m) => [m.model, m]))
  const q = query.trim().toLowerCase()
  const visible = catalog.models.filter((m) =>
    (!onlyCompatible || m.openrouter?.supportedParameters.includes('tools') || enabled.has(m.model)) &&
    (!q || m.label.toLowerCase().includes(q) || m.model.toLowerCase().includes(q)))
  const toggle = (id: string) => onChange(enabled.has(id) ? catalog.enabled.filter((x) => x !== id) : [...catalog.enabled, id])
  return <div className="space-y-2 border-t border-line pt-3">
    <Label hint={`${catalog.enabled.length} enabled`}>Models</Label>
    <p className="text-xs text-muted">Only these models appear in Models &amp; tiers, project agent settings, and chat.</p>
    {catalog.enabled.length === 0
      ? <p className="text-xs text-muted">No OpenRouter models added yet.</p>
      : <ul className="space-y-1" aria-label="Enabled OpenRouter models">
        {catalog.enabled.map((id) => {
          const m = byId.get(id)
          return <li key={id} className="flex items-center gap-2 rounded border border-line px-2 py-1 text-xs">
            <span className="min-w-0 flex-1 truncate">{m?.label ?? id} <span className="text-muted">{id}</span>{!m && <span className="text-waiting"> · not in catalog</span>}</span>
            <button type="button" aria-label={`Remove ${id}`} disabled={busy} className="shrink-0 text-muted hover:text-failed" onClick={() => toggle(id)}><X size={12} /></button>
          </li>
        })}
      </ul>}
    <div>
      <Button size="sm" aria-expanded={picking} onClick={() => setPicking((v) => !v)}>
        {picking ? <><Check size={12} /> Done</> : <><Plus size={12} /> Add models from OpenRouter</>}
      </Button>
    </div>
    {picking && <div className="space-y-2 rounded border border-line p-2">
      <div className="flex items-center justify-between gap-2 text-xs text-muted">
        <span>{connection?.catalogStatus === 'ready' ? 'Model catalog available' : 'Catalog/pricing unavailable · saved selections are kept'}</span>
        <Button size="sm" disabled={busy} onClick={onRefresh}><RefreshCw size={12} /> Refresh models</Button>
      </div>
      {catalog.models.length === 0
        ? <p className="text-xs text-muted">Catalog not loaded. Press Refresh models to list models.</p>
        : <>
          <Input aria-label="Search OpenRouter models" placeholder="Search by name or ID" value={query} onChange={(e) => setQuery(e.target.value)} />
          <label className="flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={onlyCompatible} onChange={(e) => setOnlyCompatible(e.target.checked)} /> Show only compatible (tool calling)</label>
          <ul className="max-h-64 space-y-0.5 overflow-y-auto rounded border border-line p-1" aria-label="OpenRouter catalog">
            {visible.map((m) => {
              const meta = m.openrouter
              const tools = !!meta?.supportedParameters.includes('tools')
              const on = enabled.has(m.model)
              const blocked = !tools && !on
              return <li key={m.model}>
                <label className="flex items-start gap-2 rounded px-1 py-0.5 text-xs hover:bg-white/5" title={blocked ? 'No tool calling, which the coding runtime requires.' : m.model}>
                  <input type="checkbox" className="mt-0.5" checked={on} disabled={busy || blocked} onChange={() => toggle(m.model)} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{m.label}</span>
                    <span className="block truncate text-muted">{m.model}</span>
                    <span className="flex flex-wrap gap-1">
                      {tools && <Badge>tools</Badge>}
                      {meta?.supportedParameters.includes('structured_outputs') && <Badge>structured</Badge>}
                      {meta?.inputModalities.includes('image') && <Badge>image in</Badge>}
                      {!!meta?.contextLength && <Badge>{`${compact(meta.contextLength)} ctx`}</Badge>}
                    </span>
                  </span>
                </label>
              </li>
            })}
            {visible.length === 0 && <li className="p-1 text-xs text-muted">No matching models.</li>}
          </ul>
        </>}
    </div>}
    {catalog.enabled.length > 0 && <div className="space-y-1">
      <label className="flex items-center gap-2 text-xs" title="Fallback starts only after the subscription providers (Claude, Codex, Gemini and Cursor) have hit their usage limits or are unavailable. It picks the configured tier, or the nearest one, preferring a more capable tier. Fallback runs are paid and count against the weekly USD limit.">
        <input type="checkbox" checked={catalog.fallback} disabled={busy} onChange={(e) => onFallback(e.target.checked)} /> Use tiered models as fallback when subscription limits run out
      </label>
      {catalog.fallback && !hasTieredOpenRouter && (
        <p className="text-xs text-muted">
          No enabled OpenRouter model is assigned to a tier in{' '}
          <button
            type="button"
            className="text-accent underline hover:text-accent/80"
            onClick={() => setStore({ globalSettingsOpen: true, globalSettingsTab: 'workers' })}
          >
            Models &amp; tiers
          </button>
          , so there is nothing to fall back to.
        </p>
      )}
    </div>}
  </div>
}

export function OpenRouterSettingsPanel() {
  const { connection, budget, catalog, reload } = useOpenRouter({ withCatalog: true })
  const [key, setKey] = useState('')
  const [changing, setChanging] = useState(false)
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
  const refresh = () => void action(async () => { await window.aide.openrouter.refreshModels() })
  const submitKey = (e: React.FormEvent) => {
    e.preventDefault()
    const value = key.trim()
    if (!value) return
    void action(async () => {
      await window.aide.openrouter.saveKey({ key: value })
      setKey(''); setChanging(false)
      setNotice('Key saved securely.')
      await window.aide.openrouter.refreshModels()
    })
  }
  const status = connection?.status
  return <div className="space-y-4">
    <p className="text-muted">One connection and weekly USD budget shared by all projects.</p>
    {error && <p role="alert" className="text-failed">{error}</p>}
    {notice && <p role="status" className="text-running">{notice}</p>}
    {connection && <div className="space-y-2">
      {!connection.secureStorage && <p role="alert" className="text-failed">Secure storage is unavailable. Unlock your system keychain to save or use a key.</p>}
      {!connection.hasKey
        ? <form className="space-y-2" onSubmit={submitKey}>
          <Label>API key</Label>
          <div className="flex gap-2">
            <Input type="password" aria-label="OpenRouter API key" autoComplete="new-password" spellCheck={false} value={key} maxLength={512} placeholder="sk-or-…" onChange={(e) => setKey(e.target.value)} />
            <Button type="submit" disabled={busy || !connection.secureStorage || !key.trim()}>Save key</Button>
          </div>
          <p className="text-xs text-muted">The key is stored securely on this device. <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer" className="text-accent underline">Get a key at OpenRouter</a></p>
        </form>
        : <>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`flex min-w-0 flex-1 items-center gap-2 ${status === 'invalid' ? 'text-failed' : ''}`} role="status">
              <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${status === 'ok' ? 'bg-running' : status === 'invalid' ? 'bg-failed' : 'bg-muted'}`} />
              <span className="truncate">{status === 'ok' ? 'Connected' : status === 'untested' ? 'Key saved · not tested' : connection.message}</span>
            </span>
            <Button size="sm" disabled={busy} onClick={() => void action(async () => {
              const result = await window.aide.openrouter.test()
              if (result.status !== 'ok') throw Error(result.message ?? 'Connection test unavailable.')
              setNotice('Connection tested successfully · no paid request.')
            })}>Test connection</Button>
            <Button size="sm" disabled={busy || changing} onClick={() => setChanging(true)}>Change key</Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => {
              if (!window.confirm('Remove the saved OpenRouter key? Spending history is preserved.')) return
              setKey(''); setChanging(false)
              void action(async () => { await window.aide.openrouter.removeKey(); setNotice('Key removed. Spending history is preserved.') })
            }}>Remove key</Button>
          </div>
          {changing && <form className="flex gap-2" onSubmit={submitKey}>
            <Input type="password" aria-label="OpenRouter API key" autoFocus autoComplete="new-password" spellCheck={false} value={key} maxLength={512} placeholder="New API key" onChange={(e) => setKey(e.target.value)} />
            <Button type="submit" disabled={busy || !connection.secureStorage || !key.trim()}>Save</Button>
            <Button type="button" disabled={busy} onClick={() => { setKey(''); setChanging(false) }}>Cancel</Button>
          </form>}
        </>}
    </div>}
    {(connection?.hasKey || catalog.enabled.length > 0) && <OpenRouterModelChooser catalog={catalog} connection={connection} busy={busy} onRefresh={refresh}
      onChange={(models) => void action(async () => { await window.aide.openrouter.setEnabledModels({ models }) })}
      onFallback={(enabled) => void action(async () => { await window.aide.openrouter.setFallbackEnabled({ enabled }) })} />}
    <form className="space-y-2 border-t border-line pt-3" onSubmit={(e) => {
      e.preventDefault()
      const value = limit ?? (budget?.limitUsd == null ? '' : String(budget.limitUsd))
      void action(async () => { await window.aide.openrouter.setBudget({ limitUsd: value.trim() === '' ? null : Number(value) }); setLimit(null); setNotice('Weekly limit updated. Accumulated charges and reservations are preserved.') })
    }}>
      <Label hint="Blank = unlimited · 0 = blocked">Weekly budget</Label>
      <div className="flex gap-2">
        <Input aria-label="OpenRouter weekly limit in USD" type="number" min={0} max={1000000} step="0.01" placeholder="Unlimited (USD)" value={limit ?? (budget?.limitUsd == null ? '' : String(budget.limitUsd))} onChange={(e) => setLimit(e.target.value)} />
        <Button type="submit" disabled={busy || !budget}>Save</Button>
      </div>
    </form>
    {budget && <OpenRouterSpend budget={budget} />}
    <details className="border-t border-line pt-3 text-xs text-muted">
      <summary className="cursor-pointer">About OpenRouter in aIDE</summary>
      <div className="mt-2 space-y-2">
        <p>Includes task roles, chat, titles, retries and follow-up rounds across every project. Weeks start Monday at 00:00 UTC. Subscription quotas and API-equivalent estimates are separate.</p>
        <p>Runs directly against the OpenRouter Chat Completions API with aIDE&rsquo;s built-in tool runtime (no Codex CLI required). Models need tool calling; planning, review and chat also need structured output. Native image generation and paid web search are unavailable. Unbounded pricing is refused before spending.</p>
        <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer" className="text-accent underline">OpenRouter keys · optional additional key-side limit</a>
      </div>
    </details>
  </div>
}
