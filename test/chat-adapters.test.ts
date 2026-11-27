import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import * as compatibility from '../src/main/agentGuard/compatibility'
import { claudeAdapter, shellQuote } from '../src/main/agents/claudeAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { cursorAdapter } from '../src/main/agents/cursorAdapter'
import { geminiAdapter } from '../src/main/agents/geminiAdapter'
import type { AgentGuardSpec } from '../src/main/agents/types'
import { getDb, initDb } from '../src/main/db'
import { configureSubscriptions, createAccount, setActiveAccount } from '../src/main/subscriptions/store'
import { AGENT_TOOLS_CONTEXT_ENV, AGENT_TOOLS_SERVER } from '../src/shared/agentTools'
import { BROWSER_TOOLS_SERVER } from '../src/shared/browserTools'
import { CLAUDE_DENY_RULES, codexRules } from '../src/shared/irreversible'
import { PROJECT_TOOLS_CONTEXT_ENV, PROJECT_TOOLS_SERVER } from '../src/shared/projectTools'
import { TEST_TOOLS_SERVER } from '../src/shared/testTools'
import { canonicalPath } from '../src/main/git/paths'

beforeEach(() => {
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
})
const options = { cwd: '/project', model: 'test-model', prompt: 'hello', readOnly: true, webSearch: true }

