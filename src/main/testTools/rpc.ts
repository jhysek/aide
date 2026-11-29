import {
  TEST_TOOLS_DEFAULT_TIMEOUT_SEC,
  TEST_TOOLS_MAX_TIMEOUT_SEC,
  TEST_TOOLS_SERVER,
  type TestToolsContext
} from '@shared/testTools'
import { resolveTestCwd, runTests, type TestCommandStatus } from './runner'
import { validateTestCommand } from './policy'

/** Minimal MCP (JSON-RPC 2.0) dispatcher for the built-in quiet test runner; newline-delimited over stdio. */

export const PROTOCOL_VERSION = '2025-06-18'
export const SERVER_VERSION = '1.0.0'

type Id = string | number | null
interface Request { jsonrpc?: string; id?: Id; method?: unknown; params?: unknown }

export interface TestToolCallResult {
  content: [{ type: 'text'; text: string }]
  isError: boolean
  structuredContent?: {
    status: 'passed' | 'failed'
    results: {
      command: string
      status: TestCommandStatus
      exitCode: number | null
      durationMs: number
      logFile: string | null
    }[]
  }
}

export interface ParsedCliRunArgs {
  command?: string
  cwd?: string
  timeoutSec?: number
}

const reply = (id: Id, result: unknown) => ({ jsonrpc: '2.0', id, result })
const error = (id: Id, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

function quoteArgForShell(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, "'\\''")}'`
}

/** Parses CLI arguments for `testTools.js run [--cwd <rel>] [--timeout <sec>] [--command <cmd>] [-- <command...>]`. */
export function parseCliRunArgs(args: string[]): ParsedCliRunArgs {
  let command: string | undefined
  let cwd: string | undefined
  let timeoutSec: number | undefined
  const positional: string[] = []

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (arg === '--cwd') {
      const value = args[++i]
      if (value === undefined) throw new Error('Missing value for --cwd')
      cwd = value
    } else if (arg.startsWith('--cwd=')) {
      cwd = arg.slice('--cwd='.length)
    } else if (arg === '--timeout') {
      const value = args[++i]
      if (value === undefined) throw new Error('Missing value for --timeout')
      timeoutSec = Number(value)
    } else if (arg.startsWith('--timeout=')) {
      timeoutSec = Number(arg.slice('--timeout='.length))
    } else if (arg === '--command') {
      const value = args[++i]
      if (value === undefined) throw new Error('Missing value for --command')
      command = value
    } else if (arg.startsWith('--command=')) {
      command = arg.slice('--command='.length)
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      positional.push(...args.slice(i))
      break
    }
  }

  if (command !== undefined && positional.length > 0) {
    throw new Error('Pass either --command or positional command arguments, not both')
  }
  if (positional.length === 1) {
    command = positional[0]
  } else if (positional.length > 1) {
    command = positional.map(quoteArgForShell).join(' ')
  }

  return {
    ...(command !== undefined ? { command } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(timeoutSec !== undefined ? { timeoutSec } : {})
  }
}

export function listTools() {
  return [
    {
      name: 'run_tests',
      description:
        'Use instead of Bash for project tests, typechecks, linters and builds whose full output is not needed (pnpm test, npm test, pytest, go test, cargo test, etc.). Every command must pass the irreversible-command and path rules; rejected commands require the normal shell approval flow. On success it returns one concise PASSED line per command; on failure it returns only the failing tests and error messages plus a full log path that can be read for more.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          command: {
            type: 'string',
            description:
              'Command to validate and run (e.g. "pnpm test", "npm test -- src/foo.test.ts", "pytest tests/test_x.py -k name"). Prefer targeted commands. Omitting it runs the default verification commands; when verification gates are on, aIDE runs the project checks automatically after your turn, so that is usually unnecessary.'
          },
          cwd: {
            type: 'string',
            description: 'Working directory relative to the run root. Must stay inside the run directory.'
          },
          timeoutSec: {
            type: 'integer',
            minimum: 1,
            maximum: TEST_TOOLS_MAX_TIMEOUT_SEC,
            description: `Total timeout for the entire call, shared by all commands, in seconds (1..${TEST_TOOLS_MAX_TIMEOUT_SEC}, default ${TEST_TOOLS_DEFAULT_TIMEOUT_SEC}).`
          }
        }
      }
    }
  ]
}

