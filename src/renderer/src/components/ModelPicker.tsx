import type { AgentConfig, ModelOption } from '@shared/types'
import { openRouterIssues, type OpenRouterRequirements } from '@shared/openrouter'
import { ProviderDot, Select } from './ui'

export function ModelPicker({ models, value, onChange, disabled, label = 'Model', requires }: {
  models: ModelOption[]
  value: AgentConfig
  onChange: (agent: AgentConfig) => void
  disabled?: boolean
  label?: string
  /** Capabilities the role needs; only checked for OpenRouter models. */
  requires?: OpenRouterRequirements
}) {
  const key = `${value.provider}:${value.model}`
  const selected = models.find((m) => `${m.provider}:${m.model}` === key)
  const openrouter = models.filter((m) => m.provider === 'openrouter')
  // A saved selection stays visible (and selected) while the catalog is unavailable.
  // Models list only enabled OpenRouter models; a saved but disabled model still runs if the full catalog has it.
  const notEnabled = value.provider === 'openrouter' && !selected
  const issues = value.provider === 'openrouter' && selected ? openRouterIssues(selected.openrouter, requires)
    : notEnabled ? ['Not enabled in OpenRouter settings. Enable it there to see capability checks. Runs need it in the current catalog.'] : []
  return (
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-2">
        <ProviderDot provider={value.provider} />
        <Select
          value={key}
          disabled={disabled}
          aria-label={label}
          className="min-w-0 flex-1"
          onChange={(v) => {
            const m = models.find((x) => `${x.provider}:${x.model}` === v)
            if (m) onChange({ ...value, provider: m.provider, model: m.model, label: m.label })
          }}
        >
          {!selected && <option value={key}>{value.label ?? value.model}{value.provider === 'openrouter' ? ' (not enabled)' : ''}</option>}
          <optgroup label="Claude (Claude Code)">
            {models
              .filter((m) => m.provider === 'claude')
              .map((m) => (
                <option key={m.model} value={`claude:${m.model}`}>
                  {m.label}
                </option>
              ))}
          </optgroup>
          <optgroup label="ChatGPT (Codex)">
            {models
              .filter((m) => m.provider === 'codex')
              .map((m) => (
                <option key={m.model} value={`codex:${m.model}`}>
                  {m.label}
                </option>
              ))}
          </optgroup>
          <optgroup label="Gemini (Antigravity CLI)">
            {models
              .filter((m) => m.provider === 'gemini')
              .map((m) => (
                <option key={m.model} value={`gemini:${m.model}`}>
                  {m.label}
                </option>
              ))}
          </optgroup>
          <optgroup label="Cursor (cursor-agent)">
            {models
              .filter((m) => m.provider === 'cursor')
              .map((m) => (
                <option key={m.model} value={`cursor:${m.model}`}>
                  {m.label}
                </option>
              ))}
          </optgroup>
          <optgroup label={openrouter.length ? 'OpenRouter (API key · Codex runtime)' : 'OpenRouter (choose models in OpenRouter settings)'}>
            {openrouter.map((m) => {
              const problems = openRouterIssues(m.openrouter, { structuredOutput: requires?.structuredOutput })
              // Models without tool calling cannot run the coding runtime at all.
              const unusable = !m.openrouter?.supportedParameters.includes('tools')
              return (
                <option key={m.model} value={`openrouter:${m.model}`} disabled={unusable && key !== `openrouter:${m.model}`} title={m.model}>
                  {m.label}{problems.length ? ` · ${unusable ? 'no tool calling' : 'limited'}` : ''}
                </option>
              )
            })}
          </optgroup>
        </Select>
      </div>
      {issues.length > 0 && (
        <p role="status" className="mt-1 pl-4 text-[11px] text-waiting">{issues.join(' ')}</p>
      )}
    </div>
  )
}
