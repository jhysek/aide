import { createHash } from 'node:crypto'
import type { OpenRouterModelMetadata } from '@shared/openrouter'
import { validateCapabilities } from './catalog'
import { OpenRouterRefusal } from './ledger'
import { usdUnits } from './money'

const refuse = (text: string): never => { throw new OpenRouterRefusal('aide_unsupported_request', text) }
const unpriced = (text: string): never => { throw new OpenRouterRefusal('aide_pricing_unavailable', `OpenRouter pricing unavailable: ${text}. Refresh models or choose a model with enforceable token pricing.`) }
const record = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const ALLOWED = new Set(['model', 'input', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'text', 'reasoning', 'include', 'store', 'stream', 'metadata', 'prompt_cache_key', 'max_output_tokens', 'temperature', 'top_p', 'service_tier', 'truncation', 'safety_identifier', 'client_metadata', 'user'])
/** Accepted for compatibility with Codex but never forwarded (local telemetry identifiers). */
const STRIPPED = ['client_metadata', 'user', 'safety_identifier']
const INPUT_TYPES = new Set(['message', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'local_shell_call', 'reasoning'])
/**
 * Codex items that only record server-executed/OpenAI-only state (or encrypted blobs other providers cannot read)
 * and mean nothing to OpenRouter. They are dropped from forwarded history. `agent_message` is multi-agent
 * plumbing (multi_agent is disabled for OpenRouter), so it is dropped too.
 */
const DROPPED_INPUT_TYPES = new Set(['web_search_call', 'image_generation_call', 'compaction', 'compaction_summary', 'context_compaction', 'compaction_trigger', 'configuration_update', 'other', 'agent_message'])
/** Codex deferred tool discovery. The items are dropped; any client tool definitions they carry are merged into `tools`. */
const TOOL_DISCOVERY_ITEMS = new Set(['tool_search_call', 'tool_search_output', 'additional_tools'])
/** Codex-internal client mechanism (deferred tool discovery); meaningless upstream, so dropped from `tools`. */
const INTERNAL_TOOLS = new Set(['tool_search'])
/** Per-item fields OpenRouter's Responses API may reject. */
const STRIPPED_ITEM_FIELDS = ['internal_chat_message_metadata_passthrough', 'encrypted_function_args']
const TOOL_TYPES = new Set(['function', 'custom', 'local_shell'])
/** Server-executed (billed) upstream tools. Codex runs with them disabled, so they are dropped rather than failing the run. */
const SERVER_TOOL = /^(web_search(_preview\w*)?|image_generation|file_search|code_interpreter|computer_use\w*|mcp)$/
const FLAT_NAME = /^[A-Za-z0-9_-]{1,64}$/
const IMAGE_URL = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/
/** Tokens reserved on top of the forwarded body for chat-template and tool-formatting overhead providers add. */
export const INPUT_TOKEN_MARGIN = 4096

/** Original Codex identity of a flattened namespaced tool, keyed by the flat upstream name. */
export type ToolNames = Map<string, { namespace: string; name: string }>

/**
 * Codex groups MCP tools as `{ type: 'namespace', name: 'mcp__server', tools: [...] }` and expects
 * calls back with a `namespace` field. OpenRouter only accepts flat function names, so namespaced
 * tools are forwarded as `<namespace>__<name>` (hashed when longer than 64 chars) and restored on the way back.
 */
export function flatToolName(namespace: string, name: string): string {
  const flat = `${namespace}__${name}`
  if (FLAT_NAME.test(flat)) return flat
  return `${flat.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 55)}_${createHash('sha256').update(`${namespace}\0${name}`).digest('hex').slice(0, 8)}`
}

/** Restores Codex namespaces on tool calls in a Responses event or body. Returns whether anything changed. */
export function restoreToolNames(value: unknown, names: ToolNames): boolean {
  if (!names.size || !record(value)) return false
  let changed = false
  const restore = (item: unknown) => {
    if (!record(item) || !['function_call', 'custom_tool_call'].includes(item.type) || item.namespace !== undefined) return
    const original = names.get(item.name)
    if (!original) return
    item.name = original.name
    item.namespace = original.namespace
    changed = true
  }
  restore(value.item)
  for (const output of [value.output, record(value.response) ? value.response.output : undefined]) {
    if (Array.isArray(output)) output.forEach(restore)
  }
  return changed
}

