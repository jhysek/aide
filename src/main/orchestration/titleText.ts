/** Pure title helpers (no electron / db imports so they can be unit-tested). */

const MAX_FALLBACK = 60

export function isBlankTitle(title: string | null | undefined): boolean {
  return !title || !title.trim()
}

/** Provisional title derived from the first meaningful line of a description. */
export function fallbackTitle(description: string): string {
  const line = description.split('\n').map((l) => l.replace(/^[#\-*>\s]+/, '').replace(/\s+/g, ' ').trim()).find(Boolean)
  if (!line) return 'Untitled task'
  if (line.length <= MAX_FALLBACK) return line
  const cut = line.slice(0, MAX_FALLBACK)
  const space = cut.lastIndexOf(' ')
  return (space > 20 ? cut.slice(0, space) : cut).replace(/[\s.,;:]+$/, '') + '…'
}

/** Cleans a model-produced title: strips quotes / trailing period, collapses whitespace, caps length. */
export function sanitizeTitle(raw: string): string {
  let t = raw.replace(/\s+/g, ' ').trim()
  t = t.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').trim()
  t = t.replace(/\.+$/, '').trim()
  return t.slice(0, 80)
}

export const TITLE_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' } },
  required: ['title'],
  additionalProperties: false
}

export function titlePrompt(description: string): string {
  return `Write a concise title for the task described below.
- Imperative form, at most 8 words / 60 characters.
- No trailing period and no quotes.
- Write it in the same language as the description.
- Do not use any tools. Answer only with JSON of the form {"title": "..."}.

<description>
${description}
</description>`
}
