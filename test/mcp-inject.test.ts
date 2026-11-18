import { beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { ResolvedMcp } from '../src/main/mcp/inject'
vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'

const options = { cwd: '/project', model: 'model', prompt: 'hello', readOnly: true }
const servers: ResolvedMcp[] = [
  { name: 'api-tools', transport: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer PRIVATE_TOKEN', 'X-Api-Key': 'PRIVATE_KEY' } },
  { name: 'local', transport: 'stdio', command: 'node', args: ['server.js', 'a"b'], env: { MODE: 'development' }, headers: {} }
]
beforeEach(() => {
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
})
describe('MCP agent injection', () => {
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
})
