import type { AgentEvent } from '@shared/types'
import { normalizeUsage } from '@shared/agentUsage'

const MAX_OUTPUT = 4000

function clip(s: string, n = MAX_OUTPUT): string {
  return s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more chars)` : s
}

/** Short one-line description of a tool call (Claude Code or Antigravity CLI). */
export function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const i = input as Record<string, unknown>
  const pick = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : undefined)
  const s =
    ((name === 'Bash' || name === 'run_command') && (pick('CommandLine') || pick('command'))) ||
    pick('file_path') ||
    pick('path') ||
    pick('Path') ||
    pick('TargetFile') ||
    pick('AbsolutePath') ||
    pick('pattern') ||
    pick('url') ||
    pick('Url') ||
    pick('query') ||
    pick('Query') ||
    pick('description') ||
    JSON.stringify(i)
  return clip(s, 400)
}

function stringifyContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : ''))
      .join('\n')
  }
  return content == null ? '' : JSON.stringify(content)
}

/** Structured (schema) output as JSON text, so it reaches the result event when the agent's text is empty. */
function structuredText(structured: unknown): string {
  return structured != null && typeof structured === 'object' ? JSON.stringify(structured) : ''
}

/** True when this provider-native call id was already recorded; records it otherwise. Events without an id never count as repeats. */
function isRepeat(seen: Set<string>, id: unknown): boolean {
  if (typeof id !== 'string' || !id) return false
  if (seen.has(id)) return true
  seen.add(id)
  return false
}

export interface ClaudeParseState {
  sessionId: string | null
  finalText: string
  structured: unknown
  isError: boolean
  rateLimited?: boolean
  onRateLimit?: (info: unknown) => void
  seenToolIds?: Set<string>
  seenResultIds?: Set<string>
}

/** Maps one line of `claude -p --output-format stream-json --verbose` to normalized events. */
export function parseClaudeLine(obj: any, state: ClaudeParseState): AgentEvent[] {
  const out: AgentEvent[] = []
  switch (obj?.type) {
    case 'system':
      if (obj.subtype === 'init' && obj.session_id) {
        state.sessionId = obj.session_id
        out.push({ type: 'session', sessionId: obj.session_id })
      }
      break
    case 'assistant':
      for (const block of obj.message?.content ?? []) {
        if (block.type === 'text' && block.text?.trim()) out.push({ type: 'text', text: block.text })
        else if (block.type === 'thinking' && block.thinking?.trim()) out.push({ type: 'thinking', text: block.thinking })
        else if (block.type === 'tool_use' && !isRepeat((state.seenToolIds ??= new Set()), block.id)) {
          out.push({ type: 'tool', name: String(block.name).replace(/^mcp__(.+?)__(.+)$/, '$1.$2'), input: summarizeToolInput(block.name, block.input) })
        }
      }
      break
    case 'user':
      for (const block of obj.message?.content ?? []) {
        if (block.type === 'tool_result' && !isRepeat((state.seenResultIds ??= new Set()), block.tool_use_id)) {
          out.push({ type: 'tool_result', output: clip(stringifyContent(block.content)), isError: !!block.is_error })
        }
      }
      break
    case 'rate_limit_event':
      if (obj.rate_limit_info?.status === 'rejected') state.rateLimited = true
      if (obj.rate_limit_info !== undefined) state.onRateLimit?.(obj.rate_limit_info)
      break
    case 'result': {
      state.finalText = typeof obj.result === 'string' ? obj.result : ''
      state.structured = obj.structured_output ?? null
      state.isError = !!obj.is_error
      out.push(normalizeUsage('claude', obj.usage, obj.total_cost_usd))
      out.push({ type: 'result', text: state.finalText || structuredText(state.structured), isError: state.isError })
      break
    }
  }
  return out
}

/** Codex wraps every command as `/bin/zsh -lc '<cmd>'`; show just the command. */
export function unwrapShell(command: string): string {
  const m = command.match(/^\/bin\/(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/)
  if (!m) return command
  return m[1] === "'" ? m[2].replace(/'"'"'/g, "'") : m[2].replace(/\\(["\\$`])/g, '$1')
}

