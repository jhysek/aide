import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { platform } from 'node:os'
import { relative } from 'node:path'
import { systemTempRoots, tempSandboxRules } from '../agentGuard/temp'
import { terminalEnv } from '../env'
import { canonicalPath, projectPath } from '../git/paths'
import { operationsStopping } from '../services/operationContext'
import { withProjectRuby } from '../toolchain/ruby'

export interface ShellResult {
  ok: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
  cancelled?: boolean
}

const activeShells = new Set<{ cancel(): void; done: Promise<void> }>()

/** Wait for child close as well as killing the detached group and closing its pipes. */
export async function cancelAllShells(): Promise<void> {
  const shells = [...activeShells]
  for (const shell of shells) shell.cancel()
  await Promise.all(shells.map((shell) => shell.done))
}

/** Retain complete UTF-8 characters in a byte-bounded tail. */
export function outputTail(value: string | Buffer, limit = 64 * 1024): string {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
  let start = Math.max(0, bytes.length - limit)
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return bytes.subarray(start).toString('utf8')
}

/** timeoutSec=0 is reserved for the existing, unlimited deploy API. */
export function runShell(cwd: string, command: string, timeoutSec: number, onOutput?: (chunk: string) => void): Promise<ShellResult> {
  return runShellProcess(cwd, process.env.SHELL || '/bin/zsh', ['-c', command], timeoutSec, onOutput)
}

/** Approved commands must never fall back to an unrestricted shell. */
export function runProjectShell(projectRoot: string, cwd: string, command: string, timeoutSec: number, onOutput?: (chunk: string) => void): Promise<ShellResult> {
  const root = canonicalPath(projectRoot)
  const scopedCwd = canonicalPath(projectPath(root, relative(root, canonicalPath(cwd)) || '.'))
  if (platform() !== 'darwin') {
    return Promise.resolve({ ok: false, exitCode: null, output: 'Project write sandbox is unavailable; command was not executed.', timedOut: false })
  }
  const launch = projectShellCommand(root, scopedCwd, command)
  return runShellProcess(launch.cwd, launch.executable, launch.args, timeoutSec, onOutput)
}

/** Shared by approved commands and guarded task verification; no unrestricted fallback. */
export function projectShellCommand(
  projectRoot: string,
  cwd: string,
  command: string,
  scratchDir?: string,
  opts?: { allowLoopback?: boolean }
): { cwd: string; executable: string; args: string[] } {
  const root = canonicalPath(projectRoot)
  const scopedCwd = canonicalPath(projectPath(root, relative(root, canonicalPath(cwd)) || '.'))
  if (platform() !== 'darwin') throw new Error('Project write sandbox is unavailable; command was not executed.')
  // Default deny blocks external network and IPC delegation to an unsandboxed writer.
  // Guarded verification may opt into loopback (`allowLoopback`) for local test servers,
  // while approved chat commands stay network-off. Descendants inherit the policy;
  // symlinks are checked by the kernel. System temp roots (/tmp, /var/folders, TMPDIR)
  // are writable scratch space except aIDE-private aide-* temp data (last match wins,
  // so the project allow follows the deny), and sandbox startup errors fail closed.
  const profile = [
    '(version 1)',
    '(deny default)',
    '(allow file-read* process-exec process-fork sysctl-read)',
    '(allow signal (target same-sandbox))',
    ...(opts?.allowLoopback
      ? [
          '(allow network-bind (local ip "localhost:*"))',
          '(allow network-inbound (local ip "localhost:*"))',
          '(allow network-outbound (remote ip "localhost:*"))'
        ]
      : []),
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty"))',
    ...tempSandboxRules(systemTempRoots()),
    // A caller-owned private TMPDIR (itself aide-*) is re-allowed after the aide-* deny.
    ...(scratchDir ? [`(allow file-write* (subpath ${JSON.stringify(canonicalPath(scratchDir))}))`] : []),
    `(allow file-write* (subpath ${JSON.stringify(root)}))`
  ].join('\n')
  return { cwd: scopedCwd, executable: '/usr/bin/sandbox-exec', args: ['-p', profile, process.env.SHELL || '/bin/zsh', '-c', command] }
}

function runShellProcess(cwd: string, executable: string, args: string[], timeoutSec: number, onOutput?: (chunk: string) => void): Promise<ShellResult> {
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0) throw new Error('Invalid shell timeout')
  if (operationsStopping()) return Promise.resolve({ ok: false, exitCode: null, output: 'Application is shutting down.', timedOut: false, cancelled: true })
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd, env: withProjectRuby(cwd, terminalEnv()).env, detached: true, stdio: ['ignore', 'pipe', 'pipe']
    })
    const limit = 1024 * 1024
    const chunks: Buffer[] = []
    let size = 0
    let truncated = false
    let timedOut = false
    let cancelled = false
    let spawnError: Error | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let closed = false
    let resolveCleanup!: () => void
    const operation = {
      cancel: () => { cancelled = true; terminate() },
      done: new Promise<void>((resolve) => { resolveCleanup = resolve })
    }
    activeShells.add(operation)
    const cleanup = () => {
      if (!settled || !closed) return
      activeShells.delete(operation)
      resolveCleanup()
    }
    const signalGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return
      try { process.kill(-child.pid, signal) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal)
      }
    }
    const terminate = () => {
      if (settled || killTimer) return
      signalGroup('SIGTERM')
      // Keep this timer even when the shell exits: descendants can ignore TERM
      // and close their pipes while remaining in the process group.
      killTimer = setTimeout(finish, 250)
    }
    const timer = timeoutSec > 0 ? setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutSec * 1000) : undefined
    const retain = (text: string) => {
      if (!text || settled) return
      const chunk = Buffer.from(text)
      chunks.push(chunk)
      size += chunk.length
      while (size > limit) {
        const first = chunks.shift()!
        const excess = Math.min(first.length, size - limit)
        if (excess < first.length) chunks.unshift(first.subarray(excess))
        size -= excess
        truncated = true
      }
      onOutput?.(text)
    }
    const stream = (s: NodeJS.ReadableStream) => {
      const decoder = new StringDecoder('utf8')
      s.on('data', (chunk: Buffer) => retain(decoder.write(chunk)))
      s.on('end', () => retain(decoder.end()))
    }
    stream(child.stdout)
    stream(child.stderr)
    const finish = () => {
      if (settled) return
      // A shell can exit while background children keep writing with their
      // output pipes closed. Kill the remaining group before releasing callers,
      // including on a successful exit and for unlimited deploy commands.
      signalGroup('SIGKILL')
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      const error = spawnError?.message ?? (cancelled ? 'Command cancelled during application shutdown.' : timedOut ? `Command timed out after ${timeoutSec} seconds.`
        : child.signalCode ? `Command terminated by signal ${child.signalCode}.`
          : child.exitCode !== 0 ? `Command exited with code ${child.exitCode}.` : '')
      resolve({
        ok: !spawnError && !timedOut && !cancelled && child.exitCode === 0 && !child.signalCode,
        exitCode: spawnError ? null : child.exitCode, timedOut,
        ...(cancelled ? { cancelled: true } : {}),
        output: [truncated ? 'Earlier output truncated.' : '', outputTail(Buffer.concat(chunks), limit).trim(), error].filter(Boolean).join('\n')
      })
      cleanup()
    }
    child.on('error', (error) => { spawnError = error; finish() })
    child.on('close', () => {
      closed = true
      if (!timedOut && !cancelled) finish()
      cleanup()
    })
  })
}
