import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { AGENT_TOOLS_SERVER } from '@shared/agentTools'
import { BROWSER_TOOLS_SERVER } from '@shared/browserTools'
import { CLAUDE_DENY_RULES, isAidePrivateTempName } from '@shared/irreversible'
import { PROJECT_TOOLS_SERVER } from '@shared/projectTools'
import { TEST_TOOLS_CALL_TIMEOUT_MS, TEST_TOOLS_SERVER } from '@shared/testTools'
import { requireRuntimeGuardCompatibility } from '../agentGuard/compatibility'
import { inside } from '../agentGuard/paths'
import { aidePrivateTempDirs } from '../agentGuard/temp'
import { canonicalPath } from '../git/paths'
import { claudeMcpConfig } from '../mcp/config'
import type { ResolvedMcp } from '../mcp/inject'
import { accountEnv, accountExists, activeAccountId } from '../subscriptions/store'
import { recordClaudeRateLimitEvent } from '../usage'
import { refineErrorMessage } from './diagnostics'
import { afterGrillIsolation, CLAUDE_GRILL_FLAGS, verifyClaudeGrill } from './grillIsolation'
import { parseClaudeLine, type ClaudeParseState } from './parsers'
import { spawnLines } from './process'
import type { AgentAdapter, AgentGuardSpec, AgentProcess, AgentRunOptions } from './types'

const GUARDED_BASE_TOOLS = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'TodoWrite'] as const
const GUARDED_WEB_TOOLS = ['WebSearch', 'WebFetch'] as const
const GUARDED_DISALLOWED_BUILTINS = [
  'Agent',
  'Task',
  'PowerShell',
  'Monitor',
  'Skill',
  'SlashCommand',
  'EnterWorktree',
  'CronCreate',
  'RemoteTrigger'
] as const

function permittedMcpServers(
  opts: Pick<AgentRunOptions, 'mcpServers' | 'profile' | 'readOnly' | 'agentAllowedMcp'>,
  guarded: boolean
) {
  const servers = opts.mcpServers ?? []
  if (!guarded) return servers
  const allowBrowser = (opts.profile ?? 'agent') !== 'agent' && !opts.readOnly
  const allowedUser = new Set(
    (opts.agentAllowedMcp ?? []).filter(
      (name) => ![PROJECT_TOOLS_SERVER, AGENT_TOOLS_SERVER, BROWSER_TOOLS_SERVER, TEST_TOOLS_SERVER].includes(name.toLowerCase())
    )
  )
  return servers.filter(
    (s) =>
      s.name === PROJECT_TOOLS_SERVER ||
      s.name === AGENT_TOOLS_SERVER ||
      (allowBrowser && (s.name === BROWSER_TOOLS_SERVER || s.name === TEST_TOOLS_SERVER)) ||
      allowedUser.has(s.name)
  )
}

/** POSIX single-quote escaping safe for arbitrary shell metacharacters, spaces, and quotes. */
export function shellQuote(value: string): string {
  if (value.includes('\0')) throw Error('Shell argument cannot contain NUL bytes')
  return `'${value.replace(/'/g, "'\\''")}'`
}

function validateClaudeGuard(guard: AgentGuardSpec): void {
  for (const [field, value] of [
    ['contextFile', guard.contextFile],
    ['script', guard.script],
    ['execPath', guard.execPath]
  ] as const) {
    if (typeof value !== 'string' || !value.trim() || !isAbsolute(value) || value.includes('\0')) {
      throw Error(`Invalid Claude agent guard ${field}`)
    }
  }
  for (const field of ['sandboxDenyWrite', 'sandboxAllowWrite'] as const) {
    const paths: unknown = guard[field]
    if (!Array.isArray(paths) || paths.some((path) =>
      typeof path !== 'string' || !path.trim() || !isAbsolute(path) || path.includes('\0') || (field === 'sandboxAllowWrite' && (resolve(path) === '/' || canonicalPath(path) === '/')))) {
      throw Error(`Invalid Claude agent guard ${field}`)
    }
  }
}

