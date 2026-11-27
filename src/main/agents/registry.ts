import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelOption, Provider } from '@shared/types'
import { claudeAdapter } from './claudeAdapter'
import { codexAdapter } from './codexAdapter'
import { cursorAdapter } from './cursorAdapter'
import { geminiAdapter } from './geminiAdapter'
import { openrouterAdapter } from './openrouterAdapter'
import { enabledCatalogModels } from '../openrouter/catalog'
import type { AgentAdapter } from './types'
import { codexDefaultHome, codexHome } from '../subscriptions/credentials'
import { accountConfigDir, activeAccountId } from '../subscriptions/store'

const adapters: Record<Provider, AgentAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  gemini: geminiAdapter,
  cursor: cursorAdapter,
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

/**
 * Verified with Antigravity CLI (`agy models`): Gemini models first, then Claude models served by agy,
 * each ordered most capable first. The Claude models draw from their own quota pool, separate from Gemini.
 */
const GEMINI_MODELS: ModelOption[] = [
  { provider: 'gemini', model: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', description: 'Most capable, deep reasoning' },
  { provider: 'gemini', model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', description: 'Planning, review, hard work' },
  { provider: 'gemini', model: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', description: 'Everyday coding' },
  { provider: 'gemini', model: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', description: 'Strong alternative for hard work' },
  { provider: 'gemini', model: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)', description: 'Fast everyday coding' },
  { provider: 'gemini', model: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)', description: 'Fastest, for trivial tasks' },
  { provider: 'gemini', model: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 High (agy)', description: 'Claude via Antigravity, separate quota; hard work' },
  { provider: 'gemini', model: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 Medium (agy)', description: 'Claude via Antigravity, separate quota; planning and review' },
  { provider: 'gemini', model: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 Low (agy)', description: 'Claude via Antigravity, separate quota; lighter reasoning' },
  { provider: 'gemini', model: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 High (agy)', description: 'Claude via Antigravity, separate quota; harder coding' },
  { provider: 'gemini', model: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 Medium (agy)', description: 'Claude via Antigravity, separate quota; everyday coding' },
  { provider: 'gemini', model: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 Low (agy)', description: 'Claude via Antigravity, separate quota; quick coding' }
]

/** Verified with Cursor Agent CLI (`cursor-agent --list-models`, 2026.11.13), ordered most capable first. */
const CURSOR_MODELS: ModelOption[] = [
  { provider: 'cursor', model: 'composer-2.5', label: 'Composer 2.5', description: 'Most capable Cursor coding model' },
  { provider: 'cursor', model: 'composer-2.5-fast', label: 'Composer 2.5 Fast', description: 'Fast everyday coding' },
  { provider: 'cursor', model: 'grok-4.7-high', label: 'Grok 4.7 (High)', description: 'Planning, review, hard work' },
  { provider: 'cursor', model: 'grok-4.7-medium', label: 'Grok 4.7 (Medium)', description: 'Everyday coding' },
  { provider: 'cursor', model: 'grok-4.7-low', label: 'Grok 4.7 (Low)', description: 'Fast, for trivial tasks' },
  { provider: 'cursor', model: 'auto', label: 'Auto', description: 'Cursor picks the model' }
]

export function listModels(): ModelOption[] {
  return [...CLAUDE_MODELS, ...codexModels(), ...GEMINI_MODELS, ...CURSOR_MODELS, ...enabledCatalogModels()]
}
