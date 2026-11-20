import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/shared/types'
import { validateProjectSettings } from '../src/main/services/projectSettings'

describe('validateProjectSettings', () => {
  it('accepts gemini as a valid provider for roles and chatAgent', () => {
    const validated = validateProjectSettings({
      ...DEFAULT_SETTINGS,
      chatAgent: { provider: 'gemini', model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      agents: {
        ...DEFAULT_SETTINGS.agents,
        workers: [
          ...DEFAULT_SETTINGS.agents.workers,
          { provider: 'gemini', model: 'gemini-3.8-flash-high', tier: 'standard', label: 'Gemini 3.8 Flash (High)' }
        ]
      }
    })
    expect(validated.chatAgent?.provider).toBe('gemini')
    expect(validated.agents.workers.at(-1)?.provider).toBe('gemini')
  })

  it('rejects unknown providers', () => {
    expect(() => validateProjectSettings({
      ...DEFAULT_SETTINGS,
      chatAgent: { provider: 'unknown', model: 'm' }
    })).toThrow(/Invalid project settings/)
  })
})
