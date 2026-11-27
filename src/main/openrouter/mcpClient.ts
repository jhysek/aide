import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { AGENT_TOOLS_SERVER } from '@shared/agentTools'
import { BROWSER_TOOLS_SERVER } from '@shared/browserTools'
import { PROJECT_TOOLS_SERVER } from '@shared/projectTools'
import { TEST_TOOLS_CALL_TIMEOUT_MS, TEST_TOOLS_SERVER } from '@shared/testTools'
import type { ResolvedMcp } from '../mcp/inject'
import { agentEnv } from '../env'
import { flatToolName } from './bounds'
import { SseDecoder } from './sse'

const PROTOCOL_VERSION = '2025-06-18'
const MAX_LINE_BYTES = 16 * 1024 * 1024
const INIT_TIMEOUT_MS = 15_000
const CALL_TIMEOUT_MS = 60_000
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const BASE64_RE = /^[A-Za-z0-9+/=]+$/

export interface OpenRouterFunctionTool {
  type: 'function'
  function: {
    name: string
    description?: string
    parameters: Record<string, unknown>
  }
}

export interface McpToolResult {
  output: string
  isError: boolean
  images?: string[]
}

export interface McpToolBinding {
  flatName: string
  serverName: string
  originalName: string
  displayName: string
  definition: OpenRouterFunctionTool
}

interface McpConnection {
  serverName: string
  instructions?: string
  listTools(signal?: AbortSignal): Promise<{ name: string; description?: string; inputSchema?: Record<string, unknown> }[]>
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any>
  close(): Promise<void>
}

function sanitizeSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} }
  }
  const clone = structuredClone(schema) as Record<string, unknown>
  if (!clone.type) clone.type = 'object'
  return clone
}

function formatMcpCallResult(raw: any, allowImages: boolean): McpToolResult {
  const isError = raw?.isError === true
  const blocks = Array.isArray(raw?.content) ? raw.content : []
  const texts: string[] = []
  const images: string[] = []
  let omittedImages = 0

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text)
    } else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      const mime = block.mimeType.toLowerCase().split(';')[0].trim()
      const cleanData = block.data.replace(/\s+/g, '')
      if (allowImages && ALLOWED_IMAGE_MIMES.has(mime) && cleanData.length > 0 && BASE64_RE.test(cleanData)) {
        images.push(`data:${mime};base64,${cleanData}`)
        texts.push(`[Image returned (${mime})]`)
      } else {
        omittedImages++
      }
    } else if (block.type === 'resource' && typeof block.resource?.text === 'string') {
      texts.push(block.resource.text)
    }
  }
  if (omittedImages > 0) {
    texts.push(
      omittedImages === 1
        ? '[Image omitted: selected model does not support this image input]'
        : `[${omittedImages} images omitted: selected model does not support image input]`
    )
  }
  const output = texts.length ? texts.join('\n') : raw != null ? JSON.stringify(raw) : ''
  return { output, isError, ...(images.length ? { images } : {}) }
}

const RESERVED_MCP_NAMES = new Set([PROJECT_TOOLS_SERVER, AGENT_TOOLS_SERVER, BROWSER_TOOLS_SERVER, TEST_TOOLS_SERVER])

/** Filters MCP servers in guarded runs to built-ins (aide_project, aide_agent) plus explicitly allowed user servers. */
export function filterPermittedMcpServers(
  servers: ResolvedMcp[] | undefined,
  guarded: boolean,
  allowedUserServers: readonly string[] = []
): ResolvedMcp[] {
  const list = servers ?? []
  if (!guarded) return list
  const allowed = new Set(allowedUserServers.filter((name) => !RESERVED_MCP_NAMES.has(name.toLowerCase())))
  return list.filter(
    (s) => s.name === PROJECT_TOOLS_SERVER || s.name === AGENT_TOOLS_SERVER || allowed.has(s.name)
  )
}

class StdioMcpConnection implements McpConnection {
  readonly serverName: string
  instructions?: string
  private child: ChildProcessWithoutNullStreams
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private closed = false
  private closedPromise: Promise<void>
  private buffer = ''
  private decoder = new StringDecoder('utf8')

