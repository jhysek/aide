import { requireRuntimeGuardCompatibility } from '../agentGuard/compatibility'
import { getDb } from '../db'
import { modelMetadata, validateCapabilities } from '../openrouter/catalog'
import { openRouterGateway, type GatewayLease } from '../openrouter/gateway'
import { credential } from '../openrouter/settings'
import { withBrowserImagePolicy } from '../mcp/inject'
import type { AgentAdapter, AgentProcess, AgentResult } from './types'
import { runCodex } from './codexAdapter'

const failed = (message: string, cancelled = false): AgentResult => ({ exitCode: 1, sessionId: null, finalText: '', structured: null, isError: true, cancelled, errorMessage: message })
const PREFIX = 'openrouter:'
function resumeId(session: string | null | undefined, model: string): string | undefined {
  if (!session) return undefined
  if (!session.startsWith(PREFIX)) throw Error('Cannot reuse another provider’s session for OpenRouter. Start a new turn.')
  const id = session.slice(PREFIX.length)
  const row = getDb().$client.prepare('SELECT model FROM openrouter_sessions WHERE id = ?').get(id) as { model: string } | undefined
  if (row?.model !== model) throw Error('This OpenRouter session belongs to a different model or is unavailable. Start a new turn.')
  return id
}
export const openrouterAdapter: AgentAdapter = {
  provider: 'openrouter',
  run(opts, onEvent) {
    let proc: AgentProcess | undefined, lease: GatewayLease | undefined
    let cancelled = false
    let refusal: { message: string; code: string } | undefined
    const result = (async (): Promise<AgentResult> => {
      try {
        if (opts.imageGeneration) throw Error('OpenRouter through Codex does not support native image generation. Requested images will be reported as missing.')
        const writingAgent = opts.profile === 'agent' && !opts.readOnly
        if (opts.guard || writingAgent) {
          requireRuntimeGuardCompatibility('openrouter', opts.profile ?? 'agent')
          if (!opts.guard) throw Error('Agent guard is required for writing agent runs')
        }
        if (!credential()) throw Error('OpenRouter key missing or secure storage unavailable. Add a key in OpenRouter settings.')
        const meta = await modelMetadata(opts.model)
        if (cancelled) return failed('Stopped by you.', true)
        validateCapabilities(meta, opts)
        const resumeSessionId = resumeId(opts.resumeSessionId, opts.model)
        const saveSession = (id: string) => {
          getDb().$client.prepare('INSERT OR IGNORE INTO openrouter_sessions (id, model) VALUES (?, ?)').run(id, opts.model)
          return PREFIX + id
        }
        lease = await openRouterGateway.lease(opts.model, onEvent, (message, code) => {
          refusal = { message, code }
          proc?.cancel()
        })
        if (cancelled) return failed('Stopped by you.', true)
        // Every pipeline role asks for web search; the notice matters only when the task links a URL.
        if (opts.webSearch && /https?:\/\/\S/i.test(opts.prompt)) onEvent({ type: 'system', text: 'OpenRouter runs have no native web search or URL fetching. Workers can still use curl; read-only roles cannot open URLs.' })
        // Mandatory OpenRouter restrictions always override project settings: no bundled apps,
        // no paid native web search, and no native image generation. Configured MCP servers remain available,
        // with browser image responses omitted for text-only models.
        const mcpServers = withBrowserImagePolicy(opts.mcpServers, meta.inputModalities.includes('image'))
        proc = runCodex({ ...opts, mcpServers, resumeSessionId, webSearch: false, imageGeneration: false, codexApps: false }, (event) => {
          // Codex has no bundled metadata for OpenRouter IDs; aide supplies the context window itself.
          if (event.type === 'stderr' && /^Model metadata for `[^`]+` not found/.test(event.text)) return
          onEvent(event.type === 'session' ? { ...event, sessionId: saveSession(event.sessionId) } : event)
        }, {
          provider: 'openrouter',
          args: [
            '-c', 'model_provider="aide_openrouter"',
            '-c', `model_providers.aide_openrouter={name="OpenRouter",base_url=${JSON.stringify(lease.baseUrl)},env_key="AIDE_OPENROUTER_GATEWAY_TOKEN",wire_api="responses",requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=0}`,
            '-c', `model_context_window=${meta.contextLength}`,
            '--disable', 'image_generation',
            '-c', 'features.multi_agent=false'
          ],
          env: { AIDE_OPENROUTER_GATEWAY_TOKEN: lease.token }
        })
        const res = await proc.result
        const sessionId = res.sessionId ? saveSession(res.sessionId) : opts.resumeSessionId ?? null
        if (refusal) return { ...res, sessionId, isError: true, cancelled: false, errorMessage: refusal.message, budgetRefused: refusal.code === 'aide_budget_exhausted' }
        return { ...res, sessionId }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'OpenRouter could not start.'
        onEvent({ type: 'stderr', text: message })
        return failed(message, cancelled)
      } finally { lease?.revoke() }
    })()
    return { result, cancel() { cancelled = true; lease?.revoke(); proc?.cancel() } }
  }
}
