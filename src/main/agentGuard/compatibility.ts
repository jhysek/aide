import type { Provider } from '../../shared/types'

export interface GuardCompatibility {
  provider: Provider
  cliVersion: string
  profile: string
  /** Reference to passing real process/sandbox integration evidence from T03/T13. */
  evidence: string
}

// Deliberately empty: parser/execpolicy checks do not prove protection during execution.
const VERIFIED_PROFILES: readonly GuardCompatibility[] = Object.freeze([])

export function guardCompatibility(provider: Provider, cliVersion: string, profile: string): GuardCompatibility | null {
  return VERIFIED_PROFILES.find((entry) => entry.provider === provider && entry.cliVersion === cliVersion && entry.profile === profile && entry.evidence.length > 0) ?? null
}

export function requireGuardCompatibility(provider: Provider, cliVersion: string, profile: string): void {
  if (!guardCompatibility(provider, cliVersion, profile)) throw Error('Agent guard unavailable for this provider/CLI version')
}
