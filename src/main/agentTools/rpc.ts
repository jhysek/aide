import { AGENT_TOOLS_SERVER, type AgentBridgeResponse, type AgentToolsContext } from '@shared/agentTools'
import { callBridge } from './client'
import { listTools } from './definitions'

const reply = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result })
const error = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

export async function handleMessage(message: unknown, ctx: AgentToolsContext | null): Promise<object | null> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return error(null, -32600, 'Invalid Request')
  const req = message as Record<string, unknown>
  const notification = !Object.hasOwn(req, 'id')
  const id = req.id ?? null
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' ||
      !(id === null || typeof id === 'string' || typeof id === 'number')) return notification ? null : error(null, -32600, 'Invalid Request')
  // Never execute tools from a notification: there is no result to retain.
  if (notification) return null
  const params = (req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : {}) as Record<string, unknown>
  switch (req.method) {
    case 'initialize': return reply(id, {
      protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: AGENT_TOOLS_SERVER, version: '1.0.0' },
      instructions: 'Actions are scoped to this project and turn. Request typed approval for irreversible actions. aIDE executes approved actions. Never automatically retry mutations after an uncertain result.'
    })
    case 'ping': return reply(id, {})
    case 'tools/list': return reply(id, { tools: listTools(ctx?.tools ?? []) })
    case 'tools/call': {
      if (typeof params.name !== 'string') return error(id, -32602, 'Tool name is required')
      const result: AgentBridgeResponse = ctx ? await callBridge(ctx, params.name, params.arguments ?? {})
        : { ok: false, error: { code: 'unauthorized', message: 'Agent tools context is unavailable' } }
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(result.ok ? result.result : result.error) }], isError: !result.ok })
    }
    default: return error(id, -32601, 'Method not found')
  }
}

export async function handleLine(line: string, ctx: AgentToolsContext | null): Promise<string | null> {
  if (!line.trim()) return null
  let message: unknown
  try { message = JSON.parse(line) } catch { return JSON.stringify(error(null, -32700, 'Parse error')) }
  if (Array.isArray(message)) return JSON.stringify(error(null, -32600, 'Batch requests are unsupported'))
  const response = await handleMessage(message, ctx)
  return response ? JSON.stringify(response) : null
}
