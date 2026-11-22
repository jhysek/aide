import { execFileSync } from 'node:child_process'
import type { Provider } from '../../shared/types'
import { agentEnv } from '../env'

export const GUARD_UNAVAILABLE_MESSAGE = 'Agent guard unavailable for this provider/CLI version'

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

// Deliberately empty: parser/execpolicy checks and network-off fallbacks do not prove protection during execution.
const VERIFIED_PROFILES: readonly GuardCompatibility[] = Object.freeze([])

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
  const match = rawOutput.match(/\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/)
  return match ? match[1] : null
}

export type CliVersionProbe = (cmd: string, args: string[]) => string

const defaultProbe: CliVersionProbe = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', timeout: 3_000, env: agentEnv(), stdio: ['ignore', 'pipe', 'pipe'] })

export function detectCliVersion(provider: Provider, probe: CliVersionProbe = defaultProbe): string | null {
  if (provider === 'gemini' || provider === 'cursor') return null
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

export function requireRuntimeGuardCompatibility(
  provider: Provider,
  profile: string,
  opts?: { probe?: CliVersionProbe; profiles?: readonly GuardCompatibility[] }
): void {
  if (!checkRuntimeGuardCompatibility(provider, profile, opts)) {
    throw Error(GUARD_UNAVAILABLE_MESSAGE)
  }
}
