import { codexMcpConfig } from '../mcp/config'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseCodexLine, type CodexParseState } from './parsers'
import { refineErrorMessage } from './diagnostics'
import { spawnLines } from './process'
import { accountEnv } from '../subscriptions/store'
import type { AgentAdapter, AgentProcess, AgentRunOptions } from './types'
import type { AgentEvent } from '@shared/types'

/** Lines in Codex stderr that are noise rather than errors. */
const STDERR_NOISE = /^Reading (additional )?(input|prompt) from stdin/i

/** Runs Codex headless. Uses the user's ChatGPT subscription login (no API key). */
export const codexAdapter: AgentAdapter = {
  provider: 'codex',
  run(opts, onEvent) {
    if (opts.resumeSessionId?.startsWith('openrouter:')) throw Error('Cannot resume an OpenRouter session with a subscription adapter.')
    // CODEX_HOME selects the subscription account. OpenRouter runs call runCodex directly and never get it.
    const env = accountEnv('codex', opts.accountId)
    return runCodex(opts, onEvent, Object.keys(env).length ? { env } : {})
  }
}

/** Shared coding runtime; provider routing belongs to the caller and is process-local. */
export function runCodex(opts: AgentRunOptions, onEvent: (e: AgentEvent) => void, launch: { args?: string[]; env?: Record<string, string> } = {}): AgentProcess {
  const sandbox = opts.readOnly ? 'read-only' : 'workspace-write'
  let schemaDir: string | null = null
  const args = opts.readOnly && opts.webSearch ? ['-a', 'never', 'exec'] : ['exec']
  if (opts.resumeSessionId) {
    args.push('resume', opts.resumeSessionId)
    args.push('-c', `sandbox_mode="${sandbox}"`)
  } else {
    args.push('--sandbox', sandbox, '-C', opts.cwd)
  }
  // The workspace-write sandbox blocks network by default (npm install fails with ENOTFOUND).
  // Enable it explicitly; the filesystem sandbox and approval policy stay unchanged.
  if (!opts.readOnly) args.push('-c', 'sandbox_workspace_write.network_access=true')
  // Apply supported launch policies consistently to both fresh exec and resume.
  if (opts.codexApps === false || opts.profile === 'title') args.push('--disable', 'apps')
  // The global --search flag is not forwarded to exec; override its config explicitly.
  if (opts.webSearch === false) args.push('-c', 'web_search="disabled"')
  else if (opts.webSearch) args.push('-c', 'web_search="live"')
  // Codex inlines AGENTS.md from the cwd chain up to this many bytes; 0 disables it.
  if (opts.skipProjectDocs) args.push('-c', 'project_doc_max_bytes=0')
  if (opts.effort) args.push('-c', `model_reasoning_effort="${opts.effort}"`)
  if (opts.profile === 'title' && !opts.resumeSessionId) args.push('--ephemeral')
  // Codex CLI 0.169.0 exposes image_generation via --enable (features.image_generation=true).
  if (opts.imageGeneration) args.push('--enable', 'image_generation')
  // `--image` takes multiple values: keep it before a `--` flag, never next to the stdin `-`.
  for (const img of opts.images ?? []) args.push('--image', img)
  args.push('--json', '--skip-git-repo-check', '-m', opts.model)
  if (opts.jsonSchema) {
    schemaDir = mkdtempSync(join(tmpdir(), 'aide-schema-'))
    const file = join(schemaDir, 'schema.json')
    writeFileSync(file, JSON.stringify(opts.jsonSchema))
    args.push('--output-schema', file)
  }
  const mcp = codexMcpConfig(opts.mcpServers ?? [])
  args.push(...mcp.args, ...(launch.args ?? []))
  args.push('-') // prompt from stdin

  // Codex has no flag for an appended system prompt; prepend it to the prompt instead.
  const prompt = opts.systemAppend
    ? `<instructions>\n${opts.systemAppend}\n</instructions>\n\n${opts.prompt}`
    : opts.prompt

  const state: CodexParseState = { sessionId: opts.resumeSessionId ?? null, finalText: '', isError: false }
  let stderr = ''
  const proc = spawnLines(
    'codex',
    args,
    { cwd: opts.cwd, stdin: prompt, ...((mcp.env || launch.env) ? { env: { ...mcp.env, ...launch.env } } : {}) },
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

  const result = proc.exit.then((exitCode) => {
    if (schemaDir) rmSync(schemaDir, { recursive: true, force: true })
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
