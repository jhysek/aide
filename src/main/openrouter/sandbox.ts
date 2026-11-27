import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { GuardContext } from '@shared/irreversible'
import { tempSandboxRules } from '../agentGuard/temp'
import { agentEnv } from '../env'
import { canonicalPath } from '../git/paths'
import { withProjectRuby } from '../toolchain/ruby'

const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const DEFAULT_OUTPUT_LIMIT = 32 * 1024

/** True only when macOS Seatbelt (`sandbox-exec`) is present. Guarded OpenRouter Bash fails closed otherwise. */
export function isOpenRouterSandboxAvailable(): boolean {
  return process.platform === 'darwin' && existsSync(SANDBOX_EXEC)
}

function sbplString(path: string): string {
  if (!path || /[\0\r\n]/.test(path)) throw Error('Invalid sandbox path')
  return JSON.stringify(path)
}

export interface SandboxProfileOptions {
  roots: string[]
  scratchDir: string
  sandboxDenyWrite: string[]
  uncoveredPaths: string[]
  forbiddenRoots: string[]
  /** System temp roots writable for scratch files (aIDE-private `aide-*` entries stay denied). */
  tempRoots?: string[]
  proxyPort: number
}

/**
 * Builds a macOS SBPL profile for guarded OpenRouter Bash commands:
 * - Default deny with explicit read, process, IPC, and write-root allows.
 * - System temp roots are writable, then aIDE-private `aide-*` temp entries are denied again,
 *   except the shared `aide-npm-cache`; the project and scratchDir allows follow the deny.
 * - Private per-run scratchDir for TMPDIR / npm cache.
 * - Trailing denies (last rule wins in SBPL) for git metadata, uncoveredPaths, and forbiddenRoots.
 * - Outbound TCP restricted solely to the per-run loopback allowlist proxy (`127.0.0.1:<proxyPort>`).
 */
export function buildSandboxProfile(opts: SandboxProfileOptions): string {
  if (!Number.isInteger(opts.proxyPort) || opts.proxyPort < 1 || opts.proxyPort > 65535) {
    throw Error('Invalid sandbox proxy port')
  }
  const allowRoots = [...new Set([...opts.roots, opts.scratchDir].map(canonicalPath))]
  // Protect `<root>/.git` (including linked-worktree `.git` gitdir pointer files) in every
  // workspace root without blocking `git init` inside the per-run scratchDir.
  const rootDotGitPaths = opts.roots.map((root) => canonicalPath(join(root, '.git')))
  const denyWrite = [...new Set([...opts.sandboxDenyWrite, ...opts.uncoveredPaths, ...rootDotGitPaths].map(canonicalPath))]
  const denyReadWrite = [...new Set(opts.forbiddenRoots.map(canonicalPath))]

  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork sysctl-read mach-lookup ipc-posix-shm file-ioctl)',
    '(allow process-info* (target same-sandbox))',
    '(allow signal (target same-sandbox))',
    '(allow file-read*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty"))',
    // Temp allow, aide-* deny, npm-cache allow; scratchDir (itself aide-or-sandbox-*) must come after the deny.
    ...tempSandboxRules(opts.tempRoots ?? []),
    ...allowRoots.map((root) => `(allow file-write* (subpath ${sbplString(root)}))`),
    // Last rule wins in SBPL: explicit denies override the root allows above.
    ...denyWrite.map((p) => `(deny file-write* (subpath ${sbplString(p)}))`),
    ...denyReadWrite.map((p) => `(deny file-read* file-write* (subpath ${sbplString(p)}))`),
    `(allow network-outbound (remote tcp "localhost:${opts.proxyPort}"))`
  ]
  return lines.join('\n')
}

export interface SandboxedBashOptions {
  command: string
  cwd: string
  timeoutSec: number
  guardContext: GuardContext
  sandboxDenyWrite: string[]
  proxyPort: number
  signal?: AbortSignal
  outputLimit?: number
}

export interface BashExecResult {
  ok: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
  cancelled: boolean
}

function outputTail(value: Buffer, limit: number): string {
  let start = Math.max(0, value.length - limit)
  while (start < value.length && (value[start] & 0xc0) === 0x80) start++
  return value.subarray(start).toString('utf8')
}