export interface CodexParseState {
  sessionId: string | null
  finalText: string
  isError: boolean
  errorMessage?: string
  turnFailed?: boolean
  startedTools?: Set<string>
  finishedTools?: Set<string>
}

/** Maps one line of `codex exec --json` to normalized events. */
export function parseCodexLine(obj: any, state: CodexParseState): AgentEvent[] {
  const out: AgentEvent[] = []
  const item = obj?.item
  if ((obj?.type === 'item.started' || obj?.type === 'item.completed') &&
      ['image_generation', 'image_generation_call', 'image_gen'].includes(item?.type)) {
    // Some CLI versions omit native image tool events entirely. Never expose image/base64 data.
    const input = [item.saved_path, item.output_path, item.path, item.prompt, item.revised_prompt].find((v) => typeof v === 'string') ?? ''
    if (isRepeat((state.startedTools ??= new Set()), item.id)) return []
    return [{ type: 'tool', name: 'image_gen', input: clip(input, 400) }]
  }
  switch (obj?.type) {
    case 'thread.started':
      if (obj.thread_id) {
        state.sessionId = obj.thread_id
        out.push({ type: 'session', sessionId: obj.thread_id })
      }
      break
    case 'item.started':
      if (['command_execution', 'mcp_tool_call'].includes(item?.type) && isRepeat((state.startedTools ??= new Set()), item.id)) break
      if (item?.type === 'command_execution') out.push({ type: 'tool', name: 'shell', input: clip(unwrapShell(item.command ?? ''), 400) })
      else if (item?.type === 'mcp_tool_call') out.push({ type: 'tool', name: `${item.server}.${item.tool}`, input: '' })
      break
    case 'item.completed':
      if (['command_execution', 'file_change', 'web_search'].includes(item?.type) && isRepeat((state.finishedTools ??= new Set()), item.id)) break
      switch (item?.type) {
        case 'agent_message':
          if (item.text?.trim()) {
            state.finalText = item.text
            out.push({ type: 'text', text: item.text })
          }
          break
        case 'reasoning':
          if (item.text?.trim()) out.push({ type: 'thinking', text: item.text })
          break
        case 'command_execution':
          out.push({
            type: 'tool_result',
            output: clip(item.aggregated_output ?? ''),
            isError: typeof item.exit_code === 'number' && item.exit_code !== 0
          })
          break
        case 'file_change':
          out.push({
            type: 'tool',
            name: 'edit',
            input: (item.changes ?? []).map((c: any) => `${c.kind} ${c.path}`).join(', ')
          })
          break
        case 'web_search':
          out.push({ type: 'tool', name: 'web_search', input: item.query ?? '' })
          break
        case 'todo_list':
          out.push({
            type: 'system',
            text: (item.items ?? []).map((t: any) => `${t.completed ? '✓' : '○'} ${t.text}`).join('\n')
          })
          break
        case 'error':
          out.push({ type: 'stderr', text: item.message ?? 'error' })
          break
      }
      break
    case 'turn.completed':
      // Top-level errors can report reconnect attempts that subsequently recover.
      if (!state.turnFailed) {
        state.isError = false
        delete state.errorMessage
      }
      out.push(normalizeUsage('codex', obj.usage))
      break
    case 'turn.failed':
      state.turnFailed = true
      state.isError = true
      state.errorMessage = obj.error?.message ?? 'Turn failed'
      out.push({ type: 'stderr', text: state.errorMessage! })
      break
    case 'error':
      state.isError = true
      state.errorMessage = obj.message ?? 'error'
      out.push({ type: 'stderr', text: state.errorMessage! })
      break
  }
  return out
}

export interface GeminiParseState {
  sessionId: string | null
  finalText: string
  structured: unknown
  isError: boolean
  errorMessage?: string
  resultEmitted?: boolean
  startedTools?: Set<number>
  finishedTools?: Set<number>
}

