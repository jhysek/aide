import { useState } from 'react'
import { ArrowDown, ArrowUp, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { DEFAULT_SETTINGS, TIERS, type AgentConfig, type ModelOption, type Tier } from '@shared/types'
import { Button } from '@/components/ui'
import { ModelPicker } from '@/components/ModelPicker'
import { cn } from '@/lib/cn'
import { useStore } from '@/store/useStore'

const TIER_DEFAULTS: Record<Tier, Array<{ provider: 'claude' | 'codex' | 'gemini'; model: string; label: string }>> = {
  hard: [
    { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5' },
    { provider: 'codex', model: 'gpt-6.1-sol', label: 'Sol 6.1' },
    { provider: 'gemini', model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }
  ],
  standard: [
    { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { provider: 'codex', model: 'gpt-6.1-terra', label: 'Terra 6.1' },
    { provider: 'gemini', model: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }
  ],
  light: [
    { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { provider: 'codex', model: 'gpt-6.1-terra', label: 'Terra 6.1' },
    { provider: 'gemini', model: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' }
  ],
  trivial: [
    { provider: 'claude', model: 'claude-haiku-5-5', label: 'Haiku 5.5' },
    { provider: 'codex', model: 'gpt-6-luna', label: 'Luna 6' },
    { provider: 'gemini', model: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' }
  ]
}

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

export function WorkersSettingsPanel() {
  const workers = useStore((s) => s.workers)
  const models = useStore((s) => s.models)
  const setWorkers = useStore((s) => s.setWorkers)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const save = async (next: AgentConfig[]) => {
    setBusy(true)
    setError('')
    try {
      await setWorkers(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update workers & fallback tiers.')
    } finally {
      setBusy(false)
    }
  }

  const swap = (a: number, b: number) => {
    const next = [...workers]
    ;[next[a], next[b]] = [next[b], next[a]]
    void save(next)
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <p className="text-muted">
          Shared across all projects. Add models from any provider (Claude, Codex, Gemini, OpenRouter) to each tier and order them by priority — if #1 hits its usage limit, the next model in that tier is tried. Orchestrator and Reviewer also pull fallbacks from their matching tier.
        </p>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void save(structuredClone(DEFAULT_SETTINGS.agents.workers))}
        >
          <RotateCcw size={12} /> Reset defaults
        </Button>
      </div>
      {error && <p role="alert" className="text-failed">{error}</p>}
      <div className="space-y-2.5">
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
                  onClick={() => void save([...workers, nextModelForTier(tier.id, items.map((x) => x.w), models)])}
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
                        onChange={(a) => void save(workers.map((x, j) => (j === i ? { ...a, tier: tier.id } : x)))}
                      />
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
                        onClick={() => void save(workers.filter((_, j) => j !== i))}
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
        If all models configured in a tier hit their limits, aide automatically falls back through any remaining subscription providers (Claude → Codex → Gemini) and enabled OpenRouter fallback models.
      </p>
    </div>
  )
}
