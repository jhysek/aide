import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parseClaudeLine, parseCodexLine, parseCursorLine, parseGeminiLine, summarizeToolInput, unwrapShell, type ClaudeParseState, type CodexParseState, type GeminiParseState, type CursorParseState } from '../src/main/agents/parsers'
import type { AgentEvent } from '../src/shared/types'

const lines = (name: string) =>
  readFileSync(join(__dirname, 'fixtures', name), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))

describe('parseClaudeLine', () => {
  const state: ClaudeParseState = { sessionId: null, finalText: '', structured: null, isError: false }
  const events: AgentEvent[] = lines('claude-stream.jsonl').flatMap((o) => parseClaudeLine(o, state))

  it('captures the session id', () => {
    expect(state.sessionId).toBe('64f17008-c223-4fe0-a1a0-d2de29212303')
    expect(events[0]).toEqual({ type: 'session', sessionId: state.sessionId })
  })

  it('maps tool calls with a readable summary', () => {
    expect(events).toContainEqual({ type: 'tool', name: 'Write', input: '/tmp/project/hi.txt' })
    expect(events.some((e) => e.type === 'tool_result' && !e.isError)).toBe(true)
  })

  it('shows Claude MCP tool names as server.tool', () => {
    const output = parseClaudeLine({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__docs__search', input: { query: 'MCP' } }] } }, { sessionId: null, finalText: '', structured: null, isError: false })
    expect(output[0]).toMatchObject({ type: 'tool', name: 'docs.search' })
  })

  it('skips empty thinking and keeps assistant text', () => {
    expect(events.filter((e) => e.type === 'thinking')).toHaveLength(0)
    expect(events).toContainEqual({ type: 'text', text: 'DONE' })
  })

  it('reads the final result', () => {
    expect(state.finalText).toBe('DONE')
    expect(state.isError).toBe(false)
    expect(events.at(-1)).toEqual({ type: 'result', text: 'DONE', isError: false })
  })

  it('reads structured output', () => {
    const s: ClaudeParseState = { sessionId: null, finalText: '', structured: null, isError: false }
    parseClaudeLine({ type: 'result', result: '{}', is_error: false, structured_output: { verdict: 'approve' } }, s)
    expect(s.structured).toEqual({ verdict: 'approve' })
  })
})

describe('parseCodexLine', () => {
  const state: CodexParseState = { sessionId: null, finalText: '', isError: false }
  const events: AgentEvent[] = lines('codex-exec.jsonl').flatMap((o) => parseCodexLine(o, state))

  it('captures the thread id as session', () => {
    expect(state.sessionId).toBe('01a1e11b-29da-7690-a734-40e7c83ca1b0')
  })

  it('maps shell commands and their results', () => {
    const tool = events.find((e) => e.type === 'tool')
    expect(tool).toMatchObject({ type: 'tool', name: 'shell' })
    expect(events.some((e) => e.type === 'tool_result' && e.isError === false)).toBe(true)
  })

  it('uses the last agent message as the final text', () => {
    expect(state.finalText).toBe('DONE')
    expect(events.filter((e) => e.type === 'text')).toHaveLength(2)
  })

  it('reports usage and failures', () => {
    expect(events.some((e) => e.type === 'usage' && e.outputTokens === 60)).toBe(true)
    const s: CodexParseState = { sessionId: null, finalText: '', isError: false }
    const out = parseCodexLine({ type: 'turn.failed', error: { message: 'usage limit reached' } }, s)
    expect(s.isError).toBe(true)
    expect(out).toEqual([{ type: 'stderr', text: 'usage limit reached' }])
  })

  it('summarizes file changes', () => {
    const s: CodexParseState = { sessionId: null, finalText: '', isError: false }
    const out = parseCodexLine(
      { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'a.ts', kind: 'update' }, { path: 'b.ts', kind: 'add' }] } },
      s
    )
    expect(out).toEqual([{ type: 'tool', name: 'edit', input: 'update a.ts, add b.ts' }])
  })

  it.each(['image_generation', 'image_generation_call', 'image_gen'])('shows %s items as image tools', (type) => {
    const s: CodexParseState = { sessionId: null, finalText: '', isError: false }
    expect(parseCodexLine({ type: 'item.started', item: { type, prompt: 'Blue circle' } }, s))
      .toEqual([{ type: 'tool', name: 'image_gen', input: 'Blue circle' }])
    expect(parseCodexLine({ type: 'item.completed', item: { type, saved_path: 'assets/circle.png', result: 'base64 image data' } }, s))
      .toEqual([{ type: 'tool', name: 'image_gen', input: 'assets/circle.png' }])
    expect(parseCodexLine({ type: 'item.completed', item: { type, result: 'base64 image data', prompt: {} } }, s))
      .toEqual([{ type: 'tool', name: 'image_gen', input: '' }])
    expect(s.isError).toBe(false)
  })

  it('ignores unknown and empty stream items', () => {
    const s: CodexParseState = { sessionId: null, finalText: '', isError: false }
    for (const item of [undefined, null, {}, { type: 'future_image_tool', data: {} }]) {
      expect(parseCodexLine({ type: 'item.completed', item }, s)).toEqual([])
    }
    expect(parseCodexLine(null, s)).toEqual([])
    expect(s.isError).toBe(false)
  })

  it('treats a top-level provider error as failure even after an agent message', () => {
    const s: CodexParseState = { sessionId: null, finalText: '', isError: false }
    parseCodexLine({ type: 'item.completed', item: { type: 'agent_message', text: '{"reply":"ok","tasks":[]}' } }, s)
    parseCodexLine({ type: 'error', message: 'Authentication expired' }, s)
    expect(s.isError).toBe(true)
    expect(s.errorMessage).toBe('Authentication expired')
  })

  it('clears a recoverable reconnect error when the turn succeeds', () => {
    const s: CodexParseState = { sessionId: null, finalText: '', isError: false }
    parseCodexLine({ type: 'error', message: 'Reconnecting... 1/5' }, s)
    parseCodexLine({ type: 'item.completed', item: { type: 'agent_message', text: 'Recovered reply' } }, s)
    parseCodexLine({ type: 'turn.completed', usage: { output_tokens: 10 } }, s)
    expect(s.isError).toBe(false)
    expect(s.errorMessage).toBeUndefined()
    expect(s.finalText).toBe('Recovered reply')
  })

  it('preserves terminal turn failures even if a completion event follows', () => {
    const s: CodexParseState = { sessionId: null, finalText: '', isError: false }
    parseCodexLine({ type: 'error', message: 'Reconnecting... 5/5' }, s)
    parseCodexLine({ type: 'turn.failed', error: { message: 'Connection lost' } }, s)
    parseCodexLine({ type: 'turn.completed' }, s)
    expect(s.isError).toBe(true)
    expect(s.errorMessage).toBe('Connection lost')
  })
})

