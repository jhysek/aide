import type { AgentRole, Run, RunEvent, Task } from '@shared/types'
import { groupTimelineEvents } from './timelineEvents'

export interface SplitNeedsInput {
  question: string
  contextLabel: string | null
  contextText: string | null
}

export interface ResolvedNeedsInput extends SplitNeedsInput {
  askerRole: AgentRole | null
}

const CONTEXT_MARKERS = [
  { marker: '\n\nFollow-up request:', label: 'Follow-up request' },
  { marker: '\n\nPlan revision request:', label: 'Plan revision request' }
] as const

const normalizeNewlines = (text: string): string => text.replace(/\r\n/g, '\n')

function splitAtIndex(
  normalized: string,
  idx: number,
  entry: (typeof CONTEXT_MARKERS)[number]
): SplitNeedsInput {
  const question = normalized.slice(0, idx).trim()
  const contextText = normalized.slice(idx + entry.marker.length).trim()
  if (!contextText) {
    return { question, contextLabel: null, contextText: null }
  }
  return { question, contextLabel: entry.label, contextText }
}

/** Splits an optional trailing Follow-up / Plan revision request block from the agent's question. */
export function splitNeedsInputText(raw: string | null | undefined): SplitNeedsInput {
  const normalized = normalizeNewlines(raw ?? '').trim()
  if (!normalized) return { question: '', contextLabel: null, contextText: null }

  // Multi-turn clarifications wrap prior turns in `You asked:\n...`, so match the outer turn boundary first.
  let outerIdx = -1
  let outerEntry: (typeof CONTEXT_MARKERS)[number] | null = null
  for (const entry of CONTEXT_MARKERS) {
    const idx = normalized.indexOf(`${entry.marker} You asked:\n`)
    if (idx !== -1 && (outerIdx === -1 || idx < outerIdx)) {
      outerIdx = idx
      outerEntry = entry
    }
  }
  if (outerIdx !== -1 && outerEntry) {
    return splitAtIndex(normalized, outerIdx, outerEntry)
  }

  let bestIdx = -1
  let best: (typeof CONTEXT_MARKERS)[number] | null = null
  for (const entry of CONTEXT_MARKERS) {
    const idx = normalized.lastIndexOf(entry.marker)
    if (idx > bestIdx) {
      bestIdx = idx
      best = entry
    }
  }

  if (bestIdx === -1 || !best) {
    return { question: normalized, contextLabel: null, contextText: null }
  }

  return splitAtIndex(normalized, bestIdx, best)
}

/** Extracts the body of a `Question for you: ...` system event, or returns null. */
export function parseQuestionSystemEvent(text: string): string | null {
  const m = /^Question for you:\s*([\s\S]+)$/.exec(normalizeNewlines(text).trim())
  if (!m) return null
  const body = m[1].trim()
  return body || null
}

/** Unwraps `<needs_input>...</needs_input>` tags while preserving inner Markdown content. */
export function stripNeedsInputTags(text: string): string {
  return text
    .replace(/<needs_input>([\s\S]*?)<\/needs_input>/gi, (_m, inner: string) => inner.trim())
    .replace(/<\/?needs_input>/gi, '')
}

function extractLastNeedsInputBlock(text: string): string | null {
  const re = /<needs_input>([\s\S]*?)<\/needs_input>/gi
  let last: string | null = null
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const body = normalizeNewlines(m[1]).trim()
    if (body) last = body
  }
  return last
}

function recoverQuestionFromLatestRun(latestRun: Run | undefined, rawEvents: readonly RunEvent[]): string | null {
  if (!latestRun || !rawEvents.length) return null
  const grouped = groupTimelineEvents(rawEvents, latestRun.provider)

  for (let i = grouped.length - 1; i >= 0; i--) {
    const ev = grouped[i].event
    if (ev.type === 'system') {
      const parsed = parseQuestionSystemEvent(ev.text)
      if (parsed) return parsed
    }
  }

  for (let i = grouped.length - 1; i >= 0; i--) {
    const ev = grouped[i].event
    if (ev.type === 'text' || ev.type === 'result') {
      const parsed = extractLastNeedsInputBlock(ev.text)
      if (parsed) return parsed
    }
  }

  return null
}

/**
 * Resolves the full question, optional follow-up context, and asker role for a `needs_input` task,
 * recovering legacy 1,000-char truncated `statusText` values from the latest run's events when available.
 */
export function resolveNeedsInputQuestion(
  task: Pick<Task, 'runState' | 'statusText'>,
  runs: readonly Run[],
  events: Readonly<Record<string, RunEvent[]>>
): ResolvedNeedsInput {
  const normalizedStatus = normalizeNewlines(task.statusText ?? '').trim()
  const latestRun = runs[runs.length - 1]
  const askerRole = latestRun?.role ?? null
  const recovered = latestRun ? recoverQuestionFromLatestRun(latestRun, events[latestRun.id] ?? []) : null

  if (recovered && normalizedStatus.startsWith(recovered)) {
    const tail = normalizedStatus.slice(recovered.length).replace(/^[ \t]+/, '')
    const matched = CONTEXT_MARKERS.find((entry) => tail.startsWith(entry.marker))
    if (matched) {
      const contextText = tail.slice(matched.marker.length).trim()
      return {
        question: recovered,
        contextLabel: contextText ? matched.label : null,
        contextText: contextText || null,
        askerRole
      }
    }
  }

  const split = splitNeedsInputText(task.statusText)
  let question = split.question
  if (recovered && (!question || (recovered.startsWith(question) && recovered.length > question.length))) {
    question = recovered
  }

  return {
    question,
    contextLabel: split.contextLabel,
    contextText: split.contextText,
    askerRole
  }
}

/** Formats a clean, single-line plain-text preview for compact surfaces (cards, tooltips, toasts). */
export function needsInputPreview(text: string | null | undefined, maxLen = 180): string {
  const { question } = splitNeedsInputText(text)
  if (!question) return ''

  const plain = stripNeedsInputTags(question)
    .replace(/```[^\n]*\n?/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/(^|[\s(])_{1,2}([^_\n]+?)_{1,2}(?=$|[\s).,!?:;])/gm, '$1$2')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!plain) return ''
  if (plain.length <= maxLen) return plain
  return maxLen <= 1 ? '…'.slice(0, maxLen) : `${plain.slice(0, maxLen - 1).trimEnd()}…`
}
