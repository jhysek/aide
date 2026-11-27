import type { McpServerConfig } from '@shared/mcp'
import type { ProjectSettings, Provider } from '@shared/types'
import { getProject } from '../repo'
import { listServers, getSecret } from './registry'
import { getMcpOAuth } from './oauth'
import { PROJECT_TOOLS_CONTEXT_ENV, PROJECT_TOOLS_SERVER } from '@shared/projectTools'
import { BROWSER_TOOLS_EXECUTABLE_ENV, BROWSER_TOOLS_OUTPUT_DIR_ENV, BROWSER_TOOLS_SERVER } from '@shared/browserTools'
import { AGENT_TOOLS_CONTEXT_ENV, AGENT_TOOLS_SERVER } from '@shared/agentTools'
import { TEST_TOOLS_CONTEXT_ENV, TEST_TOOLS_SERVER } from '@shared/testTools'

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

export function builtinAgentTools(contextFile: string, script: string, execPath: string = process.execPath): ResolvedMcp {
  return {
    name: AGENT_TOOLS_SERVER, transport: 'stdio', command: execPath, args: [script],
    env: { ELECTRON_RUN_AS_NODE: '1', [AGENT_TOOLS_CONTEXT_ENV]: contextFile }, headers: {}
  }
}

/**
 * The built-in Playwright MCP server (src/main/browserTools/server.ts), run by the Electron
 * binary as plain Node. `outputDir` is the run's private artifact directory outside the repo.
 */
export function builtinBrowserTools(
  outputDir: string,
  script: string,
  execPath: string = process.execPath,
  opts: { imageResponses?: 'allow' | 'omit' } = {}
): ResolvedMcp {
  const env: Record<string, string> = {
    ELECTRON_RUN_AS_NODE: '1',
    [BROWSER_TOOLS_OUTPUT_DIR_ENV]: outputDir
  }
  if (process.env[BROWSER_TOOLS_EXECUTABLE_ENV]) env[BROWSER_TOOLS_EXECUTABLE_ENV] = process.env[BROWSER_TOOLS_EXECUTABLE_ENV]
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH
  const args = opts.imageResponses === 'omit' ? [script, '--image-responses', 'omit'] : [script]
  return { name: BROWSER_TOOLS_SERVER, transport: 'stdio', command: execPath, args, env, headers: {} }
}

/**
 * The built-in quiet test runner MCP server (src/main/testTools/server.ts), run by the Electron
 * binary as plain Node. `contextFile` is the run's private context file (mode 0600, no secrets).
 */
export function builtinTestTools(contextFile: string, script: string, execPath: string = process.execPath): ResolvedMcp {
  return {
    name: TEST_TOOLS_SERVER,
    transport: 'stdio',
    command: execPath,
    args: [script],
    env: { ELECTRON_RUN_AS_NODE: '1', [TEST_TOOLS_CONTEXT_ENV]: contextFile },
    headers: {}
  }
}

/** Ensures `aide_browser` omits image payloads for models that do not support image inputs. */
export function withBrowserImagePolicy(servers: ResolvedMcp[] | undefined, allowImages: boolean): ResolvedMcp[] | undefined {
  if (!servers?.length || allowImages) return servers
  return servers.map((s) => {
    if (s.name !== BROWSER_TOOLS_SERVER) return s
    const args = [...(s.args ?? [])]
    const idx = args.indexOf('--image-responses')
    if (idx >= 0) args[idx + 1] = 'omit'
    else if (!args.some((a) => a.startsWith('--image-responses='))) args.push('--image-responses', 'omit')
    else return { ...s, args: args.map((a) => (a.startsWith('--image-responses=') ? '--image-responses=omit' : a)) }
    return { ...s, args }
  })
}

