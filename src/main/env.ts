import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'

/**
 * GUI apps on macOS start with a minimal PATH, so `claude`, `codex`, `git` installed via
 * Homebrew or ~/.local/bin would not be found. Pull PATH from the user's login shell once.
 */
export function loadShellPath(): void {
  const shell = process.env.SHELL || '/bin/zsh'
  try {
    const out = execFileSync(shell, ['-ilc', 'printf "__AIDE_PATH__%s__AIDE_PATH__" "$PATH"'], {
      encoding: 'utf8',
      timeout: 5000
    })
    const m = out.match(/__AIDE_PATH__(.*)__AIDE_PATH__/)
    if (m?.[1]) process.env.PATH = m[1]
  } catch {
    // fall through to the static additions below
  }
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', `${homedir()}/.local/bin`]
  const parts = new Set((process.env.PATH ?? '').split(':').filter(Boolean))
  for (const p of extra) parts.add(p)
  process.env.PATH = [...parts].join(':')
}

/**
 * Environment for agent CLIs. API keys are removed on purpose: with a key present the CLIs
 * bill the API instead of using the user's Claude / ChatGPT subscription login.
 */
export function agentEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CLAUDECODE', 'ELECTRON_RUN_AS_NODE']) {
    delete env[key]
  }
  return env
}

/** Environment for the interactive terminal: the user's normal env minus Electron internals. */
export function terminalEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith('ELECTRON_') || k === 'CLAUDECODE') continue
    env[k] = v
  }
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  env.TERM_PROGRAM = 'aide'
  return env
}
