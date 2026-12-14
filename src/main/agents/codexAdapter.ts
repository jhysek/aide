import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_TOOLS_SERVER } from '@shared/agentTools'
import { BROWSER_TOOLS_SERVER } from '@shared/browserTools'
import { PROJECT_TOOLS_SERVER } from '@shared/projectTools'
import { TEST_TOOLS_SERVER } from '@shared/testTools'
import type { AgentEvent } from '@shared/types'
import { requireRuntimeGuardCompatibility } from '../agentGuard/compatibility'
import { codexMcpConfig } from '../mcp/config'
import { codexDefaultHome } from '../subscriptions/credentials'
import { accountEnv } from '../subscriptions/store'
import { createCodexHomeOverlay } from './codexOverlay'
import { refineErrorMessage } from './diagnostics'
import { afterGrillIsolation, CODEX_GRILL_CONFIG, verifyCodexGrill } from './grillIsolation'
import { parseCodexLine, type CodexParseState } from './parsers'
import { spawnLines } from './process'
import type { AgentAdapter, AgentProcess, AgentRunOptions } from './types'

/** Lines in Codex stderr that are noise rather than errors. */
const STDERR_NOISE = /^Reading (additional )?(input|prompt) from stdin/i

function permittedCodexMcpServers(
  opts: Pick<AgentRunOptions, 'mcpServers' | 'profile' | 'readOnly' | 'agentAllowedMcp'>,
  guarded: boolean
) {
  // Test code must run through Codex's sandboxed shell, even if a caller supplies this server.
  const servers = (opts.mcpServers ?? []).filter((s) => s.name.toLowerCase() !== TEST_TOOLS_SERVER)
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
      (allowBrowser && s.name === BROWSER_TOOLS_SERVER) ||
      allowedUser.has(s.name)
  )
}

/** Runs Codex headless. Uses the user's ChatGPT subscription login (no API key). */
export const codexAdapter: AgentAdapter = {
  provider: 'codex',
  run(opts, onEvent) {
    if (opts.resumeSessionId?.startsWith('openrouter:')) throw Error('Cannot resume an OpenRouter session with a subscription adapter.')
    // CODEX_HOME selects the subscription account.
    const env = accountEnv('codex', opts.accountId)
    return runCodex(opts, onEvent, { provider: 'codex', ...(Object.keys(env).length ? { env } : {}) })
  }
}

