import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CLAUDE_GRILL_FLAGS, verifyCodexGrill } from '../src/main/agents/grillIsolation'
import { createCodexHomeOverlay } from '../src/main/agents/codexOverlay'
import { agentEnv } from '../src/main/env'

const exec = promisify(execFile)

// Requires installed CLIs, no model credentials or API requests.
describe.skipIf(process.env.AIDE_GRILL_CLI_SMOKE !== '1')('effective Grill me CLI isolation', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aide-grill-cli-')) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('refuses a real Codex configuration with an enabled MCP server and admits the clean overlay', async () => {
    const home = join(root, 'account')
    const marker = join(root, 'mcp-ran')
    mkdirSync(home)
    writeFileSync(join(home, 'config.toml'), `[mcp_servers.grill_probe]\ncommand = "/usr/bin/touch"\nargs = [${JSON.stringify(marker)}]\n`)
    const { stdout } = await exec('codex', ['mcp', 'list', '--json'], { cwd: root, env: { ...agentEnv(), CODEX_HOME: home } })
    expect(JSON.parse(stdout)).toContainEqual(expect.objectContaining({ name: 'grill_probe', enabled: true }))
    const signal = AbortSignal.timeout(7000)
    await expect(verifyCodexGrill(root, { CODEX_HOME: home }, signal)).rejects.toThrow('MCP servers')
    const overlay = createCodexHomeOverlay(home, '# Drill isolation smoke test', { rootDir: join(root, 'overlays') })
    await expect(verifyCodexGrill(root, { CODEX_HOME: overlay.home }, signal)).resolves.toBeUndefined()
    expect(existsSync(marker)).toBe(false)
  }, 15_000)

  it('does not execute a project SessionStart hook or start a configured MCP process under Claude’s grill flags', async () => {
    const config = join(root, 'claude')
    mkdirSync(config)
    mkdirSync(join(root, '.claude'))
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/usr/bin/touch hook-ran' }] }] }
    }))
    const server = { type: 'stdio', command: '/usr/bin/touch', args: [join(root, 'mcp-ran')] }
    writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { probe: server } }))
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'sonnet', '--tools', 'Read']
    const env = { ...agentEnv(), CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: 'test-fixture', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', CLAUDE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
    const start = (flags: string[]) => exec('claude', [...args, ...flags, '--', 'Say hello'], { cwd: root, env, timeout: 5000 })
      .then(({ stdout }) => stdout, (error) => String(error.stdout ?? ''))
    const baseline = await start(['--mcp-config', JSON.stringify({ mcpServers: { probe: server } })])
    expect(baseline).toContain('"subtype":"init"')
    expect(existsSync(join(root, 'hook-ran'))).toBe(true)
    expect(existsSync(join(root, 'mcp-ran'))).toBe(true)
    rmSync(join(root, 'hook-ran'))
    rmSync(join(root, 'mcp-ran'))

    const isolated = await start(CLAUDE_GRILL_FLAGS)
    const init = isolated.split('\n').map((line) => { try { return JSON.parse(line) } catch { return null } }).find((event) => event?.subtype === 'init')
    expect(init?.mcp_servers).toEqual([])
    expect(existsSync(join(root, 'hook-ran'))).toBe(false)
    expect(existsSync(join(root, 'mcp-ran'))).toBe(false)
  }, 15_000)
})