/** Maps one line of `agy --output-format stream-json` (verified with agy 1.5.13) to normalized events. */
export function parseGeminiLine(obj: any, state: GeminiParseState): AgentEvent[] {
  const out: AgentEvent[] = []
  switch (obj?.event) {
    case 'init': {
      const id = typeof obj.conversation_id === 'string' && obj.conversation_id ? obj.conversation_id : null
      if (id) {
        state.sessionId = id
        out.push({ type: 'session', sessionId: id })
      }
      break
    }
    case 'step_update': {
      const u = obj.step_update
      if (!u || typeof u !== 'object') break
      if (u.step_type === 'agent_response') {
        if (typeof u.thinking_delta === 'string' && u.thinking_delta.length > 0) {
          out.push({ type: 'thinking', text: u.thinking_delta })
        }
        if (typeof u.text_delta === 'string' && u.text_delta.length > 0) {
          state.finalText += u.text_delta
          out.push({ type: 'text', text: u.text_delta })
        }
      } else if (u.step_type === 'tool') {
        const name = String(u.tool_name || u.tool_info?.name || 'tool')
        const idx = typeof u.step_index === 'number' ? u.step_index : -1
        const done = u.state === 'DONE' || u.state === 'ERROR'
        if (!done && u.state !== 'ACTIVE') break
        const started = (state.startedTools ??= new Set())
        // Without a step_index, updates can't be correlated: every ACTIVE and every final update adds a row.
        if (idx < 0 || !started.has(idx)) {
          if (idx >= 0) started.add(idx)
          out.push({ type: 'tool', name, input: summarizeToolInput(name, u.tool_info?.parameters) })
        }
        if (done) {
          const finished = (state.finishedTools ??= new Set())
          if (finished.has(idx)) break
          if (idx >= 0) finished.add(idx)
          const isError = u.state === 'ERROR' || !!u.tool_info?.error
          const output =
            typeof u.tool_info?.output === 'string'
              ? u.tool_info.output
              : typeof u.tool_info?.error?.message === 'string'
                ? u.tool_info.error.message
                : stringifyContent(u.tool_info?.output)
          out.push({ type: 'tool_result', output: clip(output), isError })
        }
      }
      break
    }
    case 'result': {
      const r = obj.result
      if (!r || typeof r !== 'object') break
      if (!state.sessionId && typeof r.conversation_id === 'string' && r.conversation_id) {
        state.sessionId = r.conversation_id
        out.push({ type: 'session', sessionId: r.conversation_id })
      }
      if (typeof r.response === 'string' && r.response) state.finalText = r.response
      state.structured = r.structured_output ?? null
      if (r.usage && typeof r.usage === 'object') {
        out.push(normalizeUsage('gemini', r.usage))
      }
      if (r.status && r.status !== 'SUCCESS') {
        state.isError = true
        const msg = typeof r.error === 'string' && r.error ? r.error : `agy finished with status ${r.status}`
        state.errorMessage = msg
      } else if (typeof r.error === 'string' && r.error) {
        state.isError = true
        state.errorMessage = r.error
      } else if (Array.isArray(r.denied_actions) && r.denied_actions.length > 0 && !state.finalText && state.structured == null) {
        state.isError = true
        const actions = r.denied_actions
          .map((a: any) => (typeof a?.action === 'string' ? a.action : typeof a?.display_name === 'string' ? a.display_name : ''))
          .filter(Boolean)
          .join(', ')
        state.errorMessage = actions
          ? `Tool permission denied in headless mode: ${actions}`
          : 'Tool permission denied in headless mode'
      }
      state.resultEmitted = true
      out.push({ type: 'result', text: state.finalText || structuredText(state.structured), isError: state.isError })
      break
    }
  }
  return out
}

export interface CursorParseState {
  sessionId: string | null
  finalText: string
  /** Accumulated streaming deltas when `--stream-partial-output` is on. */
  streamedText: string
  structured: unknown
  isError: boolean
  errorMessage?: string
  rateLimited?: boolean
  resultEmitted?: boolean
  startedTools?: Set<string>
  finishedTools?: Set<string>
}