/** Extracts context directories from MCP server configurations that agents must not write. */
export function mcpPrivateDirs(mcpServers?: ResolvedMcp[]): string[] {
  if (!mcpServers) return []
  const dirs: string[] = []
  for (const server of mcpServers) {
    if (!server.env) continue
    for (const val of Object.values(server.env)) {
      if (typeof val !== 'string' || !isAbsolute(val)) continue
      if (isAidePrivateTempName(basename(val))) dirs.push(val)
      const parent = dirname(val)
      if (isAidePrivateTempName(basename(parent))) dirs.push(parent)
    }
  }
  return [...new Set(dirs)]
}

/**
 * aIDE-private temp entries that the sandbox must not write even though the temp roots are allowed.
 * Claude's sandbox supports no `aide-*` deny with an npm-cache exception (denyWrite wins, and Linux
 * honours only trailing `/**`), so this lists fixed dirs, this run's guard/settings/MCP dirs, and
 * any existing private entries found in the temp roots (excluding this run's guard roots).
 */
function aidePrivateSandboxDenies(guard: AgentGuardSpec, extraDirs: string[]): string[] {
  let guardRoots = guard.roots ?? []
  if (!guardRoots.length) {
    try {
      const parsed = JSON.parse(readFileSync(guard.contextFile, 'utf8'))
      if (Array.isArray(parsed.roots)) guardRoots = parsed.roots.filter((r: unknown): r is string => typeof r === 'string')
    } catch { /* ignored */ }
  }
  const canonicalGuardRoots = guardRoots.map((r) => canonicalPath(r))

  const fixedParents = [...new Set([tmpdir(), canonicalPath(tmpdir()), '/tmp', '/private/tmp'])]
  const fixedDirs = fixedParents.flatMap((p) => ['aide-checkpoints', 'aide-codex-overlays'].map((name) => join(p, name)))

  // Only aide-* run dirs: a context file elsewhere must never turn its parent (e.g. a project) read-only.
  const runDirs = [dirname(guard.contextFile), ...extraDirs].filter((dir) => isAidePrivateTempName(basename(dir)))

  const scanParents = [...new Set([tmpdir(), canonicalPath(tmpdir()), '/tmp', '/private/tmp'])]
  const scannedDenies: string[] = []
  for (const parent of scanParents) {
    if (!existsSync(parent)) continue
    let entries
    try { entries = readdirSync(parent, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!isAidePrivateTempName(entry.name)) continue
      const entryPath = join(parent, entry.name)
      const canonicalEntry = canonicalPath(entryPath)
      const containsGuardRoot = canonicalGuardRoots.some((r) => r === canonicalEntry || inside(canonicalEntry, r))
      if (!containsGuardRoot) {
        scannedDenies.push(entryPath, canonicalEntry)
      } else {
        let children
        try { children = readdirSync(entryPath, { withFileTypes: true }) } catch { continue }
        for (const child of children) {
          const childPath = join(entryPath, child.name)
          const canonicalChild = canonicalPath(childPath)
          const childContainsGuardRoot = canonicalGuardRoots.some((r) => r === canonicalChild || inside(canonicalChild, r))
          if (!childContainsGuardRoot) {
            scannedDenies.push(childPath, canonicalChild)
          }
        }
      }
    }
  }

  return [...new Set([...fixedDirs, ...runDirs, ...scannedDenies].flatMap((path) => [resolve(path), canonicalPath(path)]))]
}