export async function callTool(
  name: string,
  rawArgs: unknown,
  ctx: TestToolsContext | null,
  signal?: AbortSignal
): Promise<TestToolCallResult> {
  if (name !== 'run_tests') {
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
  }
  if (!ctx) {
    return { content: [{ type: 'text', text: 'Test runner context is unavailable.' }], isError: true }
  }
  if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
    return { content: [{ type: 'text', text: 'Invalid arguments: expected an object.' }], isError: true }
  }
  const args = (rawArgs ?? {}) as Record<string, unknown>

  if (args.command !== undefined && typeof args.command !== 'string') {
    return { content: [{ type: 'text', text: 'Invalid "command": expected a string.' }], isError: true }
  }
  if (args.cwd !== undefined && typeof args.cwd !== 'string') {
    return { content: [{ type: 'text', text: 'Invalid "cwd": expected a string.' }], isError: true }
  }

  let timeoutSec = TEST_TOOLS_DEFAULT_TIMEOUT_SEC
  if (args.timeoutSec !== undefined) {
    if (
      typeof args.timeoutSec !== 'number' ||
      !Number.isFinite(args.timeoutSec) ||
      args.timeoutSec < 1 ||
      args.timeoutSec > TEST_TOOLS_MAX_TIMEOUT_SEC
    ) {
      return {
        content: [{ type: 'text', text: `Invalid "timeoutSec": expected a number between 1 and ${TEST_TOOLS_MAX_TIMEOUT_SEC}.` }],
        isError: true
      }
    }
    timeoutSec = Math.floor(args.timeoutSec)
  }

  let effectiveCwd: string
  try {
    effectiveCwd = resolveTestCwd(ctx.cwd, args.cwd as string | undefined)
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Invalid "cwd": ${err instanceof Error ? err.message : String(err)}` }],
      isError: true
    }
  }

  const rawCommand = typeof args.command === 'string' ? args.command.trim() : ''
  const commands = rawCommand ? [{ command: rawCommand }] : ctx.defaultCommands
  if (!commands.length) {
    return {
      content: [
        {
          type: 'text',
          text: 'No default test commands are configured or detected for this project. Pass a "command" argument (for example "npm test" or "pytest").'
        }
      ],
      isError: false,
      structuredContent: { status: 'failed', results: [] }
    }
  }

  try {
    for (const spec of commands) {
      if (!spec.reason) validateTestCommand(spec.command, ctx, effectiveCwd)
    }
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Command rejected: ${err instanceof Error ? err.message : String(err)}` }],
      isError: true
    }
  }

  const outcome = await runTests({
    cwd: effectiveCwd,
    rootCwd: ctx.cwd,
    repoPath: ctx.repoPath,
    commands,
    timeoutMs: timeoutSec * 1000,
    logDir: ctx.logDir,
    signal
  })

  return {
    content: [{ type: 'text', text: outcome.text }],
    // Failing tests are a valid tool result, not an MCP protocol/invocation error.
    isError: false,
    structuredContent: {
      status: outcome.status,
      results: outcome.results.map(({ command, status, exitCode, durationMs, logFile }) => ({
        command,
        status,
        exitCode,
        durationMs,
        logFile
      }))
    }
  }
}

/** Handles one parsed JSON-RPC message; returns the response, or null for notifications. */
export async function handleMessage(message: unknown, ctx: TestToolsContext | null, signal?: AbortSignal): Promise<object | null> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return error(null, -32600, 'Invalid Request')
  const req = message as Request
  const isNotification = !Object.hasOwn(req, 'id')
  const id: Id = isNotification ? null : (req.id ?? null)
  if (typeof req.method !== 'string') return isNotification ? null : error(id, -32600, 'Invalid Request')
  if (isNotification) return null
  const params = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>

  switch (req.method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION
      return reply(id, {
        protocolVersion: requested,
        capabilities: { tools: {} },
        serverInfo: { name: TEST_TOOLS_SERVER, version: SERVER_VERSION },
        instructions:
          'Use run_tests for project tests, typechecks, linters, and builds. Commands must pass the irreversible-command and path rules; rejected commands require the normal shell approval flow. Returns one line on success and only failing test details plus a full log path on failure. The timeout is shared by all commands in a call.'
      })
    }
    case 'ping':
      return isNotification ? null : reply(id, {})
    case 'tools/list':
      return reply(id, { tools: listTools() })
    case 'tools/call': {
      if (typeof params.name !== 'string') return error(id, -32602, 'Invalid params: "name" is required')
      signal?.throwIfAborted()
      return reply(id, await callTool(params.name, params.arguments, ctx, signal))
    }
    default:
      if (isNotification) return null
      return error(id, -32601, `Method not found: ${req.method}`)
  }
}

/** Serializes tool execution while processing cancellations immediately, including queued calls. */
export class TestToolsSession {
  private calls = new Map<Id, AbortController>()
  private queue = Promise.resolve()
  private closed = false

  constructor(private ctx: TestToolsContext | null) {}

  async handleMessage(message: unknown): Promise<object | null> {
    const req = message as Request | null
    if (req?.method === 'notifications/cancelled' && !Object.hasOwn(req, 'id')) {
      const requestId = (req.params as { requestId?: Id } | undefined)?.requestId
      if (requestId !== undefined) this.calls.get(requestId)?.abort()
      return null
    }
    if (req?.method !== 'tools/call' || !Object.hasOwn(req, 'id')) return handleMessage(message, this.ctx)
    const id = req.id ?? null
    if (this.closed) return error(id, -32800, 'Server is shutting down')
    if (this.calls.has(id)) return error(id, -32600, 'Duplicate request id')
    const controller = new AbortController()
    this.calls.set(id, controller)
    const pending = this.queue.then(() => handleMessage(message, this.ctx, controller.signal))
    this.queue = pending.then(() => {}, () => {})
    try {
      return await pending
    } catch (err) {
      return controller.signal.aborted
        ? error(id, -32800, 'Request cancelled')
        : error(id, -32603, err instanceof Error ? err.message : String(err))
    } finally {
      this.calls.delete(id)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    for (const controller of this.calls.values()) controller.abort()
    await this.queue
  }
}

/** Handles one input line; returns the serialized response line, or null. */
export async function handleLine(line: string, ctx: TestToolsContext | null, session?: TestToolsSession): Promise<string | null> {
  const trimmed = line.trim()
  if (!trimmed) return null
  let message: unknown
  try {
    message = JSON.parse(trimmed)
  } catch {
    return JSON.stringify(error(null, -32700, 'Parse error'))
  }
  const dispatch = (m: unknown) => session ? session.handleMessage(m) : handleMessage(m, ctx)
  if (Array.isArray(message)) {
    const responses = (await Promise.all(message.map(dispatch))).filter(Boolean)
    return responses.length ? JSON.stringify(responses) : null
  }
  const response = await dispatch(message)
  return response ? JSON.stringify(response) : null
}