  constructor(private readonly server: ResolvedMcp, cwd?: string) {
    this.serverName = server.name
    if (!server.command) throw Error(`MCP stdio server "${server.name}" is missing a command.`)
    // Spread server.env AFTER agentEnv() so ELECTRON_RUN_AS_NODE=1 is preserved for built-in servers.
    const env = { ...agentEnv(), ...(server.env ?? {}) }
    this.child = spawn(server.command, server.args ?? [], {
      ...(cwd ? { cwd } : {}),
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.closedPromise = new Promise<void>((resolve) => {
      this.child.once('close', () => {
        this.closed = true
        this.failAll(new Error(`MCP server "${this.serverName}" exited.`))
        resolve()
      })
      this.child.once('error', (err) => {
        this.closed = true
        this.failAll(new Error(`MCP server "${this.serverName}" failed: ${err.message}`))
        resolve()
      })
    })
    this.child.stdout.on('data', (chunk: Buffer) => this.onData(this.decoder.write(chunk)))
    this.child.stdout.on('end', () => this.onData(this.decoder.end(), true))
    // Drain stderr continuously so verbose stdio MCP servers (e.g. aide_browser) cannot fill the pipe buffer and deadlock.
    this.child.stderr.on('error', () => { /* ignore stderr close errors */ })
    this.child.stderr.resume()
    this.child.stdin.on('error', () => { /* handled via child close */ })
  }

  private onData(text: string, final = false): void {
    this.buffer += text
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_LINE_BYTES) {
      this.buffer = ''
      this.failAll(new Error(`MCP server "${this.serverName}" response exceeded size limit.`))
      void this.close()
      return
    }
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line) this.handleLine(line)
    }
    if (final && this.buffer.trim()) {
      const rest = this.buffer.trim()
      this.buffer = ''
      this.handleLine(rest)
    }
  }

  private handleLine(line: string): void {
    let msg: any
    try { msg = JSON.parse(line) } catch { return }
    if (!msg || typeof msg !== 'object' || typeof msg.id !== 'number') return
    const waiter = this.pending.get(msg.id)
    if (!waiter) return
    this.pending.delete(msg.id)
    clearTimeout(waiter.timer)
    if (msg.error) {
      const message = typeof msg.error.message === 'string' ? msg.error.message : 'MCP error'
      waiter.reject(new Error(message))
    } else {
      waiter.resolve(msg.result)
    }
  }

  private failAll(error: Error): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
      this.pending.delete(id)
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    if (this.closed) return Promise.reject(new Error(`MCP server "${this.serverName}" is closed.`))
    if (signal?.aborted) return Promise.reject(new Error('MCP request aborted.'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new Error('MCP request aborted.'))
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        reject(new Error(`MCP server "${this.serverName}" timed out on ${method}.`))
      }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (v) => { signal?.removeEventListener('abort', onAbort); resolve(v) },
        reject: (e) => { signal?.removeEventListener('abort', onAbort); reject(e) },
        timer
      })
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error('Failed to write MCP request.'))
      }
    })
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n')
    } catch { /* ignore notification write errors on shutdown */ }
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    const res = await this.request(
      'initialize',
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'aIDE', version: '0.1.0' } },
      INIT_TIMEOUT_MS,
      signal
    )
    if (typeof res?.instructions === 'string' && res.instructions.trim()) {
      this.instructions = res.instructions.trim()
    }
    this.notify('notifications/initialized')
  }

  async listTools(signal?: AbortSignal): Promise<{ name: string; description?: string; inputSchema?: Record<string, unknown> }[]> {
    const tools: { name: string; description?: string; inputSchema?: Record<string, unknown> }[] = []
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const res = await this.request('tools/list', cursor ? { cursor } : {}, INIT_TIMEOUT_MS, signal)
      if (!Array.isArray(res?.tools)) throw Error(`MCP server "${this.serverName}" returned invalid tools/list.`)
      for (const tool of res.tools) {
        if (tool && typeof tool.name === 'string') tools.push(tool)
      }
      if (!res.nextCursor) return tools
      if (typeof res.nextCursor !== 'string' || res.nextCursor === cursor) throw Error(`MCP server "${this.serverName}" returned invalid tools cursor.`)
      cursor = res.nextCursor
    }
    throw Error(`MCP server "${this.serverName}" exceeded maximum tools/list pages.`)
  }

  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const timeoutMs = this.serverName === TEST_TOOLS_SERVER ? TEST_TOOLS_CALL_TIMEOUT_MS : CALL_TIMEOUT_MS
    return this.request('tools/call', { name, arguments: args }, timeoutMs, signal)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.failAll(new Error(`MCP server "${this.serverName}" closed.`))
    try { this.child.stdin.end() } catch { /* ignore */ }
    const signalGroup = (sig: NodeJS.Signals) => {
      if (!this.child.pid) return
      try { process.kill(-this.child.pid, sig) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') this.child.kill(sig)
      }
    }
    signalGroup('SIGTERM')
    const killTimer = setTimeout(() => signalGroup('SIGKILL'), 250)
    await Promise.race([this.closedPromise, new Promise<void>((r) => setTimeout(r, 600))])
    clearTimeout(killTimer)
    signalGroup('SIGKILL')
  }
}

