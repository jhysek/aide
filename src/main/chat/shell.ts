import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { platform } from 'node:os'
import { relative } from 'node:path'
import { systemTempRoots, tempSandboxRules, tempSandboxScope } from '../agentGuard/temp'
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

export interface ProjectSandboxOptions {
  /** Caller-owned private TMPDIR (itself aide-*), re-allowed after the aide-* temp deny. */
  scratchDir?: string
  /**
   * Guarded verification gate only (never approved chat commands): loopback TCP/UDP plus unix
   * sockets inside scratchDir and the nested sandbox-exec broker socket. See loopbackRules().
   */
  loopback?: boolean
  /** Unix socket of the nested sandbox-exec broker (src/main/orchestration/verifySandboxBroker.ts). */
  brokerSocket?: string
}

const DEVICE_SINKS = ['/dev/null', '/dev/zero', '/dev/dtracehelper', '/dev/tty']

const sbpl = (value: string): string => {
  if (!value || /[\0\r\n]/.test(value)) throw new Error('Invalid sandbox path')
  return JSON.stringify(value)
}

function sandboxOptions(scratch?: string | ProjectSandboxOptions): ProjectSandboxOptions {
  return typeof scratch === 'string' ? { scratchDir: scratch } : scratch ?? {}
}

/**
 * Loopback-only network for the guarded verification gate.
 *
 * Measured on macOS 26 (Darwin 25) under the gate profile below:
 * - Without these rules, `listen(0, '127.0.0.1')` fails with EPERM. TCP listen is governed by
 *   `network-inbound`, connect by `network-outbound`; `system-socket` is not needed for
 *   AF_INET/AF_INET6/AF_UNIX.
 * - `(remote ip "localhost:*")` restricts connect/sendto to 127.0.0.0/8 and ::1: 1.1.1.1:80 and UDP
 *   to 8.8.8.8 fail with EPERM, so non-loopback egress stays denied by the kernel.
 * - Seatbelt accepts only `*` or `localhost` as the host of a local-address filter and does not
 *   enforce the host for listen: a gate process may still bind 0.0.0.0 or a LAN address and
 *   accept peers there (residual risk: a LAN peer that connects in can read what such a listener
 *   serves). Outbound connects and datagrams to non-loopback peers stay denied.
 * - Unix sockets: connect is checked against the resolved path (a symlink to a foreign socket
 *   is denied), and hard links are denied by the gate (file-link). Gate processes may only bind
 *   and connect to sockets inside their private scratchDir (0700, created per run, so it only
 *   contains sockets the gate created itself) plus the exact broker socket path.
 *
 * Delegation through loopback to aIDE's own servers needs secrets that are not in the gate env:
 * - Agent tools bridge (src/main/agentTools/bridge.ts): per-lease 32-byte bearer token handed to
 *   the agent CLI config only, never placed in process.env.
 * - MCP OAuth callback (src/main/mcp/oauth.ts): random 32-byte `state`, only lives in memory.
 * - OpenRouter SandboxProxy (src/main/openrouter/sandboxProxy.ts): unauthenticated, but forwards
 *   only to its hostname/port allowlist (registry.npmjs.org:443) and rejects loopback/private and
 *   DNS-rebound targets, i.e. the same egress guarded OpenRouter commands already have.
 * - Browser tools (src/main/browserTools/*): stdio MCP server / CLI, no persistent localhost server
 *   of its own (Chromium runs only when invoked).
 * - Electron remote debugging (dev-only AIDE_DEBUG_PORT, src/main/index.ts) is unauthenticated,
 *   so its port is denied explicitly below (with `no-report`: measured on macOS 26 that a bare
 *   `(deny network-outbound (remote ip "localhost:<port>"))` after `(allow ... "localhost:*")` under
 *   `(deny default)` is dropped by libsandbox, whereas `(with no-report)` enforces EPERM on that
 *   port while keeping other localhost ports allowed).
 * The gate env also drops AIDE_OPENROUTER_GATEWAY_TOKEN and AIDE_DEBUG_PORT (verification.ts).
 * Other localhost services the user runs remain reachable on purpose: tests need real loopback servers.
 */