function cursorToolEntry(toolCall: Record<string, unknown> | null | undefined): { name: string; args: unknown; result?: unknown } | null {
  if (!toolCall || typeof toolCall !== 'object') return null
  for (const [key, value] of Object.entries(toolCall)) {
    if (!value || typeof value !== 'object') continue
    const v = value as Record<string, unknown>
    if (key === 'function' && typeof v.name === 'string') {
      let args: unknown = v.arguments
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { /* keep string */ }
      }
      return { name: v.name, args, result: v.result }
    }
    const name = key.replace(/ToolCall$/, '') || key
    return { name, args: v.args, result: v.result }
  }
  return null
}

/** Maps one line of `cursor-agent -p --output-format stream-json` to normalized events. */
export function parseCursorLine(obj: any, state: CursorParseState): AgentEvent[] {
  const out: AgentEvent[] = []
  switch (obj?.type) {
    case 'system':
      if (obj.subtype === 'init' && typeof obj.session_id === 'string' && obj.session_id) {
        state.sessionId = obj.session_id
        out.push({ type: 'session', sessionId: obj.session_id })
      }
      break
    case 'thinking':
      if (obj.subtype === 'delta' && typeof obj.text === 'string' && obj.text) {
        out.push({ type: 'thinking', text: obj.text })
      }
      break
    case 'assistant': {
      // With --stream-partial-output: only timestamp_ms present (no model_call_id) is new text.
      // Without partial streaming, take complete assistant messages (no timestamp_ms).
      const streaming = typeof obj.timestamp_ms === 'number'
      const duplicate = streaming && obj.model_call_id != null
      const finalFlush = !streaming && state.streamedText.length > 0
      if (duplicate || finalFlush) break
      const text = stringifyContent(obj.message?.content)
      if (!text) break
      if (streaming) {
        state.streamedText += text
        out.push({ type: 'text', text })
      } else {
        state.finalText = text
        out.push({ type: 'text', text })
      }
      break
    }
    case 'tool_call': {
      const entry = cursorToolEntry(obj.tool_call)
      if (!entry) break
      const callId = typeof obj.call_id === 'string' ? obj.call_id : ''
      const started = (state.startedTools ??= new Set())
      if (obj.subtype === 'started') {
        if (callId && started.has(callId)) break
        if (callId) started.add(callId)
        out.push({ type: 'tool', name: entry.name, input: summarizeToolInput(entry.name, entry.args) })
      } else if (obj.subtype === 'completed') {
        if (isRepeat((state.finishedTools ??= new Set()), callId)) break
        if (callId && !started.has(callId)) {
          started.add(callId)
          out.push({ type: 'tool', name: entry.name, input: summarizeToolInput(entry.name, entry.args) })
        }
        const success = entry.result && typeof entry.result === 'object' ? (entry.result as any).success : undefined
        const failure = entry.result && typeof entry.result === 'object' ? (entry.result as any).error ?? (entry.result as any).failure : undefined
        const output = success != null
          ? (typeof success === 'string' ? success : stringifyContent(success.content ?? success))
          : failure != null
            ? (typeof failure === 'string' ? failure : stringifyContent(failure))
            : stringifyContent(entry.result)
        out.push({ type: 'tool_result', output: clip(output), isError: failure != null })
      }
      break
    }
    case 'result': {
      if (typeof obj.session_id === 'string' && obj.session_id && !state.sessionId) {
        state.sessionId = obj.session_id
        out.push({ type: 'session', sessionId: obj.session_id })
      }
      if (typeof obj.result === 'string') state.finalText = obj.result
      else if (!state.finalText && state.streamedText) state.finalText = state.streamedText
      state.isError = !!obj.is_error || (typeof obj.subtype === 'string' && obj.subtype !== 'success')
      if (typeof obj.error === 'string' && obj.error) state.errorMessage = obj.error
      if (obj.usage && typeof obj.usage === 'object') out.push(normalizeUsage('cursor', obj.usage))
      state.resultEmitted = true
      out.push({ type: 'result', text: state.finalText || structuredText(state.structured), isError: state.isError })
      break
    }
  }
  return out
}
