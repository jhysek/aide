import { createHash } from 'node:crypto'
import type { OpenRouterModelMetadata } from '@shared/openrouter'
import { validateCapabilities } from './catalog'
import { OpenRouterRefusal } from './ledger'
import { usdUnits } from './money'

const refuse = (text: string): never => { throw new OpenRouterRefusal('aide_unsupported_request', text) }
const unpriced = (text: string): never => { throw new OpenRouterRefusal('aide_pricing_unavailable', `OpenRouter pricing unavailable: ${text}. Refresh models or choose a model with enforceable token pricing.`) }
const record = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * Caller-supplied Chat Completions request keys. `provider` and `prompt_cache_options` are set
 * exclusively by `boundChatRequest` so callers cannot bypass pricing ceilings or routing rules.
 */
const ALLOWED_INPUT = new Set([
  'model',
  'messages',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'response_format',
  'reasoning',
  'max_tokens',
  'temperature',
  'top_p',
  'stream',
  'usage'
])

const ALLOWED_ROLES = new Set(['system', 'user', 'assistant', 'tool'])
const REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'none'])
const FLAT_NAME = /^[A-Za-z0-9_-]{1,64}$/
const IMAGE_URL = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/
const MAX_BODY_BYTES = 16 * 1024 * 1024

/** Tokens reserved on top of the forwarded body for chat-template and tool-formatting overhead providers add. */
export const INPUT_TOKEN_MARGIN = 4096

/**
 * OpenRouter only accepts flat function names (`^[A-Za-z0-9_-]{1,64}$`). Namespaced MCP tools are
 * flattened to `<namespace>__<name>`, hashing when the result would exceed 64 chars or contain other chars.
 */
export function flatToolName(namespace: string, name: string): string {
  const flat = `${namespace}__${name}`
  if (FLAT_NAME.test(flat)) return flat
  return `${flat.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 55)}_${createHash('sha256').update(`${namespace}\0${name}`).digest('hex').slice(0, 8)}`
}

/** Type label for diagnostics only: never includes names, descriptions or schemas. */
const toolType = (t: unknown): string => record(t) && typeof t.type === 'string' ? t.type.slice(0, 40).replace(/[^\w.-]/g, '?') || '?' : 'invalid'

function stripCacheControls(obj: Record<string, any>): void {
  delete obj.cache_control
  delete obj.prompt_cache_breakpoint
}

/** Validates client-executed function tools and refuses billed server tools or unknown tool types. */
function normalizeTools(tools: unknown): { tools: Record<string, any>[]; names: Set<string> } {
  if (!Array.isArray(tools)) refuse('Invalid tools.')
  const out: Record<string, any>[] = []
  const seen = new Set<string>()
  for (const tool of tools as unknown[]) {
    if (!record(tool) || tool.type !== 'function' || !record(tool.function)) {
      refuse(`Unsupported tool type '${toolType(tool)}'. Only client-executed function tools are supported; billed server tools are disabled.`)
    }
    const t = tool as Record<string, any>
    const fn = t.function as Record<string, any>
    stripCacheControls(t)
    stripCacheControls(fn)
    if (typeof fn.name !== 'string' || !FLAT_NAME.test(fn.name)) refuse('Invalid function tool name.')
    if (fn.description !== undefined && typeof fn.description !== 'string') refuse('Invalid function tool description.')
    if (fn.parameters !== undefined && !record(fn.parameters)) refuse('Invalid function tool parameters.')
    if (fn.strict !== undefined && typeof fn.strict !== 'boolean') refuse('Invalid function tool strict flag.')
    if (seen.has(fn.name)) refuse('Duplicate tool names.')
    seen.add(fn.name)
    out.push({
      type: 'function',
      function: {
        name: fn.name,
        ...(fn.description !== undefined ? { description: fn.description } : {}),
        ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {}),
        ...(fn.strict !== undefined ? { strict: fn.strict } : {})
      }
    })
  }
  if (out.length > 1024) refuse('At most 1024 tools are supported per request. Disable some MCP servers.')
  return { tools: out, names: seen }
}