function loopbackFilters(opts: ProjectSandboxOptions): { inbound: string[]; outbound: string[]; deniedOutbound: string[] } {
  const scratch = opts.scratchDir ? `(subpath ${sbpl(canonicalPath(opts.scratchDir))})` : undefined
  const debugPort = Number(process.env.AIDE_DEBUG_PORT)
  return {
    inbound: ['(local ip "localhost:*")', ...(scratch ? [`(local unix-socket ${scratch})`] : [])],
    outbound: [
      '(remote ip "localhost:*")',
      ...(scratch ? [`(remote unix-socket ${scratch})`] : []),
      ...(opts.brokerSocket ? [`(remote unix-socket (path-literal ${sbpl(canonicalPath(opts.brokerSocket))}))`] : [])
    ],
    deniedOutbound: Number.isInteger(debugPort) && debugPort > 0 && debugPort < 65536 ? [`(remote ip "localhost:${debugPort}")`] : []
  }
}

function loopbackRules(opts: ProjectSandboxOptions): string[] {
  const { inbound, outbound, deniedOutbound } = loopbackFilters(opts)
  return [
    ...inbound.flatMap((filter) => [`(allow network-bind ${filter})`, `(allow network-inbound ${filter})`]),
    ...outbound.map((filter) => `(allow network-outbound ${filter})`),
    ...deniedOutbound.map((filter) => `(deny network-outbound (with no-report) ${filter})`)
  ]
}

/** The gate/approved-command profile; also the limits re-imposed by gateEnforcementRules(). */
export function projectSandboxProfile(projectRoot: string, scratch?: string | ProjectSandboxOptions): string {
  const root = canonicalPath(projectRoot)
  const opts = sandboxOptions(scratch)
  // Default deny blocks external network and IPC delegation to an unsandboxed writer.
  // Verification may opt into loopback for local test servers; approved chat commands stay offline.
  // Descendants inherit the policy; symlinks are checked by the kernel. System
  // temp roots (/tmp, /var/folders, TMPDIR) are writable scratch space except
  // aIDE-private aide-* temp data (last match wins, so the project allow follows
  // the deny), and sandbox startup errors fail closed.
  return [
    '(version 1)',
    '(deny default)',
    '(allow file-read* process-exec process-fork sysctl-read)',
    '(allow signal (target same-sandbox))',
    `(allow file-write* ${DEVICE_SINKS.map((path) => `(literal ${sbpl(path)})`).join(' ')})`,
    ...tempSandboxRules(systemTempRoots()),
    ...(opts.loopback ? loopbackRules(opts) : []),
    // A caller-owned private TMPDIR (itself aide-*) is re-allowed after the aide-* deny.
    ...(opts.scratchDir ? [`(allow file-write* (subpath ${sbpl(canonicalPath(opts.scratchDir))}))`] : []),
    `(allow file-write* (subpath ${sbpl(root)}))`
  ].join('\n')
}

/**
 * File-write wildcard plus every leaf file-write-* operation. Measured on macOS 26: in SBPL, an
 * earlier rule on a specific leaf operation such as `(allow file-write-create ...)` outranks a
 * later wildcard `(deny file-write* ...)`, so gateEnforcementRules() denies every leaf by name.
 */
export const GATE_FILE_WRITE_OPERATIONS = [
  'file-write*', 'file-write-acl', 'file-write-create', 'file-write-data', 'file-write-finderinfo',
  'file-write-flags', 'file-write-mode', 'file-write-owner', 'file-write-setugid', 'file-write-times',
  'file-write-unlink', 'file-write-xattr'
] as const

/**
 * Advisory file locks (fcntl/flock). The gate profile's `(deny default)` implicitly permits them,
 * and SQLite needs them: an unconditional `(deny file-lock)` makes every lock fail with EPERM, which
 * SQLite reports as "access permission denied" (seen in nested gate runs of tests that open a WAL
 * database in their temp dir). gateEnforcementRules() therefore scopes them exactly like file
 * writes: locks are allowed only where the gate may write, so a brokered command cannot hold locks
 * on files outside its write scope (for example aIDE's own database).
 */
export const GATE_FILE_LOCK_OPERATIONS = ['file-lock'] as const

/**
 * Operations the gate itself allows (or macOS `(deny default)` implicitly permits), plus top-level
 * wildcards whose disallowed children are all denied by exact name in gateEnforcementRules().
 */