async function readHttpRpcBody(response: Response, rpcId: number): Promise<any> {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    return response.json()
  }
  if (!response.body) throw Error('Empty MCP SSE response.')
  let matched: any
  const decoder = new TextDecoder()
  const sse = new SseDecoder((data) => {
    if (!data || matched !== undefined) return
    try {
      const parsed = JSON.parse(data)
      if (parsed && typeof parsed === 'object' && parsed.id === rpcId) matched = parsed
    } catch { /* skip non-JSON frame */ }
  })
  for await (const chunk of response.body) {
    sse.push(decoder.decode(chunk, { stream: true }))
    if (matched !== undefined) break
  }
  if (matched === undefined) sse.push(decoder.decode(), true)
  await response.body.cancel().catch(() => {})
  if (matched === undefined) throw Error('MCP stream ended without a matching response.')
  return matched
}

class HttpMcpConnection implements McpConnection {
  readonly serverName: string
  instructions?: string
  private sessionId: string | null = null
  private protocolVersion = PROTOCOL_VERSION
  private nextId = 1

  constructor(private readonly server: ResolvedMcp, private readonly fetcher: typeof fetch = (...a) => fetch(...a)) {
    this.serverName = server.name
    if (!server.url) throw Error(`MCP HTTP server "${server.name}" is missing a URL.`)
  }

  private async post(body: Record<string, unknown>, rpcId: number | undefined, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await this.fetcher(this.server.url!, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          ...this.server.headers,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': this.protocolVersion,
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {})
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...body })
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw Error(`MCP HTTP server "${this.serverName}" returned HTTP ${response.status}.`)
      }
      this.sessionId = response.headers.get('mcp-session-id') ?? this.sessionId
      if (rpcId === undefined) {
        await response.body?.cancel().catch(() => {})
        return undefined
      }
      const payload = await readHttpRpcBody(response, rpcId)
      if (!payload || payload.id !== rpcId) throw Error(`MCP HTTP server "${this.serverName}" returned invalid JSON-RPC response.`)
      if (payload.error) throw Error(typeof payload.error.message === 'string' ? payload.error.message : 'MCP error')
      return payload.result
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    const id = this.nextId++
    const res = await this.post(
      { id, method: 'initialize', params: { protocolVersion: this.protocolVersion, capabilities: {}, clientInfo: { name: 'aIDE', version: '0.1.0' } } },
      id,
      INIT_TIMEOUT_MS,
      signal
    )
    if (typeof res?.protocolVersion === 'string') this.protocolVersion = res.protocolVersion
    if (typeof res?.instructions === 'string' && res.instructions.trim()) this.instructions = res.instructions.trim()
    await this.post({ method: 'notifications/initialized' }, undefined, INIT_TIMEOUT_MS, signal)
  }

  async listTools(signal?: AbortSignal): Promise<{ name: string; description?: string; inputSchema?: Record<string, unknown> }[]> {
    const tools: { name: string; description?: string; inputSchema?: Record<string, unknown> }[] = []
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const id = this.nextId++
      const res = await this.post({ id, method: 'tools/list', params: cursor ? { cursor } : {} }, id, INIT_TIMEOUT_MS, signal)
      if (!Array.isArray(res?.tools)) throw Error(`MCP HTTP server "${this.serverName}" returned invalid tools/list.`)
      for (const tool of res.tools) {
        if (tool && typeof tool.name === 'string') tools.push(tool)
      }
      if (!res.nextCursor) return tools
      if (typeof res.nextCursor !== 'string' || res.nextCursor === cursor) throw Error(`MCP HTTP server "${this.serverName}" returned invalid tools cursor.`)
      cursor = res.nextCursor
    }
    throw Error(`MCP HTTP server "${this.serverName}" exceeded maximum tools/list pages.`)
  }

  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const id = this.nextId++
    return this.post({ id, method: 'tools/call', params: { name, arguments: args } }, id, CALL_TIMEOUT_MS, signal)
  }

  async close(): Promise<void> {
    if (!this.sessionId) return
    const sid = this.sessionId
    this.sessionId = null
    await this.fetcher(this.server.url!, {
      method: 'DELETE',
      redirect: 'error',
      signal: AbortSignal.timeout(2_000),
      headers: { ...this.server.headers, 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': this.protocolVersion }
    }).then((r) => r.body?.cancel()).catch(() => {})
  }
}

