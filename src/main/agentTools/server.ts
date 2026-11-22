import { lstatSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { AGENT_TOOLS_CONTEXT_ENV, type AgentToolsContext } from '@shared/agentTools'
import { contextSchema } from './client'
import { handleLine } from './rpc'

function loadContext(): AgentToolsContext | null {
  try {
    const file = process.env[AGENT_TOOLS_CONTEXT_ENV]
    if (!file) throw Error('Missing context file')
    const stat = lstatSync(file)
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > 256 * 1024) throw Error('Invalid context file')
    return contextSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    process.stderr.write('aide_agent: private context unavailable\n')
    return null
  }
}

const ctx = loadContext()
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
let queue = Promise.resolve()
rl.on('line', (line) => {
  queue = queue.then(async () => {
    try {
      const out = await handleLine(line, ctx)
      if (out) process.stdout.write(`${out}\n`)
    } catch { process.stderr.write('aide_agent: request failed; do not automatically retry mutations\n') }
  })
})
rl.on('close', () => { void queue.then(() => process.exit(0)) })