export const GATE_ALLOWED_OPERATIONS = [
  'file*', 'file-read*', 'file-read-data', 'file-read-metadata', 'file-read-xattr',
  'file-map-executable', 'file-test-existence',
  'process*', 'process-exec', 'process-exec*', 'process-exec-interpreter', 'process-fork', 'process-codesigning',
  'network*', 'sysctl*', 'sysctl-read', 'sysctl-write', 'dynamic-code-generation'
] as const

/**
 * Process-info wildcard plus every permitted leaf process-info-* operation. Measured on macOS 26:
 * `(deny default)` implicitly allows self-inspection, and denying `process-info*` / `process-info-pidinfo`
 * unconditionally crashes `curl`, `git` and `npm` with SIGTRAP; scoping the deny to
 * `(require-not (target same-sandbox))` matches `openrouter/sandbox.ts` and blocks cross-sandbox inspection.
 */
export const GATE_PROCESS_INFO_OPERATIONS = [
  'process-info*', 'process-info-dirtycontrol', 'process-info-ledger', 'process-info-listpids',
  'process-info-pidinfo', 'process-info-pidfdinfo', 'process-info-pidfileportinfo', 'process-info-rusage',
  'process-info-sandbox-container', 'process-info-setcontrol'
] as const

/**
 * Operation classes the gate profile never allows. `(deny default)` cannot be appended to a nested
 * profile (the last default wins and would deny everything, including the caller's own allows), so
 * gateEnforcementRules() denies them by name. Every leaf operation permitted in a requested profile
 * is also listed by exact name here, because SBPL lets an earlier leaf allow (e.g. `mach-lookup`)
 * outrank a later wildcard deny (`mach*`). Names come from libsandbox's operation table on macOS 26;
 * names unknown to an older macOS are dropped by the broker's compile probe (an operation the kernel
 * does not know cannot be exercised either).
 *
 * Deliberately NOT listed (the gate's implicit platform rules allow them; denying any of them
 * aborts node, fails exec, or makes /bin/sh emit "Unable to determine rootless status" to stderr,
 * measured with `(allow default)(deny <op>)`): dynamic-code-generation (V8 JIT), file-map-executable
 * (dyld), file-test-existence (exec path lookup), sysctl-write (libSystem/node startup), and
 * process-codesigning (plus process-info-codesignature, which is omitted from the broker allowlist
 * so requested profiles cannot allow it while `GATE_PROCESS_INFO_OPERATIONS` matches `(deny default)`).
 * None of them writes files, opens sockets or reaches another process. `syscall*` is not governed by
 * `(deny default)` either. Message filters only refine mach/iokit, which are denied wholesale here.
 */
export const GATE_DENIED_OPERATIONS = [
  'appleevent-send', 'authorization-right-obtain', 'boot-arg-set', 'consume-extension', 'device*',
  'darwin-notification-post', 'distributed-notification-post',
  'file-chroot', 'file-clone', 'file-graft', 'file-ioctl', 'file-issue-extension', 'file-link',
  'file-mknod', 'file-mount', 'file-mount-update', 'file-revoke', 'file-search', 'file-ungraft', 'file-unmount',
  'fs-quota*', 'fs-rename', 'fs-snapshot*', 'generic-issue-extension', 'qtn-user', 'hid-control',
  'iokit*', 'iokit-open', 'iokit-open*',
  'ipc*', 'ipc-posix-shm', 'ipc-posix-shm*', 'ipc-posix-shm-read-data', 'ipc-posix-shm-write*',
  'ipc-posix-shm-write-create', 'ipc-posix-shm-write-data', 'ipc-posix-shm-write-unlink', 'ipc-posix-sem', 'ipc-posix-sem*',
  'job-creation', 'lsopen',
  'mach*', 'mach-lookup', 'mach-register',
  'necp-client-open', 'nvram*', 'opendirectory-user-modify',
  'process-iopolicy*', 'process-legacy-codesigning*', 'process-exec-update-label',
  'pseudo-tty', 'sandbox-check', 'socket-ioctl', 'socket-option*',
  'system*', 'system-socket', 'system-fsctl', 'system-info', 'system-audit',
  'user-preference*', 'user-preference-read', 'user-preference-write',
  'managed-preference-read', 'exception-entitlement', 'storage-class-map'
] as const

