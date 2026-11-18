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
const TOOL_TYPES = new Set(['function', 'custom', 'local_shell'])
const IMAGE_URL = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/

/** No arbitrary extra_body, upstream tools, automatic model routing, or hidden previous_response context. */
export function boundRequest(input: unknown, model: string, meta: OpenRouterModelMetadata): { body: Record<string, any>; units: number } {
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
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (!record(item) || (item.type && !INPUT_TYPES.has(item.type))) refuse('This OpenRouter route supports text, local tool calls, and image input only.')
    if (item.type === 'message' || !item.type) {
      if (!['user', 'assistant', 'system', 'developer'].includes(item.role)) refuse('Invalid message role.')
      if (typeof item.content !== 'string' && !Array.isArray(item.content)) refuse('Invalid message content.')
      for (const part of Array.isArray(item.content) ? item.content : []) content(part)
    } else if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
      // Codex returns text, or content items for local tools such as view_image.
      if (Array.isArray(item.output)) for (const part of item.output) content(part)
      else if (typeof item.output !== 'string') refuse('Tool results must be text or attached images.')
    }
    delete item.cache_control
    delete item.prompt_cache_breakpoint
  }
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > 1024 || body.tools.some((t: any) => !record(t) || !TOOL_TYPES.has(t.type) || (t.type !== 'local_shell' && typeof t.name !== 'string')))) refuse('Only client-executed Codex/MCP tools are supported. Native image generation, web search and other billed server tools are disabled.')
  for (const tool of body.tools ?? []) { delete tool.cache_control; delete tool.prompt_cache_breakpoint }
  if (body.tool_choice !== undefined && !['auto', 'none', 'required'].includes(body.tool_choice) && !(record(body.tool_choice) && ['function', 'custom'].includes(body.tool_choice.type))) refuse('Unsupported tool choice.')
  const structured = record(body.text) && record(body.text.format) && body.text.format.type === 'json_schema'
  try { validateCapabilities(meta, { jsonSchema: structured ? body.text : undefined, images: images ? Array(images) : undefined }) }
  catch (error) { refuse(error instanceof Error ? error.message : 'Unsupported OpenRouter model capability.') }
  if (!Number.isSafeInteger(meta.contextLength) || meta.contextLength <= 0 || meta.contextLength > 10_000_000) unpriced('the model has no supported context bound')
  const price = (key: string, required = false): string => {
    const raw = meta.pricing[key]
    if (raw === undefined && !required) return '0'
    try { usdUnits(raw); return raw } catch { return unpriced(`missing or invalid ${key} price`) }
  }
  const prompt = price('prompt', true), completion = price('completion', true), request = price('request', true)
  if (!meta.supportedParameters.includes('max_tokens')) unpriced('the provider cannot enforce an output token limit')
  if (body.max_output_tokens !== undefined && (!Number.isSafeInteger(body.max_output_tokens) || body.max_output_tokens <= 0)) refuse('Invalid output token limit.')
  const output = Math.min(body.max_output_tokens ?? 8192, meta.maxCompletionTokens ?? 8192, 8192)
  body.max_output_tokens = output
  // Reasoning is billed output. Budget separately where token-budget control is supported;
  // otherwise allow only documented providers whose output limit includes reasoning.
  let reasoning = 0
  if (meta.supportedParameters.includes('reasoning') || meta.reasoning) {
    if (meta.reasoning?.supportsMaxTokens) {
      reasoning = Math.min(2048, Math.max(1, output - 1))
      body.reasoning = { max_tokens: reasoning, ...(body.reasoning?.summary ? { summary: body.reasoning.summary } : {}) }
    } else if (!/^(openai|anthropic|x-ai)\//.test(model)) unpriced('reasoning charges cannot be bounded for this model')
  }
  else delete body.reasoning
  // OpenAI's explicit-with-no-breakpoints mode disables premium automatic cache writes.
  // Anthropic/Qwen premium caching requires breakpoints, removed above. Unknown premium
  // cache schemes cannot be bounded by max_price (which has no cache-write ceiling).
  const cacheWrite = usdUnits(price('input_cache_write')) + usdUnits(price('input_cache_write_1h'))
  if (cacheWrite && !/^(openai|anthropic|qwen)\//.test(model)) unpriced('premium cache writes cannot be disabled for this model')
  if (Number(price('input_cache_read')) > Number(prompt)) unpriced('cache-read pricing exceeds the prompt ceiling')
  if (usdUnits(price('internal_reasoning'))) unpriced('separate internal-reasoning pricing has no enforceable ceiling')
  const image = price('image', images > 0)
  // Full context, rather than a guessed tokenizer ratio, bounds input including tool schemas,
  // instructions and image tokens. OpenRouter enforces the selected model's context window.
  const maxPrice = { prompt: Number(prompt) * 1_000_000, completion: Number(completion) * 1_000_000, request: Number(request), image: Number(image) }
  // Account from the exact JSON-number ceilings being forwarded, including any decimal
  // conversion rounding, rather than from a different floating-point estimate.
  const units = usdUnits(maxPrice.prompt, meta.contextLength, 1_000_000) + usdUnits(maxPrice.completion, output + reasoning, 1_000_000) + usdUnits(maxPrice.request) + usdUnits(maxPrice.image, images)
  if (!Number.isSafeInteger(units)) unpriced('request bound exceeds the supported monetary range')
  body.provider = { require_parameters: true, allow_fallbacks: false, max_price: maxPrice }
  if (model.startsWith('openai/')) body.prompt_cache_options = { mode: 'explicit' }
  delete body.prompt_cache_key
  delete body.service_tier // Priority tiers can add a surcharge outside the token price ceiling.
  body.store = false
  for (const key of STRIPPED) delete body[key]
  return { body, units }
}