export class OpenRouterMcpHub {
  private connections = new Map<string, McpConnection>()
  private bindings = new Map<string, McpToolBinding>()
  readonly instructions: string[] = []
  readonly warnings: string[] = []

  constructor(private readonly allowImages: boolean) {}

  get tools(): OpenRouterFunctionTool[] {
    return [...this.bindings.values()].map((b) => b.definition)
  }

  getBinding(flatName: string): McpToolBinding | undefined {
    return this.bindings.get(flatName)
  }

  async connect(
    servers: ResolvedMcp[],
    opts: { reservedToolNames: Set<string>; cwd?: string; requireAgentTools?: boolean; signal?: AbortSignal }
  ): Promise<void> {
    const used = new Set(opts.reservedToolNames)
    for (const server of servers) {
      const required = server.name === AGENT_TOOLS_SERVER || (opts.requireAgentTools && server.name === AGENT_TOOLS_SERVER)
      if (server.transport === 'sse') {
        this.warnings.push(`MCP server "${server.name}" skipped: OpenRouter API requires Streamable HTTP or stdio.`)
        continue
      }
      let conn: StdioMcpConnection | HttpMcpConnection | undefined
      try {
        conn = server.transport === 'stdio' ? new StdioMcpConnection(server, opts.cwd) : new HttpMcpConnection(server)
        await conn.initialize(opts.signal)
        const discovered = await conn.listTools(opts.signal)
        this.connections.set(server.name, conn)
        if (conn.instructions) this.instructions.push(`[MCP ${server.name}] ${conn.instructions}`)
        for (const tool of discovered) {
          const flat = flatToolName(`mcp__${server.name}`, tool.name)
          if (used.has(flat)) {
            if (required) throw Error(`Duplicate MCP tool name "${flat}" on required server "${server.name}".`)
            this.warnings.push(`MCP tool "${server.name}.${tool.name}" skipped due to name collision.`)
            continue
          }
          used.add(flat)
          this.bindings.set(flat, {
            flatName: flat,
            serverName: server.name,
            originalName: tool.name,
            displayName: `${server.name}.${tool.name}`,
            definition: {
              type: 'function',
              function: {
                name: flat,
                ...(typeof tool.description === 'string' && tool.description ? { description: tool.description } : {}),
                parameters: sanitizeSchema(tool.inputSchema)
              }
            }
          })
        }
      } catch (error) {
        await conn?.close().catch(() => {})
        if (required) {
          await this.close()
          throw Error(`Required MCP server "${server.name}" failed to initialize: ${error instanceof Error ? error.message : 'unknown error'}`)
        }
        this.warnings.push(`MCP server "${server.name}" could not start and was skipped.`)
      }
    }
    if (opts.requireAgentTools && !this.connections.has(AGENT_TOOLS_SERVER)) {
      await this.close()
      throw Error('Required aide_agent MCP server is unavailable.')
    }
  }

  async call(flatName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
    const binding = this.bindings.get(flatName)
    if (!binding) return { isError: true, output: `Unknown MCP tool: ${flatName}` }
    const conn = this.connections.get(binding.serverName)
    if (!conn) return { isError: true, output: `MCP server "${binding.serverName}" is not connected.` }
    try {
      const result = await conn.callTool(binding.originalName, args, signal)
      return formatMcpCallResult(result, this.allowImages)
    } catch (error) {
      return {
        isError: true,
        output: `MCP tool ${binding.displayName} failed: ${error instanceof Error ? error.message : 'unknown error'}`
      }
    }
  }

  async close(): Promise<void> {
    const conns = [...this.connections.values()]
    this.connections.clear()
    this.bindings.clear()
    await Promise.allSettled(conns.map((c) => c.close()))
  }
}
