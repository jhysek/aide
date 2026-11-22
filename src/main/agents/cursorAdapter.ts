import { dirname } from 'node:path'
import { GUARD_UNAVAILABLE_MESSAGE } from '../agentGuard/compatibility'
import { refineErrorMessage } from './diagnostics'
import { parseCursorLine, type CursorParseState } from './parsers'
import { spawnLines } from './process'
import type { AgentAdapter } from './types'

/**
 * Runs Cursor Agent CLI (`cursor-agent`) headless for the `'cursor'` provider.
 * Uses the user's Cursor subscription login (no API key).
 *
 * Modes:
 * - Print mode (`-p`) with `--output-format stream-json --stream-partial-output`.
 * - Writable runs pass `--force` so tool calls are not blocked waiting for interactive approval.
 * - Read-only runs use `--mode ask` (no edits).
 * - Prompts are sent over stdin to avoid argv length limits.
 * - No native `--json-schema`; schema runs get a prompt instruction and parse JSON from final text.
 * - Per-run MCP injection is not supported; use `~/.cursor/mcp.json` / `--approve-mcps`.
 */
export const cursorAdapter: AgentAdapter = {
  provider: 'cursor',
  run(opts, onEvent) {
    if (opts.resumeSessionId?.startsWith('openrouter:')) {
      throw Error('Cannot resume an OpenRouter session with a subscription adapter.')
    }
    if (opts.guard || (opts.profile === 'agent' && !opts.readOnly)) {
      throw Error(GUARD_UNAVAILABLE_MESSAGE)
    }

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
    for (const dir of new Set([...(opts.images ?? []), ...(opts.readablePaths ?? []), ...(opts.referenceFiles ?? [])].map((p) => dirname(p)))) {
      args.push('--add-dir', dir)
    }
    if (opts.mcpServers?.length) args.push('--approve-mcps')

    const schemaHint = opts.jsonSchema
      ? `Respond with JSON only that matches this JSON Schema (no markdown fences):\n${JSON.stringify(opts.jsonSchema)}`
      : ''
    const instructions = [opts.systemAppend?.trim() ?? '', schemaHint].filter(Boolean).join('\n\n')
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

    const proc = spawnLines(
      'cursor-agent',
      args,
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
      const rawError = state.errorMessage || stderr.trim() || `cursor-agent exited with ${exitCode}`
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
