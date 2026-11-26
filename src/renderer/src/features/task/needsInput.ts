import type { AgentRole, NeedsInputKind, Run, RunEvent, Task } from '@shared/types'
import {
  extractNeedsInput,
  hasPermissionNeedsInputAttr,
  isPermissionQuestionText,
  PERMISSION_ALLOW_ANSWER,
  PERMISSION_DENY_ANSWER,
  stripNeedsInputTags
} from '@shared/needsInput'
import { groupTimelineEvents } from './timelineEvents'

export { stripNeedsInputTags, PERMISSION_ALLOW_ANSWER, PERMISSION_DENY_ANSWER, isPermissionQuestionText }

export interface SplitNeedsInput {
  question: string
  contextLabel: string | null
  contextText: string | null
}

export interface ResolvedNeedsInput extends SplitNeedsInput {
  askerRole: AgentRole | null
  kind: NeedsInputKind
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

function hasPermissionTagInText(text: string): boolean {
  const re = /<needs_input(?:\s+([^>]*))?>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (hasPermissionNeedsInputAttr(m[1])) return true
  }
  return false
}

function recoverQuestionFromLatestRun(
  latestRun: Run | undefined,
  rawEvents: readonly RunEvent[]
): { question: string; kind: NeedsInputKind } | null {
  if (!latestRun || !rawEvents.length) return null
  const grouped = groupTimelineEvents(rawEvents, latestRun.provider)

  for (let i = grouped.length - 1; i >= 0; i--) {
    const ev = grouped[i].event
    if (ev.type === 'system') {
      const parsed = parseQuestionSystemEvent(ev.text)
      if (parsed) {
        const clean = stripNeedsInputTags(parsed).trim()
        if (!clean) continue
        return {
          question: clean,
          kind: hasPermissionTagInText(parsed) || isPermissionQuestionText(clean) ? 'permission' : 'question'
        }
      }
    }
  }

  for (let i = grouped.length - 1; i >= 0; i--) {
    const ev = grouped[i].event
    if (ev.type === 'text' || ev.type === 'result') {
      const parsed = extractNeedsInput(ev.text)
      if (parsed) return parsed
    }
  }

  return null
}

function resolveKind(
  task: Pick<Task, 'runState' | 'needsInputKind'>,
  rawStatus: string,
  cleanQuestion: string,
  recoveredKind: NeedsInputKind | null
): NeedsInputKind {
  if (task.runState === 'needs_input') {
    if (task.needsInputKind === 'permission' || task.needsInputKind === 'question') {
      return task.needsInputKind
    }
    if (
      recoveredKind === 'permission' ||
      hasPermissionTagInText(rawStatus) ||
      isPermissionQuestionText(cleanQuestion)
    ) {
      return 'permission'
    }
    return 'question'
  }
  return task.needsInputKind === 'permission' ? 'permission' : 'question'
}

/**
 * Resolves the full question, optional follow-up context, asker role, and kind for a `needs_input` task,
 * recovering legacy 1,000-char truncated `statusText` values from the latest run's events when available.
 */
export function resolveNeedsInputQuestion(
  task: Pick<Task, 'runState' | 'statusText' | 'needsInputKind'>,
  runs: readonly Run[],
  events: Readonly<Record<string, RunEvent[]>>
): ResolvedNeedsInput {
  const normalizedStatus = normalizeNewlines(task.statusText ?? '').trim()
  const latestRun = runs[runs.length - 1]
  const askerRole = latestRun?.role ?? null
  const recovered = latestRun ? recoverQuestionFromLatestRun(latestRun, events[latestRun.id] ?? []) : null

  if (recovered && normalizedStatus.startsWith(recovered.question)) {
    const tail = normalizedStatus.slice(recovered.question.length).replace(/^[ \t]+/, '')
    const matched = CONTEXT_MARKERS.find((entry) => tail.startsWith(entry.marker))
    if (matched) {
      const contextText = tail.slice(matched.marker.length).trim()
      const cleanQuestion = stripNeedsInputTags(recovered.question).trim()
      return {
        question: cleanQuestion,
        contextLabel: contextText ? matched.label : null,
        contextText: contextText || null,
        askerRole,
        kind: resolveKind(task, normalizedStatus, cleanQuestion, recovered.kind)
      }
    }
  }

  const split = splitNeedsInputText(task.statusText)
  let question = stripNeedsInputTags(split.question).trim()
  if (recovered && (!question || (recovered.question.startsWith(question) && recovered.question.length > question.length))) {
    question = stripNeedsInputTags(recovered.question).trim()
  }

  return {
    question,
    contextLabel: split.contextLabel,
    contextText: split.contextText,
    askerRole,
    kind: resolveKind(task, normalizedStatus, question, recovered?.kind ?? null)
  }
}

/** Lightweight permission check for surfaces without loaded run events (TaskDrawer tabs, TaskCard badges). */
export function isTaskPermissionRequest(
  task: Pick<Task, 'runState' | 'statusText' | 'needsInputKind'>
): boolean {
  if (task.runState !== 'needs_input') return false
  if (task.needsInputKind === 'permission') return true
  if (task.needsInputKind === 'question') return false
  const raw = task.statusText ?? ''
  const { question } = splitNeedsInputText(raw)
  return hasPermissionTagInText(raw) || isPermissionQuestionText(question)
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
