import { z } from 'zod'
import { TIERS, type AgentConfig, type ModelOption, type Tier } from '@shared/types'
import { openRouterIssues, type OpenRouterModelMetadata, type OpenRouterRequirements } from '@shared/openrouter'
import { changed, connection, OPENROUTER_API, setting, writeSetting } from './settings'

const TTL = 15 * 60_000
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length < 256) : []
export function parseCatalog(body: unknown): ModelOption[] {
  if (!body || typeof body !== 'object' || !Array.isArray((body as any).data)) throw Error('Invalid OpenRouter catalog.')
  return (body as any).data.flatMap((m: any) => {
    if (!m || typeof m.id !== 'string' || !/^[A-Za-z0-9_~.\/:+-]{1,256}$/.test(m.id)) return []
    const pricing = Object.fromEntries(Object.entries(m.pricing ?? {}).filter(([key, value]) => /^[a-z_0-9]+$/.test(key) && typeof value === 'string' && value.length <= 100)) as Record<string, string>
    const metadata: OpenRouterModelMetadata = {
      contextLength: Number.isSafeInteger(m.context_length) && m.context_length > 0 ? m.context_length : 0,
      maxCompletionTokens: Number.isSafeInteger(m.top_provider?.max_completion_tokens) && m.top_provider.max_completion_tokens > 0 ? m.top_provider.max_completion_tokens : null,
      inputModalities: strings(m.architecture?.input_modalities), outputModalities: strings(m.architecture?.output_modalities),
      supportedParameters: strings(m.supported_parameters), endpoints: m.endpoints ? strings(m.endpoints) : undefined,
      pricing,
      reasoning: m.reasoning && typeof m.reasoning === 'object' ? { supportsMaxTokens: m.reasoning.supports_max_tokens === true, mandatory: m.reasoning.mandatory === true } : undefined
    }
    return [{ provider: 'openrouter' as const, model: m.id, label: typeof m.name === 'string' ? m.name.slice(0, 256) : m.id,
      description: typeof m.description === 'string' ? m.description.slice(0, 2000) : undefined, openrouter: metadata }]
  })
}
export function cachedModels(): ModelOption[] {
  try { return setting<{ models: ModelOption[] }>('openrouter.catalog', { models: [] }).models } catch { return [] }
}
const MODEL_ID = /^[A-Za-z0-9_~.\/:+-]{1,256}$/
export function enabledModelIds(): string[] {
  let raw: unknown
  try { raw = setting<unknown>('openrouter.enabledModels', []) } catch { return [] }
  return Array.isArray(raw) ? [...new Set(raw.filter((id): id is string => typeof id === 'string' && MODEL_ID.test(id)))] : []
}
export function setEnabledModels(input: unknown): { enabled: string[] } {
  const parsed = z.object({ models: z.array(z.string().regex(MODEL_ID)).max(500) }).strict().safeParse(input)
  if (!parsed.success) throw Error('Invalid OpenRouter model selection.')
  const enabled = [...new Set(parsed.data.models)]
  writeSetting('openrouter.enabledModels', enabled)
  let raw: unknown
  try { raw = setting<unknown>('openrouter.modelTiers', {}) } catch { raw = {} }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const entries = Object.entries(raw as Record<string, unknown>)
    const kept = entries.filter(([id]) => enabled.includes(id))
    if (kept.length !== entries.length) writeSetting('openrouter.modelTiers', Object.fromEntries(kept))
  }
  changed()
  return { enabled }
}
const TIER_IDS = TIERS.map((t) => t.id) as Tier[]
export function modelTiers(): Record<string, Tier> {
  let raw: unknown
  try { raw = setting<unknown>('openrouter.modelTiers', {}) } catch { return {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const enabled = new Set(enabledModelIds())
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(
    ([id, tier]) => MODEL_ID.test(id) && enabled.has(id) && typeof tier === 'string' && (TIER_IDS as string[]).includes(tier))) as Record<string, Tier>
}
export function setModelTier(input: unknown): { tiers: Record<string, Tier> } {
  const parsed = z.object({ model: z.string().regex(MODEL_ID), tier: z.enum(TIER_IDS as [Tier, ...Tier[]]).nullable() }).strict().safeParse(input)
  if (!parsed.success || !enabledModelIds().includes(parsed.data.model)) throw Error('Invalid OpenRouter model tier.')
  const tiers = { ...modelTiers() }
  if (parsed.data.tier) tiers[parsed.data.model] = parsed.data.tier
  else delete tiers[parsed.data.model]
  writeSetting('openrouter.modelTiers', tiers)
  changed()
  return { tiers }
}
export function fallbackEnabled(): boolean {
  try { return setting<unknown>('openrouter.fallbackEnabled', true) !== false } catch { return true }
}
export function setFallbackEnabled(input: unknown): { fallback: boolean } {
  const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(input)
  if (!parsed.success) throw Error('Invalid OpenRouter fallback setting.')
  writeSetting('openrouter.fallbackEnabled', parsed.data.enabled)
  changed()
  return { fallback: parsed.data.enabled }
}
/** True when OpenRouter has a saved key and `model` is in the cached catalog meeting `req`. */
export function canUseOpenRouterModel(model: string, req: OpenRouterRequirements): boolean {
  try { if (!connection().hasKey) return false } catch { return false }
  const meta = cachedModels().find((m) => m.model === model)
  return !!meta && openRouterIssues(meta.openrouter, req).length === 0
}
/** Tiered OpenRouter models usable as a fallback for `tier`: requested tier, then more capable, then less capable. */
export function openRouterFallbacks(tier: Tier, req: OpenRouterRequirements): AgentConfig[] {
  if (!fallbackEnabled()) return []
  try { if (!connection().hasKey) return [] } catch { return [] }
  const tiers = modelTiers()
  const byId = new Map(cachedModels().map((m) => [m.model, m]))
  const start = TIER_IDS.indexOf(tier)
  const order = [...TIER_IDS.slice(start), ...TIER_IDS.slice(0, start).reverse()]
  return order.flatMap((t) => enabledModelIds().flatMap((id): AgentConfig[] => {
    if (tiers[id] !== t) return []
    const meta = byId.get(id)
    if (!meta || openRouterIssues(meta.openrouter, req).length) return []
    return [{ provider: 'openrouter', model: id, label: meta.label ?? id, tier: t }]
  }))
}
/** Cached catalog filtered to the enabled IDs, in enabled order. */
export function enabledCatalogModels(): ModelOption[] {
  const byId = new Map(cachedModels().map((m) => [m.model, m]))
  return enabledModelIds().flatMap((id) => byId.get(id) ?? [])
}
let pending: Promise<ModelOption[]> | undefined
export async function refreshCatalog(force = false): Promise<ModelOption[]> {
  const cached = setting('openrouter.catalog', { fetchedAt: 0, models: [] as ModelOption[] })
  if (!force && cached.fetchedAt > Date.now() - TTL) return cached.models
  if (pending) return pending
  pending = (async () => {
    try {
      // Public catalog: no credential is needed or sent.
      const response = await fetch(`${OPENROUTER_API}/models`, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw Error('Catalog unavailable')
      const models = parseCatalog(await response.json())
      if (!models.length) throw Error('Empty catalog')
      writeSetting('openrouter.catalog', { fetchedAt: Date.now(), models })
      writeSetting('openrouter.catalogStatus', 'ready')
      changed()
      return models
    } catch {
      writeSetting('openrouter.catalogStatus', 'unavailable')
      changed()
      return cached.models
    }
  })().finally(() => { pending = undefined })
  return pending
}
export async function modelMetadata(model: string): Promise<OpenRouterModelMetadata> {
  const models = await refreshCatalog()
  const found = models.find((m) => m.model === model)?.openrouter
  // Stale selections stay visible but cannot authorize spending with stale/unknown pricing.
  const cache = setting('openrouter.catalog', { fetchedAt: 0 })
  if (!found || cache.fetchedAt <= Date.now() - TTL) throw Error('OpenRouter pricing unavailable. Refresh the catalog in OpenRouter settings and retry.')
  return found
}
export function validateCapabilities(meta: OpenRouterModelMetadata, opts: { jsonSchema?: unknown; images?: unknown[]; imageGeneration?: boolean }): void {
  if (opts.imageGeneration) throw Error('OpenRouter through Codex does not support native image generation. Requested images will be reported as missing.')
  if (!meta.supportedParameters.includes('tools') || !meta.inputModalities.includes('text') || !meta.outputModalities.includes('text')) throw Error('This OpenRouter model does not support the text and tool calling required by the coding runtime. Choose a tool-capable model.')
  if (meta.outputModalities.some((m) => m !== 'text')) throw Error('This OpenRouter route supports text output only. Choose a coding model without native image or audio output.')
  if (meta.endpoints?.length && !meta.endpoints.some((e) => e.endsWith('/responses'))) throw Error('This OpenRouter model does not support the Responses API required by Codex.')
  if (opts.jsonSchema && !meta.supportedParameters.includes('structured_outputs')) throw Error('This OpenRouter model does not support structured output required for this role. Choose a model with structured_outputs.')
  if (opts.images?.length && !meta.inputModalities.includes('image')) throw Error('This OpenRouter model cannot read images. Choose a model with image input support.')
}
