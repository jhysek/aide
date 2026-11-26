import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { AGENT_TOOLS_SERVER } from '@shared/agentTools'
import { BROWSER_TOOLS_SERVER } from '@shared/browserTools'
import { CLAUDE_DENY_RULES } from '@shared/irreversible'
import { PROJECT_TOOLS_SERVER } from '@shared/projectTools'
import { requireRuntimeGuardCompatibility } from '../agentGuard/compatibility'
import { claudeMcpConfig } from '../mcp/config'
import { accountEnv, accountExists, activeAccountId } from '../subscriptions/store'
import { recordClaudeRateLimitEvent } from '../usage'
import { refineErrorMessage } from './diagnostics'
import { parseClaudeLine, type ClaudeParseState } from './parsers'
import { spawnLines } from './process'
import type { AgentAdapter, AgentGuardSpec, AgentRunOptions } from './types'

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
  opts: Pick<AgentRunOptions, 'mcpServers' | 'profile' | 'readOnly'>,
  guarded: boolean
) {
  const servers = opts.mcpServers ?? []
  if (!guarded) return servers
  const allowBrowser = (opts.profile ?? 'agent') !== 'agent' && !opts.readOnly
  return servers.filter(
    (s) =>
      s.name === PROJECT_TOOLS_SERVER ||
      s.name === AGENT_TOOLS_SERVER ||
      (allowBrowser && s.name === BROWSER_TOOLS_SERVER)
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
  if (!Array.isArray(guard.sandboxDenyWrite) || guard.sandboxDenyWrite.some((path) =>
    typeof path !== 'string' || !path.trim() || !isAbsolute(path) || path.includes('\0'))) {
    throw Error('Invalid Claude agent guard sandboxDenyWrite')
  }
}

function claudeGuardSettings(guard: AgentGuardSpec): { file: string; cleanup: () => void } {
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
        filesystem: { denyWrite: [...guard.sandboxDenyWrite] },
        // Lock domain expansion while retaining package downloads. An empty allowlist would only
        // prove network-off isolation, which does not qualify for the Agent release gate.
        network: { allowedDomains: ['registry.npmjs.org'], strictAllowlist: true, allowLocalBinding: false }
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

    let proc: ReturnType<typeof spawnLines>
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
      const mcpServers = permittedMcpServers(opts, guarded)
      const mcp = claudeMcpConfig(mcpServers)
      cleanups.push(mcp.cleanup)
      if (mcp.file) args.push('--mcp-config', mcp.file)
      if (opts.guard) {
        const settings = claudeGuardSettings(opts.guard)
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
        // The built-in project, browser (when permitted), and guarded agent tools are allowed without a classifier round-trip.
        const allowed = [
          ...(opts.webSearch ? ['WebSearch', 'WebFetch'] : []),
          ...mcpServers
            .filter((s) => s.name === PROJECT_TOOLS_SERVER || s.name === BROWSER_TOOLS_SERVER || (guarded && s.name === AGENT_TOOLS_SERVER))
            .map((s) => `mcp__${s.name}`)
        ]
        if (allowed.length) args.push('--allowedTools', allowed.join(','))
      }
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
      const env = {
        ...mcp.env,
        ...accountEnv('claude', opts.accountId),
        ...(opts.effort ? { CLAUDE_CODE_EFFORT_LEVEL: opts.effort } : {})
      }
      proc = spawnLines(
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
    } catch (error) {
      cleanupAll()
      throw error
    }

    const result = proc.exit.finally(cleanupAll).then((exitCode) => {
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
    // Guarded runs keep settings/MCP files intact until the process actually closes so hooks can still run during shutdown.
    return {
      result,
      cancel: guarded
        ? () => { proc.kill() }
        : () => { proc.kill(); cleanupAll() }
    }
  }
}
