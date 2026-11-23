import { execFileSync } from 'node:child_process'
import type { Provider } from '../../shared/types'
import { agentEnv } from '../env'
import { isOpenRouterSandboxAvailable } from '../openrouter/sandbox'

export const GUARD_UNAVAILABLE_MESSAGE = 'Agent guard unavailable for this provider/CLI version'
export const OPENROUTER_RUNTIME_VERSION = 'api-1'

/**
 * Isolation properties that must be proven by a real execution test before a provider/CLI/profile
 * combination can be admitted. Parser/execpolicy checks and network-off mode alone never qualify.
 */
export interface GuardExecutionProof {
  /** Real process execution verified that protected commands are blocked inside the active sandbox. */
  sandboxedCommandBlocking: boolean
  /** Real process execution verified that writes outside scope and symlink escapes are blocked. */
  scopeWriteIsolation: boolean
  /** Real process execution verified that unsandboxed retries, alternative shells, and subagents cannot bypass the guard. */
  noUnsandboxedBypass: boolean
  /** Verified via actual end-to-end process execution (never parser/execpolicy checks alone). */
  verifiedByRealExecution: boolean
}

export interface GuardCompatibility {
  provider: Provider
  cliVersion: string
  profile: string
  /** Reference to passing real process/sandbox integration evidence from T03/T13. */
  evidence: string
  /** Required isolation guarantees proven by real execution tests. */
  proof?: GuardExecutionProof
}

const OPENROUTER_PROOF: GuardExecutionProof = Object.freeze({
  sandboxedCommandBlocking: true,
  scopeWriteIsolation: true,
  noUnsandboxedBypass: true,
  verifiedByRealExecution: true
})

/**
 * Verified guarded runtime profiles.
 * - Direct OpenRouter API runtime (`api-1`): uses in-process pre-execution Agent Guard validation
 *   plus macOS `sandbox-exec` + loopback allowlist proxy, verified by real execution in
 *   `test/openrouter-guard-sandbox.test.ts` (admitted only when macOS sandbox-exec is available).
 * - External CLI providers (`claude`, `codex`, `gemini`, `cursor`): remain absent until their
 *   real-execution CLI smoke tests pass for an exact CLI version.
 */
const VERIFIED_PROFILES: readonly GuardCompatibility[] = Object.freeze([
  {
    provider: 'openrouter',
    cliVersion: OPENROUTER_RUNTIME_VERSION,
    profile: 'agent',
    evidence: 'test/openrouter-guard-sandbox.test.ts',
    proof: OPENROUTER_PROOF
  },
  {
    provider: 'openrouter',
    cliVersion: OPENROUTER_RUNTIME_VERSION,
    profile: 'worker',
    evidence: 'test/openrouter-guard-sandbox.test.ts',
    proof: OPENROUTER_PROOF
  },
  {
    provider: 'openrouter',
    cliVersion: OPENROUTER_RUNTIME_VERSION,
    profile: 'read-only',
    evidence: 'test/openrouter-guard-sandbox.test.ts',
    proof: OPENROUTER_PROOF
  }
])

export function isVerifiedGuardEntry(entry: GuardCompatibility): boolean {
  if (entry.provider === 'gemini' || entry.provider === 'cursor') return false
  if (!entry.cliVersion.trim() || !entry.profile.trim() || !entry.evidence.trim()) return false
  const proof = entry.proof
  return !!(
    proof &&
    proof.sandboxedCommandBlocking &&
    proof.scopeWriteIsolation &&
    proof.noUnsandboxedBypass &&
    proof.verifiedByRealExecution
  )
}

export function guardCompatibility(
  provider: Provider,
  cliVersion: string,
  profile: string,
  profiles: readonly GuardCompatibility[] = VERIFIED_PROFILES
): GuardCompatibility | null {
  if (provider === 'gemini' || provider === 'cursor') return null
  const version = cliVersion.trim()
  const prof = profile.trim()
  if (!version || !prof) return null
  return (
    profiles.find(
      (entry) =>
        entry.provider === provider &&
        entry.cliVersion === version &&
        entry.profile === prof &&
        isVerifiedGuardEntry(entry)
    ) ?? null
  )
}

export function requireGuardCompatibility(
  provider: Provider,
  cliVersion: string,
  profile: string,
  profiles: readonly GuardCompatibility[] = VERIFIED_PROFILES
): void {
  if (!guardCompatibility(provider, cliVersion, profile, profiles)) {
    throw Error(GUARD_UNAVAILABLE_MESSAGE)
  }
}

export function parseCliVersion(provider: Provider, rawOutput: string): string | null {
  if (provider === 'gemini' || provider === 'cursor') return null
  if (provider === 'openrouter') {
    const match = rawOutput.trim().match(/^(api-\d+(?:[-+][\w.-]+)?)$/)
    return match ? match[1] : null
  }
  const match = rawOutput.match(/\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/)
  return match ? match[1] : null
}

