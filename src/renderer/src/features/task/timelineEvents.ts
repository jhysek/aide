import type { AgentEvent, Provider, RunEvent } from '@shared/types'

function mergeConsecutiveEvent(prev: AgentEvent, next: AgentEvent): AgentEvent | null {
  if (prev.type === 'text' && next.type === 'text') {
    return { type: 'text', text: prev.text + next.text }
  }
  if (prev.type === 'thinking' && next.type === 'thinking') {
    return { type: 'thinking', text: prev.text + next.text }
  }
  return null
}

/**
 * Groups consecutive Gemini and Cursor streaming delta events (`text` or `thinking`) into
 * single rows for presentation without mutating stored events or affecting other providers (claude, codex, openrouter).
 */
export function groupTimelineEvents(events: readonly RunEvent[], provider: Provider): RunEvent[] {
  if ((provider !== 'gemini' && provider !== 'cursor') || events.length <= 1) return [...events]
  const grouped: RunEvent[] = []
  for (const item of events) {
    const prev = grouped[grouped.length - 1]
    const merged = prev ? mergeConsecutiveEvent(prev.event, item.event) : null
    if (merged) {
      grouped[grouped.length - 1] = { ...prev, event: merged }
    } else {
      grouped.push(item)
    }
  }
  return grouped
}
