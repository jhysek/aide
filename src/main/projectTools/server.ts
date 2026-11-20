import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { PROJECT_TOOLS_CONTEXT_ENV, type ProjectToolsContext } from '@shared/projectTools'
import { handleLine } from './rpc'

/**
 * Entry point of the built-in `aide_project` MCP server (out/main/projectTools.js). Launched by
 * the agent CLIs as `<electron> projectTools.js` with ELECTRON_RUN_AS_NODE=1. stdout carries
 * only JSON-RPC messages; diagnostics go to stderr.
 */
function loadContext(): ProjectToolsContext | null {
  const file = process.env[PROJECT_TOOLS_CONTEXT_ENV]
  if (!file) { process.stderr.write(`aide_project: ${PROJECT_TOOLS_CONTEXT_ENV} is not set\n`); return null }
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ProjectToolsContext
  } catch (error) {
    process.stderr.write(`aide_project: cannot read context: ${error instanceof Error ? error.message : String(error)}\n`)
    return null
  }
}

const ctx = loadContext()
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
let queue = Promise.resolve()
rl.on('line', (line) => {
  // Keep responses in request order.
  queue = queue.then(async () => {
    try {
      const out = await handleLine(line, ctx)
      if (out) process.stdout.write(`${out}\n`)
    } catch (error) {
      process.stderr.write(`aide_project: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    }
  })
})
rl.on('close', () => { void queue.then(() => process.exit(0)) })
