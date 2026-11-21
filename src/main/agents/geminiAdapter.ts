import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { GUARD_UNAVAILABLE_MESSAGE } from '../agentGuard/compatibility'
import { parseGeminiLine, type GeminiParseState } from './parsers'
import { refineErrorMessage } from './diagnostics'
import { spawnLines } from './process'
import type { AgentAdapter } from './types'

/**
 * Runs Google Antigravity CLI (`agy`, verified with CLI 1.5.13) headless for the `'gemini'` provider.
 * Uses the user's Antigravity subscription login (no API key).
 *
 * Modes:
 * - Headless `stream-json` runs pass `--dangerously-skip-permissions` so `run_command` and
 *   file reads are not auto-denied by interactive prompts. (`--mode auto` is omitted because
 *   some accounts reject it with a warning; `--mode plan` is omitted because it injects
 *   interactive `/plan` artifact prompts and auto-denies headless `run_command` calls.)
 * - Read-only runs additionally pass session-only `--settings` denying `write_file(/)`,
 *   `edit_file(/)`, and mutating shell/git commands, prepend a read-only guardrail in
 *   `<instructions>`, and on macOS wrap `agy` in `sandbox-exec` denying `file-write*` on the
 *   workspace/worktree (and linked `.git` dir) so shell redirections/scripts cannot modify files.
 * - Prompts are sent over stdin via `--input-format stream-json --output-format stream-json`
 *   to avoid argv length limits.
 * - `--json-schema` is natively enforced by `agy` and returned in `result.structured_output`.
 * - Per-run MCP injection is not supported (`agy --settings` rejects `mcpServers`).
 */
const READ_ONLY_SETTINGS = JSON.stringify({
  permissions: {
    deny: [
      'write_file(/)',
      'edit_file(/)',
      'command(rm)',
      'command(rmdir)',
      'command(mv)',
      'command(cp)',
      'command(touch)',
      'command(mkdir)',
      'command(chmod)',
      'command(chown)',
      'command(git add)',
      'command(git commit)',
      'command(git reset)',
      'command(git checkout)',
      'command(git switch)',
      'command(git restore)',
      'command(git clean)',
      'command(git push)',
      'command(git merge)',
      'command(git rebase)',
      'command(git cherry-pick)',
      'command(git stash)',
      'command(git tag)'
    ]
  }
})

const READ_ONLY_GUARDRAIL =
  'Read-only run: do NOT modify, create, or delete files, do NOT create plan artifacts, and do NOT run mutating shell or git commands (no write_file, edit_file, notebook_edit, generate_image, git commit, rm, mv, etc.).'

function tryRealpath(p: string): string {
  try { return realpathSync(p) } catch { return p }
}

/** Paths that must remain read-only for `agy` and any child shell in read-only mode. */
function readOnlySandboxPaths(cwd: string): string[] {
  const paths = new Set<string>([cwd, tryRealpath(cwd)])
  try {
    const dotGit = join(cwd, '.git')
    if (statSync(dotGit).isFile()) {
      const m = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)
      if (m) {
        const gitdir = resolve(cwd, m[1].trim())
        paths.add(gitdir)
        paths.add(tryRealpath(gitdir))
        if (basename(dirname(gitdir)) === 'worktrees') {
          const common = dirname(dirname(gitdir))
          paths.add(common)
          paths.add(tryRealpath(common))
        }
      }
    }
  } catch { /* cwd may not exist in unit tests or may not be a worktree */ }
  return [...paths]
}

function readOnlySandboxProfile(cwd: string): string {
  const subpaths = readOnlySandboxPaths(cwd).map((p) => `(subpath ${JSON.stringify(p)})`).join(' ')
  return `(version 1)\n(allow default)\n(deny file-write* ${subpaths})`
}

export const geminiAdapter: AgentAdapter = {
  provider: 'gemini',
  run(opts, onEvent) {
    if (opts.resumeSessionId?.startsWith('openrouter:')) {
      throw Error('Cannot resume an OpenRouter session with a subscription adapter.')
    }
    if (opts.guard || (opts.profile === 'agent' && !opts.readOnly)) {
      throw Error(GUARD_UNAVAILABLE_MESSAGE)
    }

    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', opts.model,
      '--dangerously-skip-permissions'
    ]
    if (opts.readOnly) {
      args.push('--settings', READ_ONLY_SETTINGS)
    }
    if (opts.profile === 'title') {
      args.push('--disable-slash-commands')
    }
    if (opts.resumeSessionId) args.push('--conversation', opts.resumeSessionId)
    if (opts.jsonSchema) args.push('--json-schema', JSON.stringify(opts.jsonSchema))
    for (const dir of new Set([...(opts.images ?? []), ...(opts.readablePaths ?? []), ...(opts.referenceFiles ?? [])].map((p) => dirname(p)))) {
      args.push('--add-dir', dir)
    }

    const instructions = [opts.readOnly ? READ_ONLY_GUARDRAIL : '', opts.systemAppend?.trim() ?? '']
      .filter(Boolean)
      .join('\n\n')
    const prompt = instructions
      ? `<instructions>\n${instructions}\n</instructions>\n\n${opts.prompt}`
      : opts.prompt
    const stdin = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n'

    const state: GeminiParseState = {
      sessionId: opts.resumeSessionId ?? null,
      finalText: '',
      structured: null,
      isError: false
    }
    let stderr = ''

    const useSeatbelt = !!opts.readOnly && process.platform === 'darwin'
    const cmd = useSeatbelt ? 'sandbox-exec' : 'agy'
    const spawnArgs = useSeatbelt ? ['-p', readOnlySandboxProfile(opts.cwd), 'agy', ...args] : args

    const proc = spawnLines(
      cmd,
      spawnArgs,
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
      const permissionDenied = /no output produced|auto-denied/i.test(stderr)
      const emptyFailure = !state.resultEmitted && !state.finalText && state.structured == null && stderr.trim().length > 0
      const isError = cancelled || exitCode !== 0 || state.isError || permissionDenied || emptyFailure
      if (!state.resultEmitted) onEvent({ type: 'result', text: state.finalText, isError })
      const missingWrapped = useSeatbelt && /execvp\(\) of 'agy' failed:\s*No such file or directory/i.test(stderr)
      const rawError = missingWrapped
        ? 'Failed to start agy: spawn agy ENOENT'
        : permissionDenied
          ? stderr.trim() || state.errorMessage || `agy exited with ${exitCode}`
          : state.errorMessage || stderr.trim() || `agy exited with ${exitCode}`
      return {
        exitCode,
        sessionId: state.sessionId,
        finalText: state.finalText,
        structured: state.structured,
        isError,
        cancelled,
        errorMessage: isError ? refineErrorMessage(rawError) : undefined
      }
    })
    return { result, cancel: proc.kill }
  }
}