/** Type label for diagnostics only: never includes names, descriptions or schemas. */
const toolType = (t: unknown): string => record(t) && typeof t.type === 'string' ? t.type.slice(0, 40).replace(/[^\w.-]/g, '?') || '?' : 'invalid'
const clientTool = (t: unknown, types: string[]): t is Record<string, any> => record(t) && types.includes(t.type) && (t.type === 'local_shell' || typeof t.name === 'string')

/** Keeps client-executed tools (flattening namespaces), drops billed server tools, refuses anything else by type. */
function normalizeTools(tools: unknown): { tools: Record<string, any>[]; names: ToolNames } {
  if (!Array.isArray(tools)) refuse('Invalid tools.')
  const out: Record<string, any>[] = []
  const names: ToolNames = new Map()
  const unsupported = new Set<string>(), seen = new Set<string>()
  const keep = (tool: Record<string, any>) => {
    // Explicit prompt-cache writes/long TTL cannot evade the price ceiling.
    delete tool.cache_control
    delete tool.prompt_cache_breakpoint
    if (typeof tool.name === 'string') {
      if (seen.has(tool.name)) refuse('Duplicate tool names after flattening namespaced Codex tools.')
      seen.add(tool.name)
    }
    out.push(tool)
  }
  for (const tool of tools as unknown[]) {
    const type = toolType(tool)
    if (SERVER_TOOL.test(type) || INTERNAL_TOOLS.has(type)) continue
    if (type === 'namespace' && record(tool) && typeof tool.name === 'string' && Array.isArray(tool.tools)) {
      let first = true
      for (const inner of tool.tools as unknown[]) {
        const innerType = toolType(inner)
        if (SERVER_TOOL.test(innerType)) continue
        if (!clientTool(inner, ['function', 'custom'])) { unsupported.add(`namespace/${innerType}`); continue }
        const flat = flatToolName(tool.name, inner.name)
        names.set(flat, { namespace: tool.name, name: inner.name })
        // Keep the namespace's usage guidance once, on its first tool.
        const description = first && typeof tool.description === 'string' && tool.description ? [tool.description, inner.description].filter((d) => typeof d === 'string' && d).join('\n\n') : inner.description
        first = false
        keep({ ...inner, name: flat, ...(description !== undefined ? { description } : {}) })
      }
      continue
    }
    if (!clientTool(tool, [...TOOL_TYPES])) { unsupported.add(type); continue }
    keep(tool)
  }
  if (unsupported.size) refuse(`Unsupported tool type(s): ${[...unsupported].join(', ')}. Only client-executed Codex/MCP tools are supported; native image generation, web search and other billed server tools are disabled.`)
  if (out.length > 1024) refuse('At most 1024 tools are supported per request. Disable some MCP servers.')
  return { tools: out, names }
}

