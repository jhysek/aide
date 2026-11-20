import { z } from 'zod'
import { DEFAULT_SETTINGS, type AgentConfig } from '@shared/types'
import { setting, writeSetting } from '../appSettings'

const KEY = 'agents.workers'

const workerSchema = z.object({
  provider: z.enum(['claude', 'codex', 'gemini', 'openrouter']),
  model: z.string().min(1).max(256).regex(/^[A-Za-z0-9_~.\/:+-]+$/),
  tier: z.enum(['trivial', 'light', 'standard', 'hard']).optional(),
  label: z.string().max(256).optional()
}).strict()

const workersSchema = z.array(workerSchema).min(1).max(100)

const listeners = new Set<(workers: AgentConfig[]) => void>()

export function onWorkersChanged(fn: (workers: AgentConfig[]) => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/** Returns the explicitly saved global worker list, or null when not yet configured. */
export function storedGlobalWorkers(): AgentConfig[] | null {
  let raw: unknown
  try { raw = setting<unknown>(KEY, null) } catch { return null }
  if (raw == null) return null
  const parsed = workersSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/** Returns global workers & fallback tier lists, falling back to built-in defaults. */
export function getGlobalWorkers(): AgentConfig[] {
  return storedGlobalWorkers() ?? structuredClone(DEFAULT_SETTINGS.agents.workers)
}

/**
 * Resolves the effective worker list for a run.
 * Uses the global configuration once saved; otherwise falls back to the project's legacy list or defaults.
 */
export function resolveWorkers(projectWorkers?: AgentConfig[]): AgentConfig[] {
  return storedGlobalWorkers() ?? (projectWorkers?.length ? projectWorkers : DEFAULT_SETTINGS.agents.workers)
}

/** Validates and persists the global ordered worker & fallback tier list. */
export function setGlobalWorkers(input: unknown): AgentConfig[] {
  const parsed = workersSchema.safeParse(input)
  if (!parsed.success) throw Error('Invalid worker configuration. At least one valid model is required.')
  writeSetting(KEY, parsed.data)
  for (const fn of listeners) {
    try { fn(parsed.data) } catch { /* a closed window must not fail the update */ }
  }
  return parsed.data
}
