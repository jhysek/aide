import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { parseGeminiLine, type GeminiParseState } from '../src/main/agents/parsers'
import { groupTimelineEvents } from '../src/renderer/src/features/task/timelineEvents'
import type { AgentEvent, Provider, RunEvent } from '../src/shared/types'

vi.mock('@/lib/cn', async () => await import('../src/renderer/src/lib/cn'))

const makeEvent = (id: number, event: AgentEvent, runId = 'run-1', ts = 1000 + id): RunEvent => ({
  id,
  runId,
  ts,
  event
})

describe('groupTimelineEvents', () => {
  it('concatenates fragmented Gemini Markdown text chunks without altering delimiters or whitespace', () => {
    const chunks = [
      '### Chan',
      'ges\n1. **Acc',
      'umulated steered attachm',
      'ents in `rev',
      'iewerPrompt` and fresh w',
      'orker `bootstrapFor`**'
    ]
    const input = chunks.map((text, index) => makeEvent(index + 1, { type: 'text', text }))

    const grouped = groupTimelineEvents(input, 'gemini')

    expect(grouped).toEqual([
      makeEvent(1, {
        type: 'text',
        text: '### Changes\n1. **Accumulated steered attachments in `reviewerPrompt` and fresh worker `bootstrapFor`**'
      })
    ])
  })

  it('groups real Gemini fixture deltas while leaving parser events untouched', () => {
    const state: GeminiParseState = { sessionId: null, finalText: '', structured: null, isError: false }
    const parsed = readFileSync(join(__dirname, 'fixtures', 'gemini-stream.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .flatMap((line) => parseGeminiLine(JSON.parse(line), state))
      .map((event, index) => makeEvent(index + 1, event))

    const grouped = groupTimelineEvents(parsed, 'gemini')

    expect(parsed.filter((item) => item.event.type === 'text')).toHaveLength(2)
    expect(grouped.filter((item) => item.event.type === 'text')).toEqual([
      expect.objectContaining({
        event: { type: 'text', text: 'DONE' }
      })
    ])
  })

  it('preserves whitespace-only chunks and exact concatenation boundaries', () => {
    const input = [
      makeEvent(1, { type: 'text', text: '  ' }),
      makeEvent(2, { type: 'text', text: 'hello' }),
      makeEvent(3, { type: 'text', text: ' ' }),
      makeEvent(4, { type: 'text', text: 'world' }),
      makeEvent(5, { type: 'text', text: '\n\n' }),
      makeEvent(6, { type: 'text', text: '' }),
      makeEvent(7, { type: 'text', text: 'end' })
    ]

    const grouped = groupTimelineEvents(input, 'gemini')

    expect(grouped).toEqual([
      makeEvent(1, { type: 'text', text: '  hello world\n\nend' })
    ])
  })

  it('concatenates cursor streaming deltas and stops at a tool event', () => {
    const input = [
      ...['Hel', 'lo', ' world'].map((text, i) => makeEvent(i + 1, { type: 'text', text })),
      makeEvent(4, { type: 'tool', name: 'read', input: 'a.ts' }),
      makeEvent(5, { type: 'text', text: 'Do' }),
      makeEvent(6, { type: 'text', text: 'ne' })
    ]
    expect(groupTimelineEvents(input, 'cursor')).toEqual([
      makeEvent(1, { type: 'text', text: 'Hello world' }),
      makeEvent(4, { type: 'tool', name: 'read', input: 'a.ts' }),
      makeEvent(5, { type: 'text', text: 'Done' })
    ])
  })

  it('groups consecutive thinking chunks separately from text chunks', () => {
    const input = [
      makeEvent(10, { type: 'thinking', text: 'Plan ' }),
      makeEvent(11, { type: 'thinking', text: 'step 1' }),
      makeEvent(12, { type: 'text', text: 'Res' }),
      makeEvent(13, { type: 'text', text: 'ult' }),
      makeEvent(14, { type: 'thinking', text: 'Recheck' })
    ]

    const grouped = groupTimelineEvents(input, 'gemini')

    expect(grouped).toEqual([
      makeEvent(10, { type: 'thinking', text: 'Plan step 1' }),
      makeEvent(12, { type: 'text', text: 'Result' }),
      makeEvent(14, { type: 'thinking', text: 'Recheck' })
    ])
  })

  it('stops grouping at every non-matching event boundary and retains order', () => {
    const input = [
      makeEvent(1, { type: 'session', sessionId: 's1' }),
      makeEvent(2, { type: 'text', text: 'Part ' }),
      makeEvent(3, { type: 'text', text: 'one' }),
      makeEvent(4, { type: 'tool', name: 'read_file', input: 'a.ts' }),
      makeEvent(5, { type: 'tool_result', output: 'ok', isError: false }),
      makeEvent(6, { type: 'text', text: 'Part ' }),
      makeEvent(7, { type: 'text', text: 'two' }),
      makeEvent(8, { type: 'usage', inputTokens: 10, outputTokens: 5 }),
      makeEvent(9, { type: 'text', text: 'After usage' }),
      makeEvent(10, { type: 'system', text: 'Notice' }),
      makeEvent(11, { type: 'text', text: 'After system' }),
      makeEvent(12, { type: 'stderr', text: 'warn' }),
      makeEvent(13, { type: 'text', text: 'After stderr' }),
      makeEvent(14, { type: 'result', text: 'done', isError: false })
    ]

    const grouped = groupTimelineEvents(input, 'gemini')

    expect(grouped).toEqual([
      makeEvent(1, { type: 'session', sessionId: 's1' }),
      makeEvent(2, { type: 'text', text: 'Part one' }),
      makeEvent(4, { type: 'tool', name: 'read_file', input: 'a.ts' }),
      makeEvent(5, { type: 'tool_result', output: 'ok', isError: false }),
      makeEvent(6, { type: 'text', text: 'Part two' }),
      makeEvent(8, { type: 'usage', inputTokens: 10, outputTokens: 5 }),
      makeEvent(9, { type: 'text', text: 'After usage' }),
      makeEvent(10, { type: 'system', text: 'Notice' }),
      makeEvent(11, { type: 'text', text: 'After system' }),
      makeEvent(12, { type: 'stderr', text: 'warn' }),
      makeEvent(13, { type: 'text', text: 'After stderr' }),
      makeEvent(14, { type: 'result', text: 'done', isError: false })
    ])
  })

  it.each<Provider>(['claude', 'codex', 'openrouter'])('never concatenates messages for %s runs', (provider) => {
    const input = [
      makeEvent(1, { type: 'thinking', text: 'First thought' }),
      makeEvent(2, { type: 'thinking', text: 'Second thought' }),
      makeEvent(3, { type: 'text', text: 'First message' }),
      makeEvent(4, { type: 'text', text: 'Second message' })
    ]

    const grouped = groupTimelineEvents(input, provider)

    expect(grouped).toEqual(input)
    expect(grouped).toHaveLength(4)
  })

  it('keeps separate runs isolated when grouped per run', () => {
    const run1Events = [
      makeEvent(1, { type: 'text', text: 'Run 1 part A' }, 'run-1'),
      makeEvent(2, { type: 'text', text: ' + part B' }, 'run-1')
    ]
    const run2Events = [
      makeEvent(3, { type: 'text', text: 'Run 2 part A' }, 'run-2'),
      makeEvent(4, { type: 'text', text: ' + part B' }, 'run-2')
    ]

    expect(groupTimelineEvents(run1Events, 'gemini')).toEqual([
      makeEvent(1, { type: 'text', text: 'Run 1 part A + part B' }, 'run-1')
    ])
    expect(groupTimelineEvents(run2Events, 'gemini')).toEqual([
      makeEvent(3, { type: 'text', text: 'Run 2 part A + part B' }, 'run-2')
    ])
  })

  it('preserves the first event identity stably across incremental live updates', () => {
    const chunk1 = makeEvent(42, { type: 'text', text: '### Chan' }, 'run-live', 5000)
    const chunk2 = makeEvent(43, { type: 'text', text: 'ges\n' }, 'run-live', 5001)
    const chunk3 = makeEvent(44, { type: 'text', text: '1. **Acc' }, 'run-live', 5002)
    const chunk4 = makeEvent(45, { type: 'text', text: 'umulated**' }, 'run-live', 5003)

    const step1 = groupTimelineEvents([chunk1], 'gemini')
    const step2 = groupTimelineEvents([chunk1, chunk2], 'gemini')
    const step3 = groupTimelineEvents([chunk1, chunk2, chunk3, chunk4], 'gemini')

    expect(step1.map((e) => e.id)).toEqual([42])
    expect(step2.map((e) => e.id)).toEqual([42])
    expect(step3.map((e) => e.id)).toEqual([42])
    expect(step3[0]).toEqual({
      id: 42,
      runId: 'run-live',
      ts: 5000,
      event: { type: 'text', text: '### Changes\n1. **Accumulated**' }
    })
  })

  it('does not mutate source arrays or event objects', () => {
    const e1 = Object.freeze({
      id: 1,
      runId: 'run-1',
      ts: 100,
      event: Object.freeze({ type: 'text' as const, text: '### Chan' })
    })
    const e2 = Object.freeze({
      id: 2,
      runId: 'run-1',
      ts: 101,
      event: Object.freeze({ type: 'text' as const, text: 'ges' })
    })
    const input = Object.freeze([e1, e2])

    const grouped = groupTimelineEvents(input, 'gemini')

    expect(grouped).toHaveLength(1)
    expect(grouped[0]).not.toBe(e1)
    expect(grouped[0].event).not.toBe(e1.event)
    expect(e1.event.text).toBe('### Chan')
    expect(e2.event.text).toBe('ges')
  })

  it('renders grouped Markdown safely without raw delimiters, raw HTML, or file:// hrefs', async () => {
    const { Markdown } = await import('../src/renderer/src/components/Markdown')
    const grouped = groupTimelineEvents(
      [
        makeEvent(1, { type: 'text', text: '### Chan' }),
        makeEvent(2, { type: 'text', text: 'ges\n1. **Acc' }),
        makeEvent(3, { type: 'text', text: 'umulated** in `pipeline.ts`\n' }),
        makeEvent(4, { type: 'text', text: '- [safe](https://example.com) and [local](file:///tmp/a.ts)\n' }),
        makeEvent(5, { type: 'text', text: '<script>alert(1)</script>' })
      ],
      'gemini'
    )

    const text = grouped[0].event.type === 'text' ? grouped[0].event.text : ''
    const html = renderToStaticMarkup(createElement(Markdown, { className: 'markdown-compact', children: text }))

    expect(html).toContain('<h3>Changes</h3>')
    expect(html).toContain('<ol>')
    expect(html).toContain('<strong>Accumulated</strong>')
    expect(html).toContain('<code>pipeline.ts</code>')
    expect(html).toContain('href="https://example.com"')
    expect(html).not.toContain('href="file://')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('### Chan')
    expect(html).not.toContain('**Acc')
  })
})
