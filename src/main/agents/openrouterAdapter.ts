import { requireRuntimeGuardCompatibility } from '../agentGuard/compatibility'
import { modelMetadata, validateCapabilities } from '../openrouter/catalog'
import { runOpenRouter } from '../openrouter/runner'
import { credential } from '../openrouter/settings'
import type { AgentAdapter, AgentResult } from './types'

const failed = (message: string, cancelled = false, sessionId: string | null = null): AgentResult => ({
  exitCode: 1,
  sessionId,
  finalText: '',
  structured: null,
  isError: true,
  cancelled,
  errorMessage: message
})

/** Direct OpenRouter API adapter (`POST https://openrouter.ai/api/v1/chat/completions`), independent of any CLI. */
export const openrouterAdapter: AgentAdapter = {
  provider: 'openrouter',
  run(opts, onEvent) {
    const controller = new AbortController()
    let cancelled = false

    const result = (async (): Promise<AgentResult> => {
      try {
        if (opts.imageGeneration) {
          throw Error('OpenRouter API does not support native image generation. Requested images will be reported as missing.')
        }
        const writingAgent = opts.profile === 'agent' && !opts.readOnly
        if (opts.guard || writingAgent) {
          requireRuntimeGuardCompatibility('openrouter', opts.profile ?? 'agent')
          if (!opts.guard) throw Error('Agent guard is required for writing agent runs')
        }
        if (!credential()) {
          throw Error('OpenRouter key missing or secure storage unavailable. Add a key in OpenRouter settings.')
        }
        const meta = await modelMetadata(opts.model)
        if (cancelled) return failed('Stopped by you.', true)
        validateCapabilities(meta, {
          jsonSchema: opts.jsonSchema,
          images: opts.images,
          imageGeneration: opts.imageGeneration,
          tools: opts.profile !== 'title'
        })
        // Every pipeline role asks for web search; the notice matters only when the task links a URL.
        if (opts.webSearch && /https?:\/\/\S/i.test(opts.prompt)) {
          onEvent({
            type: 'system',
            text: 'OpenRouter runs have no native web search or URL fetching. Workers can still use curl; read-only roles cannot open URLs.'
          })
        }
        return await runOpenRouter({ opts, meta, onEvent, signal: controller.signal })
      } catch (error) {
        const message = error instanceof Error ? error.message : 'OpenRouter could not start.'
        onEvent({ type: 'stderr', text: message })
        return failed(message, cancelled)
      }
    })()

    return {
      result,
      cancel() {
        cancelled = true
        controller.abort()
      }
    }
  }
}
