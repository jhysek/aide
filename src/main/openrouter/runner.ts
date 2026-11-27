import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { AGENT_TOOLS_SERVER } from '@shared/agentTools'
import type { OpenRouterModelMetadata } from '@shared/openrouter'
import type { AgentEvent } from '@shared/types'
import { summarizeToolInput } from '../agents/parsers'
import type { AgentResult, AgentRunOptions } from '../agents/types'
import { getDb } from '../db'
import { withBrowserImagePolicy } from '../mcp/inject'
import { openRouterClient, OpenRouterClient, OpenRouterHttpError } from './client'
import { OpenRouterRefusal } from './ledger'
import { filterPermittedMcpServers, OpenRouterMcpHub, type OpenRouterFunctionTool } from './mcpClient'
import { BuiltinToolSuite } from './tools'

const SESSION_PREFIX = 'openrouter:'
const MAX_SESSION_BYTES = 4 * 1024 * 1024
const MAX_EVENT_TOOL_OUTPUT = 4_000
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

function clip(s: string, n = MAX_EVENT_TOOL_OUTPUT): string {
  return s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more chars)` : s
}

function detectImageMime(path: string, bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return EXT_TO_MIME[extname(path).toLowerCase()] ?? null
}

function loadUserContent(prompt: string, imagePaths?: string[]): string | Record<string, any>[] {
  if (!imagePaths?.length) return prompt
  if (imagePaths.length > 10) throw Error('At most 10 images are supported per request.')
  const parts: Record<string, any>[] = [{ type: 'text', text: prompt }]
  for (const imgPath of imagePaths) {
    if (!existsSync(imgPath) || !lstatSync(imgPath).isFile()) throw Error(`Attached image not found: ${imgPath}`)
    const bytes = readFileSync(imgPath)
    if (bytes.length > MAX_IMAGE_BYTES) throw Error(`Attached image exceeds 10 MiB: ${imgPath}`)
    const mime = detectImageMime(imgPath, bytes)
    if (!mime) throw Error(`Unsupported image format: ${imgPath}`)
    parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } })
  }
  return parts
}

function isStrictJsonSchema(node: unknown): boolean {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false
  const obj = node as Record<string, unknown>
  if ('oneOf' in obj || 'patternProperties' in obj || 'dependencies' in obj || 'not' in obj) return false
  if (obj.type === 'object' || obj.properties !== undefined) {
    if (obj.additionalProperties !== false) return false
    const props = obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
      ? (obj.properties as Record<string, unknown>)
      : {}
    const propKeys = Object.keys(props)
    const req = Array.isArray(obj.required) ? obj.required : []
    if (propKeys.some((k) => !req.includes(k))) return false
    for (const v of Object.values(props)) {
      if (!isStrictJsonSchema(v)) return false
    }
  }
  if (obj.items !== undefined) {
    if (Array.isArray(obj.items)) {
      if (!obj.items.every(isStrictJsonSchema)) return false
    } else if (!isStrictJsonSchema(obj.items)) {
      return false
    }
  }
  for (const key of ['anyOf', 'allOf'] as const) {
    if (Array.isArray(obj[key]) && !(obj[key] as unknown[]).every(isStrictJsonSchema)) return false
  }
  return true
}

function buildResponseFormat(schema: Record<string, unknown>): Record<string, any> {
  return {
    type: 'json_schema',
    json_schema: {
      name: 'aide_response',
      strict: isStrictJsonSchema(schema),
      schema
    }
  }
}

export function parseStructuredJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return null
  try { return JSON.parse(trimmed) } catch { /* try single markdown code fence */ }
  const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/)
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()) } catch { /* ignore */ }
  }
  return null
}

/**
 * Ensures message history is valid for `/api/v1/chat/completions`:
 * - No orphaned `role: 'tool'` messages without a preceding `assistant` `tool_calls` message.
 * - Every `assistant` `tool_calls` entry has a matching `role: 'tool'` result immediately following it.
 */
export function sanitizeMessagesForChat(messages: Record<string, any>[]): Record<string, any>[] {
  const out: Record<string, any>[] = []
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]
    if (!msg || typeof msg !== 'object') { i++; continue }
    if (msg.role === 'tool') {
      // Orphaned tool message with no preceding assistant tool_calls.
      i++
      continue
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = msg.tool_calls
        .map((tc: any) => (typeof tc?.id === 'string' ? tc.id : ''))
        .filter(Boolean)
      const expectedSet = new Set(expectedIds)
      const matchedTools: Record<string, any>[] = []
      const seenIds = new Set<string>()
      let j = i + 1
      while (j < messages.length && messages[j]?.role === 'tool') {
        const toolMsg = messages[j]
        if (typeof toolMsg.tool_call_id === 'string' && expectedSet.has(toolMsg.tool_call_id) && !seenIds.has(toolMsg.tool_call_id)) {
          seenIds.add(toolMsg.tool_call_id)
          matchedTools.push(toolMsg)
        }
        j++
      }
      if (seenIds.size === 0) {
        // No tools ran before interruption: strip dangling tool_calls (or drop empty assistant message).
        if (typeof msg.content === 'string' && msg.content.trim()) {
          const clean = { ...msg }
          delete clean.tool_calls
          out.push(clean)
        }
      } else {
        out.push(msg, ...matchedTools)
        for (const callId of expectedIds) {
          if (!seenIds.has(callId)) {
            out.push({ role: 'tool', tool_call_id: callId, content: 'Tool execution was interrupted before completion.' })
          }
        }
      }
      i = j
      continue
    }
    out.push(msg)
    i++
  }
  return out
}

/**
 * Enforces OpenRouter's hard 10-image limit cumulatively across all messages in history by
 * replacing the oldest `image_url` parts with text placeholders.
 */
export function enforceCumulativeImageLimit(messages: Record<string, any>[], maxImages = 10): void {
  let total = 0
  for (const m of messages) {
    if (!Array.isArray(m?.content)) continue
    for (const part of m.content) {
      if (part?.type === 'image_url') total++
    }
  }
  if (total <= maxImages) return
  let toDrop = total - maxImages
  for (const m of messages) {
    if (toDrop <= 0) break
    if (!Array.isArray(m?.content)) continue
    m.content = m.content.map((part: any) => {
      if (toDrop > 0 && part?.type === 'image_url') {
        toDrop--
        return { type: 'text', text: '[earlier image omitted to stay within 10-image limit]' }
      }
      return part
    })
  }
}

function loadResumedSession(resumeSessionId: string, model: string): { rawId: string; messages: Record<string, any>[] } {
  if (!resumeSessionId.startsWith(SESSION_PREFIX)) {
    throw Error('Cannot reuse another provider’s session for OpenRouter. Start a new turn.')
  }
  const rawId = resumeSessionId.slice(SESSION_PREFIX.length)
  const row = getDb().$client
    .prepare('SELECT model, messages FROM openrouter_sessions WHERE id = ?')
    .get(rawId) as { model: string; messages: string | null } | undefined
  if (!row || row.model !== model || !row.messages) {
    throw Error('This OpenRouter session belongs to a different model or is unavailable. Start a new turn.')
  }
  let messages: unknown
  try { messages = JSON.parse(row.messages) } catch { messages = null }
  if (!Array.isArray(messages) || !messages.length) {
    throw Error('This OpenRouter session belongs to a different model or is unavailable. Start a new turn.')
  }
  const sanitized = sanitizeMessagesForChat(messages as Record<string, any>[])
  if (!sanitized.length) {
    throw Error('This OpenRouter session belongs to a different model or is unavailable. Start a new turn.')
  }
  return { rawId, messages: sanitized }
}

export function compactMessagesForStorage(messages: Record<string, any>[], maxBytes = MAX_SESSION_BYTES): string {
  const sanitized = sanitizeMessagesForChat(messages)
  let serialized = JSON.stringify(sanitized)
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return serialized

  // First pass: strip base64 images from older messages so text context stays intact.
  const copy = structuredClone(sanitized)
  for (let i = 0; i < copy.length; i++) {
    const m = copy[i]
    if (Array.isArray(m.content)) {
      m.content = m.content.map((part: any) =>
        part?.type === 'image_url' ? { type: 'text', text: '[image omitted from saved history]' } : part
      )
    }
  }
  serialized = JSON.stringify(copy)
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return serialized

  // Second pass: drop oldest non-system message groups atomically so an assistant(tool_calls)
  // message and its trailing role:'tool' responses are always removed together.
  const start = copy[0]?.role === 'system' ? 1 : 0
  while (copy.length > start + 1 && Buffer.byteLength(JSON.stringify(copy), 'utf8') > maxBytes) {
    let groupEnd = start + 1
    if (copy[start]?.role === 'assistant' && Array.isArray(copy[start]?.tool_calls) && copy[start].tool_calls.length > 0) {
      while (groupEnd < copy.length && copy[groupEnd]?.role === 'tool') groupEnd++
    }
    while (groupEnd < copy.length && copy[groupEnd]?.role === 'tool') groupEnd++
    if (groupEnd >= copy.length) break // preserve the latest message group
    copy.splice(start, groupEnd - start)
  }
  return JSON.stringify(copy)
}

function persistSession(rawId: string, model: string, messages: Record<string, any>[]): void {
  const payload = compactMessagesForStorage(messages)
  const now = Date.now()
  getDb().$client
    .prepare(
      'INSERT INTO openrouter_sessions (id, model, messages, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET messages = excluded.messages, updated_at = excluded.updated_at'
    )
    .run(rawId, model, payload, now)
}

function buildSystemPrompt(opts: AgentRunOptions, mcpInstructions: string[]): string {
  const parts: string[] = []
  if (opts.profile === 'title') {
    parts.push('Respond concisely according to the user prompt.')
  } else if (opts.readOnly) {
    parts.push(`You are running in a read-only workspace (${opts.cwd}). Use the provided tools to inspect files as needed. Do not claim to have edited files.`)
  } else {
    parts.push(`You are a coding agent working in ${opts.cwd}. Use the provided tools (Read, Glob, Grep, Write, Edit, Bash, and any MCP tools) to inspect, edit, and verify your work.`)
  }
  if (opts.systemAppend?.trim()) parts.push(opts.systemAppend.trim())
  if (mcpInstructions.length) parts.push(mcpInstructions.join('\n'))
  return parts.join('\n\n')
}

export interface RunOpenRouterParams {
  opts: AgentRunOptions
  meta: OpenRouterModelMetadata
  onEvent: (event: AgentEvent) => void
  signal: AbortSignal
  client?: OpenRouterClient
}

/**
 * Direct OpenRouter Chat Completions agent loop.
 * Handles streaming SSE, built-in tools, MCP servers, guarded execution, reasoning_details
 * preservation, structured JSON output, multimodal images, and SQLite session persistence.
 */
export async function runOpenRouter({
  opts,
  meta,
  onEvent,
  signal,
  client = openRouterClient
}: RunOpenRouterParams): Promise<AgentResult> {
  const isTitle = opts.profile === 'title'
  const guarded = !!opts.guard || (opts.profile === 'agent' && !opts.readOnly)
  const allowImages = meta.inputModalities.includes('image')

  let rawSessionId: string | null = null
  let sessionId: string | null = null
  let messages: Record<string, any>[] = []
  let finalText = ''

  // Validate / load resumed session before starting any child processes or network calls.
  const resumed = opts.resumeSessionId ? loadResumedSession(opts.resumeSessionId, opts.model) : null
  const userContent = loadUserContent(opts.prompt, opts.images)

  const builtinTools = new BuiltinToolSuite({
    cwd: opts.cwd,
    readOnly: !!opts.readOnly,
    profile: opts.profile,
    allowImages,
    readablePaths: opts.readablePaths,
    referenceFiles: opts.referenceFiles,
    images: opts.images,
    guard: opts.guard
  })
  const mcpHub = new OpenRouterMcpHub(allowImages)

  try {
    await builtinTools.init()

    if (!isTitle) {
      const browserAdjusted = withBrowserImagePolicy(opts.mcpServers, allowImages)
      const permittedMcp = filterPermittedMcpServers(browserAdjusted, guarded, opts.agentAllowedMcp)
      const requireAgentTools = permittedMcp.some((s) => s.name === AGENT_TOOLS_SERVER)
      if (permittedMcp.length) {
        await mcpHub.connect(permittedMcp, {
          reservedToolNames: builtinTools.names,
          cwd: opts.cwd,
          requireAgentTools,
          signal
        })
        for (const warning of mcpHub.warnings) {
          onEvent({ type: 'system', text: warning })
        }
      }
    }

    if (signal.aborted) {
      return { exitCode: 1, sessionId: null, finalText: '', structured: null, isError: true, cancelled: true, errorMessage: 'Stopped by you.' }
    }

    if (resumed) {
      rawSessionId = resumed.rawId
      sessionId = SESSION_PREFIX + rawSessionId
      messages = [...resumed.messages, { role: 'user', content: userContent }]
      enforceCumulativeImageLimit(messages, 10)
    } else {
      const system = buildSystemPrompt(opts, mcpHub.instructions)
      messages = [
        ...(system ? [{ role: 'system', content: system }] : []),
        { role: 'user', content: userContent }
      ]
      enforceCumulativeImageLimit(messages, 10)
      if (!isTitle) {
        rawSessionId = randomUUID()
        sessionId = SESSION_PREFIX + rawSessionId
        persistSession(rawSessionId, opts.model, messages)
      }
    }

    if (sessionId) {
      onEvent({ type: 'session', sessionId })
    }

    const allTools: OpenRouterFunctionTool[] = [...builtinTools.definitions, ...mcpHub.tools]
    const responseFormat = opts.jsonSchema ? buildResponseFormat(opts.jsonSchema) : undefined
    const maxTurns = isTitle ? 1 : opts.readOnly ? 30 : 100
    const reasoningEffort = opts.effort ? (opts.effort === 'max' ? 'high' : opts.effort) : undefined
    const buildReasoning = () => {
      if (!reasoningEffort) return undefined
      if (!meta.supportedParameters.includes('reasoning') && !meta.reasoning) return undefined
      if (meta.reasoning?.supportsMaxTokens) return {}
      if (meta.supportedParameters.includes('reasoning_effort')) return { effort: reasoningEffort }
      return undefined
    }
    const reasoningConfig = buildReasoning()

    let deferResponseFormat = false
    let didSynthesis = false
    let didJsonRepair = false
    let completed = false
    let structured: unknown = null

    for (let turn = 0; turn < maxTurns; turn++) {
      if (signal.aborted) {
        return { exitCode: 1, sessionId, finalText, structured: null, isError: true, cancelled: true, errorMessage: 'Stopped by you.' }
      }

      const sendTools = !didSynthesis && !didJsonRepair && allTools.length > 0
      const includeRf = !!responseFormat && (!deferResponseFormat || !sendTools)
      enforceCumulativeImageLimit(messages, 10)

      const makeRequest = (withTools: boolean, withRf: boolean): Record<string, any> => ({
        model: opts.model,
        messages,
        stream: true,
        ...(withTools ? { tools: allTools, tool_choice: 'auto' } : {}),
        ...(withRf && responseFormat ? { response_format: responseFormat } : {}),
        ...(reasoningConfig ? { reasoning: reasoningConfig } : {})
      })

      let res
      try {
        res = await client.complete({
          model: opts.model,
          request: makeRequest(sendTools, includeRf),
          signal,
          onEvent
        })
      } catch (error) {
        // Some OpenRouter upstream providers reject combining tools + response_format with 400/404.
        // Fall back to deferring response_format to a zero-tool final synthesis turn.
        if (
          error instanceof OpenRouterHttpError &&
          (error.status === 400 || error.status === 404) &&
          sendTools &&
          includeRf &&
          !deferResponseFormat
        ) {
          deferResponseFormat = true
          res = await client.complete({
            model: opts.model,
            request: makeRequest(true, false),
            signal,
            onEvent
          })
        } else {
          throw error
        }
      }

      if (res.reasoning.trim()) onEvent({ type: 'thinking', text: res.reasoning })
      if (res.content.trim()) onEvent({ type: 'text', text: res.content })

      const assistantMsg: Record<string, any> = {
        role: 'assistant',
        content: res.content || (res.toolCalls.length ? null : '')
      }
      if (res.reasoning) assistantMsg.reasoning = res.reasoning
      if (res.reasoningDetails?.length) assistantMsg.reasoning_details = res.reasoningDetails
      if (res.toolCalls.length) assistantMsg.tool_calls = res.toolCalls
      messages.push(assistantMsg)

      if (res.toolCalls.length > 0) {
        // Defer persistence until every tool_call_id has a matching role:'tool' result so
        // mid-loop cancellation/steering never leaves dangling tool_calls in SQLite.
        const pendingImages: string[] = []
        let executedCount = 0
        for (let i = 0; i < res.toolCalls.length; i++) {
          const call = res.toolCalls[i]
          if (signal.aborted) {
            if (executedCount === 0) {
              messages.pop()
            } else {
              for (let j = i; j < res.toolCalls.length; j++) {
                messages.push({
                  role: 'tool',
                  tool_call_id: res.toolCalls[j].id,
                  content: 'Tool execution was cancelled before completion.'
                })
              }
              if (pendingImages.length) {
                messages.push({
                  role: 'user',
                  content: [
                    { type: 'text', text: 'Attached image(s) returned by the previous tool call:' },
                    ...pendingImages.slice(-10).map((url) => ({ type: 'image_url', image_url: { url } }))
                  ]
                })
                enforceCumulativeImageLimit(messages, 10)
              }
              if (rawSessionId) persistSession(rawSessionId, opts.model, messages)
            }
            return { exitCode: 1, sessionId, finalText, structured: null, isError: true, cancelled: true, errorMessage: 'Stopped by you.' }
          }
          const mcpBinding = mcpHub.getBinding(call.function.name)
          const displayName = mcpBinding ? mcpBinding.displayName : call.function.name
          let parsedArgs: unknown
          let parseFailed = false
          try {
            parsedArgs = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {}
          } catch {
            parseFailed = true
            parsedArgs = call.function.arguments
          }
          onEvent({
            type: 'tool',
            name: displayName,
            input: parseFailed ? clip(call.function.arguments, 400) : summarizeToolInput(displayName, parsedArgs)
          })

          let toolResult: { output: string; isError: boolean; images?: string[] }
          if (parseFailed) {
            toolResult = { isError: true, output: 'Invalid JSON tool arguments.' }
          } else if (builtinTools.has(call.function.name)) {
            toolResult = await builtinTools.execute(call.function.name, parsedArgs, signal)
          } else if (mcpBinding) {
            const argObj = parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)
              ? (parsedArgs as Record<string, unknown>)
              : {}
            toolResult = await mcpHub.call(call.function.name, argObj, signal)
          } else {
            toolResult = { isError: true, output: `Unknown tool: ${call.function.name}` }
          }

          onEvent({ type: 'tool_result', output: clip(toolResult.output), isError: toolResult.isError })
          messages.push({ role: 'tool', tool_call_id: call.id, content: toolResult.output })
          executedCount++
          if (toolResult.images?.length && allowImages) {
            pendingImages.push(...toolResult.images)
          }
        }
        if (pendingImages.length) {
          messages.push({
            role: 'user',
            content: [
              { type: 'text', text: 'Attached image(s) returned by the previous tool call:' },
              ...pendingImages.slice(-10).map((url) => ({ type: 'image_url', image_url: { url } }))
            ]
          })
          enforceCumulativeImageLimit(messages, 10)
        }
        if (rawSessionId) persistSession(rawSessionId, opts.model, messages)
        continue
      }

      if (rawSessionId) persistSession(rawSessionId, opts.model, messages)

      // No tool calls: assistant produced a text answer.
      finalText = res.content

      // If response_format was deferred due to tools incompatibility, do a zero-tool synthesis turn.
      if (responseFormat && deferResponseFormat && !didSynthesis) {
        structured = parseStructuredJson(finalText)
        if (structured !== null) {
          completed = true
          break
        }
        didSynthesis = true
        messages.push({
          role: 'user',
          content: 'Provide your final response as a valid JSON object matching the required schema.'
        })
        if (rawSessionId) persistSession(rawSessionId, opts.model, messages)
        continue
      }

      if (responseFormat) {
        structured = parseStructuredJson(finalText)
        if (structured === null && !didJsonRepair && turn + 1 < maxTurns) {
          didJsonRepair = true
          messages.push({
            role: 'user',
            content: 'Your previous reply was not valid JSON. Respond ONLY with a valid JSON object matching the required schema, with no surrounding prose or markdown.'
          })
          if (rawSessionId) persistSession(rawSessionId, opts.model, messages)
          continue
        }
      }

      completed = true
      break
    }

    if (!completed) {
      const msg = 'OpenRouter reached the maximum tool-call turns without completing.'
      onEvent({ type: 'stderr', text: msg })
      onEvent({ type: 'result', text: finalText, isError: true })
      return { exitCode: 1, sessionId, finalText, structured: null, isError: true, cancelled: false, errorMessage: msg }
    }

    const resultText = finalText || (structured != null && typeof structured === 'object' ? JSON.stringify(structured) : '')
    onEvent({ type: 'result', text: resultText, isError: false })
    return {
      exitCode: 0,
      sessionId,
      finalText,
      structured,
      isError: false,
      cancelled: false
    }
  } catch (error) {
    if (signal.aborted && !(error instanceof OpenRouterRefusal)) {
      return { exitCode: 1, sessionId, finalText, structured: null, isError: true, cancelled: true, errorMessage: 'Stopped by you.' }
    }
    const message = error instanceof Error ? error.message : 'OpenRouter request failed.'
    onEvent({ type: 'stderr', text: message })
    onEvent({ type: 'result', text: '', isError: true })
    if (error instanceof OpenRouterRefusal) {
      return {
        exitCode: 1,
        sessionId,
        finalText: '',
        structured: null,
        isError: true,
        cancelled: false,
        errorMessage: message,
        budgetRefused: error.code === 'aide_budget_exhausted'
      }
    }
    if (error instanceof OpenRouterHttpError) {
      return {
        exitCode: 1,
        sessionId,
        finalText: '',
        structured: null,
        isError: true,
        cancelled: false,
        errorMessage: message,
        rateLimited: error.rateLimited
      }
    }
    return { exitCode: 1, sessionId, finalText: '', structured: null, isError: true, cancelled: false, errorMessage: message }
  } finally {
    await mcpHub.close().catch(() => {})
    await builtinTools.close().catch(() => {})
  }
}
