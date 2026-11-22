import { AGENT_TOOL_NAMES, type AgentBridgeResponse, type AgentToolsContext } from '@shared/agentTools'
import { z } from 'zod'

export const contextSchema = z.strictObject({
  url: z.string().refine((value) => /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(value) && Number(value.slice(value.lastIndexOf(':') + 1)) <= 65535),
  token: z.string().regex(/^[a-f0-9]{64}$/), projectName: z.string(), tools: z.array(z.enum(AGENT_TOOL_NAMES))
})

/** Exactly one attempt. A network error can occur after the mutation committed. */
export async function callBridge(ctx: AgentToolsContext, name: string, args: unknown): Promise<AgentBridgeResponse> {
  if (!ctx.tools.includes(name as typeof ctx.tools[number])) return { ok: false, error: { code: 'forbidden', message: 'Tool is not allowed' } }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60_000)
  try {
    const response = await fetch(`${ctx.url}/v1/tools/${name}`, {
      method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args), signal: controller.signal
    })
    const body = await response.json() as AgentBridgeResponse
    if (!body || typeof body.ok !== 'boolean' || (!body.ok && (!body.error || typeof body.error.message !== 'string'))) throw Error('Invalid bridge response')
    return body
  } catch {
    return { ok: false, error: { code: 'internal', message: 'Bridge connection failed; outcome may be uncertain. Inspect state before further action. Do not automatically retry mutations.' } }
  } finally { clearTimeout(timer) }
}