describe('unwrapShell', () => {
  it('strips the codex shell wrapper', () => {
    expect(unwrapShell(`/bin/zsh -lc 'git status --short && ls -la'`)).toBe('git status --short && ls -la')
    expect(unwrapShell(`/bin/zsh -lc "printf 'hello\\n' > codex.txt"`)).toBe(`printf 'hello\\n' > codex.txt`)
    expect(unwrapShell('ls -la')).toBe('ls -la')
  })
})

describe('rate_limit_event', () => {
  it('flags rejected status only and forwards rate_limit_info', () => {
    const onRateLimit = vi.fn()
    const s: ClaudeParseState = { sessionId: null, finalText: '', structured: null, isError: false, onRateLimit }
    const allowed = { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.25, resetsAt: 1794794400 }
    const rejected = { status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1795363200 }
    parseClaudeLine({ type: 'rate_limit_event', rate_limit_info: allowed }, s)
    expect(s.rateLimited).toBeFalsy()
    parseClaudeLine({ type: 'rate_limit_event', rate_limit_info: rejected }, s)
    expect(s.rateLimited).toBe(true)
    expect(onRateLimit).toHaveBeenNthCalledWith(1, allowed)
    expect(onRateLimit).toHaveBeenNthCalledWith(2, rejected)
  })
})

