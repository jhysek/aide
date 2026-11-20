import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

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

const LIFECYCLE_PREFIXES = ['npm_lifecycle_', 'npm_package_']
const LIFECYCLE_KEYS = new Set(['npm_execpath', 'npm_node_execpath', 'npm_command', 'pnpm_script_src_dir', 'pnpm_package_name'])
/** pnpm-only settings that pnpm exports as npm_config_* and that make npm warn "Unknown env config". */
const PNPM_ONLY_CONFIG = new Set([
  'verify_deps_before_run', '_jsr_registry', 'frozen_lockfile', 'auto_install_peers', 'dedupe_peer_dependents',
  'strict_peer_dependencies', 'node_linker', 'node_gyp', 'user_agent', 'shamefully_hoist', 'public_hoist_pattern',
  'hoist_pattern', 'hoist', 'link_workspace_packages', 'prefer_workspace_packages', 'shared_workspace_lockfile',
  'side_effects_cache', 'store_dir', 'virtual_store_dir', 'package_import_method', 'resolution_mode',
  'enable_pre_post_scripts', 'manage_package_manager_versions', 'package_manager_strict', 'recursive_install'
])

/** Removes pnpm/npm script-runner variables from an env copy, keeping registry, auth, proxy and certificate settings. */
export function stripPackageManagerEnv<T extends Record<string, string | undefined>>(env: T): T {
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase()
    if (LIFECYCLE_KEYS.has(lower) || LIFECYCLE_PREFIXES.some((p) => lower.startsWith(p))) {
      delete env[key]
      continue
    }
    const m = lower.match(/^(?:npm|pnpm)_config_(.+)$/)
    if (m && PNPM_ONLY_CONFIG.has(m[1].replace(/-/g, '_'))) delete env[key]
  }
  return env
}

/**
 * Codex's workspace-write sandbox only allows writes to the workspace and TMPDIR, so npm's default
 * ~/.npm cache fails with EPERM. Default the cache to a tmpdir location unless the user set one.
 */
export function withWritableNpmCache<T extends Record<string, string | undefined>>(env: T): T {
  const hasCache = Object.keys(env).some((k) => k.toLowerCase() === 'npm_config_cache' && env[k])
  if (!hasCache) (env as Record<string, string | undefined>).npm_config_cache = join(tmpdir(), 'aide-npm-cache')
  return env
}

/**
 * Environment for agent CLIs. API keys are removed on purpose: with a key present the CLIs
 * bill the API instead of using the user's Claude / ChatGPT / Google Gemini subscription login.
 */
export function agentEnv(): NodeJS.ProcessEnv {
  const env = withWritableNpmCache(stripPackageManagerEnv({ ...process.env }))
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'AIDE_OPENROUTER_GATEWAY_TOKEN', 'CLAUDECODE', 'ELECTRON_RUN_AS_NODE']) {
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
