import { homedir } from 'node:os'

export const MAX_RESPONSE_BYTES = 150 * 1024
export const MAX_BODY_BYTES = 1024 * 1024

/** Token bucket: `rate` tokens per second, up to `burst`. */
export class RateLimiter {
  private tokens: number
  private last: number
  constructor(private rate = 10, private burst = 20, private now: () => number = () => Date.now()) {
    this.tokens = burst
    this.last = now()
  }
  take(): boolean {
    const now = this.now()
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate)
    this.last = now
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}

export const byteLength = (value: string): number => Buffer.byteLength(value, 'utf8')

/** Keeps the head (diffs, documents) or tail (event logs) of a string within maxBytes. */
export function truncateText(text: string, maxBytes: number, keep: 'head' | 'tail'): { text: string; truncated: boolean } {
  if (byteLength(text) <= maxBytes) return { text, truncated: false }
  const buffer = Buffer.from(text, 'utf8')
  const slice = keep === 'head' ? buffer.subarray(0, maxBytes) : buffer.subarray(buffer.length - maxBytes)
  // Drop a partial UTF-8 sequence at the cut.
  return { text: slice.toString('utf8').replace(keep === 'head' ? /\uFFFD+$/ : /^\uFFFD+/, ''), truncated: true }
}

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Replaces absolute project roots with "." and the home directory with "~" in every string. */
export function createSanitizer(roots: readonly string[], home = homedir()): <T>(value: T) => T {
  const prefixes = [...new Set(roots.filter((root) => root && root !== '/'))].sort((a, b) => b.length - a.length)
  const patterns: [RegExp, string][] = prefixes.map((root) => [new RegExp(escape(root.replace(/\/+$/, '')) + '(?![A-Za-z0-9_.-])', 'g'), '.'])
  if (home && home !== '/') patterns.push([new RegExp(escape(home.replace(/\/+$/, '')) + '(?![A-Za-z0-9_.-])', 'g'), '~'])
  const text = (value: string) => patterns.reduce((s, [pattern, replacement]) => s.replace(pattern, replacement), value)
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value)
    if (Array.isArray(value)) return value.map(walk)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]))
    return value
  }
  return <T>(value: T) => walk(value) as T
}
