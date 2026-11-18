/** One nanodollar. SQLite INTEGER and BigInt intermediate arithmetic avoid floating-point admission. */
export const UNITS_PER_USD = 1_000_000_000
export const MAX_LIMIT_USD = 1_000_000

/** Round a nonnegative decimal USD amount UP, including sub-nanodollar token prices. */
export function usdUnits(value: unknown, count = 1, divisor = 1): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? String(value) : value
  if (typeof raw !== 'string' || !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(divisor) || divisor < 1) throw Error('Unavailable OpenRouter pricing.')
  const m = raw.match(/^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i)
  if (!m || raw.length > 100) throw Error('Unavailable OpenRouter pricing.')
  const exponent = Number(m[3] ?? 0) - (m[2]?.length ?? 0) + 9
  if (Math.abs(exponent) > 100) throw Error('Unavailable OpenRouter pricing.')
  let n = BigInt(m[1] + (m[2] ?? '')) * BigInt(count)
  let d = BigInt(divisor)
  if (exponent >= 0) n *= 10n ** BigInt(exponent)
  else d *= 10n ** BigInt(-exponent)
  n = (n + d - 1n) / d
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('OpenRouter amount exceeds the supported range.')
  return Number(n)
}
export function validateLimit(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_LIMIT_USD || value !== Math.round(value * 100) / 100) {
    throw Error('Weekly limit must be null (unlimited) or USD 0–1,000,000 with at most two decimal places.')
  }
  return Math.round(value * 100) * 10_000_000
}
