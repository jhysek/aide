import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import {
  checkRuntimeGuardCompatibility,
  detectCliVersion,
  GUARD_UNAVAILABLE_MESSAGE,
  guardCompatibility,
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
  codexRules: codexRules({ allowGitCommit: false })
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
      for (const profile of ['agent', 'worker']) {
        expect(guardCompatibility(provider, '2.1.330', profile)).toBeNull()
        expect(() => requireGuardCompatibility(provider, '2.1.330', profile)).toThrow(GUARD_UNAVAILABLE_MESSAGE)
        expect(checkRuntimeGuardCompatibility(provider, profile, { probe })).toBeNull()
        expect(() => requireRuntimeGuardCompatibility(provider, profile, { probe })).toThrow(GUARD_UNAVAILABLE_MESSAGE)
      }
    }
    expect(probe).not.toHaveBeenCalled()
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

  it('parses CLI versions cleanly and never probes Gemini', () => {
    expect(parseCliVersion('claude', '2.1.330 (Claude Code)')).toBe('2.1.330')
    expect(parseCliVersion('codex', 'codex-cli 0.169.0')).toBe('0.169.0')
    expect(parseCliVersion('openrouter', 'codex-cli 0.169.0-beta.1')).toBe('0.169.0-beta.1')
    expect(parseCliVersion('gemini', 'agy 1.5.13')).toBeNull()
    expect(parseCliVersion('claude', 'unknown output')).toBeNull()

    const probe = vi.fn(() => 'codex-cli 0.169.0')
    expect(detectCliVersion('gemini', probe)).toBeNull()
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