export type CliVersionProbe = (cmd: string, args: string[]) => string

const defaultProbe: CliVersionProbe = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', timeout: 3_000, env: agentEnv(), stdio: ['ignore', 'pipe', 'pipe'] })

/** The default suite replaces this so admission never depends on a locally installed CLI (test/setup.ts). */
export const cliVersionProbe: { current: CliVersionProbe } = { current: defaultProbe }

/** Overrideable in tests to simulate platforms without macOS `sandbox-exec`. */
export const openRouterSandboxProbe: { current: () => boolean } = {
  current: () => isOpenRouterSandboxAvailable()
}

export function detectCliVersion(provider: Provider, probe: CliVersionProbe = cliVersionProbe.current): string | null {
  if (provider === 'gemini' || provider === 'cursor') return null
  if (provider === 'openrouter') return openRouterSandboxProbe.current() ? OPENROUTER_RUNTIME_VERSION : null
  const cmd = provider === 'claude' ? 'claude' : 'codex'
  try {
    return parseCliVersion(provider, probe(cmd, ['--version']))
  } catch {
    return null
  }
}

export function checkRuntimeGuardCompatibility(
  provider: Provider,
  profile: string,
  opts?: { probe?: CliVersionProbe; profiles?: readonly GuardCompatibility[] }
): GuardCompatibility | null {
  if (provider === 'gemini' || provider === 'cursor') return null
  const profiles = opts?.profiles ?? VERIFIED_PROFILES
  const prof = profile.trim()
  if (!prof || !profiles.some((entry) => entry.provider === provider && entry.profile === prof && isVerifiedGuardEntry(entry))) {
    return null
  }
  const cliVersion = detectCliVersion(provider, opts?.probe)
  if (!cliVersion) return null
  return guardCompatibility(provider, cliVersion, prof, profiles)
}

const CLI_NAMES: Record<Provider, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  openrouter: 'OpenRouter API runtime',
  gemini: 'Gemini CLI',
  cursor: 'Cursor CLI'
}

/** A concrete, user-visible reason why a provider cannot run a guarded Agent turn. */
export function guardUnavailableReason(
  provider: Provider,
  cliVersion: string | null,
  profile = 'agent',
  profiles: readonly GuardCompatibility[] = VERIFIED_PROFILES
): string {
  if (provider === 'gemini') return 'Gemini has no pre-execution guard; it is never used for writing Agent runs'
  if (provider === 'cursor') return 'Cursor has no verified pre-execution guard; it is never used for writing Agent runs'
  const name = CLI_NAMES[provider]
  if (!cliVersion) {
    return provider === 'openrouter'
      ? `${name} requires the macOS sandbox (sandbox-exec), which is unavailable on this platform`
      : `${name} is not installed or its version could not be read`
  }
  const verified = profiles
    .filter((entry) => entry.provider === provider && entry.profile === profile && isVerifiedGuardEntry(entry))
    .map((entry) => entry.cliVersion)
  if (verified.includes(cliVersion)) return `${name} ${cliVersion} is verified, but the guarded run could not be prepared`
  if (provider === 'claude' || provider === 'openrouter' || verified.length) {
    return `${name} ${cliVersion} is not a verified guarded profile (verified: ${verified.join(', ') || 'none'}); repeat the Agent guard smoke test for this version`
  }
  return 'Codex rules/sandbox do not stop commands run through project scripts; execution protection not proven'
}

/** Starts with GUARD_UNAVAILABLE_MESSAGE so existing substring checks keep matching. */
export function guardUnavailableMessage(
  entries: readonly { provider: Provider; cliVersion: string | null }[],
  profile = 'agent',
  profiles: readonly GuardCompatibility[] = VERIFIED_PROFILES
): string {
  const seen = new Set<Provider>()
  const details = entries.filter((entry) => !seen.has(entry.provider) && seen.add(entry.provider)).map(({ provider, cliVersion }) => {
    const status = provider === 'gemini' || provider === 'cursor'
      ? 'CLI not checked'
      : provider === 'openrouter'
        ? `runtime ${cliVersion ?? 'sandbox unavailable'}`
        : `CLI ${cliVersion ?? 'not installed'}`
    return `${provider} (${status}): ${guardUnavailableReason(provider, cliVersion, profile, profiles)}`
  })
  return details.length ? `${GUARD_UNAVAILABLE_MESSAGE}: ${details.join('; ')}` : GUARD_UNAVAILABLE_MESSAGE
}

export function requireRuntimeGuardCompatibility(
  provider: Provider,
  profile: string,
  opts?: { probe?: CliVersionProbe; profiles?: readonly GuardCompatibility[] }
): void {
  if (!checkRuntimeGuardCompatibility(provider, profile, opts)) {
    throw Error(GUARD_UNAVAILABLE_MESSAGE)
  }
}
