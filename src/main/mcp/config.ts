import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BROWSER_TOOLS_SERVER } from '@shared/browserTools'
import { AGENT_TOOLS_SERVER } from '@shared/agentTools'
import { TEST_TOOLS_SERVER } from '@shared/testTools'
import type { ResolvedMcp } from './inject'

/** JSON escaping is valid in a TOML basic string; TOML also requires escaping DEL. */
const toml = (value: string): string => JSON.stringify(value).replace(/\u007f/g, '\\u007f')
export function claudeMcpConfig(servers: ResolvedMcp[]): { file?: string; env?: Record<string, string>; cleanup: () => void } {
  if (!servers.length) return { cleanup: () => {} }
  const dir = mkdtempSync(join(tmpdir(), 'aide-mcp-'))
  try {
    const env: Record<string, string> = {}
    const mcpServers = Object.fromEntries(servers.map((s, serverIndex) => {
      const headers = Object.fromEntries(Object.entries(s.headers).map(([key, value], i) => {
        const variable = `AIDE_MCP_${s.name.toUpperCase().replace(/-/g, '_')}_${serverIndex}_${i}`
        env[variable] = value
        return [key, '${' + variable + '}']
      }))
      return [s.name, s.transport === 'stdio' ? { type: 'stdio', command: s.command, args: s.args ?? [], env: s.env ?? {} } : { type: s.transport, url: s.url, headers }]
    }))
    const file = join(dir, 'mcp.json')
    writeFileSync(file, JSON.stringify({ mcpServers }), { mode: 0o600 })
    return { file, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
export function codexMcpConfig(servers: ResolvedMcp[]): { args: string[]; env?: Record<string, string> } {
  if (!servers.length) return { args: [] }
  const args: string[] = []
  const env: Record<string, string> = {}
  for (const [index, s] of servers.entries()) {
    // MCP runs outside Codex's sandbox; tests must use the shell CLI fallback instead.
    if (s.name.toLowerCase() === TEST_TOOLS_SERVER) continue
    if (s.transport === 'sse') continue // Filtered and logged by resolveMcpForRun.
    const fields: Record<string, string> = { enabled: 'true' }
    if (s.transport === 'stdio') {
      fields.command = toml(s.command!)
      fields.args = `[${(s.args ?? []).map(toml).join(',')}]`
      fields.env = `{${Object.entries(s.env ?? {}).map(([key, value]) => `${toml(key)}=${toml(value)}`).join(',')}}`
      // CLI permission to call MCP is separate from aIDE's human approval cards.
      if (s.name === BROWSER_TOOLS_SERVER || s.name === AGENT_TOOLS_SERVER) {
        fields.default_tools_approval_mode = '"approve"'
      }
    } else {
      fields.url = toml(s.url!)
      const headers = Object.entries(s.headers).map(([key, value], i) => {
        const variable = `AIDE_MCP_${s.name.toUpperCase().replace(/-/g, '_')}_${index}_${i}`
        env[variable] = value
        return `${toml(key)}=${toml(variable)}`
      })
      fields.env_http_headers = `{${headers.join(',')}}`
    }
    // Replace the complete entry so a same-named user entry cannot retain a conflicting transport/auth.
    args.push('-c', `mcp_servers.${s.name}={${Object.entries(fields).map(([key, value]) => `${key}=${value}`).join(',')}}`)
  }
  return { args, env }
}
