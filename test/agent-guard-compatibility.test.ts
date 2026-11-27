import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import {
  ANY_CLI_VERSION,
  checkRuntimeGuardCompatibility,
  detectCliVersion,
  GUARD_UNAVAILABLE_MESSAGE,
  guardCompatibility,
  guardUnavailableMessage,
  guardUnavailableReason,
  isUnguardedProvider,
  isVerifiedGuardEntry,
  OPENROUTER_RUNTIME_VERSION,
  openRouterSandboxProbe,
  parseCliVersion,
  requireGuardCompatibility,
  requireRuntimeGuardCompatibility,
  type GuardCompatibility,
  UNGUARDED_CLI_VERSION
} from '../src/main/agentGuard/compatibility'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { geminiAdapter } from '../src/main/agents/geminiAdapter'
import { openrouterAdapter } from '../src/main/agents/openrouterAdapter'
import type { AgentGuardSpec } from '../src/main/agents/types'
import { isOpenRouterSandboxAvailable } from '../src/main/openrouter/sandbox'
import { resolveLaunchPolicy } from '../src/main/orchestration/runContext'
import { codexRules } from '../src/shared/irreversible'

const sampleGuard: AgentGuardSpec = {
  contextFile: '/tmp/aide-guard/context.json',
  script: '/app/out/main/agentGuard.js',
  execPath: '/app/Electron',
  codexRules: codexRules({ allowGitCommit: false }),
  sandboxDenyWrite: [],
  sandboxAllowWrite: []
}

const fullProof = {
  sandboxedCommandBlocking: true,
  scopeWriteIsolation: true,
  noUnsandboxedBypass: true,
  verifiedByRealExecution: true
} as const

afterEach(() => {
  openRouterSandboxProbe.current = () => isOpenRouterSandboxAvailable()
})

describe('agent launch profile policy', () => {
  it('resolves readOnly=false, effort=high, codexApps=false, capability-gated webSearch, and tool-driven skipProjectDocs', () => {
    expect(resolveLaunchPolicy('claude', 'agent', { useTools: true, codexApps: true })).toMatchObject({
      profile: 'agent',
      readOnly: false,
      effort: 'high',
      codexApps: false,
      webSearch: true,
      skipProjectDocs: true
    })
    expect(resolveLaunchPolicy('claude', 'agent', { useTools: false, webSearch: false })).toMatchObject({
      profile: 'agent',
      readOnly: false,
      effort: 'high',
      codexApps: false,
      webSearch: false
    })
    expect(resolveLaunchPolicy('claude', 'agent', { useTools: false }).skipProjectDocs).toBeUndefined()

    expect(resolveLaunchPolicy('codex', 'agent', { useTools: true, codexApps: true })).toMatchObject({
      profile: 'agent',
      readOnly: false,
      effort: 'high',
      codexApps: false,
      webSearch: true,
      skipProjectDocs: true
    })
    expect(resolveLaunchPolicy('codex', 'agent', { useTools: false }).skipProjectDocs).toBeUndefined()

    expect(resolveLaunchPolicy('openrouter', 'agent', { useTools: true, codexApps: true, webSearch: true })).toMatchObject({
      profile: 'agent',
      readOnly: false,
      effort: 'high',
      codexApps: false,
      webSearch: false,
      skipProjectDocs: true
    })

    expect(resolveLaunchPolicy('gemini', 'agent', { useTools: true, codexApps: true, webSearch: true })).toMatchObject({
      profile: 'agent',
      readOnly: false,
      effort: 'high',
      codexApps: false,
      webSearch: false
    })
    expect(resolveLaunchPolicy('gemini', 'agent', { useTools: true }).skipProjectDocs).toBeUndefined()
  })
})

