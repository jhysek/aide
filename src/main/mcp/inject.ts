import type { McpServerConfig } from '@shared/mcp'
import type { ProjectSettings, Provider } from '@shared/types'
import { getProject } from '../repo'
import { listServers, getSecret } from './registry'
import { getMcpOAuth } from './oauth'
import { PROJECT_TOOLS_CONTEXT_ENV, PROJECT_TOOLS_SERVER } from '@shared/projectTools'

/** Main-process only. Never expose these headers over IPC or in argv. */
export interface ResolvedMcp {
  name: string
  transport: McpServerConfig['transport']
  url?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  headers: Record<string, string>
}
export function enabledServers(servers: McpServerConfig[], settings: Pick<ProjectSettings, 'mcpOverrides'>, readOnly: boolean): McpServerConfig[] {
  return servers.filter((s) => (settings.mcpOverrides?.[s.id] ?? s.enabledByDefault) && (!readOnly || s.allowReadOnlyRoles))
}
export async function resolveHeaders(server: McpServerConfig): Promise<Record<string, string> | null> {
  if (server.auth.kind === 'none') return {}
  if (server.auth.kind === 'oauth') {
    const token = await getMcpOAuth().getValidAccessToken(server.id)
    return token ? { Authorization: `Bearer ${token}` } : null
  }
  const token = getSecret(server.id)?.token
  if (!token) return null
  return server.auth.kind === 'bearer' ? { Authorization: `Bearer ${token}` } : { [server.auth.headerName]: token }
}
/**
 * The built-in read-only project tools server (src/main/projectTools/server.ts), run by the
 * Electron binary as plain Node. `snapshotFile` is the run's private context file.
 */
export function builtinProjectTools(snapshotFile: string, script: string, execPath: string = process.execPath): ResolvedMcp {
  return {
    name: PROJECT_TOOLS_SERVER, transport: 'stdio', command: execPath, args: [script],
    env: { ELECTRON_RUN_AS_NODE: '1', [PROJECT_TOOLS_CONTEXT_ENV]: snapshotFile }, headers: {}
  }
}

export async function resolveMcpForRun({ projectId, readOnly, provider, projectTools }: {
  projectId: string
  readOnly: boolean
  provider: Provider
  /** Adds the built-in `aide_project` server for every role, including read-only ones. */
  projectTools?: { file: string; script: string; execPath?: string }
}): Promise<{ servers: ResolvedMcp[]; skipped: string[] }> {
  const settings = getProject(projectId).settings
  const enabled = enabledServers(listServers(), settings, readOnly)
  if (provider === 'gemini') {
    return {
      servers: [],
      skipped: enabled.map((s) => `MCP server "${s.name}" skipped: Antigravity CLI (agy) does not support per-run MCP injection; configure it in agy instead.`)
    }
  }
  const servers: ResolvedMcp[] = projectTools ? [builtinProjectTools(projectTools.file, projectTools.script, projectTools.execPath)] : []
  const skipped: string[] = []
  for (const server of enabled) {
    if (projectTools && server.name === PROJECT_TOOLS_SERVER) {
      skipped.push(`MCP server "${server.name}" skipped: the name is reserved for aIDE's built-in project tools; rename the server.`)
      continue
    }
    if (provider !== 'claude' && server.transport === 'sse') {
      skipped.push(`MCP server "${server.name}" skipped: Codex requires Streamable HTTP or stdio; use the server's HTTP endpoint.`)
      continue
    }
    try {
      const headers = await resolveHeaders(server)
      if (!headers) { skipped.push(`MCP server "${server.name}" skipped: login required.`); continue }
      servers.push({ name: server.name, transport: server.transport, url: server.url, command: server.command, args: server.args, env: server.env, headers })
    } catch {
      skipped.push(`MCP server "${server.name}" skipped: credentials unavailable; log in again.`)
    }
  }
  return { servers, skipped }
}
export function mcpRunMessage(resolved: Awaited<ReturnType<typeof resolveMcpForRun>>): string | null {
  const lines = resolved.servers.length ? [`MCP servers: ${resolved.servers.map((s) => s.name).join(', ')}.`] : []
  lines.push(...resolved.skipped)
  return lines.join('\n') || null
}
