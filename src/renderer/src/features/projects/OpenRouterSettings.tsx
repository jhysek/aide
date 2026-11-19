import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, X } from 'lucide-react'
import { TIERS, type ModelOption, type Tier } from '@shared/types'
import type { OpenRouterBudget, OpenRouterConnection } from '@shared/openrouter'
import { Button, Input, Label } from '@/components/ui'

type OpenRouterCatalog = { models: ModelOption[]; enabled: string[]; tiers: Record<string, Tier>; fallback: boolean }
const usd = (amount: number) => `$${amount.toFixed(6)}`
export function useOpenRouter({ withCatalog = false }: { withCatalog?: boolean } = {}) {
  const [connection, setConnection] = useState<OpenRouterConnection | null>(null)
  const [budget, setBudget] = useState<OpenRouterBudget | null>(null)
  const [catalog, setCatalog] = useState<OpenRouterCatalog>({ models: [], enabled: [], tiers: {}, fallback: true })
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

function OpenRouterModelChooser({ catalog, busy, onChange, onTier, onFallback }: { catalog: OpenRouterCatalog; busy: boolean; onChange: (models: string[]) => void; onTier: (model: string, tier: Tier | null) => void; onFallback: (enabled: boolean) => void }) {
  const [query, setQuery] = useState('')
  const [onlyCompatible, setOnlyCompatible] = useState(true)
  const enabled = new Set(catalog.enabled)
  const byId = new Map(catalog.models.map((m) => [m.model, m]))
  const q = query.trim().toLowerCase()
  const visible = catalog.models.filter((m) =>
    (!onlyCompatible || m.openrouter?.supportedParameters.includes('tools') || enabled.has(m.model)) &&
    (!q || m.label.toLowerCase().includes(q) || m.model.toLowerCase().includes(q)))
  const toggle = (id: string) => onChange(enabled.has(id) ? catalog.enabled.filter((x) => x !== id) : [...catalog.enabled, id])
  return <div className="space-y-2 border-t border-line pt-3">
    <Label hint={`${catalog.enabled.length} enabled`}>Models available in aIDE</Label>
    <p className="text-xs text-muted">Only these models appear in project agent settings and chat.</p>
    {catalog.enabled.length > 0 && <div className="space-y-1">
      <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={catalog.fallback} disabled={busy} onChange={(e) => onFallback(e.target.checked)} /> Use tiered models as fallback when subscription models run out of usage</label>
      <p className="text-xs text-muted">Fallback starts only after the subscription model and its counterpart on the other provider have both hit their usage limits. It picks the configured tier, or the nearest one, preferring a more capable tier. Fallback runs are paid and count against the weekly USD limit.</p>
      {catalog.fallback && !Object.keys(catalog.tiers).length && <p className="text-xs text-muted">No model has a tier yet, so there is nothing to fall back to.</p>}
    </div>}
    {catalog.enabled.length > 0 && <ul className="space-y-1" aria-label="Enabled OpenRouter models">
      {catalog.enabled.map((id) => {
        const m = byId.get(id)
        return <li key={id} className="flex items-center justify-between gap-2 rounded border border-line px-2 py-1 text-xs">
          <span className="min-w-0 truncate">{m?.label ?? id} <span className="text-muted">{id}</span>{!m && <span className="text-waiting"> · not in catalog</span>}</span>
          <select aria-label={`Tier for ${id}`} disabled={busy} value={catalog.tiers[id] ?? ''} className="shrink-0 rounded border border-line bg-transparent px-1 py-0.5 text-xs" onChange={(e) => onTier(id, (e.target.value || null) as Tier | null)}>
            <option value="">No tier</option>
            {TIERS.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
          <button type="button" aria-label={`Remove ${id}`} disabled={busy} className="shrink-0 text-muted hover:text-failed" onClick={() => toggle(id)}><X size={12} /></button>
        </li>
      })}
    </ul>}
    {catalog.models.length === 0
      ? <p className="text-xs text-muted">Catalog not loaded. Save a key or press Refresh models to list models.</p>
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
  </div>
}

export function OpenRouterSettingsPanel() {
  const { connection, budget, catalog, reload } = useOpenRouter({ withCatalog: true })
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
  return <div className="space-y-4">
    <p className="text-muted">One connection and weekly USD budget shared by all projects.</p>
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
    <OpenRouterModelChooser catalog={catalog} busy={busy} onChange={(models) => void action(async () => { await window.aide.openrouter.setEnabledModels({ models }) })}
      onTier={(model, tier) => void action(async () => { await window.aide.openrouter.setModelTier({ model, tier }) })}
      onFallback={(enabled) => void action(async () => { await window.aide.openrouter.setFallbackEnabled({ enabled }) })} />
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
}