/**
 * SBPL appended after a profile requested by a nested `sandbox-exec` inside the guarded gate.
 * SBPL is last-match-wins per operation and these rules only deny, so the composed profile is no
 * looser than the requested one; and every write, network and IPC/delegation class (including every
 * leaf operation permitted by the broker allowlist) that the gate profile does not allow is denied
 * again here by exact name, so it is no looser than the gate either:
 * - all file-write* and file-lock operations outside exactly the gate's write scope (device sinks,
 *   temp roots minus aIDE-private `aide-*` entries except the shared npm cache, scratchDir, project
 *   root) are denied;
 * - network is limited to loopback plus scratchDir/broker unix sockets, as in loopbackRules() (unless
 *   `outboundAlreadyLoopbackOnly` proves the requested `(deny default)` profile already restricts
 *   `network-outbound` strictly to localhost, avoiding a macOS 26 libsandbox compiler bug where a
 *   trailing `(deny network-outbound (require-not (remote ip "localhost:*")))` breaks an earlier
 *   port-specific `(allow network-outbound (remote tcp "localhost:<port>"))`);
 * - signals and process-info* only reach the brokered process's own sandbox;
 * - all other operation classes the gate never allows (mach*, mach-lookup, ipc*, ipc-posix-shm,
 *   appleevent-send, lsopen, job-creation, file-link, ...) are denied unconditionally.
 */
export function gateEnforcementRules(
  projectRoot: string,
  opts: ProjectSandboxOptions & { outboundAlreadyLoopbackOnly?: boolean },
  operations: readonly string[] = GATE_DENIED_OPERATIONS,
  processInfoOperations: readonly string[] = GATE_PROCESS_INFO_OPERATIONS,
  lockOperations: readonly string[] = GATE_FILE_LOCK_OPERATIONS
): string[] {
  const temp = tempSandboxScope(systemTempRoots())
  const roots = [...(opts.scratchDir ? [`(subpath ${sbpl(canonicalPath(opts.scratchDir))})`] : []), `(subpath ${sbpl(canonicalPath(projectRoot))})`]
  const reallowed = [...temp.sharedEntries, ...roots]
  const network = opts.loopback ? loopbackFilters(opts) : { inbound: [], outbound: [], deniedOutbound: [] }
  const unless = (filters: string[]) => filters.length ? ` (require-not (require-any ${filters.join(' ')}))` : ''
  // File locks share the write scope (see GATE_FILE_LOCK_OPERATIONS).
  const fileWrites = [...GATE_FILE_WRITE_OPERATIONS, ...lockOperations].join(' ')
  return [
    ';; aIDE verification gate limits (appended last: last match wins)',
    `(deny ${fileWrites}${unless([...DEVICE_SINKS.map((path) => `(literal ${sbpl(path)})`), ...temp.roots, ...reallowed])})`,
    ...(temp.privateEntries.length ? [`(deny ${fileWrites} (require-all (require-any ${temp.privateEntries.join(' ')})${unless(reallowed)}))`] : []),
    `(deny network-bind network-inbound${unless(network.inbound)})`,
    ...(opts.outboundAlreadyLoopbackOnly && opts.loopback ? [] : [`(deny network-outbound${unless(network.outbound)})`]),
    ...network.deniedOutbound.map((filter) => `(deny network-outbound (with no-report) ${filter})`),
    '(deny signal (require-not (target same-sandbox)))',
    ...(processInfoOperations.length ? [`(deny ${processInfoOperations.join(' ')} (require-not (target same-sandbox)))`] : []),
    ...operations.map((operation) => `(deny ${operation})`)
  ]
}

/** Shared by approved commands and guarded task verification; no unrestricted fallback. */
export function projectShellCommand(
  projectRoot: string,
  cwd: string,
  command: string,
  scratch?: string | ProjectSandboxOptions,
  opts?: { allowLoopback?: boolean }
): { cwd: string; executable: string; args: string[] } {
  const root = canonicalPath(projectRoot)
  const scopedCwd = canonicalPath(projectPath(root, relative(root, canonicalPath(cwd)) || '.'))
  if (platform() !== 'darwin') throw new Error('Project write sandbox is unavailable; command was not executed.')
  const options = sandboxOptions(scratch)
  const profile = projectSandboxProfile(root, opts?.allowLoopback === undefined ? options : { ...options, loopback: opts.allowLoopback })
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