/** No arbitrary extra_body, upstream tools, automatic model routing, or hidden previous_response context. */
export function boundRequest(input: unknown, model: string, meta: OpenRouterModelMetadata): { body: Record<string, any>; units: number; toolNames: ToolNames } {
  if (!record(input) || input.model !== model || typeof input.stream !== 'boolean' || Object.keys(input).some((k) => !ALLOWED.has(k))) refuse('Unsupported OpenRouter request shape. Use Codex Responses requests with the selected model; paid server tools and extra routing options are disabled.')
  const body = structuredClone(input) as Record<string, any>
  if (body.instructions !== undefined && typeof body.instructions !== 'string') refuse('Invalid instructions.')
  if (typeof body.input !== 'string' && !Array.isArray(body.input)) refuse('Invalid Responses input.')
  let images = 0
  const content = (part: unknown) => {
    if (!record(part) || !['input_text', 'output_text', 'input_image', 'refusal'].includes(part.type)) refuse('Unsupported input modality. Audio, video, files and paid tools are disabled.')
    const c = part as Record<string, any>
    if (c.type === 'input_image') {
      images++
      if (typeof c.image_url !== 'string' || !IMAGE_URL.test(c.image_url)) refuse('OpenRouter image input requires an attached PNG, JPEG, GIF or WebP. Remote image URLs are disabled.')
      if (images > 10) refuse('At most 10 images are supported per request.')
    }
    // Explicit prompt-cache writes/long TTL cannot evade the price ceiling.
    delete c.cache_control
    delete c.prompt_cache_breakpoint
  }
  const discovered: unknown[] = []
  if (Array.isArray(body.input)) {
    body.input = body.input.filter((item: unknown) => {
      if (!record(item)) return true // refused below
      if (DROPPED_INPUT_TYPES.has(item.type)) return false
      if (TOOL_DISCOVERY_ITEMS.has(item.type)) {
        if (Array.isArray(item.tools)) discovered.push(...item.tools)
        return false
      }
      return true
    })
  }
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (!record(item)) refuse('Invalid Responses input item.')
    if (item.type && !INPUT_TYPES.has(item.type)) refuse(`Unsupported Codex input item type '${toolType(item)}' for OpenRouter. Supported: text, local tool calls, and image input.`)
    for (const field of STRIPPED_ITEM_FIELDS) delete item[field]
    if (item.type !== 'reasoning') delete item.encrypted_content
    if (item.type === 'message' || !item.type) {
      if (!['user', 'assistant', 'system', 'developer'].includes(item.role)) refuse('Invalid message role.')
      if (typeof item.content !== 'string' && !Array.isArray(item.content)) refuse('Invalid message content.')
      for (const part of Array.isArray(item.content) ? item.content : []) content(part)
    } else if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
      // Codex returns text, or content items for local tools such as view_image.
      if (Array.isArray(item.output)) for (const part of item.output) content(part)
      else if (typeof item.output !== 'string') refuse('Tool results must be text or attached images.')
    } else if (['function_call', 'custom_tool_call'].includes(item.type) && item.namespace !== undefined) {
      // History of a namespaced Codex tool call; forwarded under the same flat name as its tool.
      if (typeof item.namespace !== 'string' || typeof item.name !== 'string') refuse('Invalid tool call.')
      item.name = flatToolName(item.namespace, item.name)
      delete item.namespace
    }
    delete item.cache_control
    delete item.prompt_cache_breakpoint
  }
  let toolNames: ToolNames = new Map()
  if (discovered.length) body.tools = [...(Array.isArray(body.tools) ? body.tools : []), ...discovered]
  if (body.tools !== undefined) ({ tools: body.tools, names: toolNames } = normalizeTools(body.tools))
  // A choice of a dropped server tool falls back to the model's choice among client tools.
  if (record(body.tool_choice) && SERVER_TOOL.test(toolType(body.tool_choice))) body.tool_choice = 'auto'
  if (record(body.tool_choice) && body.tool_choice.namespace !== undefined) {
    if (typeof body.tool_choice.namespace !== 'string' || typeof body.tool_choice.name !== 'string') refuse('Unsupported tool choice.')
    body.tool_choice = { ...body.tool_choice, name: flatToolName(body.tool_choice.namespace, body.tool_choice.name) }
    delete body.tool_choice.namespace
  }
  if (Array.isArray(body.tools) && !body.tools.length) {
    // Only stripped server tools were requested; nothing remains to choose from.
    delete body.tools
    delete body.tool_choice
  }
  if (body.tool_choice !== undefined && !['auto', 'none', 'required'].includes(body.tool_choice) && !(record(body.tool_choice) && ['function', 'custom'].includes(body.tool_choice.type))) refuse('Unsupported tool choice.')
  // Codex sends this default even for models whose providers do not advertise it. With
  // require_parameters enabled it would exclude those providers, including Claude's.
  if (!meta.supportedParameters.includes('parallel_tool_calls')) delete body.parallel_tool_calls
  const structured = record(body.text) && record(body.text.format) && body.text.format.type === 'json_schema'
  try { validateCapabilities(meta, { jsonSchema: structured ? body.text : undefined, images: images ? Array(images) : undefined }) }
  catch (error) { refuse(error instanceof Error ? error.message : 'Unsupported OpenRouter model capability.') }
  if (!Number.isSafeInteger(meta.contextLength) || meta.contextLength <= 0 || meta.contextLength > 10_000_000) unpriced('the model has no supported context bound')
  const price = (key: string, required = false): string => {
    const raw = meta.pricing[key]
    if (raw === undefined && !required) return '0'
    try { usdUnits(raw); return raw } catch { return unpriced(`missing or invalid ${key} price`) }
  }
  // OpenRouter omits zero prices. A missing per-request price is forwarded as a 0 max_price
  // ceiling, so providers that do charge per request are filtered out rather than billed.
  const prompt = price('prompt', true), completion = price('completion', true), request = price('request')
  if (!meta.supportedParameters.includes('max_tokens')) unpriced('the provider cannot enforce an output token limit')
  if (body.max_output_tokens !== undefined && (!Number.isSafeInteger(body.max_output_tokens) || body.max_output_tokens <= 0)) refuse('Invalid output token limit.')
  const output = Math.min(body.max_output_tokens ?? 8192, meta.maxCompletionTokens ?? 8192, 8192)
  body.max_output_tokens = output
  // Reasoning is billed as output and the forwarded max_output_tokens (plus max_price.completion)
  // caps it. Where token-budget control is supported, budget it explicitly. Providers not
  // documented to count reasoning inside the output limit get extra headroom reserved in the
  // pre-authorisation; the actual cost is settled from OpenRouter's generation cost.
  let reasoning = 0
  let reasoningBounded = false
  if (meta.supportedParameters.includes('reasoning') || meta.reasoning) {
    if (meta.reasoning?.supportsMaxTokens) {
      reasoning = Math.min(2048, Math.max(1, output - 1))
      body.reasoning = { max_tokens: reasoning, ...(body.reasoning?.summary ? { summary: body.reasoning.summary } : {}) }
    } else if (!/^(openai|anthropic|x-ai|google)\//.test(model)) reasoning = Math.min(2048, output)
    reasoningBounded = true
  }
  else delete body.reasoning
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
  if (usdUnits(internalReasoning) && (!reasoningBounded || Number(internalReasoning) > Number(completion))) unpriced('separate internal-reasoning pricing has no enforceable ceiling')
  const image = price('image', images > 0)
  // Input is bounded by the forwarded body's UTF-8 size rather than a guessed tokenizer ratio.
  // Byte-level BPE tokenizers emit at most one token per UTF-8 byte, and the JSON body carries all
  // instructions, tool schemas, history and base64 images (JSON syntax and base64 inflation only
  // overstate it; images are also charged by the image price below). INPUT_TOKEN_MARGIN covers
  // provider template overhead, and the model's context window still caps the bound.
  const maxPrice = { prompt: Number(prompt) * 1_000_000, completion: Number(completion) * 1_000_000, request: Number(request), image: Number(image) }
  body.provider = { require_parameters: true, allow_fallbacks: false, max_price: maxPrice }
  if (model.startsWith('openai/')) body.prompt_cache_options = { mode: 'explicit' }
  delete body.prompt_cache_key
  delete body.service_tier // Priority tiers can add a surcharge outside the token price ceiling.
  body.store = false
  for (const key of STRIPPED) delete body[key]
  // Measured on the final body, exactly as forwarded.
  const inputBound = Math.min(meta.contextLength, Buffer.byteLength(JSON.stringify(body), 'utf8') + INPUT_TOKEN_MARGIN)
  // Account from the exact JSON-number ceilings being forwarded, including any decimal
  // conversion rounding, rather than from a different floating-point estimate.
  const units = usdUnits(maxPrice.prompt, inputBound, 1_000_000) + usdUnits(maxPrice.completion, output + reasoning, 1_000_000) + usdUnits(maxPrice.request) + usdUnits(maxPrice.image, images)
  if (!Number.isSafeInteger(units)) unpriced('request bound exceeds the supported monetary range')
  return { body, units, toolNames }
}