export function spawnShellBounded(opts: {
  executable: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutSec: number
  signal?: AbortSignal
  outputLimit?: number
}): Promise<BashExecResult> {
  const limit = opts.outputLimit ?? DEFAULT_OUTPUT_LIMIT
  if (opts.signal?.aborted) {
    return Promise.resolve({ ok: false, exitCode: null, output: 'Command cancelled.', timedOut: false, cancelled: true })
  }
  return new Promise((resolve) => {
    const child = spawn(opts.executable, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const chunks: Buffer[] = []
    let size = 0
    let truncated = false
    let timedOut = false
    let cancelled = false
    let spawnError: Error | undefined
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const signalGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return
      try { process.kill(-child.pid, sig) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(sig)
      }
    }
    const terminate = () => {
      if (settled || killTimer) return
      signalGroup('SIGTERM')
      killTimer = setTimeout(finish, 250)
    }
    const onAbort = () => { cancelled = true; terminate() }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = opts.timeoutSec > 0
      ? setTimeout(() => { timedOut = true; terminate() }, opts.timeoutSec * 1000)
      : undefined

    const retain = (text: string) => {
      if (!text || settled) return
      const buf = Buffer.from(text, 'utf8')
      chunks.push(buf)
      size += buf.length
      while (size > limit) {
        const first = chunks.shift()!
        const excess = Math.min(first.length, size - limit)
        if (excess < first.length) chunks.unshift(first.subarray(excess))
        size -= excess
        truncated = true
      }
    }
    const attach = (stream: NodeJS.ReadableStream | null) => {
      if (!stream) return
      const decoder = new StringDecoder('utf8')
      stream.on('data', (chunk: Buffer) => retain(decoder.write(chunk)))
      stream.on('end', () => retain(decoder.end()))
    }
    attach(child.stdout)
    attach(child.stderr)

    const finish = () => {
      if (settled) return
      signalGroup('SIGKILL')
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      opts.signal?.removeEventListener('abort', onAbort)
      const tail = outputTail(Buffer.concat(chunks), limit).trim()
      const errText = spawnError
        ? `Sandbox execution failed: ${spawnError.message}`
        : cancelled
          ? 'Command cancelled.'
          : timedOut
            ? `Command timed out after ${opts.timeoutSec} seconds.`
            : child.signalCode
              ? `Command terminated by signal ${child.signalCode}.`
              : child.exitCode !== 0
                ? `Command exited with code ${child.exitCode}.`
                : ''
      resolve({
        ok: !spawnError && !timedOut && !cancelled && child.exitCode === 0 && !child.signalCode,
        exitCode: spawnError ? null : child.exitCode,
        timedOut,
        cancelled,
        output: [truncated ? 'Earlier output truncated.' : '', tail, errText].filter(Boolean).join('\n')
      })
    }

    child.on('error', (error) => { spawnError = error; finish() })
    child.on('close', () => { if (!timedOut && !cancelled) finish() })
  })
}

/**
 * Executes a guarded Bash command strictly inside macOS `sandbox-exec`. Never falls back to an
 * unsandboxed shell when `sandbox-exec` is unavailable or fails to spawn.
 */
export async function runSandboxedBash(opts: SandboxedBashOptions): Promise<BashExecResult> {
  if (!isOpenRouterSandboxAvailable()) {
    return {
      ok: false,
      exitCode: null,
      output: 'OpenRouter guarded Bash requires macOS sandbox-exec, which is unavailable on this platform. Command was not executed.',
      timedOut: false,
      cancelled: false
    }
  }
  const scratchDir = mkdtempSync(join(tmpdir(), 'aide-or-sandbox-'))
  try {
    chmodSync(scratchDir, 0o700)
    const npmCache = join(scratchDir, 'npm-cache')
    mkdirSync(npmCache, { recursive: true })
    const profile = buildSandboxProfile({
      roots: opts.guardContext.roots,
      scratchDir,
      sandboxDenyWrite: opts.sandboxDenyWrite,
      uncoveredPaths: opts.guardContext.uncoveredPaths,
      forbiddenRoots: opts.guardContext.forbiddenRoots,
      tempRoots: opts.guardContext.tempRoots ?? [],
      proxyPort: opts.proxyPort
    })
    const cwd = canonicalPath(opts.cwd)
    const proxyUrl = `http://127.0.0.1:${opts.proxyPort}`
    const { env } = withProjectRuby(cwd, agentEnv())
    env.HTTP_PROXY = proxyUrl
    env.HTTPS_PROXY = proxyUrl
    env.http_proxy = proxyUrl
    env.https_proxy = proxyUrl
    env.NO_PROXY = ''
    env.no_proxy = ''
    delete env.ALL_PROXY
    delete env.all_proxy
    delete env.FTP_PROXY
    delete env.ftp_proxy
    env.TMPDIR = scratchDir
    env.npm_config_cache = npmCache

    return await spawnShellBounded({
      executable: SANDBOX_EXEC,
      args: ['-p', profile, '/bin/sh', '-c', opts.command],
      cwd,
      env,
      timeoutSec: opts.timeoutSec,
      signal: opts.signal,
      outputLimit: opts.outputLimit
    })
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
}
