import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
  it('validates optional verification settings and keeps legacy gates enabled by default', () => {
    expect(validateProjectSettings(DEFAULT_SETTINGS).verifyGates).toBeUndefined()
    expect(validateProjectSettings({ ...DEFAULT_SETTINGS, verifyCommands: { app: 'npm test\n# comment' }, verifyGates: false }).verifyCommands)
      .toEqual({ app: 'npm test\n# comment' })
    expect(() => validateProjectSettings({ ...DEFAULT_SETTINGS, verifyGates: 'false' })).toThrow(/Invalid project settings/)
    expect(() => validateProjectSettings({ ...DEFAULT_SETTINGS, verifyCommands: { app: ['npm test'] } })).toThrow(/Invalid project settings/)
  })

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

  it('strictly validates codexApps, sets false for new projects, and leaves legacy DEFAULT_SETTINGS absent', () => {
    expect(DEFAULT_SETTINGS.codexApps).toBeUndefined()
    expect(validateProjectSettings({ ...DEFAULT_SETTINGS, codexApps: false }).codexApps).toBe(false)
    expect(validateProjectSettings({ ...DEFAULT_SETTINGS, codexApps: true }).codexApps).toBe(true)
    expect(() => validateProjectSettings({ ...DEFAULT_SETTINGS, codexApps: 'false' })).toThrow(/Invalid project settings/)

    const dir = mkdtempSync(join(tmpdir(), 'aide-proj-settings-'))
    try {
      initDb(dir)
      const created = repo.createProject('NewProj', join(dir, 'repo'))
      expect(created.settings.codexApps).toBe(false)

      // Legacy project rows without codexApps keep undefined when loaded via withDefaults.
      getDb().$client.prepare('INSERT INTO projects (id, name, path, settings, created_at) VALUES (?, ?, ?, ?, ?)').run(
        'legacy-1',
        'Legacy',
        join(dir, 'legacy'),
        JSON.stringify({}),
        Date.now()
      )
      expect(repo.getProject('legacy-1').settings.codexApps).toBeUndefined()

      // Round-trip toggling true and back to false.
      const enabled = repo.updateProject(created.id, { settings: { ...created.settings, codexApps: true } })
      expect(enabled.settings.codexApps).toBe(true)
      expect(repo.getProject(created.id).settings.codexApps).toBe(true)
    } finally {
      getDb().$client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('validates optional chatMode and agentWatch strictly and preserves defaults', () => {
    expect(DEFAULT_SETTINGS.chatMode).toBeUndefined()
    expect(DEFAULT_SETTINGS.agentWatch).toBeUndefined()
    expect(validateProjectSettings(DEFAULT_SETTINGS).chatMode).toBeUndefined()
    expect(validateProjectSettings(DEFAULT_SETTINGS).agentWatch).toBeUndefined()

    expect(validateProjectSettings({ ...DEFAULT_SETTINGS, chatMode: 'consult' }).chatMode).toBe('consult')
    expect(validateProjectSettings({ ...DEFAULT_SETTINGS, chatMode: 'agent', agentWatch: true })).toMatchObject({
      chatMode: 'agent',
      agentWatch: true
    })
    expect(validateProjectSettings({ ...DEFAULT_SETTINGS, chatMode: 'agent', agentWatch: false })).toMatchObject({
      chatMode: 'agent',
      agentWatch: false
    })

    for (const invalid of [
      { chatMode: 'autonomous' },
      { chatMode: '' },
      { chatMode: null },
      { chatMode: true },
      { agentWatch: 'true' },
      { agentWatch: 1 },
      { agentWatch: null }
    ]) {
      expect(() => validateProjectSettings({ ...DEFAULT_SETTINGS, ...invalid })).toThrow(/Invalid project settings/)
    }

    const dir = mkdtempSync(join(tmpdir(), 'aide-chat-mode-settings-'))
    try {
      initDb(dir)
      const created = repo.createProject('AgentProj', join(dir, 'repo'))
      expect(created.settings.chatMode).toBeUndefined()
      expect(created.settings.agentWatch).toBeUndefined()

      const updated = repo.updateProject(created.id, {
        settings: validateProjectSettings({ ...created.settings, chatMode: 'agent', agentWatch: false })
      })
      expect(updated.settings.chatMode).toBe('agent')
      expect(updated.settings.agentWatch).toBe(false)
      expect(repo.getProject(created.id).settings.chatMode).toBe('agent')
      expect(repo.getProject(created.id).settings.agentWatch).toBe(false)
    } finally {
      getDb().$client.close()
      rmSync(dir, { recursive: true, force: true })
    }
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
