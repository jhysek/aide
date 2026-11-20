import { dirname } from 'node:path'
import { parseGeminiLine, type GeminiParseState } from './parsers'
import { refineErrorMessage } from './diagnostics'
import { spawnLines } from './process'
import type { AgentAdapter } from './types'

/**
 * Runs Google Antigravity CLI (`agy`, verified with CLI 1.5.13) headless for the `'gemini'` provider.
 * Uses the user's Antigravity subscription login (no API key).
 *
 * Modes:
 * - Write runs use `--mode auto --dangerously-skip-permissions`.
 * - Read-only runs use `--mode plan`.
 * - Prompts are sent over stdin via `--input-format stream-json --output-format stream-json`
 *   to avoid argv length limits.
 * - `--json-schema` is natively enforced by `agy` and returned in `result.structured_output`.
 * - Per-run MCP injection is not supported (`agy` reads `~/.gemini/config/mcp_config.json` and
 *   `<workspace>/.agents/mcp_config.json`).
 */
export const geminiAdapter: AgentAdapter = {
  provider: 'gemini',
  run(opts, onEvent) {
    if (opts.resumeSessionId?.startsWith('openrouter:')) {
      throw Error('Cannot resume an OpenRouter session with a subscription adapter.')
    }

    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', opts.model
    ]
    if (opts.readOnly) {
      args.push('--mode', 'plan')
    } else {
      args.push('--mode', 'auto', '--dangerously-skip-permissions')
    }
    if (opts.resumeSessionId) args.push('--conversation', opts.resumeSessionId)
    if (opts.jsonSchema) args.push('--json-schema', JSON.stringify(opts.jsonSchema))
    for (const dir of new Set((opts.images ?? []).map((p) => dirname(p)))) {
      args.push('--add-dir', dir)
    }

    const prompt = opts.systemAppend
      ? `<instructions>\n${opts.systemAppend}\n</instructions>\n\n${opts.prompt}`
      : opts.prompt
    const stdin = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n'

    const state: GeminiParseState = {
      sessionId: opts.resumeSessionId ?? null,
      finalText: '',
      structured: null,
      isError: false
    }
    let stderr = ''

    const proc = spawnLines(
      'agy',
      args,
      { cwd: opts.cwd, stdin },
      (line) => {
        let obj: unknown
        try {
          obj = JSON.parse(line)
        } catch {
          onEvent({ type: 'system', text: line })
          return
        }
        for (const ev of parseGeminiLine(obj, state)) onEvent(ev)
      },
      (text) => {
        stderr += text
        onEvent({ type: 'stderr', text })
      }
    )

    const result = proc.exit.then((exitCode) => {
      const cancelled = proc.wasKilled()
      const isError = cancelled || exitCode !== 0 || state.isError
      if (!state.resultEmitted) onEvent({ type: 'result', text: state.finalText, isError })
      return {
        exitCode,
        sessionId: state.sessionId,
        finalText: state.finalText,
        structured: state.structured,
        isError,
        cancelled,
        errorMessage: isError
          ? refineErrorMessage(state.errorMessage || stderr.trim() || `agy exited with ${exitCode}`)
          : undefined
      }
    })
    return { result, cancel: proc.kill }
  }
}
