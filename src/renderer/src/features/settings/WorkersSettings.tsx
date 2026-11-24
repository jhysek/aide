import { useEffect, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Eye, Network, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { fallbackChain, inferredModelTier, roleFallbackPoolTier, selectOpenRouterFallbacks } from '@shared/fallback'
import { openRouterIssues } from '@shared/openrouter'
import { DEFAULT_SETTINGS, TIERS, type AgentConfig, type AgentRole, type ModelOption, type RoleDefaults, type Tier } from '@shared/types'
import { Button, Label } from '@/components/ui'
import { ModelPicker } from '@/components/ModelPicker'
import { useOpenRouter } from '@/features/projects/OpenRouterSettings'
import { cn } from '@/lib/cn'
import { useStore } from '@/store/useStore'

const TIER_DEFAULTS: Record<Tier, Array<{ provider: 'claude' | 'codex' | 'gemini' | 'cursor'; model: string; label: string }>> = {
  hard: [
    { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5' },
    { provider: 'codex', model: 'gpt-6.1-sol', label: 'Sol 6.1' },
    { provider: 'gemini', model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { provider: 'cursor', model: 'composer-2.5', label: 'Composer 2.5' }
  ],
  standard: [
    { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { provider: 'codex', model: 'gpt-6.1-terra', label: 'Terra 6.1' },
    { provider: 'gemini', model: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
    { provider: 'cursor', model: 'grok-4.7-high', label: 'Grok 4.7 (High)' }
  ],
  light: [
    { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { provider: 'codex', model: 'gpt-6.1-terra', label: 'Terra 6.1' },
    { provider: 'gemini', model: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
    { provider: 'cursor', model: 'composer-2.5-fast', label: 'Composer 2.5 Fast' }
  ],
  trivial: [
    { provider: 'claude', model: 'claude-haiku-5-5', label: 'Haiku 5.5' },
    { provider: 'codex', model: 'gpt-6-luna', label: 'Luna 6' },
    { provider: 'gemini', model: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
    { provider: 'cursor', model: 'auto', label: 'Auto' }
  ]
}

const TIER_TITLE: Record<Tier, string> = Object.fromEntries(TIERS.map((t) => [t.id, t.title])) as Record<Tier, string>

/** Suggests the next provider/model not yet present in `tier` when adding a row. */
function nextModelForTier(tier: Tier, existing: AgentConfig[], models: ModelOption[]): AgentConfig {
  const used = new Set(existing.map((w) => `${w.provider}:${w.model}`))
  for (const candidate of TIER_DEFAULTS[tier]) {
    if (!used.has(`${candidate.provider}:${candidate.model}`)) return { ...candidate, tier }
  }
  const unusedOr = models.find(
    (m) => m.provider === 'openrouter' && m.openrouter?.supportedParameters.includes('tools') && !used.has(`openrouter:${m.model}`)
  )
  if (unusedOr) return { provider: 'openrouter', model: unusedOr.model, label: unusedOr.label, tier }
  return { ...TIER_DEFAULTS[tier][0], tier }
}

function TierPill({ tier }: { tier: Tier }) {
  const cls: Record<Tier, string> = {
    hard: 'text-[#ff9ec1] border-[#ff9ec1]/30 bg-[#ff9ec1]/10',
    standard: 'text-accent border-accent/30 bg-accent/10',
    light: 'text-accent-2 border-accent-2/30 bg-accent-2/10',
    trivial: 'text-muted border-line bg-white/[0.04]'
  }
  return (
    <span className={cn('w-[68px] shrink-0 rounded-md border py-0.5 text-center text-[10.5px] font-semibold tracking-wide uppercase', cls[tier])}>
      {tier}
    </span>
  )
}

function formatAgent(a: AgentConfig): string {
  const name = a.label ?? a.model
  return a.provider === 'openrouter' ? `${name} (OpenRouter)` : name
}

function RoleDefaultRow({
  role,
  icon,
  title,
  hint,
  value,
  models,
  workers,
  explicitWorkers,
  orCatalog,
  hasKey,
  busy,
  onChange
}: {
  role: Extract<AgentRole, 'orchestrator' | 'reviewer'>
  icon: ReactNode
  title: string
  hint: string
  value: AgentConfig
  models: ModelOption[]
  workers: AgentConfig[]
  explicitWorkers: AgentConfig[]
  orCatalog: { models: ModelOption[]; enabled: string[]; fallback: boolean }
  hasKey: boolean
  busy: boolean
  onChange: (agent: AgentConfig) => void
}) {
  const poolTier = roleFallbackPoolTier(value, role)
  const inferred = role === 'reviewer' ? inferredModelTier(value) : null
  const enabledSet = new Set(orCatalog.enabled)
  const orById = new Map(orCatalog.models.map((m) => [m.model, m]))
  const canUseOpenRouter = (model: string) => {
    if (!orCatalog.fallback || !hasKey || !enabledSet.has(model)) return false
    const meta = orById.get(model)
    return !!meta && openRouterIssues(meta.openrouter, { structuredOutput: true }).length === 0
  }
  const chain = fallbackChain(
    value,
    role,
    (tier) => (!orCatalog.fallback || !hasKey)
      ? []
      : selectOpenRouterFallbacks(tier, { structuredOutput: true }, workers, orCatalog.models, orCatalog.enabled),
    { workers: explicitWorkers, canUseOpenRouter, pinned: true }
  )
  const fallbacks = chain.slice(1)

  const poolNote = role === 'orchestrator'
    ? `Fallback tier: ${TIER_TITLE[poolTier]}`
    : `Fallback tier: ${TIER_TITLE[poolTier]} (${inferred ? 'inferred from model' : 'default'})`

  return (
    <div className="rounded-xl border border-line bg-white/[0.02] p-2.5">
      <div className="flex items-center gap-3">
        <span className="text-muted">{icon}</span>
        <span className="w-28 shrink-0">
          <span className="block text-[13px] font-medium">{title}</span>
          <span className="block text-[11px] text-faint">{hint}</span>
        </span>
        <ModelPicker
          models={models}
          value={value}
          disabled={busy}
          label={`Default ${title.toLowerCase()} model`}
          requires={{ structuredOutput: true }}
          onChange={onChange}
        />
      </div>
      <p className="mt-2 pl-7 text-[11.5px] text-faint">
        <span>{poolNote}</span>
        {' · '}
        {fallbacks.length > 0
          ? <span>Fallbacks: {fallbacks.map(formatAgent).join(' → ')}</span>
          : <span>{value.provider === 'openrouter' ? `No other models in ${TIER_TITLE[poolTier]} tier to fall back to.` : 'No fallbacks available.'}</span>}
      </p>
    </div>
  )
}

export function WorkersSettingsPanel() {
  const workers = useStore((s) => s.workers)
  const roleDefaults = useStore((s) => s.roleDefaults)
  const models = useStore((s) => s.models)
  const setWorkers = useStore((s) => s.setWorkers)
  const setRoleDefaults = useStore((s) => s.setRoleDefaults)
  const { connection, catalog, reload } = useOpenRouter({ withCatalog: true })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    void reload().catch(() => {})
  }, [workers, reload])

  const migratedSet = new Set(catalog.migratedModels ?? [])
  const explicitWorkers = workers.filter((w) => !(w.provider === 'openrouter' && migratedSet.has(w.model)))

  const saveWorkers = async (next: AgentConfig[]) => {
    setBusy(true)
    setError('')
    try {
      await setWorkers(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update models & fallback tiers.')
    } finally {
      setBusy(false)
    }
  }

  const saveDefaults = async (next: RoleDefaults) => {
    setBusy(true)
    setError('')
    try {
      await setRoleDefaults(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update default role models.')
    } finally {
      setBusy(false)
    }
  }

  const resetAll = async () => {
    setBusy(true)
    setError('')
    try {
      await Promise.all([
        setRoleDefaults({
          orchestrator: structuredClone(DEFAULT_SETTINGS.agents.orchestrator),
          reviewer: structuredClone(DEFAULT_SETTINGS.agents.reviewer)
        }),
        setWorkers(structuredClone(DEFAULT_SETTINGS.agents.workers))
      ])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reset defaults.')
    } finally {
      setBusy(false)
    }
  }

  const swap = (a: number, b: number) => {
    const next = [...workers]
    ;[next[a], next[b]] = [next[b], next[a]]
    void saveWorkers(next)
  }

  const hasKey = !!connection?.hasKey

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <p className="text-muted">
          Shared across all projects. Choose default Orchestrator and Reviewer models for new projects, and organize models by complexity tier and priority — if #1 hits its usage limit, the next model in that tier is tried.
        </p>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void resetAll()}
        >
          <RotateCcw size={12} /> Reset defaults
        </Button>
      </div>
      {error && <p role="alert" className="text-failed">{error}</p>}

      <div className="space-y-2">
        <Label hint="Applied to new projects · existing projects keep their overrides">Project role defaults</Label>
        <RoleDefaultRow
          role="orchestrator"
          icon={<Network size={14} />}
          title="Orchestrator"
          hint="Plans tasks and picks a worker"
          value={roleDefaults.orchestrator}
          models={models}
          workers={workers}
          explicitWorkers={explicitWorkers}
          orCatalog={catalog}
          hasKey={hasKey}
          busy={busy}
          onChange={(a) => void saveDefaults({ ...roleDefaults, orchestrator: a })}
        />
        <RoleDefaultRow
          role="reviewer"
          icon={<Eye size={14} />}
          title="Reviewer"
          hint="Reviews every worker round"
          value={roleDefaults.reviewer}
          models={models}
          workers={workers}
          explicitWorkers={explicitWorkers}
          orCatalog={catalog}
          hasKey={hasKey}
          busy={busy}
          onChange={(a) => void saveDefaults({ ...roleDefaults, reviewer: a })}
        />
      </div>

      <div className="space-y-2.5 border-t border-line pt-3">
        <Label hint="Workers & role fallbacks">Complexity tiers</Label>
        {[...TIERS].reverse().map((tier) => {
          const items = workers
            .map((w, i) => ({ w, i }))
            .filter(({ w }) => (w.tier ?? 'standard') === tier.id)
          return (
            <div key={tier.id} className="rounded-xl border border-line bg-white/[0.02] p-2.5">
              <div className="flex items-center gap-2">
                <TierPill tier={tier.id} />
                <span className="min-w-0 flex-1 truncate text-[11.5px] text-faint" title={tier.hint}>{tier.hint}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    const added = nextModelForTier(tier.id, items.map((x) => x.w), models)
                    const firstMigrated = items.find(({ w }) => w.provider === 'openrouter' && migratedSet.has(w.model))
                    if (!firstMigrated) {
                      void saveWorkers([...workers, added])
                    } else {
                      const next = [...workers]
                      next.splice(firstMigrated.i, 0, added)
                      void saveWorkers(next)
                    }
                  }}
                >
                  <Plus size={12} /> Add model
                </Button>
              </div>
              {items.length === 0 ? (
                <p className="mt-2 px-1 text-[11.5px] text-faint">No models in this tier — falls back to the nearest configured tier.</p>
              ) : (
                <div className="mt-2 space-y-1.5">
                  {items.map(({ w, i }, pos) => (
                    <div key={i} className="flex items-center gap-1.5 rounded-lg border border-line/70 bg-black/20 px-2 py-1.5">
                      <span
                        className="w-6 shrink-0 text-center font-mono text-[11px] text-faint"
                        title={pos === 0 ? 'Primary model for this tier' : `Fallback #${pos}`}
                      >
                        #{pos + 1}
                      </span>
                      <ModelPicker
                        models={models}
                        value={w}
                        disabled={busy}
                        // Trivial workers also write background task titles, which use structured output.
                        requires={{ structuredOutput: tier.id === 'trivial' }}
                        onChange={(a) => void saveWorkers(workers.map((x, j) => (j === i ? { ...a, tier: tier.id } : x)))}
                      />
                      {w.provider === 'openrouter' && migratedSet.has(w.model) && (
                        <span
                          className="shrink-0 rounded border border-line px-1.5 py-0.5 text-[10px] text-faint"
                          title="Migrated OpenRouter fallback: runs after subscription providers until you move or edit it."
                        >
                          after subscriptions
                        </span>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Move up"
                        title="Higher priority"
                        disabled={busy || pos === 0}
                        onClick={() => swap(items[pos - 1].i, i)}
                      >
                        <ArrowUp size={12} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Move down"
                        title="Lower priority"
                        disabled={busy || pos === items.length - 1}
                        onClick={() => swap(i, items[pos + 1].i)}
                      >
                        <ArrowDown size={12} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Remove model"
                        title="Remove model"
                        disabled={busy || workers.length <= 1}
                        onClick={() => void saveWorkers(workers.filter((_, j) => j !== i))}
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <p className="text-[11.5px] text-faint">
        If all models configured in a tier hit their limits, aide automatically falls back through any remaining subscription providers (Claude → Codex → Gemini → Cursor) and enabled OpenRouter fallback models.
      </p>
    </div>
  )
}
