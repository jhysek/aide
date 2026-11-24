import { dirname } from 'node:path'
import { GUARD_UNAVAILABLE_MESSAGE } from '../agentGuard/compatibility'
import { refineErrorMessage } from './diagnostics'
import { parseCursorLine, type CursorParseState } from './parsers'
import { spawnLines } from './process'
import { readOnlySandboxProfile } from './seatbelt'
import type { AgentAdapter } from './types'

/**
 * Runs Cursor Agent CLI (`cursor-agent`) headless for the `'cursor'` provider.
 * Uses the user's Cursor subscription login (no API key).
 *
 * Modes:
 * - Print mode (`-p`) with `--output-format stream-json --stream-partial-output`.
 * - Writable runs pass `--force` so tool calls are not blocked waiting for interactive approval.
 * - Read-only runs use `--mode ask` (no edits, never `--force`), prepend a read-only guardrail to the
 *   instructions, and on macOS run under `sandbox-exec` denying file-write* on cwd and git dirs.
 *   Files outside the workspace stay readable by absolute path (the sandbox only denies writes).
 * - Prompts are sent over stdin to avoid argv length limits.
 * - No native `--json-schema`; schema runs get a prompt instruction and parse JSON from final text.
 * - Per-run MCP injection is not supported; use `~/.cursor/mcp.json` / `--approve-mcps`.
 */
const READ_ONLY_GUARDRAIL =
  'Read-only run: do NOT modify, create, or delete files and do NOT run mutating shell or git commands (no file writes/edits, git commit, rm, mv, etc.).'

export const cursorAdapter: AgentAdapter = {
  provider: 'cursor',
  run(opts, onEvent) {
    if (opts.resumeSessionId?.startsWith('openrouter:')) {
      throw Error('Cannot resume an OpenRouter session with a subscription adapter.')
    }
    // No pre-execution guard exists for this CLI: Agent runs are unguarded, and a guard spec cannot be honoured.
    if (opts.guard) throw Error(GUARD_UNAVAILABLE_MESSAGE)

    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--stream-partial-output',
      '--trust',
      '--workspace', opts.cwd,
      '--model', opts.model
    ]
    if (opts.readOnly) args.push('--mode', 'ask')
    else args.push('--force')
    if (opts.resumeSessionId) args.push('--resume', opts.resumeSessionId)
    // `--add-dir <path>` verified present in `cursor-agent --help` ("Add an additional workspace root directory").
    for (const dir of new Set([...(opts.images ?? []), ...(opts.readablePaths ?? []), ...(opts.referenceFiles ?? [])].map((p) => dirname(p)))) {
      args.push('--add-dir', dir)
    }
    if (opts.mcpServers?.length) args.push('--approve-mcps')

    const schemaHint = opts.jsonSchema
      ? `Respond with JSON only that matches this JSON Schema (no markdown fences):\n${JSON.stringify(opts.jsonSchema)}`
      : ''
    const instructions = [opts.readOnly ? READ_ONLY_GUARDRAIL : '', opts.systemAppend?.trim() ?? '', schemaHint].filter(Boolean).join('\n\n')
    const prompt = instructions
      ? `<instructions>\n${instructions}\n</instructions>\n\n${opts.prompt}`
      : opts.prompt

    const state: CursorParseState = {
      sessionId: opts.resumeSessionId ?? null,
      finalText: '',
      streamedText: '',
      structured: null,
      isError: false
    }
    let stderr = ''

    const useSeatbelt = !!opts.readOnly && process.platform === 'darwin'
    const cmd = useSeatbelt ? 'sandbox-exec' : 'cursor-agent'
    const spawnArgs = useSeatbelt ? ['-p', readOnlySandboxProfile(opts.cwd), 'cursor-agent', ...args] : args
    const proc = spawnLines(
      cmd,
      spawnArgs,
      { cwd: opts.cwd, stdin: prompt },
      (line) => {
        let obj: unknown
        try {
          obj = JSON.parse(line)
        } catch {
          onEvent({ type: 'system', text: line })
          return
        }
        for (const ev of parseCursorLine(obj, state)) onEvent(ev)
      },
      (text) => {
        stderr += text
        onEvent({ type: 'stderr', text })
      }
    )

    const result = proc.exit.then((exitCode) => {
      const cancelled = proc.wasKilled()
      if (!state.finalText && state.streamedText) state.finalText = state.streamedText
      if (opts.jsonSchema && state.finalText && state.structured == null) {
        try {
          state.structured = JSON.parse(state.finalText)
        } catch {
          /* leave unstructured; callers parse finalText */
        }
      }
      const emptyFailure = !state.resultEmitted && !state.finalText && state.structured == null && stderr.trim().length > 0
      const isError = cancelled || exitCode !== 0 || state.isError || emptyFailure
      if (!state.resultEmitted) onEvent({ type: 'result', text: state.finalText, isError })
      const missingWrapped = useSeatbelt && /execvp\(\) of 'cursor-agent' failed:\s*No such file or directory/i.test(stderr)
      const rawError = missingWrapped ? 'Failed to start cursor-agent: spawn cursor-agent ENOENT' : state.errorMessage || stderr.trim() || `cursor-agent exited with ${exitCode}`
      return {
        exitCode,
        sessionId: state.sessionId,
        finalText: state.finalText,
        structured: state.structured,
        isError,
        cancelled,
        errorMessage: isError ? refineErrorMessage(rawError) : undefined,
        rateLimited: isError && !!state.rateLimited
      }
    })
    return { result, cancel: proc.kill }
  }
}
