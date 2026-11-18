import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseClaudeLine, parseCodexLine, unwrapShell, type ClaudeParseState, type CodexParseState } from '../src/main/agents/parsers'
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
  it('flags rejected status only', () => {
    const s: ClaudeParseState = { sessionId: null, finalText: '', structured: null, isError: false }
    parseClaudeLine({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }, s)
    expect(s.rateLimited).toBeFalsy()
    parseClaudeLine({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }, s)
    expect(s.rateLimited).toBe(true)
  })
})