describe('parseGeminiLine', () => {
  const state: GeminiParseState = { sessionId: null, finalText: '', structured: null, isError: false }
  const events: AgentEvent[] = lines('gemini-stream.jsonl').flatMap((o) => parseGeminiLine(o, state))

  it('captures conversation_id from init', () => {
    expect(state.sessionId).toBe('731515c7-3b8f-4831-a50a-a5cac02d3898')
    expect(events[0]).toEqual({ type: 'session', sessionId: '731515c7-3b8f-4831-a50a-a5cac02d3898' })
  })

  it('maps tool step_update events', () => {
    expect(events).toContainEqual({ type: 'tool', name: 'write_to_file', input: '/tmp/project/hi.txt' })
    expect(events).toContainEqual({ type: 'tool_result', output: 'Wrote /tmp/project/hi.txt', isError: false })
  })

  it('accumulates agent_response text_delta into finalText', () => {
    expect(state.finalText).toBe('DONE')
    expect(events.filter((e) => e.type === 'text')).toEqual([
      { type: 'text', text: 'DO' },
      { type: 'text', text: 'NE' }
    ])
  })

  it('reports usage and final result', () => {
    expect(events).toContainEqual({ type: 'usage', inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, reasoningTokens: 0 })
    expect(state.isError).toBe(false)
    expect(state.resultEmitted).toBe(true)
    expect(events.at(-1)).toEqual({ type: 'result', text: 'DONE', isError: false })
  })

  it('reads structured_output and marks error results as failures', () => {
    const ok: GeminiParseState = { sessionId: null, finalText: '', structured: null, isError: false }
    parseGeminiLine({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '{"ok":true}', structured_output: { ok: true } } }, ok)
    expect(ok.structured).toEqual({ ok: true })
    expect(ok.isError).toBe(false)

    const err: GeminiParseState = { sessionId: null, finalText: '', structured: null, isError: false }
    const out = parseGeminiLine({ event: 'result', result: { conversation_id: 'c2', status: 'ERROR', response: '', error: 'RESOURCE_EXHAUSTED: Quota exceeded' } }, err)
    expect(err.isError).toBe(true)
    expect(err.errorMessage).toBe('RESOURCE_EXHAUSTED: Quota exceeded')
    expect(out.at(-1)).toEqual({ type: 'result', text: '', isError: true })
  })

  it('maps tool step errors', () => {
    const s: GeminiParseState = { sessionId: null, finalText: '', structured: null, isError: false }
    const out = parseGeminiLine({
      event: 'step_update',
      step_update: { step_index: 2, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' }, error: { type: 'TOOL_ERROR', message: 'denied' } } }
    }, s)
    expect(out).toContainEqual({ type: 'tool', name: 'run_command', input: 'ls' })
    expect(out).toContainEqual({ type: 'tool_result', output: 'denied', isError: true })
  })

  it('summarizes agy PascalCase tool parameters and emits thinking_delta', () => {
    expect(summarizeToolInput('run_command', { CommandLine: 'rg -n foo src/' })).toBe('rg -n foo src/')
    expect(summarizeToolInput('read_file', { Path: '/tmp/project/a.ts' })).toBe('/tmp/project/a.ts')
    expect(summarizeToolInput('write_file', { Path: '/tmp/project/b.ts' })).toBe('/tmp/project/b.ts')
    expect(summarizeToolInput('edit_file', { Path: '/tmp/project/c.ts' })).toBe('/tmp/project/c.ts')

    const s: GeminiParseState = { sessionId: null, finalText: '', structured: null, isError: false }
    const events = parseGeminiLine({
      event: 'step_update',
      step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', thinking_delta: 'Let me check...', text_delta: 'Answer' }
    }, s)
    expect(events).toEqual([
      { type: 'thinking', text: 'Let me check...' },
      { type: 'text', text: 'Answer' }
    ])
  })

  it('marks result with denied_actions and empty output as an error', () => {
    const s: GeminiParseState = { sessionId: null, finalText: '', structured: null, isError: false }
    const out = parseGeminiLine({
      event: 'result',
      result: { conversation_id: 'c3', status: 'SUCCESS', response: '', denied_actions: [{ action: 'run_command', display_name: 'Run command' }] }
    }, s)
    expect(s.isError).toBe(true)
    expect(s.errorMessage).toContain('run_command')
    expect(out.at(-1)).toEqual({ type: 'result', text: '', isError: true })
  })
})

