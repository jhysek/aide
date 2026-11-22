import { z } from 'zod'
import { openRouterIssues } from '@shared/openrouter'
import { DEFAULT_SETTINGS, TIERS, type AgentConfig, type ModelOption, type RoleDefaults, type Tier } from '@shared/types'
import { setting, writeSetting } from '../appSettings'

const KEY = 'agents.workers'
const ROLE_DEFAULTS_KEY = 'agents.roleDefaults'
const LEGACY_TIERS_KEY = 'openrouter.modelTiers'
const LEGACY_MIGRATED_KEY = 'openrouter.modelTiersMigrated'
const MIGRATED_WORKERS_KEY = 'openrouter.migratedWorkers'
const MODEL_ID = /^[A-Za-z0-9_~.\/:+-]{1,256}$/
const TIER_IDS = TIERS.map((t) => t.id) as Tier[]
const MAX_WORKERS = 1000

const agentSchema = z.object({
  provider: z.enum(['claude', 'codex', 'gemini', 'cursor', 'openrouter']),
  model: z.string().min(1).max(256).regex(MODEL_ID),
  tier: z.enum(['trivial', 'light', 'standard', 'hard']).optional(),
  label: z.string().max(256).optional()
}).strict()

const workersSchema = z.array(agentSchema).min(1).max(MAX_WORKERS)
const migratedWorkersSchema = z.array(agentSchema).max(MAX_WORKERS)
const roleDefaultsSchema = z.object({
  orchestrator: agentSchema,
  reviewer: agentSchema
}).strict()

const listeners = new Set<(workers: AgentConfig[]) => void>()
const roleDefaultListeners = new Set<(defaults: RoleDefaults) => void>()

