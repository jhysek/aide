import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SETTINGS } from '../src/shared/types'
import { initDb, getDb } from '../src/main/db'
import { writeSetting } from '../src/main/appSettings'
import { getGlobalRoleDefaults, onRoleDefaultsChanged, setGlobalRoleDefaults } from '../src/main/agents/workers'
import * as repo from '../src/main/repo'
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

describe('global role defaults and project resolution', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aide-role-defaults-'))
    initDb(dir)
  })

  afterEach(() => {
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('defaults to built-in orchestrator/reviewer when nothing valid is saved and falls back per field on corrupt data', () => {
    expect(getGlobalRoleDefaults()).toEqual({
      orchestrator: DEFAULT_SETTINGS.agents.orchestrator,
      reviewer: DEFAULT_SETTINGS.agents.reviewer
    })

    writeSetting('agents.roleDefaults', {
      orchestrator: { provider: 'invalid', model: 'x' },
      reviewer: { provider: 'codex', model: 'gpt-6.1-sol', label: 'Sol 6.1' }
    })
    expect(getGlobalRoleDefaults()).toEqual({
      orchestrator: DEFAULT_SETTINGS.agents.orchestrator,
      reviewer: { provider: 'codex', model: 'gpt-6.1-sol', label: 'Sol 6.1' }
    })
  })

  it('validates, persists across DB reopens, and notifies listeners', () => {
    const seen: unknown[] = []
    const off = onRoleDefaultsChanged((d) => seen.push(d))
    const next = {
      orchestrator: { provider: 'gemini' as const, model: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
      reviewer: { provider: 'openrouter' as const, model: 'openai/gpt-5', label: 'GPT-5' }
    }
    expect(setGlobalRoleDefaults(next)).toEqual(next)
    expect(seen).toEqual([next])
    off()

    for (const bad of [
      null,
      {},
      { orchestrator: next.orchestrator },
      { orchestrator: { provider: 'unknown', model: 'm' }, reviewer: next.reviewer },
      { ...next, extra: true }
    ]) {
      expect(() => setGlobalRoleDefaults(bad)).toThrow(/Invalid role defaults/)
    }

    getDb().$client.close()
    initDb(dir)
    expect(getGlobalRoleDefaults()).toEqual(next)
  })

  it('applies saved role defaults to new projects while preserving existing project overrides and built-in selections', () => {
    const existing = repo.createProject('Existing', '/existing')
    expect(existing.settings.agents.orchestrator).toEqual(DEFAULT_SETTINGS.agents.orchestrator)
    expect(existing.settings.agents.reviewer).toEqual(DEFAULT_SETTINGS.agents.reviewer)

    const custom = {
      orchestrator: { provider: 'codex' as const, model: 'gpt-6.1-sol', label: 'Sol 6.1' },
      reviewer: { provider: 'gemini' as const, model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }
    }
    setGlobalRoleDefaults(custom)

    const created = repo.createProject('New Project', '/new')
    expect(created.settings.agents.orchestrator).toEqual(custom.orchestrator)
    expect(created.settings.agents.reviewer).toEqual(custom.reviewer)
    expect(created.settings.agents.imageGenerator).toEqual(DEFAULT_SETTINGS.agents.imageGenerator)

    // Existing project retains its explicitly saved built-in selections after global defaults change.
    const reloaded = repo.getProject(existing.id)
    expect(reloaded.settings.agents.orchestrator).toEqual(DEFAULT_SETTINGS.agents.orchestrator)
    expect(reloaded.settings.agents.reviewer).toEqual(DEFAULT_SETTINGS.agents.reviewer)
  })

  it('fills genuinely missing legacy roles in repo.ts without overwriting present role choices', () => {
    const legacy = repo.createProject('Legacy', '/legacy')
    // Simulate a legacy DB row missing orchestrator (and keeping a built-in reviewer).
    const partialSettings = {
      ...legacy.settings,
      agents: {
        workers: legacy.settings.agents.workers,
        reviewer: { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
        imageGenerator: { provider: 'codex', model: 'gpt-6.1-sol', label: 'Sol 6.1' }
      }
    }
    getDb().$client.prepare('UPDATE projects SET settings = ? WHERE id = ?').run(JSON.stringify(partialSettings), legacy.id)

    const defaults = {
      orchestrator: { provider: 'gemini' as const, model: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
      reviewer: { provider: 'codex' as const, model: 'gpt-6.1-sol', label: 'Sol 6.1' }
    }
    setGlobalRoleDefaults(defaults)

    const loaded = repo.getProject(legacy.id)
    expect(loaded.settings.agents.orchestrator).toEqual(defaults.orchestrator)
    expect(loaded.settings.agents.reviewer).toEqual({ provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' })
    expect(loaded.settings.agents.imageGenerator).toEqual({ provider: 'codex', model: 'gpt-6.1-sol', label: 'Sol 6.1' })
    expect(repo.listProjects().find((p) => p.id === legacy.id)?.settings.agents.orchestrator).toEqual(defaults.orchestrator)
  })
})