describe('parseCursorLine', () => {
  const fresh = (): CursorParseState => ({ sessionId: null, finalText: '', streamedText: '', structured: null, isError: false })
  const asst = (text: string, extra: object = {}) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] }, ...extra })

  it('emits session on system init', () => {
    const s = fresh()
    expect(parseCursorLine({ type: 'system', subtype: 'init', session_id: 'abc' }, s)).toEqual([{ type: 'session', sessionId: 'abc' }])
    expect(s.sessionId).toBe('abc')
  })

  it('appends streaming deltas and skips pre-tool and end-of-turn flushes', () => {
    const s = fresh()
    expect(parseCursorLine(asst('Hel', { timestamp_ms: 1 }), s)).toEqual([{ type: 'text', text: 'Hel' }])
    expect(parseCursorLine(asst('lo', { timestamp_ms: 2 }), s)).toEqual([{ type: 'text', text: 'lo' }])
    expect(parseCursorLine(asst('Hello', { timestamp_ms: 3, model_call_id: 'm1' }), s)).toEqual([])
    expect(parseCursorLine(asst('Hello'), s)).toEqual([])
    expect(s.streamedText).toBe('Hello')
  })

  it('uses a complete assistant message when not streaming', () => {
    const s = fresh()
    expect(parseCursorLine(asst('Full answer'), s)).toEqual([{ type: 'text', text: 'Full answer' }])
    expect(s.finalText).toBe('Full answer')
  })

  it('emits tool then tool_result for started+completed', () => {
    const s = fresh()
    const tc = { readToolCall: { args: { path: 'a.ts' }, result: { success: { content: 'file body' } } } }
    const started = parseCursorLine({ type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'a.ts' } } } }, s)
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject({ type: 'tool', name: 'read' })
    const done = parseCursorLine({ type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: tc }, s)
    expect(done).toEqual([{ type: 'tool_result', output: 'file body', isError: false }])
  })

  it('supports the function variant with JSON string arguments', () => {
    const out = parseCursorLine({ type: 'tool_call', subtype: 'started', call_id: 'f1', tool_call: { function: { name: 'read', arguments: '{"path":"b.ts"}' } } }, fresh())
    expect(out[0]).toMatchObject({ type: 'tool', name: 'read' })
  })

  it('emits the tool event once when completed arrives without started', () => {
    const out = parseCursorLine({ type: 'tool_call', subtype: 'completed', call_id: 'x', tool_call: { readToolCall: { args: { path: 'a' }, result: { success: { content: 'ok' } } } } }, fresh())
    expect(out.map((e) => e.type)).toEqual(['tool', 'tool_result'])
  })

  it('marks an error result as tool_result isError', () => {
    const out = parseCursorLine({ type: 'tool_call', subtype: 'completed', call_id: 'e', tool_call: { readToolCall: { args: { path: 'a' }, result: { error: 'denied' } } } }, fresh())
    expect(out.at(-1)).toMatchObject({ type: 'tool_result', isError: true })
  })

  it('sets finalText from a success result and falls back to streamedText', () => {
    const s = fresh()
    const out = parseCursorLine({ type: 'result', subtype: 'success', result: 'done' }, s)
    expect(s.finalText).toBe('done')
    expect(s.isError).toBe(false)
    expect(out.at(-1)).toEqual({ type: 'result', text: 'done', isError: false })
    const s2 = fresh()
    s2.streamedText = 'streamed'
    parseCursorLine({ type: 'result', subtype: 'success' }, s2)
    expect(s2.finalText).toBe('streamed')
  })

  it('sets isError for is_error or non-success subtype', () => {
    const a = fresh()
    parseCursorLine({ type: 'result', subtype: 'success', is_error: true, result: 'x' }, a)
    expect(a.isError).toBe(true)
    const b = fresh()
    parseCursorLine({ type: 'result', subtype: 'error', result: 'x' }, b)
    expect(b.isError).toBe(true)
  })

  it('emits usage from result', () => {
    const out = parseCursorLine({ type: 'result', subtype: 'success', result: 'x', usage: { inputTokens: 10, outputTokens: 5 } }, fresh())
    expect(out.find((e) => e.type === 'usage')).toMatchObject({ type: 'usage', inputTokens: 10, outputTokens: 5 })
  })
})

