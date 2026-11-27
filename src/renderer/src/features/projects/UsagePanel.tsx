import { useOpenRouter } from './OpenRouterSettings'
import { RefreshCw } from 'lucide-react'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import type { LimitResets, ProviderUsage, SubscriptionUsage, UsageWindow } from '@shared/types'
import { Button } from '@/components/ui'
import { cn } from '@/lib/cn'
import { resetIn } from '@/lib/format'
import { budgetPercent, formatUsd, isExhausted } from '@/lib/openrouterUsage'
import type { OpenRouterBudget } from '@shared/openrouter'

function Row({
  label,
  usedPercent,
  resetsAt,
  right,
  title
}: {
  label: string
  usedPercent: number | null
  resetsAt?: number | null
  right?: string
  title?: string
}) {
  if (usedPercent === null && !right) {
    return (
      <div className="flex items-center gap-2 text-[11px] text-faint">
        <span className="w-8 shrink-0">{label}</span>
        <span>—</span>
      </div>
    )
  }
  const color =
    usedPercent !== null && usedPercent >= 90
      ? 'bg-failed'
      : usedPercent !== null && usedPercent >= 70
        ? 'bg-waiting'
        : 'bg-accent'
  return (
    <div
      className="flex items-center gap-2 text-[11px]"
      title={title ?? (resetsAt ? `Resets ${new Date(resetsAt).toLocaleString()}` : undefined)}
    >
      <span className="w-8 shrink-0 text-muted">{label}</span>
      <span className="h-1 min-w-0 flex-1 overflow-hidden rounded bg-white/10">
        {usedPercent !== null && (
          <span className={cn('block h-full rounded', color)} style={{ width: `${usedPercent}%` }} />
        )}
      </span>
      <span className="w-8 shrink-0 text-right text-fg tabular-nums">
        {right ?? `${Math.round(usedPercent ?? 0)}%`}
      </span>
      <span className="w-[58px] shrink-0 truncate text-right text-faint tabular-nums">
        {resetsAt ? resetIn(resetsAt) : ''}
      </span>
    </div>
  )
}

function WindowRow({ label, w }: { label: string; w: UsageWindow | null }) {
  return <Row label={label} usedPercent={w ? w.usedPercent : null} resetsAt={w?.resetsAt} />
}

function OpenRouterProvider({ budget: b }: { budget: OpenRouterBudget }) {
  const title = `Spent $${b.spentUsd.toFixed(6)} · Reserved $${b.reservedUsd.toFixed(6)} · Resets ${new Date(b.resetsAt).toLocaleString()}`
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline gap-1.5 text-[11px]">
        <span className="font-medium text-fg">OpenRouter</span>
        <span className="truncate text-faint">billed USD</span>
      </div>
      <Row
        label="Week"
        usedPercent={budgetPercent(b)}
        resetsAt={b.resetsAt}
        right={b.limitUsd === null ? '∞' : undefined}
        title={title}
      />
      <div className="flex items-baseline gap-1 text-[11px] text-muted tabular-nums" title={title}>
        <span>
          {formatUsd(b.spentUsd)} spent{b.limitUsd !== null && ` of ${formatUsd(b.limitUsd)}`}
        </span>
        {b.reservedUsd > 0 && <span className="text-faint">· {formatUsd(b.reservedUsd)} reserved</span>}
        {isExhausted(b) && <span className="ml-auto text-failed">Budget exhausted</span>}
      </div>
    </div>
  )
}

const RESET_HINTS: Partial<Record<ProviderUsage['provider'], string>> = {
  claude: 'redeem in claude.ai Settings > Usage',
  codex: 'redeem via /usage in Codex'
}

function ResetBadge({ provider, resets }: { provider: ProviderUsage['provider']; resets: LimitResets }) {
  const { available: n, usableNow, expiresAt } = resets
  const hint = RESET_HINTS[provider]
  const text =
    `${n} usage limit reset${n > 1 ? 's' : ''} available` +
    (usableNow === false ? ' (not usable yet)' : '') +
    (expiresAt !== null ? ` · expires ${new Date(expiresAt).toLocaleString()}` : '') +
    (hint ? ` — ${hint}` : '')
  return (
    <span className="shrink-0 text-waiting tabular-nums" title={text} role="img" aria-label={text}>
      ★{n > 1 && n}
    </span>
  )
}

function Provider({ name, u }: { name: string; u: ProviderUsage }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline gap-1.5 text-[11px]">
        <span className="font-medium text-fg">{name}</span>
        {u.plan && <span className="truncate text-faint">{u.plan}</span>}
        {u.accountLabel && <span className="truncate text-faint" title="Active account (Settings → Subscriptions)">· {u.accountLabel}</span>}
        {u.resets && u.resets.available > 0 && <ResetBadge provider={u.provider} resets={u.resets} />}
        {u.status === 'ok' && (u.source === 'session-log' || u.source === 'stream') && (
          <span className="ml-auto shrink-0 text-[9px] text-faint">
            {u.source === 'stream' ? 'from session' : 'from last session'}
          </span>
        )}
      </div>
      {u.status === 'ok' ? (
        <>
          <WindowRow label="5h" w={u.fiveHour} />
          <WindowRow label="Week" w={u.weekly} />
          {u.quotaGroups?.map((g) => (
            <Fragment key={g.id}>
              <div className="text-[10px] text-muted">{g.label}</div>
              <WindowRow label="5h" w={g.fiveHour} />
              <WindowRow label="Week" w={g.weekly} />
            </Fragment>
          ))}
          {u.message && (
            <div className="truncate text-[9px] text-faint" title={u.message}>
              {u.message}
            </div>
          )}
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
    // Switching or logging in an account (Settings → Subscriptions) changes what usage refers to.
    const offAccounts = window.aide.subscriptions.onChanged(() => void load())
    return () => {
      clearInterval(poll)
      clearInterval(tick)
      clearTimeout(debounce)
      window.removeEventListener('focus', onFocus)
      off()
      offAccounts()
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
          <Provider name="Gemini" u={data.gemini} />
          <Provider name="Cursor" u={data.cursor} />
        </>
      ) : (
        <div className="text-[11px] text-faint">Loading…</div>
      )}
      {openrouter.connection?.hasKey && openrouter.budget && (
        <OpenRouterProvider budget={openrouter.budget} />
      )}
    </div>
  )
}
