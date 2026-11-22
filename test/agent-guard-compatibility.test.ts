import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import {
  checkRuntimeGuardCompatibility,
  detectCliVersion,
  GUARD_UNAVAILABLE_MESSAGE,
  guardCompatibility,
  guardUnavailableMessage,
  guardUnavailableReason,
  isVerifiedGuardEntry,
  parseCliVersion,
  requireGuardCompatibility,
  requireRuntimeGuardCompatibility,
  type GuardCompatibility
} from '../src/main/agentGuard/compatibility'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { geminiAdapter } from '../src/main/agents/geminiAdapter'
import { openrouterAdapter } from '../src/main/agents/openrouterAdapter'
import type { AgentGuardSpec } from '../src/main/agents/types'
import { resolveLaunchPolicy } from '../src/main/orchestration/runContext'
import { codexRules } from '../src/shared/irreversible'

const sampleGuard: AgentGuardSpec = {
  contextFile: '/tmp/aide-guard/context.json',
  script: '/app/out/main/agentGuard.js',
  execPath: '/app/Electron',
  codexRules: codexRules({ allowGitCommit: false }),
  sandboxDenyWrite: []
}

const fullProof = {
  sandboxedCommandBlocking: true,
  scopeWriteIsolation: true,
  noUnsandboxedBypass: true,
  verifiedByRealExecution: true
} as const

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
  it('refuses every unverified provider/CLI/profile by default without spawning CLIs or real models', () => {
    const probe = vi.fn(() => '2.1.330 (Claude Code)')
    for (const provider of ['claude', 'codex', 'openrouter', 'gemini', 'cursor'] as const) {
      for (const profile of ['agent', 'worker', 'read-only', 'chat', 'image']) {
        expect(guardCompatibility(provider, '2.1.330', profile)).toBeNull()
        expect(() => requireGuardCompatibility(provider, '2.1.330', profile)).toThrow(GUARD_UNAVAILABLE_MESSAGE)
        expect(checkRuntimeGuardCompatibility(provider, profile, { probe })).toBeNull()
        expect(() => requireRuntimeGuardCompatibility(provider, profile, { probe })).toThrow(GUARD_UNAVAILABLE_MESSAGE)
      }
    }
    expect(probe).not.toHaveBeenCalled()
    // Claude is also refused for every profile and version until a smoke run is accepted.
    for (const profile of ['agent', 'worker', 'read-only', 'chat', 'image', 'title']) {
      for (const version of ['2.1.329', '2.1.330', '2.1.331', '2.1.330-beta', '2.1', '']) {
        expect(guardCompatibility('claude', version, profile)).toBeNull()
        expect(() => requireGuardCompatibility('claude', version, profile)).toThrow(GUARD_UNAVAILABLE_MESSAGE)
      }
      expect(checkRuntimeGuardCompatibility('claude', profile, { probe })).toBeNull()
      expect(() => requireRuntimeGuardCompatibility('claude', profile, { probe })).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    }
    // No verified entry exists, so no CLI is ever probed.
    expect(probe).not.toHaveBeenCalled()
    expect(checkRuntimeGuardCompatibility('claude', 'agent')).toBeNull()
  })

  it('keeps the verified profile list empty until the release gate accepts a real smoke run', () => {
    expect(guardUnavailableReason('claude', '2.1.330')).toBe('Claude Code 2.1.330 is not a verified guarded profile (verified: none); repeat the Agent guard smoke test for this version')
    expect(guardUnavailableReason('claude', '2.1.331', 'worker')).toContain('(verified: none)')
  })

  it('rejects execpolicy-only checks, network-off substitutes, incomplete proofs, and Gemini even with synthetic evidence', () => {
    const candidates: GuardCompatibility[] = [
      {
        provider: 'codex',
        cliVersion: '0.169.0',
        profile: 'agent',
        evidence: 'codex execpolicy check passed',
        proof: { sandboxedCommandBlocking: false, scopeWriteIsolation: true, noUnsandboxedBypass: false, verifiedByRealExecution: false }
      },
      {
        provider: 'openrouter',
        cliVersion: '0.169.0',
        profile: 'agent',
        evidence: 'network_access=false fallback',
        proof: { sandboxedCommandBlocking: false, scopeWriteIsolation: true, noUnsandboxedBypass: false, verifiedByRealExecution: true }
      },
      {
        provider: 'claude',
        cliVersion: '2.1.330',
        profile: 'agent',
        evidence: 'missing proof object'
      },
      {
        provider: 'claude',
        cliVersion: '2.1.330',
        profile: 'agent',
        evidence: '   ',
        proof: fullProof
      },
      {
        provider: 'gemini',
        cliVersion: '1.5.13',
        profile: 'agent',
        evidence: 'synthetic gemini claim',
        proof: fullProof
      }
    ]
    for (const entry of candidates) {
      expect(isVerifiedGuardEntry(entry), entry.evidence).toBe(false)
      expect(guardCompatibility(entry.provider, entry.cliVersion, entry.profile, candidates)).toBeNull()
      expect(() => requireGuardCompatibility(entry.provider, entry.cliVersion, entry.profile, candidates)).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    }
  })

  it('admits only non-Gemini combinations backed by full real-execution proof matching the probed CLI version', () => {
    const verified: GuardCompatibility[] = [
      { provider: 'claude', cliVersion: '2.1.330', profile: 'agent', evidence: 'smoke:claude-2.1.330-agent', proof: fullProof }
    ]
    const matchingProbe = vi.fn(() => '2.1.330 (Claude Code)\n')
    expect(checkRuntimeGuardCompatibility('claude', 'agent', { probe: matchingProbe, profiles: verified })).toEqual(verified[0])
    expect(() => requireRuntimeGuardCompatibility('claude', 'agent', { probe: matchingProbe, profiles: verified })).not.toThrow()
    expect(matchingProbe).toHaveBeenCalledWith('claude', ['--version'])

    const mismatchedProbe = vi.fn(() => '2.1.331 (Claude Code)\n')
    expect(checkRuntimeGuardCompatibility('claude', 'agent', { probe: mismatchedProbe, profiles: verified })).toBeNull()
    expect(() => requireRuntimeGuardCompatibility('claude', 'agent', { probe: mismatchedProbe, profiles: verified })).toThrow(GUARD_UNAVAILABLE_MESSAGE)

    const failingProbe = vi.fn(() => { throw Error('ENOENT') })
    expect(() => requireRuntimeGuardCompatibility('claude', 'agent', { probe: failingProbe, profiles: verified })).toThrow(GUARD_UNAVAILABLE_MESSAGE)
  })

  it('names a concrete unavailability reason per provider and CLI version, starting with the stable message', () => {
    const verified: GuardCompatibility[] = [
      { provider: 'claude', cliVersion: '2.1.330', profile: 'agent', evidence: 'smoke:claude-2.1.330-agent', proof: fullProof }
    ]
    expect(guardUnavailableReason('claude', '2.1.331', 'agent', verified)).toBe('Claude Code 2.1.331 is not a verified guarded profile (verified: 2.1.330); repeat the Agent guard smoke test for this version')
    expect(guardUnavailableReason('claude', '2.1.330', 'agent', [])).toContain('(verified: none)')
    expect(guardUnavailableReason('claude', null, 'agent', verified)).toBe('Claude Code is not installed or its version could not be read')
    expect(guardUnavailableReason('codex', '0.169.0', 'agent', [])).toBe('Codex rules/sandbox do not stop commands run through project scripts; execution protection not proven')
    expect(guardUnavailableReason('openrouter', '0.169.0', 'agent', [])).toContain('OpenRouter runs through the Codex CLI')
    expect(guardUnavailableReason('gemini', null)).toContain('Gemini has no pre-execution guard')
    expect(guardUnavailableReason('cursor', null)).toContain('Cursor has no verified pre-execution guard')
    const message = guardUnavailableMessage([
      { provider: 'claude', cliVersion: '2.1.331' }, { provider: 'codex', cliVersion: null }, { provider: 'claude', cliVersion: '2.1.331' }, { provider: 'gemini', cliVersion: null }
    ], 'agent', verified)
    expect(message.startsWith(`${GUARD_UNAVAILABLE_MESSAGE}: claude (CLI 2.1.331): Claude Code 2.1.331 is not a verified`)).toBe(true)
    expect(message).toContain('; codex (CLI not installed): Codex CLI is not installed')
    expect(message).toContain('; gemini (CLI not checked): Gemini has no pre-execution guard')
    expect(message.match(/claude \(CLI/g)).toHaveLength(1)
    expect(guardUnavailableMessage([])).toBe(GUARD_UNAVAILABLE_MESSAGE)
  })

  it('parses CLI versions cleanly and never probes Gemini or Cursor', () => {
    expect(parseCliVersion('claude', '2.1.330 (Claude Code)')).toBe('2.1.330')
    expect(parseCliVersion('codex', 'codex-cli 0.169.0')).toBe('0.169.0')
    expect(parseCliVersion('openrouter', 'codex-cli 0.169.0-beta.1')).toBe('0.169.0-beta.1')
    expect(parseCliVersion('gemini', 'agy 1.5.13')).toBeNull()
    expect(parseCliVersion('cursor', 'cursor 1.2.3')).toBeNull()
    expect(parseCliVersion('claude', 'unknown output')).toBeNull()

    const probe = vi.fn(() => 'codex-cli 0.169.0')
    expect(detectCliVersion('gemini', probe)).toBeNull()
    expect(detectCliVersion('cursor', probe)).toBeNull()
    expect(probe).not.toHaveBeenCalled()
    expect(detectCliVersion('openrouter', probe)).toBe('0.169.0')
    expect(probe).toHaveBeenCalledWith('codex', ['--version'])
  })

  it('refuses unverified guarded and writing agent launches in every CLI adapter without spawning', async () => {
    vi.mocked(spawnLines).mockReset()
    const base = { cwd: '/project', model: 'test-model', prompt: 'edit safely', profile: 'agent' as const, readOnly: false, guard: sampleGuard }

    expect(() => claudeAdapter.run(base, () => {})).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    expect(() => codexAdapter.run(base, () => {})).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    expect(() => geminiAdapter.run(base, () => {})).toThrow(GUARD_UNAVAILABLE_MESSAGE)
    expect(() => geminiAdapter.run({ cwd: '/project', model: 'gemini-4-neon-high', prompt: 'edit', profile: 'agent', readOnly: false }, () => {})).toThrow(GUARD_UNAVAILABLE_MESSAGE)

    const orResult = await openrouterAdapter.run(base, () => {}).result
    expect(orResult.isError).toBe(true)
    expect(orResult.errorMessage).toBe(GUARD_UNAVAILABLE_MESSAGE)
    expect(spawnLines).not.toHaveBeenCalled()
  })
})