export async function resolveMcpForRun({ projectId, readOnly, provider, projectTools, browserTools, testTools, agentTools, agent }: {
  projectId: string
  readOnly: boolean
  provider: Provider
  /** Adds the built-in `aide_project` server for every role, including read-only ones. */
  projectTools?: { file: string; script: string; execPath?: string }
  /** Adds the built-in `aide_browser` server (worker profile only). */
  browserTools?: { outputDir: string; script: string; execPath?: string; imageResponses?: 'allow' | 'omit' }
  /** Adds `aide_tests` for unguarded workers except Codex, which uses its sandboxed CLI fallback. */
  testTools?: { file: string; script: string; execPath?: string }
  agentTools?: { file: string; script: string; execPath?: string }
  /** Agent runs receive the explicit built-ins above plus user servers opted in with `allowAgent`.
   * The launch profile separately enforces codexApps:false. */
  agent?: boolean
}): Promise<{ servers: ResolvedMcp[]; skipped: string[]; agentAllowed: string[] }> {
  const settings = getProject(projectId).settings
  const enabled = enabledServers(listServers(), settings, readOnly)
  if (provider === 'gemini') {
    return {
      servers: [],
      skipped: enabled.map((s) => `MCP server "${s.name}" skipped: Antigravity CLI (agy) does not support per-run MCP injection; configure it in agy instead.`),
      agentAllowed: []
    }
  }
  if (provider === 'cursor') {
    return {
      servers: [],
      skipped: enabled.map((s) => `MCP server "${s.name}" skipped: Cursor Agent (cursor-agent) does not support per-run MCP injection; configure it in ~/.cursor/mcp.json instead.`),
      agentAllowed: []
    }
  }
  const servers: ResolvedMcp[] = [
    ...(projectTools ? [builtinProjectTools(projectTools.file, projectTools.script, projectTools.execPath)] : []),
    ...(agentTools ? [builtinAgentTools(agentTools.file, agentTools.script, agentTools.execPath)] : []),
    ...(browserTools
      ? [builtinBrowserTools(browserTools.outputDir, browserTools.script, browserTools.execPath, { imageResponses: browserTools.imageResponses })]
      : []),
    ...(testTools && provider !== 'codex' ? [builtinTestTools(testTools.file, testTools.script, testTools.execPath)] : [])
  ]
  const skipped: string[] = []
  const agentAllowed: string[] = []
  const isAgentRun = Boolean(agent || agentTools)
  for (const server of enabled) {
    if (server.name.toLowerCase() === AGENT_TOOLS_SERVER) {
      skipped.push(`MCP server "${server.name}" skipped: the name is reserved for aIDE's built-in agent tools; rename the server.`)
      continue
    }
    if ((projectTools || isAgentRun) && server.name.toLowerCase() === PROJECT_TOOLS_SERVER) {
      skipped.push(`MCP server "${server.name}" skipped: the name is reserved for aIDE's built-in project tools; rename the server.`)
      continue
    }
    if ((browserTools || isAgentRun) && server.name.toLowerCase() === BROWSER_TOOLS_SERVER) {
      skipped.push(`MCP server "${server.name}" skipped: the name is reserved for aIDE's built-in browser tools; rename the server.`)
      continue
    }
    if (server.name.toLowerCase() === TEST_TOOLS_SERVER) {
      skipped.push(`MCP server "${server.name}" skipped: the name is reserved for aIDE's built-in test tools; rename the server.`)
      continue
    }
    if (isAgentRun && !server.allowAgent) {
      skipped.push(`MCP server "${server.name}" skipped: Agent runs only allow explicitly supplied built-in MCP servers. Enable "Allow in Agent mode" for this server to use it.`)
      continue
    }
    if (provider !== 'claude' && server.transport === 'sse') {
      const runtime = provider === 'openrouter' ? 'OpenRouter API' : 'Codex'
      skipped.push(`MCP server "${server.name}" skipped: ${runtime} requires Streamable HTTP or stdio; use the server's HTTP endpoint.`)
      continue
    }
    try {
      const headers = await resolveHeaders(server)
      if (!headers) { skipped.push(`MCP server "${server.name}" skipped: login required.`); continue }
      servers.push({ name: server.name, transport: server.transport, url: server.url, command: server.command, args: server.args, env: server.env, headers })
      if (isAgentRun) agentAllowed.push(server.name)
    } catch {
      skipped.push(`MCP server "${server.name}" skipped: credentials unavailable; log in again.`)
    }
  }
  return { servers, skipped, agentAllowed }
}
export function mcpRunMessage(resolved: { servers: ResolvedMcp[]; skipped: string[]; agentAllowed?: string[] }): string | null {
  const lines = resolved.servers.length ? [`MCP servers: ${resolved.servers.map((s) => s.name).join(', ')}.`] : []
  if (resolved.agentAllowed?.length) {
    lines.push(`Agent-allowed MCP servers: ${resolved.agentAllowed.join(', ')} (tools act without aIDE approval).`)
  }
  lines.push(...resolved.skipped)
  return lines.join('\n') || null
}