/** Codex CLI coding runtime. */
export function runCodex(
  opts: AgentRunOptions,
  onEvent: (e: AgentEvent) => void,
  launch: { provider?: 'codex'; args?: string[]; env?: Record<string, string> } = {}
): AgentProcess {
  const provider = launch.provider ?? 'codex'
  const writingAgent = opts.profile === 'agent' && !opts.readOnly
  const guarded = !!opts.guard || writingAgent
  if (guarded) {
    requireRuntimeGuardCompatibility(provider, opts.profile ?? 'agent')
    if (!opts.guard) throw Error('Agent guard is required for writing agent runs')
    if (!opts.guard.codexRules?.trim()) throw Error('Codex guard rules are required')
  }

  const cleanups: Array<() => void> = []
  const cleanupAll = (): void => {
    while (cleanups.length) {
      try { cleanups.pop()?.() } catch { /* best effort */ }
    }
  }

  const state: CodexParseState = { sessionId: opts.resumeSessionId ?? null, finalText: '', isError: false }
  let stderr = ''
  try {
    const sandbox = opts.readOnly ? 'read-only' : 'workspace-write'
    const args = opts.readOnly && opts.webSearch ? ['-a', 'never', 'exec'] : ['exec']
    if (opts.resumeSessionId) {
      args.push('resume', opts.resumeSessionId)
      args.push('-c', `sandbox_mode="${sandbox}"`)
    } else {
      args.push('--sandbox', sandbox, '-C', opts.cwd)
    }
    // The workspace-write sandbox blocks network by default (npm install fails with ENOTFOUND).
    // Enable it explicitly; disabling network is never treated as a substitute safety profile.
    if (!opts.readOnly) args.push('-c', 'sandbox_workspace_write.network_access=true')
    // Apply supported launch policies consistently to fresh exec, resume, and OpenRouter.
    if (opts.codexApps === false || opts.profile === 'title' || opts.profile === 'agent' || guarded) args.push('--disable', 'apps')
    if (opts.isolatedMcp) args.push(...CODEX_GRILL_CONFIG)
    if (guarded && !launch.args?.includes('features.multi_agent=false')) args.push('-c', 'features.multi_agent=false')
    // The global --search flag is not forwarded to exec; override its config explicitly.
    if (opts.webSearch === false) args.push('-c', 'web_search="disabled"')
    else if (opts.webSearch) args.push('-c', 'web_search="live"')
    // Codex inlines AGENTS.md from the cwd chain up to this many bytes; 0 disables it.
    if (opts.skipProjectDocs) args.push('-c', 'project_doc_max_bytes=0')
    if (opts.effort) args.push('-c', `model_reasoning_effort="${opts.effort}"`)
    if ((opts.profile === 'title' || opts.isolatedMcp) && !opts.resumeSessionId) args.push('--ephemeral')
    // Codex CLI 0.169.0 exposes image_generation via --enable (features.image_generation=true).
    if (opts.imageGeneration) args.push('--enable', 'image_generation')
    // `--image` takes multiple values: keep it before a `--` flag, never next to the stdin `-`.
    for (const img of opts.images ?? []) args.push('--image', img)
    args.push('--json', '--skip-git-repo-check', '-m', opts.model)
    if (opts.jsonSchema) {
      const schemaDir = mkdtempSync(join(tmpdir(), 'aide-schema-'))
      cleanups.push(() => rmSync(schemaDir, { recursive: true, force: true }))
      const file = join(schemaDir, 'schema.json')
      writeFileSync(file, JSON.stringify(opts.jsonSchema))
      args.push('--output-schema', file)
    }
    const mcp = codexMcpConfig(opts.isolatedMcp ? [] : permittedCodexMcpServers(opts, guarded))
    args.push(...mcp.args, ...(launch.args ?? []))
    args.push('-') // prompt from stdin

    let overlayHome: string | undefined
    // The overlay's clean config.toml also drops the account's MCP servers and project trust.
    if (opts.guard || opts.isolatedMcp) {
      const baseHome = launch.env?.CODEX_HOME || codexDefaultHome()
      const overlay = createCodexHomeOverlay(baseHome, opts.guard?.codexRules ?? '# aIDE isolated run: no extra rules.\n')
      cleanups.push(overlay.cleanup)
      overlayHome = overlay.home
    }

    // Codex has no flag for an appended system prompt; prepend it to the prompt instead.
    const prompt = opts.systemAppend
      ? `<instructions>\n${opts.systemAppend}\n</instructions>\n\n${opts.prompt}`
      : opts.prompt

    // Per-run overlay CODEX_HOME wins over both inherited env and account env only for this process.
    const env = {
      ...mcp.env,
      ...launch.env,
      ...(overlayHome ? { CODEX_HOME: overlayHome } : {})
    }
    const start = () => spawnLines(
      'codex',
      args,
      { cwd: opts.cwd, stdin: prompt, ...(Object.keys(env).length ? { env } : {}) },
      (line) => {
        let obj: unknown
        try {
          obj = JSON.parse(line)
        } catch {
          onEvent({ type: 'system', text: line })
          return
        }
        for (const ev of parseCodexLine(obj, state)) onEvent(ev)
      },
      (text) => {
        const clean = text
          .split('\n')
          .filter((l) => l.trim() && !STDERR_NOISE.test(l.trim()))
          .join('\n')
        if (!clean) return
        stderr += clean + '\n'
        onEvent({ type: 'stderr', text: clean })
      }
    )
    const launchProcess = (): AgentProcess => {
      const proc = start()
      const result = proc.exit.then((exitCode) => {
        const cancelled = proc.wasKilled()
        let structured: unknown = null
        if (opts.jsonSchema && state.finalText) {
          try {
            structured = JSON.parse(state.finalText)
          } catch {
            structured = null
          }
        }
        const isError = cancelled || exitCode !== 0 || state.isError
        onEvent({ type: 'result', text: state.finalText, isError })
        return {
          exitCode,
          sessionId: state.sessionId,
          finalText: state.finalText,
          structured,
          isError,
          cancelled,
          errorMessage: isError
            ? refineErrorMessage(state.errorMessage || stderr.trim() || `codex exited with ${exitCode}`)
            : undefined
        }
      })
      return { result, cancel: proc.kill }
    }
    const process = opts.isolatedMcp
      ? afterGrillIsolation((signal) => verifyCodexGrill(opts.cwd, env, signal), launchProcess)
      : launchProcess()
    return { ...process, result: process.result.finally(cleanupAll) }
  } catch (error) {
    cleanupAll()
    throw error
  }
}