export function onWorkersChanged(fn: (workers: AgentConfig[]) => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function onRoleDefaultsChanged(fn: (defaults: RoleDefaults) => void): () => void {
  roleDefaultListeners.add(fn)
  return () => { roleDefaultListeners.delete(fn) }
}

function readStoredGlobalWorkers(): AgentConfig[] | null {
  let raw: unknown
  try { raw = setting<unknown>(KEY, null) } catch { return null }
  if (raw == null) return null
  const parsed = workersSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

function readMigratedWorkers(): AgentConfig[] {
  let raw: unknown
  try { raw = setting<unknown>(MIGRATED_WORKERS_KEY, []) } catch { return [] }
  const parsed = migratedWorkersSchema.safeParse(raw)
  return parsed.success ? parsed.data.filter((w) => w.provider === 'openrouter') : []
}

/**
 * One-time migration of valid enabled legacy `openrouter.modelTiers` in `openrouter.enabledModels` order.
 * Preserves existing centralized placements, does not write `agents.workers` when no global roster
 * was saved (preserving per-project legacy workers), and keeps migrated entries post-subscription
 * until the user explicitly changes their priority.
 */
function migrateLegacyOpenRouterTiers(): void {
  let migrated = false
  try { migrated = setting<boolean>(LEGACY_MIGRATED_KEY, false) === true } catch { return }
  if (migrated) return

  let raw: unknown
  try { raw = setting<unknown>(LEGACY_TIERS_KEY, undefined) } catch { return }
  if (raw === undefined || raw === null) return

  try {
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      const tiersRecord = raw as Record<string, unknown>
      const enabledRaw = setting<unknown>('openrouter.enabledModels', [])
      const enabledOrder = Array.isArray(enabledRaw)
        ? [...new Set(enabledRaw.filter((id): id is string => typeof id === 'string' && MODEL_ID.test(id)))]
        : []
      const catalogRaw = setting<{ models?: ModelOption[] }>('openrouter.catalog', {})
      const byId = new Map((Array.isArray(catalogRaw?.models) ? catalogRaw.models : []).map((m) => [m.model, m]))

      const stored = readStoredGlobalWorkers()
      const existingOr = new Set((stored ?? []).filter((w) => w.provider === 'openrouter').map((w) => w.model))
      const existingMigrated = readMigratedWorkers()
      for (const m of existingMigrated) existingOr.add(m.model)

      const additions: AgentConfig[] = []
      for (const id of enabledOrder) {
        if (!Object.prototype.hasOwnProperty.call(tiersRecord, id) || existingOr.has(id)) continue
        const tier = tiersRecord[id]
        if (typeof tier !== 'string' || !(TIER_IDS as string[]).includes(tier)) continue
        const meta = byId.get(id)
        if (meta && openRouterIssues(meta.openrouter, {}).length > 0) continue
        existingOr.add(id)
        additions.push({ provider: 'openrouter', model: id, label: meta?.label ?? id, tier: tier as Tier })
      }

      if (additions.length > 0) {
        const combined = [...existingMigrated, ...additions].slice(0, MAX_WORKERS)
        writeSetting(MIGRATED_WORKERS_KEY, combined)
      }
    }
    writeSetting(LEGACY_MIGRATED_KEY, true)
  } catch {
    /* keep migration safe if settings table is not ready */
  }
}

/**
 * Separates unpromoted migrated OpenRouter entries from explicit tier workers on save.
 * A migrated entry stays post-subscription only while its tier, trailing placement in that tier,
 * and relative order among remaining migrated entries in that tier are unchanged.
 */
function partitionMigratedOnSave(next: AgentConfig[], migrated: AgentConfig[]): {
  explicit: AgentConfig[]
  remainingMigrated: AgentConfig[]
} {
  if (!migrated.length) return { explicit: next, remainingMigrated: [] }

  const modelCounts = new Map<string, number>()
  for (const w of next) {
    if (w.provider === 'openrouter') modelCounts.set(w.model, (modelCounts.get(w.model) ?? 0) + 1)
  }

  const migratedInTier = new Map<Tier, AgentConfig[]>()
  for (const m of migrated) {
    const t = m.tier ?? 'standard'
    const list = migratedInTier.get(t) ?? []
    list.push(m)
    migratedInTier.set(t, list)
  }

  const keptModels = new Set<string>()
  for (const [tier, origList] of migratedInTier) {
    const origIndex = new Map(origList.map((m, i) => [m.model, i]))
    const inTier = next.filter((w) => (w.tier ?? 'standard') === tier)

    // Collect the trailing suffix of `inTier` belonging to this tier's migrated models.
    const suffixIndices: number[] = []
    const suffixModels: string[] = []
    for (let i = inTier.length - 1; i >= 0; i--) {
      const w = inTier[i]
      if (w.provider !== 'openrouter' || modelCounts.get(w.model) !== 1) break
      const idx = origIndex.get(w.model)
      if (idx === undefined) break
      suffixIndices.unshift(idx)
      suffixModels.unshift(w.model)
    }

    const sameRelativeOrder = suffixIndices.every((idx, pos) => pos === 0 || idx > suffixIndices[pos - 1])
    if (sameRelativeOrder) {
      for (const model of suffixModels) keptModels.add(model)
    }
  }

  const explicit = next.filter((w) => !(w.provider === 'openrouter' && keptModels.has(w.model)))
  if (explicit.length === 0) return { explicit: next, remainingMigrated: [] }
  return {
    explicit,
    remainingMigrated: migrated.filter((m) => keptModels.has(m.model))
  }
}

/** Returns the explicitly saved global worker list, or null when not yet configured. */
export function storedGlobalWorkers(): AgentConfig[] | null {
  migrateLegacyOpenRouterTiers()
  return readStoredGlobalWorkers()
}

/** Returns OpenRouter model IDs currently preserved as post-subscription legacy fallbacks. */
export function getMigratedOpenRouterModels(): string[] {
  migrateLegacyOpenRouterTiers()
  return readMigratedWorkers().map((m) => m.model)
}

/** Returns the centralized worker & tier roster (including any unpromoted migrated OpenRouter entries). */
export function getGlobalWorkers(): AgentConfig[] {
  const base = storedGlobalWorkers() ?? structuredClone(DEFAULT_SETTINGS.agents.workers)
  const migrated = readMigratedWorkers()
  if (!migrated.length) return base
  const seen = new Set(base.filter((w) => w.provider === 'openrouter').map((w) => w.model))
  return [...base, ...migrated.filter((m) => !seen.has(m.model))]
}

/**
 * Resolves the effective explicit worker list for a run.
 * Uses the explicitly saved global configuration once saved; otherwise falls back to the project's legacy list or defaults.
 */
export function resolveWorkers(projectWorkers?: AgentConfig[]): AgentConfig[] {
  return storedGlobalWorkers() ?? (projectWorkers?.length ? projectWorkers : DEFAULT_SETTINGS.agents.workers)
}

/** Validates and persists the global ordered worker & fallback tier list. */
export function setGlobalWorkers(input: unknown): AgentConfig[] {
  const parsed = workersSchema.safeParse(input)
  if (!parsed.success) throw Error('Invalid worker configuration. At least one valid model is required.')
  migrateLegacyOpenRouterTiers()
  const { explicit, remainingMigrated } = partitionMigratedOnSave(parsed.data, readMigratedWorkers())
  writeSetting(KEY, explicit)
  writeSetting(MIGRATED_WORKERS_KEY, remainingMigrated)
  writeSetting(LEGACY_MIGRATED_KEY, true)
  const combined = getGlobalWorkers()
  for (const fn of listeners) {
    try { fn(combined) } catch { /* a closed window must not fail the update */ }
  }
  return combined
}

/** Returns app-wide default Orchestrator and Reviewer models, falling back per role to built-in defaults. */
export function getGlobalRoleDefaults(): RoleDefaults {
  const fallbackOrchestrator = structuredClone(DEFAULT_SETTINGS.agents.orchestrator)
  const fallbackReviewer = structuredClone(DEFAULT_SETTINGS.agents.reviewer)
  let raw: unknown
  try { raw = setting<unknown>(ROLE_DEFAULTS_KEY, null) } catch { return { orchestrator: fallbackOrchestrator, reviewer: fallbackReviewer } }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { orchestrator: fallbackOrchestrator, reviewer: fallbackReviewer }
  }
  const rec = raw as Record<string, unknown>
  const orch = agentSchema.safeParse(rec.orchestrator)
  const rev = agentSchema.safeParse(rec.reviewer)
  return {
    orchestrator: orch.success ? orch.data : fallbackOrchestrator,
    reviewer: rev.success ? rev.data : fallbackReviewer
  }
}

/** Validates and persists app-wide default Orchestrator and Reviewer models. */
export function setGlobalRoleDefaults(input: unknown): RoleDefaults {
  const parsed = roleDefaultsSchema.safeParse(input)
  if (!parsed.success) throw Error('Invalid role defaults. Choose valid models for orchestrator and reviewer.')
  writeSetting(ROLE_DEFAULTS_KEY, parsed.data)
  for (const fn of roleDefaultListeners) {
    try { fn(parsed.data) } catch { /* a closed window must not fail the update */ }
  }
  return structuredClone(parsed.data)
}