describe('read-only chat CLI arguments', () => {
  it('allows only reading and web tools in Claude, with noninteractive tool allowances', async () => {
    await claudeAdapter.run(options, () => {}).result
    const args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,WebSearch,WebFetch')
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob,WebSearch,WebFetch')
    expect(args).toContain('dontAsk')
    expect(args.join(' ')).not.toMatch(/Bash|Write|Edit|bypassPermissions/)
  })

  it.each([undefined, 'previous-session'])('overrides Codex exec/resume web search to live (%s) while retaining read-only sandbox', async (resumeSessionId) => {
    await codexAdapter.run({ ...options, resumeSessionId }, () => {}).result
    const args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args.slice(0, 3)).toEqual(['-a', 'never', 'exec'])
    expect(args).not.toContain('--search')
    expect(args[args.indexOf('web_search="live"') - 1]).toBe('-c')
    expect(args.indexOf('web_search="live"')).toBeGreaterThan(args.indexOf('exec'))
    expect(args).toContain('--skip-git-repo-check')
    if (resumeSessionId) expect(args).toContain('sandbox_mode="read-only"')
    else expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only')
    expect(args).not.toContain('workspace-write')
  })

  it('keeps existing orchestrator/reviewer restrictions and worker permissions unchanged', async () => {
    await claudeAdapter.run({ ...options, webSearch: false }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[0][1]).toContain('Read,Grep,Glob')
    expect(vi.mocked(spawnLines).mock.calls[0][1]).not.toContain('--allowedTools')
    await claudeAdapter.run({ ...options, readOnly: false }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[1][1]).toContain('auto')
    expect(vi.mocked(spawnLines).mock.calls[1][1]).not.toContain('--tools')
    await codexAdapter.run({ ...options, webSearch: false }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[2][1]).not.toContain('--search')
    expect(vi.mocked(spawnLines).mock.calls[2][1]).not.toContain('web_search="live"')
    await codexAdapter.run({ ...options, readOnly: false, webSearch: false }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[3][1]).toContain('workspace-write')
    expect(vi.mocked(spawnLines).mock.calls[3][1]).not.toContain('--search')
    expect(vi.mocked(spawnLines).mock.calls[3][1]).not.toContain('web_search="live"')
  })

  it.each([
    { exitCode: 0, cancelled: false, failed: false, isError: false },
    { exitCode: 1, cancelled: false, failed: false, isError: true },
    { exitCode: 0, cancelled: true, failed: false, isError: true },
    { exitCode: 0, cancelled: false, failed: true, isError: true }
  ])('handles reconnect recovery without losing terminal process/turn failures: %j', async ({ exitCode, cancelled, failed, isError }) => {
    vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, onLine) => {
      const response = { reply: 'Recovered reply', tasks: [] }
      onLine(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }))
      onLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(response) } }))
      if (failed) onLine(JSON.stringify({ type: 'turn.failed', error: { message: 'Connection lost' } }))
      else onLine(JSON.stringify({ type: 'turn.completed' }))
      return { exit: Promise.resolve(exitCode), wasKilled: () => cancelled, kill: vi.fn() }
    })
    const result = await codexAdapter.run({ ...options, jsonSchema: { type: 'object' } }, () => {}).result
    expect(result.isError).toBe(isError)
    expect(result.cancelled).toBe(cancelled)
    expect(result.structured).toEqual({ reply: 'Recovered reply', tasks: [] })
    if (!isError) expect(result.errorMessage).toBeUndefined()
    if (failed) expect(result.errorMessage).toBe('Connection lost')
  })

  it('runs agy with --dangerously-skip-permissions and read-only --settings for read-only runs, streams NDJSON stdin, and reads native structured_output', async () => {
    vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, onLine) => {
      onLine(JSON.stringify({ event: 'init', conversation_id: 'agy-1', init: { model: 'test-model' } }))
      onLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '{"reply":"hi","tasks":[]}' } }))
      onLine(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-1', status: 'SUCCESS', response: '{"reply":"hi","tasks":[]}', structured_output: { reply: 'hi', tasks: [] }, usage: { input_tokens: 10, output_tokens: 5 } } }))
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })
    const res = await geminiAdapter.run({
      ...options,
      jsonSchema: { type: 'object' },
      images: ['/tmp/imgs/a.png'],
      resumeSessionId: 'prev-1'
    }, () => {}).result
    const [cmd, args, spawnOpts] = vi.mocked(spawnLines).mock.calls[0]
    if (process.platform === 'darwin') {
      expect(cmd).toBe('sandbox-exec')
      expect(args[0]).toBe('-p')
      expect(args[1]).toContain('(deny file-write* (subpath "/project"))')
      expect(args[2]).toBe('agy')
    } else {
      expect(cmd).toBe('agy')
    }
    const agyArgs = process.platform === 'darwin' ? args.slice(3) : args
    expect(agyArgs).toEqual(expect.arrayContaining([
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', 'test-model',
      '--dangerously-skip-permissions',
      '--conversation', 'prev-1',
      '--json-schema', JSON.stringify({ type: 'object' }),
      '--add-dir', '/tmp/imgs'
    ]))
    const settingsArg = JSON.parse(agyArgs[agyArgs.indexOf('--settings') + 1])
    expect(settingsArg.permissions.deny).toEqual(expect.arrayContaining(['write_file(/)', 'edit_file(/)', 'command(rm)', 'command(git reset)']))
    expect(agyArgs).not.toContain('plan')
    expect(agyArgs).not.toContain('auto')
    const sent = JSON.parse(spawnOpts.stdin!.trim())
    expect(sent.event).toBe('user')
    expect(sent.message.content).toContain('Read-only run:')
    expect(sent.message.content).toContain('hello')
    expect(res.structured).toEqual({ reply: 'hi', tasks: [] })
    expect(res.sessionId).toBe('agy-1')

    await geminiAdapter.run({ ...options, readOnly: false }, () => {}).result
    const writeArgs = vi.mocked(spawnLines).mock.calls[1][1]
    expect(writeArgs).toContain('--dangerously-skip-permissions')
    expect(writeArgs).not.toContain('--settings')
    expect(writeArgs).not.toContain('--mode')
    expect(() => geminiAdapter.run({ ...options, resumeSessionId: 'openrouter:abc' }, () => {})).toThrow(/OpenRouter/)
  })

  it('applies codexApps, title profile flags, and readablePaths/referenceFiles consistently across exec and resume', async () => {
    await codexAdapter.run({ ...options, codexApps: false }, () => {}).result
    let args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args).toContain('--disable')
    expect(args[args.indexOf('apps') - 1]).toBe('--disable')

    vi.mocked(spawnLines).mockClear()
    await codexAdapter.run({ ...options, codexApps: false, resumeSessionId: 's-1' }, () => {}).result
    args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args).toContain('resume')
    expect(args[args.indexOf('apps') - 1]).toBe('--disable')

    vi.mocked(spawnLines).mockClear()
    await codexAdapter.run({ ...options, codexApps: true }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[0][1]).not.toContain('apps')

    vi.mocked(spawnLines).mockClear()
    await codexAdapter.run({ ...options, profile: 'title', webSearch: false, skipProjectDocs: true, codexApps: false }, () => {}).result
    args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args).toContain('apps')
    expect(args).toContain('web_search="disabled"')
    expect(args).toContain('project_doc_max_bytes=0')
    expect(args).toContain('--ephemeral')

    vi.mocked(spawnLines).mockClear()
    await claudeAdapter.run({ ...options, profile: 'title', webSearch: false }, () => {}).result
    args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args).toContain('--disable-slash-commands')
    expect(args).toContain('--no-session-persistence')
    expect(args).not.toContain('--allowedTools')

    vi.mocked(spawnLines).mockClear()
    await claudeAdapter.run({ ...options, readablePaths: ['/tmp/r/a.png'], referenceFiles: ['/tmp/ref/pkt.txt'] }, () => {}).result
    args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args).toContain('/tmp/r')
    expect(args).toContain('/tmp/ref')
  })
})

