import { claudeMcpConfig } from '../mcp/config'
import { dirname } from 'node:path'
import { parseClaudeLine, type ClaudeParseState } from './parsers'
import { refineErrorMessage } from './diagnostics'
import { spawnLines } from './process'
import { accountEnv } from '../subscriptions/store'
import type { AgentAdapter } from './types'
import { PROJECT_TOOLS_SERVER } from '@shared/projectTools'
import { BROWSER_TOOLS_SERVER } from '@shared/browserTools'

/** Runs Claude Code headless. Uses the user's Claude subscription login (no API key). */
export const claudeAdapter: AgentAdapter = {
  provider: 'claude',
  run(opts, onEvent) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', opts.model]
    const mcp = claudeMcpConfig(opts.mcpServers ?? [])
    if (mcp.file) args.push('--mcp-config', mcp.file)
    if (opts.readOnly) {
      const isTitle = opts.profile === 'title'
      const tools = isTitle ? '' : opts.webSearch ? 'Read,Grep,Glob,WebSearch,WebFetch' : 'Read,Grep,Glob'
      args.push('--tools', tools, '--permission-mode', 'dontAsk')
      if (isTitle) args.push('--disable-slash-commands', '--no-session-persistence')
      const allowed = [...(!isTitle && opts.webSearch ? [tools] : []), ...(opts.mcpServers ?? []).map((s) => `mcp__${s.name}`)]
      if (allowed.length) args.push('--allowedTools', allowed.join(','))
    } else {
      // Workers edit a task worktree or workspace files. Auto mode lets them edit and run commands
      // without prompting, while a classifier still blocks risky actions.
      args.push('--permission-mode', 'auto')
      // The built-in project and browser tools are allowed without a classifier round-trip.
      const allowed = [
        ...(opts.webSearch ? ['WebSearch', 'WebFetch'] : []),
        ...(opts.mcpServers ?? [])
          .filter((s) => s.name === PROJECT_TOOLS_SERVER || s.name === BROWSER_TOOLS_SERVER)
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
    for (const dir of readableDirs) args.push('--add-dir', dir)
    if (opts.resumeSessionId?.startsWith('openrouter:')) throw Error('Cannot resume an OpenRouter session with a subscription adapter.')
    if (opts.resumeSessionId) args.push('--resume', opts.resumeSessionId)

    const state: ClaudeParseState = { sessionId: null, finalText: '', structured: null, isError: false }
    let stderr = ''
    // CLAUDE_CONFIG_DIR selects the subscription account; it wins over any inherited value.
    // CLAUDE_CODE_EFFORT_LEVEL sets the per-run reasoning effort without mutating global settings.
    const env = {
      ...mcp.env,
      ...accountEnv('claude', opts.accountId),
      ...(opts.effort ? { CLAUDE_CODE_EFFORT_LEVEL: opts.effort } : {})
    }
    const proc = spawnLines(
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

    const result = proc.exit.finally(mcp.cleanup).then((exitCode) => {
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
    return { result, cancel: () => { proc.kill(); mcp.cleanup() } }
  }
}
