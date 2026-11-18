import { useOpenRouter } from './OpenRouterSettings'
import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProviderUsage, SubscriptionUsage, UsageWindow } from '@shared/types'
import { Button } from '@/components/ui'
import { cn } from '@/lib/cn'
import { resetIn } from '@/lib/format'

function Row({ label, w }: { label: string; w: UsageWindow | null }) {
  if (!w) {
    return (
      <div className="flex items-center gap-2 text-[11px] text-faint">
        <span className="w-8 shrink-0">{label}</span>
        <span>—</span>
      </div>
    )
  }
  const pct = Math.round(w.usedPercent)
  const color = w.usedPercent >= 90 ? 'bg-failed' : w.usedPercent >= 70 ? 'bg-waiting' : 'bg-accent'
  return (
    <div
      className="flex items-center gap-2 text-[11px]"
      title={w.resetsAt ? `Resets ${new Date(w.resetsAt).toLocaleString()}` : undefined}
    >
      <span className="w-8 shrink-0 text-muted">{label}</span>
      <span className="h-1 min-w-0 flex-1 overflow-hidden rounded bg-white/10">
        <span className={cn('block h-full rounded', color)} style={{ width: `${w.usedPercent}%` }} />
      </span>
      <span className="w-8 shrink-0 text-right text-fg tabular-nums">{pct}%</span>
      <span className="w-[58px] shrink-0 truncate text-right text-faint tabular-nums">
        {w.resetsAt ? resetIn(w.resetsAt) : ''}
      </span>
    </div>
  )
}

function Provider({ name, u }: { name: string; u: ProviderUsage }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline gap-1.5 text-[11px]">
        <span className="font-medium text-fg">{name}</span>
        {u.plan && <span className="truncate text-faint">{u.plan}</span>}
        {u.status === 'ok' && u.source === 'session-log' && (
          <span className="ml-auto shrink-0 text-[9px] text-faint">from last session</span>
        )}
      </div>
      {u.status === 'ok' ? (
        <>
          <Row label="5h" w={u.fiveHour} />
          <Row label="Week" w={u.weekly} />
        </>
      ) : (
        <div className="truncate text-[11px] text-muted" title={u.message}>
          {u.message ?? 'Unavailable'}
        </div>
      )}
    </div>
  )
}

export function UsagePanel() {
  const openrouter = useOpenRouter()
  const [data, setData] = useState<SubscriptionUsage | null>(null)
  const [loading, setLoading] = useState(false)
  const [, setTick] = useState(0)
  const lastFetch = useRef(0)

  const load = useCallback(async (force = false) => {
    lastFetch.current = Date.now()
    setLoading(true)
    try {
      setData(await window.aide.usage(force ? { force: true } : undefined))
    } catch {
      /* keep previous data */
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const poll = setInterval(() => void load(), 5 * 60_000)
    const tick = setInterval(() => setTick((n) => n + 1), 60_000)
    const onFocus = () => {
      if (Date.now() - lastFetch.current >= 60_000) void load()
    }
    window.addEventListener('focus', onFocus)
    let debounce: ReturnType<typeof setTimeout> | undefined
    const off = window.aide.on.runChanged((run) => {
      if (run.status === 'running' || run.endedAt === null) return
      clearTimeout(debounce)
      debounce = setTimeout(() => void load(true), 3000)
    })
    return () => {
      clearInterval(poll)
      clearInterval(tick)
      clearTimeout(debounce)
      window.removeEventListener('focus', onFocus)
      off()
    }
  }, [load])

  return (
    <div className="mt-2 flex shrink-0 flex-col gap-2 rounded-xl border border-line bg-white/[0.03] p-2.5">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium tracking-wider text-faint uppercase">Usage</span>
        <Button variant="ghost" size="icon" onClick={() => void load(true)} title="Refresh usage">
          <RefreshCw size={12} className={loading ? 'animate-spin' : undefined} />
        </Button>
      </div>
      {data ? (
        <>
          <Provider name="Claude" u={data.claude} />
          <Provider name="Codex" u={data.codex} />
        </>
      ) : (
        <div className="text-[11px] text-faint">Loading…</div>
      )}
      {openrouter.connection?.hasKey && openrouter.budget && <div className="border-t border-line pt-2 text-[11px]" title={`Reserved $${openrouter.budget.reservedUsd.toFixed(6)} · Resets ${new Date(openrouter.budget.resetsAt).toUTCString()}`}>
        <p className="font-medium">OpenRouter · billed USD</p>
        <p>${openrouter.budget.spentUsd.toFixed(4)} spent · ${openrouter.budget.reservedUsd.toFixed(4)} reserved</p>
        <p className={openrouter.budget.remainingUsd === 0 ? 'text-failed' : 'text-muted'}>{openrouter.budget.remainingUsd === null ? 'Unlimited' : openrouter.budget.remainingUsd === 0 ? 'Budget exhausted' : `$${openrouter.budget.remainingUsd.toFixed(4)} remaining`}</p>
      </div>}
    </div>
  )
}