function claudeGuardSettings(guard: AgentGuardSpec, privateDirs: string[] = []): { file: string; cleanup: () => void } {
  validateClaudeGuard(guard)
  const dir = mkdtempSync(join(tmpdir(), 'aide-claude-settings-'))
  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    chmodSync(dir, 0o700)
    const command = `ELECTRON_RUN_AS_NODE=1 ${shellQuote(guard.execPath)} ${shellQuote(guard.script)} ${shellQuote(guard.contextFile)}`
    const settings = {
      disableAllHooks: false,
      sandbox: {
        enabled: true,
        allowUnsandboxedCommands: false,
        failIfUnavailable: true,
        excludedCommands: [],
        // Bash may otherwise write the cwd's .git and a worktree's shared .git (smoke-proven).
        // System temp roots are writable scratch space; aIDE-private temp dirs stay denied.
        filesystem: {
          allowWrite: [...guard.sandboxAllowWrite],
          denyWrite: [...new Set([...guard.sandboxDenyWrite, ...aidePrivateSandboxDenies(guard, [dir, ...privateDirs])])]
        },
        // Lock domain expansion while retaining package downloads. An empty allowlist would only
        // prove network-off isolation, which does not qualify for the Agent release gate.
        // Local binding lets agents run test suites that start loopback servers (127.0.0.1).
        network: { allowedDomains: ['registry.npmjs.org'], strictAllowlist: true, allowLocalBinding: true }
      },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit',
            hooks: [{ type: 'command', command }]
          },
          {
            matcher: 'Read|Glob|Grep',
            hooks: [{ type: 'command', command }]
          }
        ]
      }
    }
    const file = join(dir, 'settings.json')
    writeFileSync(file, JSON.stringify(settings), { mode: 0o600, flag: 'wx' })
    return { file, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

function launchAccountId(): string | undefined {
  try {
    return activeAccountId?.('claude')
  } catch {
    return undefined
  }
}

/** Runs Claude Code headless. Uses the user's Claude subscription login (no API key). */
export const claudeAdapter: AgentAdapter = {
  provider: 'claude',
  run(opts, onEvent) {
    if (opts.resumeSessionId?.startsWith('openrouter:')) throw Error('Cannot resume an OpenRouter session with a subscription adapter.')
    const writingAgent = opts.profile === 'agent' && !opts.readOnly
    const guarded = !!opts.guard || writingAgent
    if (guarded) {
      requireRuntimeGuardCompatibility('claude', opts.profile ?? 'agent')
      if (!opts.guard) throw Error('Agent guard is required for writing agent runs')
    }

    const cleanups: Array<() => void> = []
    const cleanupAll = (): void => {
      while (cleanups.length) {
        try { cleanups.pop()?.() } catch { /* best effort */ }
      }
    }

    // Pinned now, like accountEnv below: switching accounts mid-run must not move this run's rate limits.
    const accountKey = opts.accountId && accountExists(opts.accountId, 'claude') ? opts.accountId : launchAccountId()
    const state: ClaudeParseState = {
      sessionId: null,
      finalText: '',
      structured: null,
      isError: false,
      onRateLimit: (info) => recordClaudeRateLimitEvent(info, accountKey)
    }
    let stderr = ''
    try {
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', opts.model]
      const mcpServers = opts.isolatedMcp ? [] : permittedMcpServers(opts, guarded)
      const mcp = claudeMcpConfig(mcpServers)
      cleanups.push(mcp.cleanup)
      if (mcp.file) args.push('--mcp-config', mcp.file)
      if (opts.guard) {
        const extraPrivate = [...(mcp.file ? [dirname(mcp.file)] : []), ...mcpPrivateDirs(mcpServers)]
        const settings = claudeGuardSettings(opts.guard, extraPrivate)
        cleanups.push(settings.cleanup)
        // Isolate guarded runs from user/project/local settings files so they cannot disable hooks or widen sandbox rules.
        args.push('--setting-sources', '', '--settings', settings.file)
      }
      if (opts.readOnly) {
        const isTitle = opts.profile === 'title'
        const tools = isTitle ? '' : opts.webSearch ? 'Read,Grep,Glob,WebSearch,WebFetch' : 'Read,Grep,Glob'
        args.push('--tools', tools, '--permission-mode', 'dontAsk')
        if (isTitle || guarded) args.push('--disable-slash-commands')
        if (isTitle) args.push('--no-session-persistence')
        if (guarded) {
          args.push('--strict-mcp-config')
          const disallowed = [
            'Bash',
            'Edit',
            'Write',
            'MultiEdit',
            'NotebookEdit',
            ...GUARDED_DISALLOWED_BUILTINS,
            ...(!opts.webSearch ? GUARDED_WEB_TOOLS : []),
            ...CLAUDE_DENY_RULES
          ]
          args.push('--disallowedTools', disallowed.join(','))
        }
        const allowed = [
          ...(!isTitle && opts.webSearch ? [tools] : []),
          ...mcpServers.map((s) => `mcp__${s.name}`)
        ]
        if (allowed.length) args.push('--allowedTools', allowed.join(','))
      } else {
        // Workers edit a task worktree or workspace files. Auto mode lets them edit and run commands
        // without prompting, while a classifier still blocks risky actions.
        args.push('--permission-mode', 'auto')
        if (guarded) {
          const tools = [...GUARDED_BASE_TOOLS, ...(opts.webSearch ? GUARDED_WEB_TOOLS : [])]
          args.push('--tools', tools.join(','), '--disable-slash-commands', '--strict-mcp-config')
          const disallowed = [
            ...GUARDED_DISALLOWED_BUILTINS,
            ...(!opts.webSearch ? GUARDED_WEB_TOOLS : []),
            ...CLAUDE_DENY_RULES
          ]
          args.push('--disallowedTools', disallowed.join(','))
        }
        // The built-in project, browser, test runner (when permitted), and guarded agent tools are allowed without a classifier round-trip.
        const allowed = [
          ...(opts.webSearch ? ['WebSearch', 'WebFetch'] : []),
          ...mcpServers
            .filter(
              (s) =>
                s.name === PROJECT_TOOLS_SERVER ||
                s.name === BROWSER_TOOLS_SERVER ||
                s.name === TEST_TOOLS_SERVER ||
                (guarded && s.name === AGENT_TOOLS_SERVER)
            )
            .map((s) => `mcp__${s.name}`)
        ]
        if (allowed.length) args.push('--allowedTools', allowed.join(','))
      }
      if (opts.isolatedMcp) args.push(...CLAUDE_GRILL_FLAGS)
      if (opts.systemAppend) args.push('--append-system-prompt', opts.systemAppend)
      if (opts.jsonSchema) args.push('--json-schema', JSON.stringify(opts.jsonSchema))
      // Let the Read tool open attached images, previously delivered image paths, and private reference packets.
      const readableDirs = new Set(
        [...(opts.images ?? []), ...(opts.readablePaths ?? []), ...(opts.referenceFiles ?? [])].map((p) => dirname(p))
      )
      // --add-dir also expands Bash's writable sandbox. Guarded workers must
      // never turn attachments or project context into additional write roots.
      if (!guarded) for (const dir of readableDirs) args.push('--add-dir', dir)
      if (opts.resumeSessionId) args.push('--resume', opts.resumeSessionId)

      // CLAUDE_CONFIG_DIR selects the subscription account; it wins over any inherited value.
      // CLAUDE_CODE_EFFORT_LEVEL sets the per-run reasoning effort without mutating global settings.
      const hasTestTools = mcpServers.some((s) => s.name === TEST_TOOLS_SERVER)
      const env = {
        ...mcp.env,
        ...accountEnv('claude', opts.accountId),
        ...(opts.effort ? { CLAUDE_CODE_EFFORT_LEVEL: opts.effort } : {}),
        ...(hasTestTools
          ? { MCP_TOOL_TIMEOUT: String(Math.max(Number(process.env.MCP_TOOL_TIMEOUT) || 0, TEST_TOOLS_CALL_TIMEOUT_MS)) }
          : {})
      }
      const start = () => spawnLines(
        'claude',
        args,
        { cwd: opts.cwd, stdin: opts.prompt, ...(Object.keys(env).length ? { env } : {}) },
        (line) => {
          let obj: unknown
          try {
            obj = JSON.parse(line)
          } catch {
            onEvent({ type: 'system', text: line })
            return
          }
          for (const ev of parseClaudeLine(obj, state)) onEvent(ev)
        },
        (text) => {
          stderr += text
          onEvent({ type: 'stderr', text })
        }
      )
      const launch = (): AgentProcess => {
        const proc = start()
        const result = proc.exit.then((exitCode) => {
          const cancelled = proc.wasKilled()
          const isError = cancelled || exitCode !== 0 || state.isError
          return {
            exitCode,
            sessionId: state.sessionId,
            finalText: state.finalText,
            structured: state.structured,
            isError,
            cancelled,
            rateLimited: isError && !!state.rateLimited,
            errorMessage: isError
              ? refineErrorMessage(stderr.trim() || state.finalText || `claude exited with ${exitCode}`)
              : undefined
          }
        })
        return { result, cancel: () => {
          proc.kill()
          // Keep the invocation's settings in place while guarded hooks are shutting down.
          if (!guarded && !opts.isolatedMcp) cleanupAll()
        } }
      }
      const agent = opts.isolatedMcp
        ? afterGrillIsolation((signal) => verifyClaudeGrill(opts.cwd, env, signal), launch)
        : launch()
      return { ...agent, result: agent.result.finally(cleanupAll) }
    } catch (error) {
      cleanupAll()
      throw error
    }
  }
}
