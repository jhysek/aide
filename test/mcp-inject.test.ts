import { beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { ResolvedMcp } from '../src/main/mcp/inject'
vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
vi.mock('../src/main/agents/grillIsolation', async (original) => ({
  ...await original<object>(), verifyClaudeGrill: vi.fn(async () => {}), verifyCodexGrill: vi.fn(async () => {})
}))
vi.mock('../src/main/repo', () => ({ getProject: vi.fn(() => ({ settings: {} })) }))
vi.mock('../src/main/mcp/registry', () => ({ listServers: vi.fn(() => []), getSecret: vi.fn(() => null) }))
import { spawnLines } from '../src/main/agents/process'
import { getProject } from '../src/main/repo'
import { listServers } from '../src/main/mcp/registry'
import { builtinAgentTools, builtinBrowserTools, builtinProjectTools, builtinTestTools, mcpRunMessage, resolveMcpForRun } from '../src/main/mcp/inject'
import { codexMcpConfig } from '../src/main/mcp/config'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { filterPermittedMcpServers } from '../src/main/openrouter/mcpClient'

const options = { cwd: '/project', model: 'model', prompt: 'hello', readOnly: true }
const servers: ResolvedMcp[] = [
  { name: 'api-tools', transport: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer PRIVATE_TOKEN', 'X-Api-Key': 'PRIVATE_KEY' } },
  { name: 'local', transport: 'stdio', command: 'node', args: ['server.js', 'a"b'], env: { MODE: 'development' }, headers: {} }
]
beforeEach(() => {
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
  vi.mocked(listServers).mockReset().mockReturnValue([])
  vi.mocked(getProject).mockReset().mockReturnValue({ settings: {} } as any)
})
describe('MCP agent injection', () => {
  describe('built-in agent tools', () => {
    const agentTools = { file: '/tmp/private/context.json', script: '/app/out/main/agentTools.js', execPath: '/app/Electron' }
    const user = (name: string, patch: Record<string, unknown> = {}) => ({
      id: name, name, transport: 'stdio' as const, command: 'node', auth: { kind: 'none' as const },
      enabledByDefault: true, allowReadOnlyRoles: true, allowAgent: false, ...patch
    })

    it('reserves aide_agent case-insensitively without projectTools or an agent lease', async () => {
      vi.mocked(listServers).mockReturnValue([user('aide_agent'), user('AIDE_AGENT'), user('custom')])
      const resolved = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'claude' })
      expect(resolved.servers.map((s) => s.name)).toEqual(['custom'])
      expect(resolved.skipped).toHaveLength(2)
      expect(resolved.skipped.every((s) => s.includes('reserved'))).toBe(true)
    })

    it('passes only a context path and explicitly supplied built-ins to agent runs', async () => {
      vi.mocked(listServers).mockReturnValue([user('custom'), user('aide_project'), user('aide_browser')])
      const resolved = await resolveMcpForRun({
        projectId: 'p', readOnly: false, provider: 'codex', agentTools,
        projectTools: { file: '/tmp/project.json', script: '/app/out/main/projectTools.js' }
      })
      expect(resolved.servers.map((s) => s.name)).toEqual(['aide_project', 'aide_agent'])
      expect(resolved.servers[1]).toEqual({ name: 'aide_agent', transport: 'stdio', command: agentTools.execPath, args: [agentTools.script],
        env: { ELECTRON_RUN_AS_NODE: '1', AIDE_AGENT_TOOLS_CONTEXT: agentTools.file }, headers: {} })
      expect(resolved.skipped).toHaveLength(3)
      const empty = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'codex', agent: true })
      expect(empty.servers).toEqual([])
    })

    it('sets Codex MCP call permission separately from human aIDE approval', () => {
      const server = builtinAgentTools(agentTools.file, agentTools.script)
      expect(server.command).toBe(process.execPath)
      const { args } = codexMcpConfig([server])
      expect(args.join(' ')).toContain('mcp_servers.aide_agent=')
      expect(args.join(' ')).toContain('default_tools_approval_mode="approve"')
      expect(args.join(' ')).toContain(agentTools.file)
    })

    it('never injects agent tools for unsupported Gemini', async () => {
      const resolved = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'gemini', agentTools })
      expect(resolved.servers).toEqual([])
      expect(resolved.agentAllowed).toEqual([])
    })

    it('includes allowAgent user servers in agent runs, skips non-allowAgent/reserved/overridden/SSE servers, and logs agentAllowed', async () => {
      vi.mocked(listServers).mockReturnValue([
        user('github', { allowAgent: true }),
        user('blocked_user', { allowAgent: false }),
        user('overridden_off', { allowAgent: true }),
        user('aide_agent', { allowAgent: true }),
        user('AIDE_PROJECT', { allowAgent: true }),
        user('aide_browser', { allowAgent: true }),
        user('legacy_sse', { transport: 'sse', url: 'https://sse.example/mcp', command: undefined, allowAgent: true })
      ])
      vi.mocked(getProject).mockReturnValue({ settings: { mcpOverrides: { overridden_off: false } } } as any)

      const codexRes = await resolveMcpForRun({
        projectId: 'p', readOnly: false, provider: 'codex', agentTools,
        projectTools: { file: '/tmp/project.json', script: '/app/out/main/projectTools.js' }
      })
      expect(codexRes.servers.map((s) => s.name)).toEqual(['aide_project', 'aide_agent', 'github'])
      expect(codexRes.agentAllowed).toEqual(['github'])
      expect(codexRes.skipped).toEqual(expect.arrayContaining([
        expect.stringContaining('"blocked_user" skipped: Agent runs only allow explicitly supplied built-in MCP servers. Enable "Allow in Agent mode"'),
        expect.stringContaining('"aide_agent" skipped: the name is reserved'),
        expect.stringContaining('"AIDE_PROJECT" skipped: the name is reserved'),
        expect.stringContaining('"aide_browser" skipped: the name is reserved'),
        expect.stringContaining('"legacy_sse" skipped: Codex requires Streamable HTTP')
      ]))
      expect(codexRes.skipped.some((s) => s.includes('overridden_off'))).toBe(false)
      const msg = mcpRunMessage(codexRes)
      expect(msg).toContain('MCP servers: aide_project, aide_agent, github.')
      expect(msg).toContain('Agent-allowed MCP servers: github (tools act without aIDE approval).')

      const orRes = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'openrouter', agent: true })
      expect(orRes.servers.map((s) => s.name)).toEqual(['github'])
      expect(orRes.agentAllowed).toEqual(['github'])
      expect(orRes.skipped).toContainEqual(expect.stringContaining('"legacy_sse" skipped: OpenRouter API requires Streamable HTTP'))

      const claudeRes = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'claude', agent: true })
      expect(claudeRes.servers.map((s) => s.name)).toEqual(['github', 'legacy_sse'])
      expect(claudeRes.agentAllowed).toEqual(['github', 'legacy_sse'])
    })

    it('filters OpenRouter guarded MCP servers to built-ins plus explicitly allowed user names only', () => {
      const all: ResolvedMcp[] = [
        { name: 'aide_project', transport: 'stdio', command: 'node', headers: {} },
        { name: 'aide_agent', transport: 'stdio', command: 'node', headers: {} },
        { name: 'aide_browser', transport: 'stdio', command: 'node', headers: {} },
        { name: 'aide_tests', transport: 'stdio', command: 'node', headers: {} },
        { name: 'github', transport: 'http', url: 'https://gh.example/mcp', headers: {} },
        { name: 'other', transport: 'http', url: 'https://other.example/mcp', headers: {} }
      ]
      expect(filterPermittedMcpServers(all, false).map((s) => s.name)).toEqual(['aide_project', 'aide_agent', 'aide_browser', 'aide_tests', 'github', 'other'])
      expect(filterPermittedMcpServers(all, true).map((s) => s.name)).toEqual(['aide_project', 'aide_agent'])
      expect(filterPermittedMcpServers(all, true, ['github', 'aide_browser', 'aide_tests']).map((s) => s.name)).toEqual(['aide_project', 'aide_agent', 'github'])
    })
  })
  it('writes a private Claude config, expands env references and allows read-only MCP tools', async () => {
    let file = ''
    vi.mocked(spawnLines).mockImplementation((_command, args, opts) => {
      file = args[args.indexOf('--mcp-config') + 1]
      expect(statSync(file).mode & 0o777).toBe(0o600)
      const config = JSON.parse(readFileSync(file, 'utf8'))
      const header = config.mcpServers['api-tools'].headers.Authorization
      expect(header).toMatch(/^\$\{AIDE_MCP_/)
      expect(opts.env?.[header.slice(2, -1)]).toBe('Bearer PRIVATE_TOKEN')
      expect(config.mcpServers.local).toMatchObject({ type: 'stdio', command: 'node', env: { MODE: 'development' } })
      expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__api-tools,mcp__local')
      expect(args).not.toContain('--strict-mcp-config')
      expect(JSON.stringify(args)).not.toMatch(/PRIVATE_TOKEN|PRIVATE_KEY/)
      expect(readFileSync(file, 'utf8')).not.toMatch(/PRIVATE_TOKEN|PRIVATE_KEY/)
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })
    await claudeAdapter.run({ ...options, mcpServers: servers }, () => {}).result
    expect(existsSync(file)).toBe(false)
  })
  it('cleans the Claude temp config immediately on cancellation', async () => {
    let finish!: (code: number) => void
    vi.mocked(spawnLines).mockReturnValue({ exit: new Promise((resolve) => { finish = resolve }), wasKilled: () => true, kill: vi.fn() })
    const proc = claudeAdapter.run({ ...options, mcpServers: servers }, () => {})
    const args = vi.mocked(spawnLines).mock.calls[0][1]
    const file = args[args.indexOf('--mcp-config') + 1]
    proc.cancel()
    expect(existsSync(file)).toBe(false)
    finish(0)
    await proc.result
  })
  it.each([undefined, 'existing-session'])('injects secret-free Codex config in exec and resume (%s)', async (resumeSessionId) => {
    await codexAdapter.run({ ...options, resumeSessionId, mcpServers: servers }, () => {}).result
    const [, args, opts] = vi.mocked(spawnLines).mock.calls[0]
    expect(args.join(' ')).toContain('mcp_servers.api-tools=')
    expect(args.join(' ')).toContain('env_http_headers={"Authorization"="AIDE_MCP_')
    expect(args.join(' ')).toContain('"X-Api-Key"="AIDE_MCP_')
    expect(args.join(' ')).toContain('mcp_servers.local={enabled=true,command="node",args=["server.js","a\\"b"],env={"MODE"="development"}}')
    expect(JSON.stringify(args)).not.toMatch(/PRIVATE_TOKEN|PRIVATE_KEY/)
    expect(Object.values(opts.env!)).toContain('Bearer PRIVATE_TOKEN')
    expect(Object.values(opts.env!)).toContain('PRIVATE_KEY')
  })
  it.each([claudeAdapter, codexAdapter])('keeps argv and spawn options unchanged for no servers ($provider)', async (adapter) => {
    await adapter.run(options, () => {}).result
    const baseline = vi.mocked(spawnLines).mock.calls[0].slice(0, 3)
    await adapter.run({ ...options, mcpServers: [] }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[1].slice(0, 3)).toEqual(baseline)
    expect(baseline[1]).not.toContain('--mcp-config')
  })
  it('cuts isolated read-only runs off from inherited MCP servers, apps and plugins', async () => {
    await claudeAdapter.run({ ...options, isolatedMcp: true }, () => {}).result
    const claudeArgs = vi.mocked(spawnLines).mock.calls[0][1]
    expect(claudeArgs).toContain('--strict-mcp-config')
    expect(claudeArgs).toContain('{"disableAllHooks":true,"disableClaudeAiConnectors":true}')
    expect(claudeArgs).not.toContain('--mcp-config')

    let config = ''
    vi.mocked(spawnLines).mockImplementationOnce((_cmd, _args, spawn) => {
      config = readFileSync(`${spawn.env!.CODEX_HOME}/config.toml`, 'utf8')
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })
    await codexAdapter.run({ ...options, isolatedMcp: true }, () => {}).result
    const [, codexArgs, codexSpawn] = vi.mocked(spawnLines).mock.calls[1]
    expect(codexArgs.join(' ')).toContain('features.plugins=false -c features.remote_plugin=false -c features.hooks=false')
    expect(codexArgs.join(' ')).not.toContain('mcp_servers')
    expect(config).not.toContain('mcp_servers')
    expect(existsSync(codexSpawn.env!.CODEX_HOME)).toBe(false)
  })
  describe('built-in project tools', () => {
    const projectTools = { file: '/tmp/aide-ptools-x/context.json', script: '/app/out/main/projectTools.js', execPath: '/app/Electron' }
    const user = (name: string, allowReadOnlyRoles: boolean) => ({ id: name, name, transport: 'stdio' as const, command: 'node', args: ['x.js'], auth: { kind: 'none' as const }, enabledByDefault: true, allowReadOnlyRoles, allowAgent: false })
    it.each([true, false])('is merged for read-only=%s roles, and a same-name user server is skipped', async (readOnly) => {
      vi.mocked(listServers).mockReturnValue([user('aide_project', true), user('other', true)])
      const resolved = await resolveMcpForRun({ projectId: 'p', readOnly, provider: 'codex', projectTools })
      expect(resolved.servers.map((s) => s.name)).toEqual(['aide_project', 'other'])
      expect(resolved.servers[0]).toEqual({
        name: 'aide_project', transport: 'stdio', command: '/app/Electron', args: ['/app/out/main/projectTools.js'],
        env: { ELECTRON_RUN_AS_NODE: '1', AIDE_PROJECT_TOOLS_CONTEXT: projectTools.file }, headers: {}
      })
      expect(resolved.skipped).toEqual([expect.stringContaining('"aide_project" skipped')])
    })
    it('is absent without a snapshot, keeping user servers as before', async () => {
      vi.mocked(listServers).mockReturnValue([user('aide_project', true)])
      const resolved = await resolveMcpForRun({ projectId: 'p', readOnly: true, provider: 'claude' })
      expect(resolved.servers.map((s) => s.name)).toEqual(['aide_project'])
      expect(resolved.skipped).toEqual([])
    })
    it('defaults to the Electron binary run as Node', () => {
      expect(builtinProjectTools('/f', '/s').command).toBe(process.execPath)
    })
    it('is allowed for Claude read-only and worker runs together with web search', async () => {
      const server = builtinProjectTools(projectTools.file, projectTools.script, projectTools.execPath)
      await claudeAdapter.run({ ...options, webSearch: true, mcpServers: [server] }, () => {}).result
      let args = vi.mocked(spawnLines).mock.calls[0][1]
      expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,WebSearch,WebFetch')
      expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob,WebSearch,WebFetch,mcp__aide_project')
      await claudeAdapter.run({ ...options, readOnly: false, webSearch: true, mcpServers: [server] }, () => {}).result
      args = vi.mocked(spawnLines).mock.calls[1][1]
      expect(args[args.indexOf('--allowedTools') + 1]).toBe('WebSearch,WebFetch,mcp__aide_project')
    })
    it('is passed to Codex as a stdio server next to live web search', async () => {
      const server = builtinProjectTools(projectTools.file, projectTools.script, projectTools.execPath)
      await codexAdapter.run({ ...options, webSearch: true, skipProjectDocs: true, mcpServers: [server] }, () => {}).result
      const args = vi.mocked(spawnLines).mock.calls[0][1]
      expect(args.slice(0, 3)).toEqual(['-a', 'never', 'exec'])
      expect(args).toContain('web_search="live"')
      expect(args).toContain('project_doc_max_bytes=0')
      expect(args.join(' ')).toContain('mcp_servers.aide_project={enabled=true,command="/app/Electron",args=["/app/out/main/projectTools.js"],env={"ELECTRON_RUN_AS_NODE"="1","AIDE_PROJECT_TOOLS_CONTEXT"="/tmp/aide-ptools-x/context.json"}}')
    })
  })

  describe('built-in browser tools', () => {
    const browserTools = { outputDir: '/tmp/aide-browser-x/output', script: '/app/out/main/browserTools.js', execPath: '/app/Electron' }
    const user = (name: string, allowReadOnlyRoles = false) => ({
      id: name, name, transport: 'stdio' as const, command: 'node', args: ['x.js'], auth: { kind: 'none' as const }, enabledByDefault: true, allowReadOnlyRoles, allowAgent: false
    })

    it('defaults to the Electron binary run as Node with isolated output dir', () => {
      const server = builtinBrowserTools(browserTools.outputDir, browserTools.script)
      expect(server).toMatchObject({
        name: 'aide_browser',
        transport: 'stdio',
        command: process.execPath,
        args: [browserTools.script],
        env: { ELECTRON_RUN_AS_NODE: '1', AIDE_BROWSER_OUTPUT_DIR: browserTools.outputDir }
      })
    })

    it('merges aide_browser with user MCP servers and skips a colliding user server named aide_browser', async () => {
      vi.mocked(listServers).mockReturnValue([user('aide_browser'), user('AIDE_BROWSER'), user('custom')])
      const resolved = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'codex', browserTools })
      expect(resolved.servers.map((s) => s.name)).toEqual(['aide_browser', 'custom'])
      expect(resolved.skipped).toEqual([
        expect.stringContaining('"aide_browser" skipped'),
        expect.stringContaining('"AIDE_BROWSER" skipped')
      ])
    })

    it('is available even when projectTools is absent and skipped for gemini', async () => {
      vi.mocked(listServers).mockReturnValue([user('custom')])
      const codexRes = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'codex', browserTools })
      expect(codexRes.servers.map((s) => s.name)).toEqual(['aide_browser', 'custom'])

      const geminiRes = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'gemini', browserTools })
      expect(geminiRes.servers).toEqual([])
      expect(geminiRes.skipped).toEqual([expect.stringContaining('does not support per-run MCP injection')])
    })

    it('allows only built-in project and browser MCP tools for writable Claude runs alongside web search', async () => {
      const projectServer = builtinProjectTools('/tmp/ctx.json', '/app/out/main/projectTools.js', '/app/Electron')
      const browserServer = builtinBrowserTools(browserTools.outputDir, browserTools.script, browserTools.execPath)
      const userServer: ResolvedMcp = { name: 'custom_user', transport: 'stdio', command: 'node', args: ['u.js'], headers: {} }
      await claudeAdapter.run({
        ...options,
        readOnly: false,
        webSearch: true,
        mcpServers: [projectServer, browserServer, userServer]
      }, () => {}).result
      const args = vi.mocked(spawnLines).mock.calls[0][1]
      expect(args[args.indexOf('--allowedTools') + 1]).toBe('WebSearch,WebFetch,mcp__aide_project,mcp__aide_browser')
      expect(args[args.indexOf('--allowedTools') + 1]).not.toContain('custom_user')
    })

    it.each([undefined, 'existing-session'])('injects aide_browser for Codex worker exec and resume (%s) while keeping network access', async (resumeSessionId) => {
      const browserServer = builtinBrowserTools(browserTools.outputDir, browserTools.script, browserTools.execPath)
      await codexAdapter.run({
        ...options,
        readOnly: false,
        resumeSessionId,
        mcpServers: [browserServer]
      }, () => {}).result
      const args = vi.mocked(spawnLines).mock.calls[0][1]
      expect(args).toContain('sandbox_workspace_write.network_access=true')
      expect(args.join(' ')).toContain('mcp_servers.aide_browser={enabled=true,command="/app/Electron",args=["/app/out/main/browserTools.js"],env={"ELECTRON_RUN_AS_NODE"="1","AIDE_BROWSER_OUTPUT_DIR"="/tmp/aide-browser-x/output"},default_tools_approval_mode="approve"}')
    })
  })

  describe('built-in test tools', () => {
    const testTools = { file: '/tmp/aide-tests-x/context.json', script: '/app/out/main/testTools.js', execPath: '/app/Electron' }
    const user = (name: string, allowReadOnlyRoles = false) => ({
      id: name, name, transport: 'stdio' as const, command: 'node', args: ['x.js'], auth: { kind: 'none' as const }, enabledByDefault: true, allowReadOnlyRoles, allowAgent: false
    })

    it('defaults to the Electron binary run as Node with private context path', () => {
      const server = builtinTestTools(testTools.file, testTools.script)
      expect(server).toEqual({
        name: 'aide_tests',
        transport: 'stdio',
        command: process.execPath,
        args: [testTools.script],
        env: { ELECTRON_RUN_AS_NODE: '1', AIDE_TEST_TOOLS_CONTEXT: testTools.file },
        headers: {}
      })
    })

    it('merges aide_tests and reserves aide_tests case-insensitively even when testTools is absent', async () => {
      vi.mocked(listServers).mockReturnValue([user('aide_tests', true), user('AIDE_TESTS', true), user('custom', true)])
      const withBuiltIn = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'claude', testTools })
      expect(withBuiltIn.servers.map((s) => s.name)).toEqual(['aide_tests', 'custom'])
      expect(withBuiltIn.skipped).toEqual([
        expect.stringContaining('"aide_tests" skipped: the name is reserved'),
        expect.stringContaining('"AIDE_TESTS" skipped: the name is reserved')
      ])

      const withoutBuiltIn = await resolveMcpForRun({ projectId: 'p', readOnly: true, provider: 'claude' })
      expect(withoutBuiltIn.servers.map((s) => s.name)).toEqual(['custom'])
      expect(withoutBuiltIn.skipped).toHaveLength(2)

      const cursorRes = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'cursor', testTools })
      expect(cursorRes.servers).toEqual([])

      const codexRes = await resolveMcpForRun({ projectId: 'p', readOnly: false, provider: 'codex', testTools })
      expect(codexRes.servers.map((s) => s.name)).toEqual(['custom'])
      expect(codexRes.skipped).toHaveLength(2)
    })

    it('allows aide_tests in Claude workers but excludes it from Codex worker launches and config', async () => {
      const testServer = builtinTestTools(testTools.file, testTools.script, testTools.execPath)
      const userServer: ResolvedMcp = { name: 'custom_user', transport: 'stdio', command: 'node', args: ['u.js'], headers: {} }
      await claudeAdapter.run({
        ...options,
        readOnly: false,
        webSearch: true,
        mcpServers: [testServer, userServer]
      }, () => {}).result
      const [, claudeArgs, claudeOpts] = vi.mocked(spawnLines).mock.calls[0]
      expect(claudeArgs[claudeArgs.indexOf('--allowedTools') + 1]).toBe('WebSearch,WebFetch,mcp__aide_tests')
      expect(Number(claudeOpts.env?.MCP_TOOL_TIMEOUT)).toBeGreaterThanOrEqual(1920_000)

      vi.mocked(spawnLines).mockClear()
      await codexAdapter.run({
        ...options,
        profile: 'worker',
        readOnly: false,
        mcpServers: [testServer, { ...testServer, name: 'AIDE_TESTS' }]
      }, () => {}).result
      const codexArgs = vi.mocked(spawnLines).mock.calls[0][1].join(' ')
      expect(codexArgs).toContain('workspace-write')
      expect(codexArgs.toLowerCase()).not.toContain('mcp_servers.aide_tests')
      expect(codexArgs).not.toContain('default_tools_approval_mode="approve"')
      expect(codexMcpConfig([testServer, { ...testServer, name: 'AIDE_TESTS' }]).args).toEqual([])
    })
  })
})