describe('agent guard compatibility admission', () => {
  it('admits guarded Claude and Codex at any installed release version for agent, worker and read-only', () => {
    for (const provider of ['claude', 'codex'] as const) {
      for (const profile of ['agent', 'worker', 'read-only']) {
        for (const version of ['2.1.329', '2.1.330', '2.1.331', '2.1.330-beta', '0.169.0', '9.0.0']) {
          expect(guardCompatibility(provider, version, profile)).toMatchObject({ provider, cliVersion: version, profile, ownerAdmitted: true })
          expect(() => requireGuardCompatibility(provider, version, profile)).not.toThrow()
        }
        // Only a parsed release version qualifies; never a marker of another provider.
        for (const version of ['2.1', '', UNGUARDED_CLI_VERSION, OPENROUTER_RUNTIME_VERSION, ANY_CLI_VERSION]) {
          expect(guardCompatibility(provider, version, profile)).toBeNull()
        }
      }
      for (const profile of ['chat', 'image', 'title', '']) {
        expect(guardCompatibility(provider, '2.1.330', profile)).toBeNull()
        expect(checkRuntimeGuardCompatibility(provider, profile, { probe: () => '2.1.330 (Claude Code)' })).toBeNull()
      }
    }

    const probe = vi.fn(() => '2.1.331 (Claude Code)\n')
    expect(checkRuntimeGuardCompatibility('claude', 'agent', { probe })).toMatchObject({ provider: 'claude', cliVersion: '2.1.331', profile: 'agent' })
    expect(probe).toHaveBeenCalledWith('claude', ['--version'])
    const codexProbe = vi.fn(() => 'codex-cli 0.169.0')
    expect(checkRuntimeGuardCompatibility('codex', 'worker', { probe: codexProbe })).toMatchObject({ provider: 'codex', cliVersion: '0.169.0', profile: 'worker' })
    expect(codexProbe).toHaveBeenCalledWith('codex', ['--version'])

    // A CLI that is not installed (or whose version cannot be read) is still refused.
    const missing = vi.fn(() => { throw Error('ENOENT') })
    expect(checkRuntimeGuardCompatibility('claude', 'agent', { probe: missing })).toBeNull()
    expect(() => requireRuntimeGuardCompatibility('codex', 'agent', { probe: missing })).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    expect(checkRuntimeGuardCompatibility('claude', 'agent')).toBeNull()
  })

  it('admits installed Gemini and Cursor unguarded, and refuses them when the CLI is missing', () => {
    const probe = vi.fn(() => 'agy 1.5.16')
    const missing = vi.fn(() => { throw Error('ENOENT') })
    for (const provider of ['gemini', 'cursor'] as const) {
      expect(isUnguardedProvider(provider)).toBe(true)
      for (const profile of ['agent', 'worker', 'read-only']) {
        expect(checkRuntimeGuardCompatibility(provider, profile, { probe })).toMatchObject({ provider, cliVersion: UNGUARDED_CLI_VERSION, profile })
        expect(guardCompatibility(provider, '1.5.13', profile)).toBeNull()
      }
      expect(checkRuntimeGuardCompatibility(provider, 'chat', { probe })).toBeNull()
      expect(checkRuntimeGuardCompatibility(provider, 'agent', { probe: missing })).toBeNull()
    }
    expect(probe).toHaveBeenCalledWith('agy', ['--version'])
    expect(probe).toHaveBeenCalledWith('cursor-agent', ['--version'])
    for (const provider of ['claude', 'codex', 'openrouter'] as const) expect(isUnguardedProvider(provider)).toBe(false)
  })

  it('admits direct OpenRouter api-1 only when the macOS sandbox is available', () => {
    const probe = vi.fn(() => 'codex-cli 0.169.0')
    openRouterSandboxProbe.current = () => true
    for (const profile of ['agent', 'worker', 'read-only']) {
      expect(guardCompatibility('openrouter', OPENROUTER_RUNTIME_VERSION, profile)).toMatchObject({
        provider: 'openrouter',
        cliVersion: OPENROUTER_RUNTIME_VERSION,
        profile,
        evidence: 'test/openrouter-guard-sandbox.test.ts',
        proof: fullProof
      })
      expect(checkRuntimeGuardCompatibility('openrouter', profile, { probe })).toMatchObject({ provider: 'openrouter', cliVersion: OPENROUTER_RUNTIME_VERSION, profile })
    }
    for (const profile of ['chat', 'image', 'title']) {
      expect(guardCompatibility('openrouter', OPENROUTER_RUNTIME_VERSION, profile)).toBeNull()
      expect(checkRuntimeGuardCompatibility('openrouter', profile, { probe })).toBeNull()
    }
    expect(guardCompatibility('openrouter', '0.169.0', 'agent')).toBeNull()
    expect(guardCompatibility('openrouter', 'api-2', 'agent')).toBeNull()

    openRouterSandboxProbe.current = () => false
    for (const profile of ['agent', 'worker', 'read-only']) {
      expect(checkRuntimeGuardCompatibility('openrouter', profile, { probe })).toBeNull()
      expect(() => requireRuntimeGuardCompatibility('openrouter', profile, { probe })).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    }
    expect(probe).not.toHaveBeenCalled()
  })

  it('rejects table entries without full proof or owner admission, and entries without evidence', () => {
    const candidates: GuardCompatibility[] = [
      {
        provider: 'codex',
        cliVersion: '0.169.0',
        profile: 'agent',
        evidence: 'codex execpolicy check passed',
        proof: { sandboxedCommandBlocking: false, scopeWriteIsolation: true, noUnsandboxedBypass: false, verifiedByRealExecution: false }
      },
      { provider: 'claude', cliVersion: '2.1.330', profile: 'agent', evidence: 'missing proof object' },
      { provider: 'claude', cliVersion: '2.1.330', profile: 'agent', evidence: '   ', proof: fullProof },
      { provider: 'gemini', cliVersion: UNGUARDED_CLI_VERSION, profile: 'agent', evidence: '', ownerAdmitted: true }
    ]
    for (const entry of candidates) {
      expect(isVerifiedGuardEntry(entry), entry.evidence).toBe(false)
      expect(guardCompatibility(entry.provider, entry.cliVersion, entry.profile, candidates)).toBeNull()
      expect(() => requireGuardCompatibility(entry.provider, entry.cliVersion, entry.profile, candidates)).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    }
    const exact: GuardCompatibility[] = [{ provider: 'claude', cliVersion: '2.1.330', profile: 'agent', evidence: 'smoke', proof: fullProof }]
    expect(checkRuntimeGuardCompatibility('claude', 'agent', { probe: () => '2.1.330 (Claude Code)', profiles: exact })).toEqual(exact[0])
    expect(checkRuntimeGuardCompatibility('claude', 'agent', { probe: () => '2.1.331 (Claude Code)', profiles: exact })).toBeNull()
  })

  it('names a concrete unavailability reason per provider and runtime/CLI version, starting with the stable message', () => {
    expect(guardUnavailableReason('claude', null)).toBe('Claude Code is not installed or its version could not be read')
    expect(guardUnavailableReason('codex', null)).toBe('Codex CLI is not installed or its version could not be read')
    expect(guardUnavailableReason('openrouter', null)).toContain('OpenRouter API runtime requires the macOS sandbox (sandbox-exec)')
    expect(guardUnavailableReason('claude', '2.1.330')).toBe('Claude Code 2.1.330 is admitted, but the guarded run could not be prepared')
    expect(guardUnavailableReason('gemini', UNGUARDED_CLI_VERSION)).toBe('Gemini CLI is admitted without a guard, but the run could not be prepared')
    expect(guardUnavailableReason('claude', '2.1.330', 'chat')).toBe('Claude Code 2.1.330 is not admitted for the chat profile (admitted: none)')
    expect(guardUnavailableReason('claude', '2.1', 'agent')).toBe('Claude Code 2.1 is not admitted for the agent profile (admitted: any installed version)')
    expect(guardUnavailableReason('openrouter', 'api-1', 'agent', [])).toBe('OpenRouter API runtime api-1 is not admitted for the agent profile (admitted: none)')
    const message = guardUnavailableMessage([
      { provider: 'claude', cliVersion: null },
      { provider: 'codex', cliVersion: null },
      { provider: 'claude', cliVersion: null },
      { provider: 'openrouter', cliVersion: null }
    ])
    expect(message.startsWith(`${GUARD_UNAVAILABLE_MESSAGE}: claude (CLI not installed): Claude Code is not installed`)).toBe(true)
    expect(message).toContain('; codex (CLI not installed): Codex CLI is not installed')
    expect(message).toContain('; openrouter (runtime sandbox unavailable): OpenRouter API runtime requires the macOS sandbox')
    expect(message.match(/claude \(CLI/g)).toHaveLength(1)
    expect(guardUnavailableMessage([])).toBe(GUARD_UNAVAILABLE_MESSAGE)
  })

  it('parses CLI/runtime versions cleanly and never probes Codex for OpenRouter', () => {
    expect(parseCliVersion('claude', '2.1.330 (Claude Code)')).toBe('2.1.330')
    expect(parseCliVersion('codex', 'codex-cli 0.169.0')).toBe('0.169.0')
    expect(parseCliVersion('openrouter', 'api-1')).toBe('api-1')
    expect(parseCliVersion('openrouter', 'codex-cli 0.169.0')).toBeNull()
    expect(parseCliVersion('gemini', 'agy 1.5.13')).toBeNull()
    expect(parseCliVersion('cursor', 'cursor 1.2.3')).toBeNull()
    expect(parseCliVersion('claude', 'unknown output')).toBeNull()

    const probe = vi.fn(() => 'codex-cli 0.169.0')
    openRouterSandboxProbe.current = () => true
    expect(detectCliVersion('openrouter', probe)).toBe(OPENROUTER_RUNTIME_VERSION)
    openRouterSandboxProbe.current = () => false
    expect(detectCliVersion('openrouter', probe)).toBeNull()
    expect(probe).not.toHaveBeenCalled()
    expect(detectCliVersion('codex', probe)).toBe('0.169.0')
    expect(probe).toHaveBeenCalledWith('codex', ['--version'])
    expect(detectCliVersion('gemini', probe)).toBe(UNGUARDED_CLI_VERSION)
    expect(detectCliVersion('cursor', () => { throw Error('ENOENT') })).toBeNull()
  })

  it('refuses guarded launches when the CLI cannot be read, and never hands Gemini a guard spec', async () => {
    vi.mocked(spawnLines).mockReset()
    const base = { cwd: '/project', model: 'test-model', prompt: 'edit safely', profile: 'agent' as const, readOnly: false, guard: sampleGuard }

    // The default suite disables real CLI probes (test/setup.ts), so the version is unreadable.
    expect(() => claudeAdapter.run(base, () => {})).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    expect(() => codexAdapter.run(base, () => {})).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    expect(() => geminiAdapter.run(base, () => {})).toThrow(GUARD_UNAVAILABLE_MESSAGE)

    openRouterSandboxProbe.current = () => false
    const orResult = await openrouterAdapter.run(base, () => {}).result
    expect(orResult.isError).toBe(true)
    expect(orResult.errorMessage).toBe(GUARD_UNAVAILABLE_MESSAGE)
    expect(spawnLines).not.toHaveBeenCalled()
  })
})
