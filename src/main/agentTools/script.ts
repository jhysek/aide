import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentToolsContext } from '@shared/agentTools'
import { contextSchema } from './client'

export function agentToolsScript(): string | null {
  for (const file of [join(__dirname, 'agentTools.js'), join(__dirname, '..', 'agentTools.js')]) {
    if (existsSync(file)) return file
  }
  return null
}

/** Only this path is passed to the child process; the bearer stays in a private file. */
export function prepareAgentToolsContext(context: AgentToolsContext): { file: string; cleanup(): void } {
  const value = contextSchema.parse(context)
  const dir = mkdtempSync(join(tmpdir(), 'aide-agent-tools-'))
  try {
    chmodSync(dir, 0o700)
    const file = join(dir, 'context.json')
    writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
