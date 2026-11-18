import type { McpTestResult } from '@shared/mcp'
import { getServer } from './registry'
import { resolveHeaders } from './inject'

async function rpcBody(response: Response, id: number): Promise<any> {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return response.json()
  if (!response.body) throw Error('Empty MCP response.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) throw Error('MCP stream ended without a response.')
      buffer += decoder.decode(value, { stream: true })
      if (buffer.length > 4_000_000) throw Error('MCP response is too large.')
      let boundary: RegExpExecArray | null
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const event = buffer.slice(0, boundary.index)
        buffer = buffer.slice(boundary.index + boundary[0].length)
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const result = JSON.parse(data)
        if (result.id === id) return result
      }
    }
  } finally { await reader.cancel().catch(() => {}) }
}
export async function testConnection(id: string, fetcher: typeof fetch = fetch): Promise<McpTestResult> {
  const server = getServer(id)
  if (server.transport !== 'http') return { ok: false, error: server.transport === 'sse' ? 'Connection testing requires Streamable HTTP. Legacy SSE is available to Claude agents.' : 'Stdio servers are started by the agent CLI; test them in an agent run.' }
  const headers = await resolveHeaders(server)
  if (!headers) return { ok: false, error: 'Login required. Add a token or log in first.' }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20_000)
  let sessionId: string | null = null
  let protocolVersion = '2025-06-18'
  const request = async (body: object, rpcId?: number): Promise<any> => {
    const response = await fetcher(server.url!, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': protocolVersion, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...body })
    })
    if (!response.ok) { await response.body?.cancel(); throw Error(`HTTP ${response.status}`) }
    sessionId = response.headers.get('mcp-session-id') ?? sessionId
    if (rpcId === undefined) { await response.body?.cancel(); return }
    const payload = await rpcBody(response, rpcId)
    if (payload.id !== rpcId || payload.error || !payload.result) throw Error('Invalid MCP response')
    return payload.result
  }
  try {
    const init = await request({ id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'aIDE', version: '0.1.0' } } }, 1)
    if (typeof init.protocolVersion !== 'string') throw Error('Invalid MCP initialization')
    protocolVersion = init.protocolVersion
    await request({ method: 'notifications/initialized' })
    const names: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const result = await request({ id: 2 + page, method: 'tools/list', params: cursor ? { cursor } : {} }, 2 + page)
      if (!Array.isArray(result.tools) || result.tools.some((tool: any) => typeof tool.name !== 'string')) throw Error('Invalid tools list')
      names.push(...result.tools.map((tool: { name: string }) => tool.name))
      if (!result.nextCursor) return { ok: true, toolCount: names.length, toolNames: names }
      if (typeof result.nextCursor !== 'string' || cursor === result.nextCursor) throw Error('Invalid tools cursor')
      cursor = result.nextCursor
    }
    throw Error('Too many tools pages')
  } catch (error) {
    const status = error instanceof Error && /^HTTP \d{3}$/.test(error.message) ? ` (${error.message})` : ''
    return { ok: false, error: `MCP connection failed${status}. Check the URL and authentication, then retry.` }
  } finally {
    clearTimeout(timeout)
    controller.abort()
    if (sessionId) {
      await fetcher(server.url!, { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(2000), headers: { ...headers, 'Mcp-Session-Id': sessionId, 'MCP-Protocol-Version': protocolVersion } }).then((r) => r.body?.cancel()).catch(() => {})
    }
  }
}
