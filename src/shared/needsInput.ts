import type { NeedsInputKind } from './types'

export const NEEDS_INPUT_TAG = 'needs_input'
export const PERMISSION_ALLOW_ANSWER = 'Yes, I allow it'
export const PERMISSION_DENY_ANSWER = 'No'

export interface ExtractedNeedsInput {
  question: string
  kind: NeedsInputKind
}

const PERMISSION_ATTR_RE =
  /(?:^|\s)(?:(?:kind|type)\s*=\s*(?:"permission"|'permission'|permission(?=\s|$))|permission\s*=\s*(?:"true"|'true'|true(?=\s|$)))/i

const PERMISSION_STEM_PATTERNS = [
  /^(?:can|may|could)\s+i\b/i,
  /^do\s+(?:i\s+have\s+(?:your\s+)?permission|you\s+allow\s+me)\s+to\b/i,
  /^(?:is\s+it\s+(?:ok|okay|alright|all\s+right)\s+(?:if\s+i|for\s+me\s+to)|would\s+you\s+(?:allow|permit)\s+me\s+to)\b/i
]

const OPEN_CHOICE_RE = /\b(?:which|what|prefer|option\s*\d|choose\s+between)\b/i

/** True when a `<needs_input ...>` tag's attribute string marks a permission request. */
export function hasPermissionNeedsInputAttr(attrs: string | undefined): boolean {
  if (!attrs || !attrs.trim()) return false
  return PERMISSION_ATTR_RE.test(attrs)
}

/** Unwraps `<needs_input ...>...</needs_input>` and stray opening/closing tags while preserving inner Markdown. */
export function stripNeedsInputTags(text: string): string {
  return text
    .replace(/<needs_input(?:\s+[^>]*)?>([\s\S]*?)<\/needs_input>/gi, (_m, inner: string) => inner.trim())
    .replace(/<\/?needs_input(?:\s+[^>]*)?>/gi, '')
}

/** Conservative detector for single, clear Yes/No permission questions (shared contract with mobile). */
export function isPermissionQuestionText(raw: string): boolean {
  const text = stripNeedsInputTags(raw.replace(/\r\n/g, '\n')).trim()
  if (!text || text.length > 400) return false
  if (/^#{1,6}\s/m.test(text) || /^\s*(?:[-*+]|\d+[.)])\s+/m.test(text) || text.includes('```')) {
    return false
  }

  const withoutUrls = text.replace(/https?:\/\/\S+/gi, '')
  const questionMarks = withoutUrls.match(/\?/g)
  if (!questionMarks || questionMarks.length !== 1) return false

  const trimmedEnd = withoutUrls.trimEnd().replace(/["'”)*_]+$/g, '')
  if (!trimmedEnd.endsWith('?')) return false

  const stemText = text.replace(/^[*_]+/, '').trimStart()
  if (!PERMISSION_STEM_PATTERNS.some((re) => re.test(stemText))) return false

  if (OPEN_CHOICE_RE.test(text) || /\bor\b/i.test(text)) return false
  return true
}

/** Extracts the last non-empty `<needs_input ...>` block and classifies its kind. */
export function extractNeedsInput(text: string): ExtractedNeedsInput | null {
  const re = /<needs_input(?:\s+([^>]*))?>([\s\S]*?)<\/needs_input>/gi
  let last: ExtractedNeedsInput | null = null
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const body = m[2].replace(/\r\n/g, '\n').trim()
    if (!body) continue
    last = {
      question: body,
      kind: hasPermissionNeedsInputAttr(m[1]) || isPermissionQuestionText(body) ? 'permission' : 'question'
    }
  }
  return last
}