describe('re-sent tool events', () => {
  const base = () => ({ sessionId: null, finalText: '', structured: null, isError: false })
  const types = (events: AgentEvent[]) => events.map((e) => e.type)

  it('Claude: emits a repeated tool_use id and tool_use_id once, and keeps id-less blocks', () => {
    const s: ClaudeParseState = base()
    const use = (id?: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'a.ts' } }] } })
    const result = (id?: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'body' }] } })
    const events = [use('t1'), use('t1'), result('t1'), result('t1')].flatMap((o) => parseClaudeLine(o, s))
    expect(types(events)).toEqual(['tool', 'tool_result'])
    expect(types([use(), use(), result(), result()].flatMap((o) => parseClaudeLine(o, s)))).toEqual(['tool', 'tool', 'tool_result', 'tool_result'])
  })

  it('Codex: emits one tool row and one result row per item.id', () => {
    const s: CodexParseState = { sessionId: null, finalText: '', isError: false }
    const twice = (item: object) =>
      ['item.started', 'item.started', 'item.completed', 'item.completed'].flatMap((type) => parseCodexLine({ type, item }, s))
    expect(types(twice({ id: 'i1', type: 'command_execution', command: 'cat a.ts', aggregated_output: 'body', exit_code: 0 }))).toEqual(['tool', 'tool_result'])
    expect(types(twice({ id: 'i2', type: 'mcp_tool_call', server: 'docs', tool: 'read' }))).toEqual(['tool'])
    expect(types(twice({ id: 'i3', type: 'file_change', changes: [{ kind: 'update', path: 'a.ts' }] }))).toEqual(['tool'])
    expect(types(twice({ id: 'i4', type: 'web_search', query: 'q' }))).toEqual(['tool'])
    expect(types(twice({ id: 'i5', type: 'image_generation', prompt: 'p' }))).toEqual(['tool'])
  })

  it('Gemini: emits one tool and one tool_result per step_index', () => {
    const s: GeminiParseState = base()
    const events = ['ACTIVE', 'ACTIVE', 'ACTIVE', 'DONE', 'DONE', 'ERROR', 'ACTIVE'].flatMap((state) =>
      parseGeminiLine({ event: 'step_update', step_update: { step_index: 4, state, step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: 'a.ts' }, output: 'body' } } }, s)
    )
    expect(types(events)).toEqual(['tool', 'tool_result'])
  })

  it('Cursor: emits one tool and one tool_result per call_id', () => {
    const s: CursorParseState = { ...base(), streamedText: '' }
    const events = ['started', 'started', 'completed', 'completed', 'started'].flatMap((subtype) =>
      parseCursorLine({ type: 'tool_call', subtype, call_id: 'c1', tool_call: { readToolCall: { args: { path: 'a.ts' }, result: { success: { content: 'body' } } } } }, s)
    )
    expect(types(events)).toEqual(['tool', 'tool_result'])
  })

  it('keeps two calls with different ids that read the same file', () => {
    const claude: ClaudeParseState = base()
    const codex: CodexParseState = { sessionId: null, finalText: '', isError: false }
    const gemini: GeminiParseState = base()
    const cursor: CursorParseState = { ...base(), streamedText: '' }
    const runs: AgentEvent[][] = [
      ['t1', 't2'].flatMap((id) => [
        ...parseClaudeLine({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'a.ts' } }] } }, claude),
        ...parseClaudeLine({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'body' }] } }, claude)
      ]),
      ['i1', 'i2'].flatMap((id) =>
        ['item.started', 'item.completed'].flatMap((type) => parseCodexLine({ type, item: { id, type: 'command_execution', command: 'cat a.ts', aggregated_output: 'body' } }, codex))
      ),
      [1, 2].flatMap((step_index) =>
        ['ACTIVE', 'DONE'].flatMap((state) => parseGeminiLine({ event: 'step_update', step_update: { step_index, state, step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: 'a.ts' }, output: 'body' } } }, gemini))
      ),
      ['c1', 'c2'].flatMap((call_id) =>
        ['started', 'completed'].flatMap((subtype) => parseCursorLine({ type: 'tool_call', subtype, call_id, tool_call: { readToolCall: { args: { path: 'a.ts' } } } }, cursor))
      )
    ]
    for (const events of runs) expect(types(events)).toEqual(['tool', 'tool_result', 'tool', 'tool_result'])
  })
})
