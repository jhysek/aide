import type { McpServerConfig } from '@shared/mcp'
import type { ProjectSettings, Provider } from '@shared/types'
import { getProject } from '../repo'
import { listServers, getSecret } from './registry'
import { getMcpOAuth } from './oauth'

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
export async function resolveMcpForRun({ projectId, readOnly, provider }: { projectId: string; readOnly: boolean; provider: Provider }): Promise<{ servers: ResolvedMcp[]; skipped: string[] }> {
  const settings = getProject(projectId).settings
  const servers: ResolvedMcp[] = []
  const skipped: string[] = []
  for (const server of enabledServers(listServers(), settings, readOnly)) {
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
