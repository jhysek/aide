import { execFileSync } from 'node:child_process'
import type { Provider } from '../../shared/types'
import { agentEnv } from '../env'
import { isOpenRouterSandboxAvailable } from '../openrouter/sandbox'

export const GUARD_UNAVAILABLE_MESSAGE = 'Agent guard unavailable for this provider/CLI version'
export const OPENROUTER_RUNTIME_VERSION = 'api-1'
/** Admits every installed release (`x.y.z…`) of a CLI; its adapter still applies its guard. */
export const ANY_CLI_VERSION = '*'
/** Version marker for providers that run Agent mode without any aIDE guard (Gemini, Cursor). */
export const UNGUARDED_CLI_VERSION = 'unguarded'

/** Providers whose CLI has no pre-execution guard; Agent runs launch them without hook, sandbox or rules. */
export function isUnguardedProvider(provider: Provider): boolean {
  return provider === 'gemini' || provider === 'cursor'
}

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
  /** Admitted by owner decision (2026-11-24) without a per-version real-execution proof. */
  ownerAdmitted?: boolean
}

const OPENROUTER_PROOF: GuardExecutionProof = Object.freeze({
  sandboxedCommandBlocking: true,
  scopeWriteIsolation: true,
  noUnsandboxedBypass: true,
  verifiedByRealExecution: true
})

const AGENT_PROFILES = ['agent', 'worker', 'read-only'] as const

/**
 * Admitted Agent runtime profiles. Owner decision 2026-11-24: every configured provider may run Agent mode
 * right away, with no per-version gate (docs/agent-mode-verification.md).
 * - Direct OpenRouter API runtime (`api-1`): in-process pre-execution Agent Guard validation plus macOS
 *   `sandbox-exec` + loopback allowlist proxy, verified by real execution in
 *   `test/openrouter-guard-sandbox.test.ts` (requires macOS sandbox-exec).
 * - Claude Code and Codex CLI: any installed version; their adapters always launch with the guard
 *   (Claude: PreToolUse hook + sandbox; Codex: rules + workspace-write sandbox).
 * - Gemini and Cursor: no pre-execution guard exists, so they run Agent mode unguarded.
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
  },
  ...(['claude', 'codex'] as const).flatMap((provider) => AGENT_PROFILES.map((profile): GuardCompatibility => ({
    provider, cliVersion: ANY_CLI_VERSION, profile, ownerAdmitted: true,
    evidence: provider === 'claude'
      ? 'owner decision 2026-11-24; guarded Claude adapter (smoke 2026-11-24, claude 2.1.330: 10/11, deploy refused by sandbox proxy)'
      : 'owner decision 2026-11-24; guarded Codex adapter (rules + workspace-write sandbox)'
  }))),
  ...(['gemini', 'cursor'] as const).flatMap((provider) => AGENT_PROFILES.map((profile): GuardCompatibility => ({
    provider, cliVersion: UNGUARDED_CLI_VERSION, profile, ownerAdmitted: true,
    evidence: 'owner decision 2026-11-24; runs without any aIDE guard'
  })))
])

const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/

function versionMatches(entry: GuardCompatibility, version: string): boolean {
  if (entry.cliVersion !== ANY_CLI_VERSION) return entry.cliVersion === version
  return !isUnguardedProvider(entry.provider) && entry.provider !== 'openrouter' && RELEASE_VERSION.test(version)
}

export function isVerifiedGuardEntry(entry: GuardCompatibility): boolean {
  if (!entry.cliVersion.trim() || !entry.profile.trim() || !entry.evidence.trim()) return false
  if (entry.ownerAdmitted) return true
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
  const version = cliVersion.trim()
  const prof = profile.trim()
  if (!version || !prof) return null
  const entry = profiles.find(
    (candidate) =>
      candidate.provider === provider &&
      versionMatches(candidate, version) &&
      candidate.profile === prof &&
      isVerifiedGuardEntry(candidate)
  )
  return entry ? { ...entry, cliVersion: version } : null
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
  if (isUnguardedProvider(provider)) return null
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

/** Gemini/Cursor run unguarded: their probe only checks that the CLI is installed. */
export function detectCliVersion(provider: Provider, probe: CliVersionProbe = cliVersionProbe.current): string | null {
  if (isUnguardedProvider(provider)) {
    try {
      probe(provider === 'gemini' ? 'agy' : 'cursor-agent', ['--version'])
      return UNGUARDED_CLI_VERSION
    } catch {
      return null
    }
  }
  if (provider === 'openrouter') return openRouterSandboxProbe.current() ? OPENROUTER_RUNTIME_VERSION : null
  const cmd = provider === 'claude' ? 'claude' : 'codex'
  try {
    return parseCliVersion(provider, probe(cmd, ['--version']))
  } catch {
    return null
  }
}

/**
 * Memoizes a per-provider lookup for one chain evaluation. Fallback chains list several models per provider,
 * and each CLI probe is a synchronous `--version` spawn on the main process, so probe each provider once.
 */
export function memoByProvider<T>(lookup: (provider: Provider) => T): (provider: Provider) => T {
  const cache = new Map<Provider, T>()
  return (provider) => {
    if (!cache.has(provider)) cache.set(provider, lookup(provider))
    return cache.get(provider) as T
  }
}

export function checkRuntimeGuardCompatibility(
  provider: Provider,
  profile: string,
  opts?: { probe?: CliVersionProbe; profiles?: readonly GuardCompatibility[] }
): GuardCompatibility | null {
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

/** A concrete, user-visible reason why a provider cannot run an Agent turn. */
export function guardUnavailableReason(
  provider: Provider,
  cliVersion: string | null,
  profile = 'agent',
  profiles: readonly GuardCompatibility[] = VERIFIED_PROFILES
): string {
  const name = CLI_NAMES[provider]
  if (!cliVersion) {
    return provider === 'openrouter'
      ? `${name} requires the macOS sandbox (sandbox-exec), which is unavailable on this platform`
      : `${name} is not installed or its version could not be read`
  }
  if (guardCompatibility(provider, cliVersion, profile, profiles)) {
    return isUnguardedProvider(provider)
      ? `${name} is admitted without a guard, but the run could not be prepared`
      : `${name} ${cliVersion} is admitted, but the guarded run could not be prepared`
  }
  const admitted = profiles
    .filter((entry) => entry.provider === provider && entry.profile === profile && isVerifiedGuardEntry(entry))
    .map((entry) => (entry.cliVersion === ANY_CLI_VERSION ? 'any installed version' : entry.cliVersion))
  return `${name} ${cliVersion} is not admitted for the ${profile} profile (admitted: ${admitted.join(', ') || 'none'})`
}

/** Starts with GUARD_UNAVAILABLE_MESSAGE so existing substring checks keep matching. */
export function guardUnavailableMessage(
  entries: readonly { provider: Provider; cliVersion: string | null }[],
  profile = 'agent',
  profiles: readonly GuardCompatibility[] = VERIFIED_PROFILES
): string {
  const seen = new Set<Provider>()
  const details = entries.filter((entry) => !seen.has(entry.provider) && seen.add(entry.provider)).map(({ provider, cliVersion }) => {
    const status = isUnguardedProvider(provider)
      ? (cliVersion ? 'CLI installed, unguarded' : 'CLI not installed')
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
