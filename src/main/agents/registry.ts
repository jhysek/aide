import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelOption, Provider } from '@shared/types'
import { claudeAdapter } from './claudeAdapter'
import { codexAdapter } from './codexAdapter'
import { openrouterAdapter } from './openrouterAdapter'
import { enabledCatalogModels } from '../openrouter/catalog'
import type { AgentAdapter } from './types'
import { codexDefaultHome, codexHome } from '../subscriptions/credentials'
import { accountConfigDir, activeAccountId } from '../subscriptions/store'

const adapters: Record<Provider, AgentAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  openrouter: openrouterAdapter
}

export function getAdapter(provider: Provider): AgentAdapter {
  return adapters[provider]
}

const CLAUDE_MODELS: ModelOption[] = [
  { provider: 'claude', model: 'claude-fable-5-2', label: 'Fable 5.2', description: 'Most capable, slowest' },
  { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5', description: 'Planning, review, hard work' },
  { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', description: 'Everyday coding' },
  { provider: 'claude', model: 'claude-haiku-5-5', label: 'Haiku 5.5', description: 'Fast, for trivial tasks' }
]

const CODEX_FALLBACK: ModelOption[] = [
  { provider: 'codex', model: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
  { provider: 'codex', model: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
  { provider: 'codex', model: 'gpt-6-luna', label: 'GPT-6 Luna' }
]

/** Codex keeps the models available to the user's ChatGPT plan in a local cache. */
function codexModels(): ModelOption[] {
  // Prefer the active account's cache (its plan decides the models), else the default login's.
  const active = join(codexHome(accountConfigDir(activeAccountId('codex'))), 'models_cache.json')
  const file = existsSync(active) ? active : join(codexDefaultHome(), 'models_cache.json')
  if (!existsSync(file)) return CODEX_FALLBACK
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const list: any[] = Array.isArray(raw) ? raw : (raw.models ?? [])
    const models = list
      .map((m) => ({
        provider: 'codex' as const,
        model: String(m.slug ?? m.id ?? ''),
        label: String(m.display_name ?? m.slug ?? m.id ?? ''),
        description: typeof m.description === 'string' ? m.description : undefined
      }))
      .filter((m) => m.model && !m.model.includes('auto-review'))
    return models.length ? models : CODEX_FALLBACK
  } catch {
    return CODEX_FALLBACK
  }
}

export function listModels(): ModelOption[] {
  return [...CLAUDE_MODELS, ...codexModels(), ...enabledCatalogModels()]
}
