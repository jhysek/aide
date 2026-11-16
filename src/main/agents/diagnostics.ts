export type LineKind = 'network' | 'pm-config-warning' | null

const NETWORK = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|getaddrinfo|network access (?:is )?(?:denied|disabled|blocked)|sandbox denied|network is unreachable/i
const PM_CONFIG_WARNING = /npm warn(?:ing)? (?:Unknown (?:env|user|project|builtin|global) config|config)|npm WARN config/i

/** Classifies one output line: a real network failure, a harmless package-manager config warning, or neither. */
export function classifyLine(line: string): LineKind {
  if (PM_CONFIG_WARNING.test(line)) return 'pm-config-warning'
  if (NETWORK.test(line)) return 'network'
  return null
}

export const NETWORK_HINT =
  'Hint: this looks like a network failure. The agent sandbox may be blocking network access, or the host is offline.'

/** Drops harmless package-manager config warning lines (when other text remains) and appends a hint for network failures. */
export function refineErrorMessage(message: string): string {
  const lines = message.split('\n')
  const kept = lines.filter((l) => classifyLine(l) !== 'pm-config-warning')
  const base = kept.some((l) => l.trim()) ? kept.join('\n').trim() : message.trim()
  return lines.some((l) => classifyLine(l) === 'network') && !base.includes(NETWORK_HINT)
    ? `${base}\n${NETWORK_HINT}`
    : base
}
