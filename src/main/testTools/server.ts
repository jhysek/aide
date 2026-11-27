import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { TEST_TOOLS_CONTEXT_ENV, type TestToolsContext } from '@shared/testTools'
import { callTool, handleLine, parseCliRunArgs, TestToolsSession } from './rpc'

/**
 * Entry point of the built-in `aide_tests` MCP server and CLI fallback (out/main/testTools.js).
 * Launched as `<electron> testTools.js` with ELECTRON_RUN_AS_NODE=1.
 * In MCP mode, stdout carries only JSON-RPC messages; diagnostics go to stderr.
 * In CLI mode (`testTools.js run [--cwd <rel>] [--timeout <sec>] [-- <command...>]`),
 * stdout carries the formatted summary and exit code is 0 on pass, 1 on failure.
 */
function loadContext(): TestToolsContext | null {
  const file = process.env[TEST_TOOLS_CONTEXT_ENV]
  if (!file) {
    process.stderr.write(`aide_tests: ${TEST_TOOLS_CONTEXT_ENV} is not set\n`)
    return null
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as TestToolsContext
  } catch (error) {
    process.stderr.write(`aide_tests: cannot read context: ${error instanceof Error ? error.message : String(error)}\n`)
    return null
  }
}

async function runCli(args: string[]): Promise<void> {
  const ctx = loadContext()
  if (!ctx) {
    process.exit(1)
  }
  let parsed
  try {
    parsed = parseCliRunArgs(args)
  } catch (error) {
    process.stderr.write(`aide_tests: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
  for (const signal of signals) process.on(signal, abort)
  try {
    const result = await callTool('run_tests', parsed, ctx, controller.signal)
    const text = result.content.map((c) => c.text).join('\n')
    if (text) process.stdout.write(`${text}\n`)
    const ok = !result.isError && result.structuredContent?.status === 'passed'
    process.exitCode = ok ? 0 : 1
  } finally {
    for (const signal of signals) process.off(signal, abort)
  }
}

function runMcpServer(): void {
  const ctx = loadContext()
  const session = new TestToolsSession(ctx)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const pending = new Set<Promise<void>>()
  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    rl.close()
    process.stdin.pause()
    // Detached test groups must be killed and dependency links removed before Node exits.
    await session.close()
    await Promise.allSettled(pending)
    process.exit(0)
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => { void shutdown() })
  process.stdout.on('error', () => { void shutdown() })
  process.stdin.on('error', () => { void shutdown() })
  rl.on('line', (line) => {
    if (stopping) return
    // Do not queue input behind the active command: cancellation must be received immediately.
    const request = (async () => {
      try {
        const out = await handleLine(line, ctx, session)
        if (out && !stopping) process.stdout.write(`${out}\n`)
      } catch (error) {
        process.stderr.write(`aide_tests: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      }
    })()
    pending.add(request)
    void request.finally(() => pending.delete(request))
  })
  rl.on('close', () => { void shutdown() })
}

const args = process.argv.slice(2)
if (args[0] === 'run') {
  runCli(args.slice(1)).catch((error) => {
    process.stderr.write(`aide_tests: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
} else {
  runMcpServer()
}