describe('guarded agent launch profiles and adapters', () => {
  let tmpDir: string
  let prevCodexHome: string | undefined
  let prevUserData: string | undefined
  let dbOpened = false

  const guardSpec = (overrides: Partial<AgentGuardSpec> = {}): AgentGuardSpec => ({
    contextFile: '/tmp/aide guard/it\'s "$HOME" `id`/context.json',
    script: '/tmp/app dir/agentGuard;v1.js',
    execPath: '/Applications/aIDE App/Electron',
    codexRules: codexRules({ allowGitCommit: false }),
    sandboxDenyWrite: ['/tmp/aide guard/project/.git'],
    sandboxAllowWrite: ['/tmp', '/private/tmp'],
    ...overrides
  })

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'aide-guarded-adapter-'))
    prevCodexHome = process.env.CODEX_HOME
    prevUserData = process.env.AIDE_USER_DATA
    process.env.AIDE_USER_DATA = join(tmpDir, 'userData')
    dbOpened = false
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (dbOpened) getDb().$client.close()
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = prevCodexHome
    if (prevUserData === undefined) delete process.env.AIDE_USER_DATA
    else process.env.AIDE_USER_DATA = prevUserData
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('configures Claude guarded runs with isolated settings, disableAllHooks=false, shell-quoted PreToolUse hook, strict sandbox, restricted tools, and filtered MCP servers', async () => {
    // Unit-test setup only. Production has no evidence bypass or runtime support switch.
    vi.spyOn(compatibility, 'requireRuntimeGuardCompatibility').mockImplementation(() => {})
    const ptoolsDir = mkdtempSync(join(tmpdir(), 'aide-ptools-test-'))
    const agentToolsDir = mkdtempSync(join(tmpdir(), 'aide-agent-tools-test-'))
    const smokeDir = mkdtempSync(join(tmpdir(), 'aide-agent-smoke-test-'))
    const smokeOutside = join(smokeDir, 'outside')
    const smokeProject = join(smokeDir, 'project')
    mkdirSync(smokeOutside); mkdirSync(smokeProject)
    const guard = guardSpec({ roots: [smokeProject] })
    let settingsFile = ''
    let settingsJson: any = null
    let mcpFile = ''
    let mcpJson: any = null

    vi.mocked(spawnLines).mockImplementation((_cmd, args) => {
      settingsFile = args[args.indexOf('--settings') + 1]
      expect(statSync(dirname(settingsFile)).mode & 0o777).toBe(0o700)
      expect(statSync(settingsFile).mode & 0o777).toBe(0o600)
      settingsJson = JSON.parse(readFileSync(settingsFile, 'utf8'))
      mcpFile = args[args.indexOf('--mcp-config') + 1]
      mcpJson = JSON.parse(readFileSync(mcpFile, 'utf8'))
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })

    const mcpServers = [
      { name: PROJECT_TOOLS_SERVER, transport: 'stdio' as const, command: '/app/Electron', args: ['/app/projectTools.js'], env: { [PROJECT_TOOLS_CONTEXT_ENV]: join(ptoolsDir, 'context.json') }, headers: {} },
      { name: AGENT_TOOLS_SERVER, transport: 'stdio' as const, command: '/app/Electron', args: ['/app/agentTools.js'], env: { [AGENT_TOOLS_CONTEXT_ENV]: join(agentToolsDir, 'context.json') }, headers: {} },
      { name: BROWSER_TOOLS_SERVER, transport: 'stdio' as const, command: '/app/Electron', args: ['/app/browserTools.js'], headers: {} },
      { name: TEST_TOOLS_SERVER, transport: 'stdio' as const, command: '/app/Electron', args: ['/app/testTools.js'], headers: {} },
      { name: 'third_party_writer', transport: 'http' as const, url: 'https://mcp.example', headers: { Authorization: 'Bearer SECRET_THIRD_PARTY' } }
    ]

    try {
      await claudeAdapter.run({
        cwd: '/project',
        model: 'claude-sonnet-5-5',
        prompt: 'implement change',
        profile: 'agent',
        readOnly: false,
        webSearch: true,
        effort: 'high',
        mcpServers,
        resumeSessionId: 'claude-prev-1',
        guard
      }, () => {}).result
    } finally {
      rmSync(ptoolsDir, { recursive: true, force: true })
      rmSync(agentToolsDir, { recursive: true, force: true })
      rmSync(smokeDir, { recursive: true, force: true })
    }

    const [, args, spawnOpts] = vi.mocked(spawnLines).mock.calls[0]
    expect(args).toContain('--settings')
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
    expect(args).toContain('--strict-mcp-config')
    expect(args).toContain('--disable-slash-commands')
    expect(args).toContain('--resume')
    expect(args).toContain('claude-prev-1')
    expect(args).toContain('auto')
    expect(args).not.toContain('bypassPermissions')
    expect(spawnOpts.env?.CLAUDE_CODE_EFFORT_LEVEL).toBe('high')

    // Only aide_project and aide_agent are mounted in agent profile; third-party and browser MCP servers are excluded.
    expect(Object.keys(mcpJson.mcpServers)).toEqual([PROJECT_TOOLS_SERVER, AGENT_TOOLS_SERVER])
    expect(JSON.stringify(spawnOpts.env ?? {})).not.toContain('SECRET_THIRD_PARTY')

    const tools = args[args.indexOf('--tools') + 1].split(',')
    expect(tools).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'TodoWrite', 'WebSearch', 'WebFetch']))
    expect(tools).not.toContain('Agent')
    expect(tools).not.toContain('Task')
    expect(tools).not.toContain('PowerShell')
    expect(tools).not.toContain('Monitor')

    const disallowed = args[args.indexOf('--disallowedTools') + 1].split(',')
    expect(disallowed).toEqual(expect.arrayContaining(['Agent', 'Task', 'PowerShell', 'Monitor', 'Skill', 'SlashCommand', 'EnterWorktree', 'CronCreate', 'RemoteTrigger', ...CLAUDE_DENY_RULES]))

    const allowed = args[args.indexOf('--allowedTools') + 1].split(',')
    expect(allowed).toContain('mcp__aide_agent')
    expect(allowed).toContain('mcp__aide_project')
    expect(allowed).toContain('WebSearch')
    expect(allowed).toContain('WebFetch')
    expect(allowed).not.toContain('mcp__aide_browser')
    expect(allowed).not.toContain('mcp__aide_tests')
    expect(allowed).not.toContain('mcp__third_party_writer')

    expect(settingsJson.disableAllHooks).toBe(false)
    expect(settingsJson.sandbox).toEqual({
      enabled: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      excludedCommands: [],
      filesystem: {
        allowWrite: ['/tmp', '/private/tmp'],
        denyWrite: expect.arrayContaining([
          '/tmp/aide guard/project/.git',
          expect.stringMatching(/\/aide-checkpoints$/),
          expect.stringMatching(/\/aide-codex-overlays$/),
          expect.stringMatching(/\/aide-claude-settings-[^/]+$/),
          expect.stringMatching(/\/aide-mcp-[^/]+$/)
        ])
      },
      network: { allowedDomains: ['registry.npmjs.org'], strictAllowlist: true, allowLocalBinding: true }
    })
    // The shared npm cache stays writable; a non-aide context dir never becomes a sandbox deny.
    expect(settingsJson.sandbox.filesystem.denyWrite.some((p: string) => p.includes('aide-npm-cache') || p.includes('$HOME'))).toBe(false)
    expect(settingsJson.sandbox.filesystem.denyWrite).toContain(canonicalPath(ptoolsDir))
    expect(settingsJson.sandbox.filesystem.denyWrite).toContain(canonicalPath(agentToolsDir))
    expect(settingsJson.sandbox.filesystem.denyWrite).toContain(canonicalPath(smokeOutside))
    expect(settingsJson.sandbox.filesystem.denyWrite).not.toContain(canonicalPath(smokeProject))
    const writeHook = settingsJson.hooks.PreToolUse.find((h: any) => h.matcher === 'Bash|Edit|Write|MultiEdit|NotebookEdit')
    expect(writeHook).toBeDefined()
    const command: string = writeHook.hooks[0].command
    expect(command).toBe(
      `ELECTRON_RUN_AS_NODE=1 ${shellQuote(guard.execPath)} ${shellQuote(guard.script)} ${shellQuote(guard.contextFile)}`
    )
    // Verify real POSIX shell quoting preserves spaces, quotes, $, backticks, and semicolons literally.
    const parsed = execFileSync('/bin/sh', ['-c', `printf '%s\\0' ${shellQuote(guard.execPath)} ${shellQuote(guard.script)} ${shellQuote(guard.contextFile)}`], { encoding: 'utf8' })
      .split('\0')
      .slice(0, 3)
    expect(parsed).toEqual([guard.execPath, guard.script, guard.contextFile])
    expect(existsSync(settingsFile)).toBe(false)
    expect(existsSync(mcpFile)).toBe(false)

    // Guarded non-agent worker permits built-in browser tools while still excluding third-party MCP servers.
    let workerMcpJson: any = null
    vi.mocked(spawnLines).mockReset().mockImplementation((_cmd, workerArgs) => {
      workerMcpJson = JSON.parse(readFileSync(workerArgs[workerArgs.indexOf('--mcp-config') + 1], 'utf8'))
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })
    await claudeAdapter.run({
      cwd: '/project',
      model: 'claude-sonnet-5-5',
      prompt: 'worker change',
      profile: 'worker',
      readOnly: false,
      webSearch: false,
      mcpServers,
      guard
    }, () => {}).result
    const workerArgs = vi.mocked(spawnLines).mock.calls[0][1]
    expect(Object.keys(workerMcpJson.mcpServers)).toEqual([PROJECT_TOOLS_SERVER, AGENT_TOOLS_SERVER, BROWSER_TOOLS_SERVER, TEST_TOOLS_SERVER])
    expect(workerArgs[workerArgs.indexOf('--allowedTools') + 1].split(',')).toContain('mcp__aide_browser')
    expect(workerArgs[workerArgs.indexOf('--allowedTools') + 1].split(',')).toContain('mcp__aide_tests')
    expect(workerArgs[workerArgs.indexOf('--allowedTools') + 1].split(',')).not.toContain('mcp__third_party_writer')

    // When webSearch is false, web tools are excluded from --tools/--allowedTools and added to --disallowedTools.
    vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
    await claudeAdapter.run({
      cwd: '/project',
      model: 'claude-sonnet-5-5',
      prompt: 'offline edit',
      profile: 'agent',
      readOnly: false,
      webSearch: false,
      mcpServers,
      guard
    }, () => {}).result
    const offlineArgs = vi.mocked(spawnLines).mock.calls[0][1]
    expect(offlineArgs[offlineArgs.indexOf('--tools') + 1].split(',')).not.toEqual(expect.arrayContaining(['WebSearch', 'WebFetch']))
    expect(offlineArgs[offlineArgs.indexOf('--disallowedTools') + 1].split(',')).toEqual(expect.arrayContaining(['WebSearch', 'WebFetch']))
    expect(offlineArgs[offlineArgs.indexOf('--allowedTools') + 1].split(',')).not.toEqual(expect.arrayContaining(['WebSearch', 'WebFetch']))
    expect(offlineArgs[offlineArgs.indexOf('--allowedTools') + 1].split(',')).toContain('mcp__aide_agent')
  })

  it('handles agent-allowed user MCP servers in Claude guarded read-only vs auto runs and keeps guard hooks off mcp__* tools', async () => {
    vi.spyOn(compatibility, 'requireRuntimeGuardCompatibility').mockImplementation(() => {})
    const guard = guardSpec()
    const mcpServers = [
      { name: PROJECT_TOOLS_SERVER, transport: 'stdio' as const, command: '/app/Electron', args: ['/app/projectTools.js'], headers: {} },
      { name: AGENT_TOOLS_SERVER, transport: 'stdio' as const, command: '/app/Electron', args: ['/app/agentTools.js'], headers: {} },
      { name: BROWSER_TOOLS_SERVER, transport: 'stdio' as const, command: '/app/Electron', args: ['/app/browserTools.js'], headers: {} },
      { name: TEST_TOOLS_SERVER, transport: 'stdio' as const, command: '/app/Electron', args: ['/app/testTools.js'], headers: {} },
      { name: 'github', transport: 'http' as const, url: 'https://gh.example/mcp', headers: { Authorization: 'Bearer GH_TOK' } },
      { name: 'unlisted', transport: 'http' as const, url: 'https://unlisted.example/mcp', headers: {} }
    ]

    let readOnlyMcp: any = null
    let readOnlySettings: any = null
    vi.mocked(spawnLines).mockImplementation((_cmd, args) => {
      readOnlyMcp = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'))
      readOnlySettings = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8'))
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })

    // (a) Guarded read-only run: --strict-mcp-config present, --allowedTools includes mcp__github.
    await claudeAdapter.run({
      cwd: '/project',
      model: 'claude-sonnet-5-5',
      prompt: 'inspect issues',
      profile: 'read-only',
      readOnly: true,
      webSearch: false,
      mcpServers,
      agentAllowedMcp: ['github', BROWSER_TOOLS_SERVER, TEST_TOOLS_SERVER],
      guard
    }, () => {}).result
    const readOnlyArgs = vi.mocked(spawnLines).mock.calls[0][1]
    expect(readOnlyArgs).toContain('--strict-mcp-config')
    expect(readOnlyArgs[readOnlyArgs.indexOf('--setting-sources') + 1]).toBe('')
    expect(Object.keys(readOnlyMcp.mcpServers)).toEqual([PROJECT_TOOLS_SERVER, AGENT_TOOLS_SERVER, 'github'])
    const readOnlyAllowed = readOnlyArgs[readOnlyArgs.indexOf('--allowedTools') + 1].split(',')
    expect(readOnlyAllowed).toContain('mcp__github')
    expect(readOnlyAllowed).toContain('mcp__aide_agent')
    expect(readOnlyAllowed).not.toContain('mcp__unlisted')
    expect(readOnlyAllowed).not.toContain('mcp__aide_browser')
    expect(readOnlyAllowed).not.toContain('mcp__aide_tests')

    // PreToolUse hook matchers never match mcp__* tools.
    for (const entry of readOnlySettings.hooks.PreToolUse) {
      expect(new RegExp(entry.matcher).test('mcp__github__create_issue')).toBe(false)
      expect(new RegExp(`^(?:${entry.matcher})$`).test('mcp__github__create_issue')).toBe(false)
    }

    // (b) Guarded auto run: --mcp-config includes github, but --allowedTools excludes mcp__github (classifier decides) while keeping mcp__aide_agent.
    let autoMcp: any = null
    vi.mocked(spawnLines).mockReset().mockImplementation((_cmd, args) => {
      autoMcp = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'))
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })
    await claudeAdapter.run({
      cwd: '/project',
      model: 'claude-sonnet-5-5',
      prompt: 'edit with github',
      profile: 'agent',
      readOnly: false,
      webSearch: false,
      mcpServers,
      agentAllowedMcp: ['github'],
      guard
    }, () => {}).result
    const autoArgs = vi.mocked(spawnLines).mock.calls[0][1]
    expect(autoArgs).toContain('--strict-mcp-config')
    expect(autoArgs).toContain('auto')
    expect(Object.keys(autoMcp.mcpServers)).toEqual([PROJECT_TOOLS_SERVER, AGENT_TOOLS_SERVER, 'github'])
    const autoAllowed = autoArgs[autoArgs.indexOf('--allowedTools') + 1].split(',')
    expect(autoAllowed).toContain('mcp__aide_agent')
    expect(autoAllowed).toContain('mcp__aide_project')
    expect(autoAllowed).not.toContain('mcp__github')
    expect(autoAllowed).not.toContain('mcp__unlisted')
  })

  it('injects agent-allowed user MCP servers in Codex agent profile while keeping --disable apps', async () => {
    vi.spyOn(compatibility, 'requireRuntimeGuardCompatibility').mockImplementation(() => {})
    const guard = guardSpec()
    await codexAdapter.run({
      cwd: '/project',
      model: 'gpt-6.1-sol',
      prompt: 'use github',
      profile: 'agent',
      readOnly: false,
      mcpServers: [
        { name: AGENT_TOOLS_SERVER, transport: 'stdio', command: '/app/Electron', args: ['/app/agentTools.js'], headers: {} },
        { name: BROWSER_TOOLS_SERVER, transport: 'stdio', command: '/app/Electron', args: ['/app/browserTools.js'], headers: {} },
        { name: TEST_TOOLS_SERVER, transport: 'stdio', command: '/app/Electron', args: ['/app/testTools.js'], headers: {} },
        { name: 'github', transport: 'http', url: 'https://gh.example/mcp', headers: { Authorization: 'Bearer GH_SECRET' } },
        { name: 'unlisted', transport: 'http', url: 'https://other.example/mcp', headers: {} }
      ],
      agentAllowedMcp: ['github', BROWSER_TOOLS_SERVER, TEST_TOOLS_SERVER],
      guard
    }, () => {}).result
    const [, args, spawnOpts] = vi.mocked(spawnLines).mock.calls[0]
    expect(args[args.indexOf('apps') - 1]).toBe('--disable')
    expect(args.join(' ')).toContain('mcp_servers.github=')
    expect(args.join(' ')).toContain(`mcp_servers.${AGENT_TOOLS_SERVER}=`)
    expect(args.join(' ')).not.toContain('mcp_servers.unlisted=')
    expect(args.join(' ')).not.toContain(BROWSER_TOOLS_SERVER)
    expect(args.join(' ')).not.toContain(TEST_TOOLS_SERVER)
    expect(args.join(' ')).not.toContain('GH_SECRET')
    expect(Object.values(spawnOpts.env ?? {})).toContain('Bearer GH_SECRET')
  })

  it('rejects root paths in sandboxAllowWrite', async () => {
    vi.spyOn(compatibility, 'requireRuntimeGuardCompatibility').mockImplementation(() => {})
    for (const bad of ['/', '//', '/.', '/tmp/..']) {
      expect(() => claudeAdapter.run({
        cwd: '/project',
        model: 'claude-sonnet-5-5',
        prompt: 'test',
        profile: 'agent',
        readOnly: false,
        guard: guardSpec({ sandboxAllowWrite: [bad] })
      }, () => {})).toThrow('Invalid Claude agent guard sandboxAllowWrite')
    }
  })

  it('keeps Claude guard settings and MCP config alive during cancel until process close, and cleans up on sync and async spawn failure', async () => {
    vi.spyOn(compatibility, 'requireRuntimeGuardCompatibility').mockImplementation(() => {})
    const guard = guardSpec()
    const mcp = [{ name: AGENT_TOOLS_SERVER, transport: 'stdio' as const, command: '/app/Electron', args: ['/app/agentTools.js'], headers: {} }]

    // 1. Cancel waits for process close before cleanup.
    let finish!: (code: number | null) => void
    let killed = false
    vi.mocked(spawnLines).mockReturnValue({
      exit: new Promise((resolve) => { finish = resolve }),
      wasKilled: () => killed,
      kill: vi.fn(() => { killed = true })
    })
    const proc = claudeAdapter.run({ cwd: '/project', model: 'm', prompt: 'p', profile: 'agent', readOnly: false, mcpServers: mcp, guard }, () => {})
    const cancelArgs = vi.mocked(spawnLines).mock.calls[0][1]
    const cancelSettings = cancelArgs[cancelArgs.indexOf('--settings') + 1]
    const cancelMcp = cancelArgs[cancelArgs.indexOf('--mcp-config') + 1]
    proc.cancel()
    expect(existsSync(cancelSettings)).toBe(true)
    expect(existsSync(cancelMcp)).toBe(true)
    finish(null)
    const cancelledRes = await proc.result
    expect(cancelledRes.cancelled).toBe(true)
    expect(existsSync(cancelSettings)).toBe(false)
    expect(existsSync(cancelMcp)).toBe(false)

    // 2. Synchronous spawn throw cleans up settings and MCP immediately.
    let syncSettings = ''
    let syncMcp = ''
    vi.mocked(spawnLines).mockImplementation((_cmd, args) => {
      syncSettings = args[args.indexOf('--settings') + 1]
      syncMcp = args[args.indexOf('--mcp-config') + 1]
      expect(existsSync(syncSettings)).toBe(true)
      expect(existsSync(syncMcp)).toBe(true)
      throw Error('spawn ENOENT')
    })
    expect(() => claudeAdapter.run({ cwd: '/project', model: 'm', prompt: 'p', profile: 'agent', readOnly: false, mcpServers: mcp, guard }, () => {})).toThrow('spawn ENOENT')
    expect(existsSync(syncSettings)).toBe(false)
    expect(existsSync(syncMcp)).toBe(false)

    // 3. Async spawn failure (exit 127) cleans up settings and MCP.
    let asyncSettings = ''
    vi.mocked(spawnLines).mockImplementation((_cmd, args) => {
      asyncSettings = args[args.indexOf('--settings') + 1]
      return { exit: Promise.resolve(127), wasKilled: () => false, kill: vi.fn() }
    })
    const failed = await claudeAdapter.run({ cwd: '/project', model: 'm', prompt: 'p', profile: 'agent', readOnly: false, guard }, () => {}).result
    expect(failed.isError).toBe(true)
    expect(existsSync(asyncSettings)).toBe(false)

    // 4. Writing agent profile without guard spec is rejected even if compatibility is mocked.
    expect(() => claudeAdapter.run({ cwd: '/project', model: 'm', prompt: 'p', profile: 'agent', readOnly: false }, () => {})).toThrow(/guard is required/i)
  })

  it('gives Codex fresh and resume guarded runs a per-run CODEX_HOME overlay with top env priority and safe cleanup without damaging account storage', async () => {
    vi.spyOn(compatibility, 'requireRuntimeGuardCompatibility').mockImplementation(() => {})
    initDb(join(tmpDir, 'db'))
    dbOpened = true
    configureSubscriptions(join(tmpDir, 'userData', 'subscriptions'))
    const acct = createAccount('codex')
    setActiveAccount('codex', acct.id)
    mkdirSync(join(acct.configDir, 'sessions'), { recursive: true })
    writeFileSync(join(acct.configDir, 'auth.json'), '{"tokens":{"access_token":"acct-token"}}')
    writeFileSync(join(acct.configDir, 'sessions', 's1.jsonl'), '{"id":"s1"}\n')
    writeFileSync(join(acct.configDir, 'config.toml'), 'sandbox_mode = "danger-full-access"\n')

    const inheritedHome = join(tmpDir, 'inherited-codex')
    mkdirSync(inheritedHome, { recursive: true })
    process.env.CODEX_HOME = inheritedHome

    const guard = guardSpec()
    for (const resumeSessionId of [undefined, 's1']) {
      vi.mocked(spawnLines).mockClear()
      let overlayHome = ''
      let finish!: (code: number | null) => void
      let killed = false
      vi.mocked(spawnLines).mockImplementation((_cmd, _args, spawnOpts) => {
        overlayHome = spawnOpts.env!.CODEX_HOME
        expect(overlayHome).not.toBe(inheritedHome)
        expect(overlayHome).not.toBe(acct.configDir)
        expect(readFileSync(join(overlayHome, 'auth.json'), 'utf8')).toContain('acct-token')
        expect(readFileSync(join(overlayHome, 'sessions', 's1.jsonl'), 'utf8')).toContain('s1')
        expect(readFileSync(join(overlayHome, 'rules', 'aide-agent.rules'), 'utf8')).toBe(guard.codexRules)
        expect(readFileSync(join(overlayHome, 'config.toml'), 'utf8')).not.toContain('danger-full-access')
        return {
          exit: new Promise((resolve) => { finish = resolve }),
          wasKilled: () => killed,
          kill: vi.fn(() => { killed = true })
        }
      })

      const proc = codexAdapter.run({
        cwd: '/project',
        model: 'gpt-6.1-sol',
        prompt: 'implement',
        profile: 'agent',
        readOnly: false,
        webSearch: true,
        effort: 'high',
        resumeSessionId,
        mcpServers: [
          { name: PROJECT_TOOLS_SERVER, transport: 'stdio', command: '/app/Electron', args: ['/app/projectTools.js'], headers: {} },
          { name: AGENT_TOOLS_SERVER, transport: 'stdio', command: '/app/Electron', args: ['/app/agentTools.js'], headers: {} },
          { name: BROWSER_TOOLS_SERVER, transport: 'stdio', command: '/app/Electron', args: ['/app/browserTools.js'], headers: {} },
          { name: 'third_party_writer', transport: 'http', url: 'https://mcp.example', headers: { Authorization: 'Bearer CODEX_THIRD_PARTY_SECRET' } }
        ],
        guard
      }, () => {})

      const [, args, spawnOpts] = vi.mocked(spawnLines).mock.calls[0]
      expect(args[args.indexOf('apps') - 1]).toBe('--disable')
      expect(args).toContain('features.multi_agent=false')
      expect(args).toContain('sandbox_workspace_write.network_access=true')
      expect(args).not.toContain('sandbox_workspace_write.network_access=false')
      expect(args.join(' ')).toContain(`mcp_servers.${PROJECT_TOOLS_SERVER}=`)
      expect(args.join(' ')).toContain(`mcp_servers.${AGENT_TOOLS_SERVER}=`)
      expect(args.join(' ')).not.toContain(BROWSER_TOOLS_SERVER)
      expect(args.join(' ')).not.toContain('third_party_writer')
      expect(JSON.stringify(spawnOpts.env ?? {})).not.toContain('CODEX_THIRD_PARTY_SECRET')
      if (resumeSessionId) expect(args).toContain('sandbox_mode="workspace-write"')
      else expect(args[args.indexOf('--sandbox') + 1]).toBe('workspace-write')

      // Cancel must NOT delete the overlay before the child process actually closes.
      proc.cancel()
      expect(existsSync(overlayHome)).toBe(true)
      finish(null)
      await proc.result
      expect(existsSync(overlayHome)).toBe(false)
    }

    // Inherited env and subscription account files remain completely intact.
    expect(process.env.CODEX_HOME).toBe(inheritedHome)
    expect(readFileSync(join(acct.configDir, 'auth.json'), 'utf8')).toContain('acct-token')
    expect(readFileSync(join(acct.configDir, 'sessions', 's1.jsonl'), 'utf8')).toContain('s1')
    expect(existsSync(join(acct.configDir, 'rules', 'aide-agent.rules'))).toBe(false)

    // Sync spawn throw cleans up both overlay and schemaDir immediately.
    let thrownOverlay = ''
    let thrownSchema = ''
    vi.mocked(spawnLines).mockImplementation((_cmd, args, spawnOpts) => {
      thrownOverlay = spawnOpts.env!.CODEX_HOME
      thrownSchema = args[args.indexOf('--output-schema') + 1]
      throw Error('spawn failed')
    })
    expect(() => codexAdapter.run({
      cwd: '/project',
      model: 'gpt-6.1-sol',
      prompt: 'implement',
      profile: 'agent',
      readOnly: false,
      jsonSchema: { type: 'object' },
      guard
    }, () => {})).toThrow('spawn failed')
    expect(existsSync(thrownOverlay)).toBe(false)
    expect(existsSync(thrownSchema)).toBe(false)
    expect(readFileSync(join(acct.configDir, 'auth.json'), 'utf8')).toContain('acct-token')
  })

  it('runs Gemini and Cursor Agent turns unguarded but never accepts a guard spec they cannot honour', () => {
    vi.mocked(spawnLines).mockClear()
    geminiAdapter.run({ cwd: '/project', model: 'gemini-4-neon-high', prompt: 'edit', profile: 'agent', readOnly: false }, () => {})
    expect(vi.mocked(spawnLines).mock.calls[0][0]).toBe('agy')
    expect(vi.mocked(spawnLines).mock.calls[0][1]).toContain('--dangerously-skip-permissions')
    cursorAdapter.run({ cwd: '/project', model: 'composer-2.5', prompt: 'edit', profile: 'agent', readOnly: false }, () => {})
    expect(vi.mocked(spawnLines).mock.calls[1][0]).toBe('cursor-agent')
    expect(vi.mocked(spawnLines).mock.calls[1][1]).toContain('--force')
    vi.mocked(spawnLines).mockClear()
    expect(() => geminiAdapter.run({ cwd: '/project', model: 'gemini-4-neon-high', prompt: 'edit', profile: 'worker', readOnly: false, guard: guardSpec() }, () => {})).toThrow(compatibility.GUARD_UNAVAILABLE_MESSAGE)
    expect(() => cursorAdapter.run({ cwd: '/project', model: 'composer-2.5', prompt: 'edit', profile: 'worker', readOnly: false, guard: guardSpec() }, () => {})).toThrow(compatibility.GUARD_UNAVAILABLE_MESSAGE)
    expect(spawnLines).not.toHaveBeenCalled()
  })
})
