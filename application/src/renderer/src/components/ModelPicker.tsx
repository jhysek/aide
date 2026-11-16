import type { AgentConfig, ModelOption } from '@shared/types'
import { ProviderDot, Select } from './ui'

export function ModelPicker({ models, value, onChange, disabled, label = 'Model' }: {
  models: ModelOption[]
  value: AgentConfig
  onChange: (agent: AgentConfig) => void
  disabled?: boolean
  label?: string
}) {
  const key = `${value.provider}:${value.model}`
  const known = models.some((m) => `${m.provider}:${m.model}` === key)
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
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
        {!known && <option value={key}>{value.label ?? value.model}</option>}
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
      </Select>
    </div>
  )
}