/**
 * Validates and bounds a Chat Completions request (`/api/v1/chat/completions`) before reserving
 * budget and calling OpenRouter. No arbitrary extra_body, billed upstream tools, caller-supplied
 * routing/provider overrides, or unbounded pricing are permitted.
 */
export function boundChatRequest(
  input: unknown,
  model: string,
  meta: OpenRouterModelMetadata
): { body: Record<string, any>; units: number } {
  if (
    !record(input) ||
    input.model !== model ||
    typeof input.stream !== 'boolean' ||
    Object.keys(input).some((k) => !ALLOWED_INPUT.has(k))
  ) {
    refuse('Unsupported OpenRouter request shape. Use Chat Completions requests with the selected model; paid server tools and extra routing options are disabled.')
  }
  const body = structuredClone(input) as Record<string, any>
  if (!Array.isArray(body.messages) || body.messages.length === 0) refuse('Invalid Chat Completions messages.')
  if (body.temperature !== undefined && (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature))) refuse('Invalid temperature.')
  if (body.top_p !== undefined && (typeof body.top_p !== 'number' || !Number.isFinite(body.top_p))) refuse('Invalid top_p.')

  let images = 0
  const validateContentPart = (part: unknown, allowImages: boolean) => {
    if (!record(part) || typeof part.type !== 'string') refuse('Unsupported input modality. Audio, video, files and paid tools are disabled.')
    const p = part as Record<string, any>
    stripCacheControls(p)
    if (p.type === 'text') {
      if (typeof p.text !== 'string') refuse('Invalid text content part.')
      return
    }
    if (p.type === 'image_url') {
      if (!allowImages) refuse('Image inputs are only supported in user messages.')
      images++
      const rawUrl = record(p.image_url) ? p.image_url.url : undefined
      if (typeof rawUrl !== 'string' || !IMAGE_URL.test(rawUrl)) {
        refuse('OpenRouter image input requires an attached PNG, JPEG, GIF or WebP. Remote image URLs are disabled.')
      }
      if (images > 10) refuse('At most 10 images are supported per request.')
      return
    }
    refuse('Unsupported input modality. Audio, video, files and paid tools are disabled.')
  }

  for (const rawMsg of body.messages) {
    if (!record(rawMsg) || typeof rawMsg.role !== 'string' || !ALLOWED_ROLES.has(rawMsg.role)) refuse('Invalid message role.')
    const msg = rawMsg as Record<string, any>
    stripCacheControls(msg)
    if (msg.role === 'system') {
      if (typeof msg.content === 'string') { /* ok */ }
      else if (Array.isArray(msg.content)) msg.content.forEach((p: unknown) => validateContentPart(p, false))
      else refuse('Invalid system message content.')
    } else if (msg.role === 'user') {
      if (typeof msg.content === 'string') { /* ok */ }
      else if (Array.isArray(msg.content)) msg.content.forEach((p: unknown) => validateContentPart(p, true))
      else refuse('Invalid user message content.')
    } else if (msg.role === 'assistant') {
      if (msg.content === null || msg.content === undefined || typeof msg.content === 'string') { /* ok */ }
      else if (Array.isArray(msg.content)) msg.content.forEach((p: unknown) => validateContentPart(p, false))
      else refuse('Invalid assistant message content.')
      if (msg.tool_calls !== undefined) {
        if (!Array.isArray(msg.tool_calls)) refuse('Invalid assistant tool_calls.')
        for (const tc of msg.tool_calls) {
          if (
            !record(tc) ||
            tc.type !== 'function' ||
            typeof tc.id !== 'string' ||
            !tc.id ||
            !record(tc.function) ||
            typeof tc.function.name !== 'string' ||
            !FLAT_NAME.test(tc.function.name) ||
            typeof tc.function.arguments !== 'string'
          ) {
            refuse('Invalid assistant tool call.')
          }
        }
      }
      if (msg.reasoning !== undefined && msg.reasoning !== null && typeof msg.reasoning !== 'string') refuse('Invalid assistant reasoning.')
      if (msg.reasoning_content !== undefined && msg.reasoning_content !== null && typeof msg.reasoning_content !== 'string') refuse('Invalid assistant reasoning_content.')
      if (msg.reasoning_details !== undefined) {
        if (!Array.isArray(msg.reasoning_details)) refuse('Invalid assistant reasoning_details.')
        for (const detail of msg.reasoning_details) {
          if (!record(detail)) refuse('Invalid assistant reasoning_details entry.')
          stripCacheControls(detail)
        }
      }
    } else if (msg.role === 'tool') {
      if (typeof msg.tool_call_id !== 'string' || !msg.tool_call_id) refuse('Invalid tool message tool_call_id.')
      if (typeof msg.content === 'string') { /* ok */ }
      else if (Array.isArray(msg.content)) msg.content.forEach((p: unknown) => validateContentPart(p, false))
      else refuse('Tool results must be text.')
    }
  }

  let toolNames = new Set<string>()
  if (body.tools !== undefined) {
    const normalized = normalizeTools(body.tools)
    body.tools = normalized.tools
    toolNames = normalized.names
    if (!body.tools.length) {
      delete body.tools
      delete body.tool_choice
      delete body.parallel_tool_calls
    }
  }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0
  if (body.tool_choice !== undefined) {
    if (!hasTools) {
      delete body.tool_choice
    } else {
      const validChoice =
        (typeof body.tool_choice === 'string' && ['auto', 'none', 'required'].includes(body.tool_choice)) ||
        (record(body.tool_choice) &&
          body.tool_choice.type === 'function' &&
          record(body.tool_choice.function) &&
          typeof body.tool_choice.function.name === 'string' &&
          toolNames.has(body.tool_choice.function.name))
      if (!validChoice) refuse('Unsupported tool choice.')
    }
  }
  if (!hasTools || !meta.supportedParameters.includes('parallel_tool_calls')) {
    delete body.parallel_tool_calls
  } else if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') {
    refuse('Invalid parallel_tool_calls.')
  }

  if (body.response_format !== undefined) {
    const rf = body.response_format
    const validRf =
      record(rf) &&
      (rf.type === 'text' ||
        rf.type === 'json_object' ||
        (rf.type === 'json_schema' &&
          record(rf.json_schema) &&
          typeof rf.json_schema.name === 'string' &&
          record(rf.json_schema.schema)))
    if (!validRf) refuse('Unsupported response_format.')
  }
  const structured = record(body.response_format) && body.response_format.type === 'json_schema'
  try {
    validateCapabilities(meta, {
      jsonSchema: structured ? body.response_format : undefined,
      images: images ? Array(images) : undefined,
      tools: hasTools
    })
  } catch (error) {
    refuse(error instanceof Error ? error.message : 'Unsupported OpenRouter model capability.')
  }

  if (!Number.isSafeInteger(meta.contextLength) || meta.contextLength <= 0 || meta.contextLength > 10_000_000) {
    unpriced('the model has no supported context bound')
  }
  const price = (key: string, required = false): string => {
    const raw = meta.pricing[key]
    if (raw === undefined && !required) return '0'
    try { usdUnits(raw); return raw } catch { return unpriced(`missing or invalid ${key} price`) }
  }
  // OpenRouter omits zero prices. A missing per-request price is forwarded as a 0 max_price
  // ceiling, so providers that do charge per request are filtered out rather than billed.
  const prompt = price('prompt', true), completion = price('completion', true), request = price('request')
  if (!meta.supportedParameters.includes('max_tokens')) unpriced('the provider cannot enforce an output token limit')
  if (body.max_tokens !== undefined && (!Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0)) refuse('Invalid output token limit.')
  const output = Math.min(body.max_tokens ?? 8192, meta.maxCompletionTokens ?? 8192, 8192)
  body.max_tokens = output

  // Reasoning is billed as output and the forwarded max_tokens (plus max_price.completion)
  // caps it. Where token-budget control is supported, budget it explicitly. Providers not
  // documented to count reasoning inside the output limit get extra headroom reserved in the
  // pre-authorisation; the actual cost is settled from OpenRouter's generation cost.
  let reasoning = 0
  let reasoningBounded = false
  if (meta.supportedParameters.includes('reasoning') || meta.reasoning) {
    if (meta.reasoning?.supportsMaxTokens) {
      reasoning = Math.min(2048, Math.max(1, output - 1))
      const summary = record(body.reasoning) && typeof body.reasoning.summary === 'string' ? body.reasoning.summary : undefined
      body.reasoning = { max_tokens: reasoning, ...(summary ? { summary } : {}) }
    } else {
      if (record(body.reasoning)) {
        const next: Record<string, any> = {}
        if (body.reasoning.effort !== undefined) {
          if (typeof body.reasoning.effort !== 'string' || !REASONING_EFFORTS.has(body.reasoning.effort)) refuse('Invalid reasoning effort.')
          if (meta.supportedParameters.includes('reasoning_effort')) next.effort = body.reasoning.effort
        }
        if (typeof body.reasoning.summary === 'string') next.summary = body.reasoning.summary
        if (Object.keys(next).length) body.reasoning = next
        else delete body.reasoning
      } else {
        delete body.reasoning
      }
      if (!/^(openai|anthropic|x-ai|google)\//.test(model)) reasoning = Math.min(2048, output)
    }
    reasoningBounded = true
  } else {
    delete body.reasoning
  }

  // OpenAI's explicit-with-no-breakpoints mode disables premium automatic cache writes.
  // Anthropic/Qwen/Gemini premium (explicit) caching requires breakpoints, removed above;
  // Gemini's implicit caching has no write charge. Unknown premium cache schemes cannot be
  // bounded by max_price (which has no cache-write ceiling).
  const cacheWrite = usdUnits(price('input_cache_write')) + usdUnits(price('input_cache_write_1h'))
  if (cacheWrite && !/^(openai|anthropic|qwen|google)\//.test(model)) unpriced('premium cache writes cannot be disabled for this model')
  if (Number(price('input_cache_read')) > Number(prompt)) unpriced('cache-read pricing exceeds the prompt ceiling')
  // Reasoning tokens count within the bounded output above, so a reasoning price at or below the
  // completion ceiling is covered by it. Anything else has no enforceable ceiling.
  const internalReasoning = price('internal_reasoning')
  if (usdUnits(internalReasoning) && (!reasoningBounded || Number(internalReasoning) > Number(completion))) {
    unpriced('separate internal-reasoning pricing has no enforceable ceiling')
  }
  const image = price('image', images > 0)

  const maxPrice = { prompt: Number(prompt) * 1_000_000, completion: Number(completion) * 1_000_000, request: Number(request), image: Number(image) }
  body.provider = { require_parameters: true, allow_fallbacks: false, max_price: maxPrice }
  body.usage = { include: true }
  if (model.startsWith('openai/')) body.prompt_cache_options = { mode: 'explicit' }

  const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
  if (bodyBytes > MAX_BODY_BYTES) refuse('OpenRouter request exceeds 16 MiB. Reduce the context or image size.')

  // Measured on the final body, exactly as forwarded.
  const inputBound = Math.min(meta.contextLength, bodyBytes + INPUT_TOKEN_MARGIN)
  // Account from the exact JSON-number ceilings being forwarded, including any decimal
  // conversion rounding, rather than from a different floating-point estimate.
  const units =
    usdUnits(maxPrice.prompt, inputBound, 1_000_000) +
    usdUnits(maxPrice.completion, output + reasoning, 1_000_000) +
    usdUnits(maxPrice.request) +
    usdUnits(maxPrice.image, images)
  if (!Number.isSafeInteger(units)) unpriced('request bound exceeds the supported monetary range')
  return { body, units }
}
