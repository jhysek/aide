/** Pure helpers for @file mentions: trigger detection and path ranking. */

const MENTION_PREFIX = /[\s([{"'`]/

/** Finds an `@query` token that ends at `caret`; `@` must start the text or follow whitespace/an opening bracket/quote. */
export function findMentionAt(text: string, caret: number): { start: number; query: string } | null {
  for (let i = caret - 1; i >= 0; i--) {
    const ch = text[i]
    if (/\s/.test(ch)) return null
    if (ch === '@') {
      if (i > 0 && !MENTION_PREFIX.test(text[i - 1])) return null
      return { start: i, query: text.slice(i + 1, caret) }
    }
  }
  return null
}

function fuzzy(path: string, q: string): number {
  let at = -1
  let gaps = 0
  for (const c of q) {
    const next = path.indexOf(c, at + 1)
    if (next < 0) return -1
    if (at >= 0) gaps += next - at - 1
    at = next
  }
  return gaps
}

const depth = (p: string) => p.split('/').length

/** Ranks `files` for `query` (case-insensitive); best matches first. */
export function rankFiles(files: string[], query: string, limit = 50): string[] {
  const q = query.toLowerCase()
  if (!q) {
    return [...files].sort((a, b) => depth(a) - depth(b) || a.length - b.length || a.localeCompare(b)).slice(0, limit)
  }
  const pathOnly = q.includes('/')
  const scored: { f: string; tier: number; sub: number }[] = []
  for (const f of files) {
    const lower = f.toLowerCase()
    const trimmed = lower.endsWith('/') ? lower.slice(0, -1) : lower
    const base = trimmed.slice(trimmed.lastIndexOf('/') + 1)
    let tier = -1
    let sub = 0
    if (!pathOnly && base === q) tier = 0
    else if (!pathOnly && base.startsWith(q)) tier = 1
    else if (!pathOnly && base.includes(q)) tier = 2
    else if (lower.includes(q)) tier = 3
    else {
      const gaps = fuzzy(lower, q)
      if (gaps >= 0) {
        tier = 4
        sub = gaps
      }
    }
    if (tier >= 0) scored.push({ f, tier, sub })
  }
  scored.sort((a, b) => a.tier - b.tier || a.sub - b.sub || a.f.length - b.f.length || a.f.localeCompare(b.f))
  return scored.slice(0, limit).map((s) => s.f)
}
