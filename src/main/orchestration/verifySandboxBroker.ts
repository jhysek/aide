import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import {
  GATE_ALLOWED_OPERATIONS, GATE_DENIED_OPERATIONS, GATE_FILE_LOCK_OPERATIONS, GATE_FILE_WRITE_OPERATIONS,
  GATE_PROCESS_INFO_OPERATIONS, gateEnforcementRules
} from '../chat/shell'
import { canonicalPath } from '../git/paths'

/**
 * Nested `sandbox-exec` for the guarded verification gate.
 *
 * Why a broker: macOS refuses `sandbox_apply` inside any Seatbelt sandbox that denies anything
 * (measured on macOS 26: `/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true`
 * exits 71 "sandbox_apply: Operation not permitted" under the gate profile, under
 * `(allow default)(deny file-write* (subpath "/nonexistent"))`, and under every single-operation
 * deny; it only works when the outer profile denies nothing). No outer rule makes nesting work,
 * so tests that run sandbox-exec could never pass inside the gate.
 *
 * How it works, for the length of one sandboxed runVerifyCommands() only:
 * - aIDE (unsandboxed) listens on a unix socket in a private 0700 `aide-vsb-*` temp dir. The gate
 *   cannot write there (aide-* temp entries are denied), and its profile allows connecting to this
 *   exact socket path only. Requests also carry a per-run random token from the gate env.
 * - Interception without touching production code or /usr/bin/sandbox-exec: a NODE_OPTIONS
 *   `--require` preload, set only in the gate env, rewrites spawns of `/usr/bin/sandbox-exec` (and
 *   bare `sandbox-exec` or same-named paths resolving to it) at the native process_wrap/spawn_sync binding,
 *   so absolute-path callers in node (child_process.spawn/execFile/spawnSync/execFileSync/fork)
 *   reach the shim. A `sandbox-exec` script first on PATH covers shells and other PATH callers.
 *   Shell or non-node programs that exec the absolute path bypass the shim and get the real
 *   sandbox-exec, which still fails closed with 71. No env var or path selects the sandbox-exec
 *   binary in production code: anything that skips the shim gets the real one.
 * - The shim forwards argv, cwd, env, stdin and signals. The broker validates argv like real
 *   sandbox-exec (only -p/-f/-D; usage errors exit 64, unreadable -f exits 65), validates the
 *   requested profile against an SBPL allowlist, and runs the real
 *   `/usr/bin/sandbox-exec -p <requested + gateEnforcementRules()>` in its own process group.
 *   stdout/stderr are relayed separately, and the exit code or terminating signal is re-raised by
 *   the shim, so callers see real sandbox-exec behaviour.
 * - The broker removes its own credentials and interception files from the command's environment.
 *   A sandboxed child cannot use the broker again to shed its requested restrictions. A nested
 *   runVerifyCommands() may supply its own broker, whose credentials/interception remain intact.
 * - Brokered process groups are SIGKILLed when the shim disconnects (exit, kill), on terminate()
 *   (gate abort/timeout) and on close() (end of runVerifyCommands), which also removes the dir.
 *
 * Composition is security-critical: SBPL is Scheme, so a requested profile could redefine `deny`
 * (`(define (deny . x) #t)` really does neutralize later denies) or comment out what follows.
 * validateRequestedProfile() therefore accepts only a declarative subset: strings, numbers,
 * booleans, line comments and allowlisted symbols (rule verbs, operation names, filters); no
 * define/set!/lambda/let/import/quote/block comments. The appended rules then only deny, so
 * the composed profile is no looser than either the requested or the gate profile.
 */

const REAL_SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const TOKEN_ENV = 'AIDE_VERIFY_SANDBOX_TOKEN'
const MAX_FRAME = 16 * 1024 * 1024
const MAX_PROFILE_BYTES = 1024 * 1024
const MAX_PROFILE_DEPTH = 128
const MAX_TOKEN_BYTES = 4096
const FORWARDED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT', 'SIGUSR2', 'SIGALRM', 'SIGWINCH'] as const
const USAGE = [
  'Usage: sandbox-exec [options] command [args]',
  'Options:',
  '  -f profile-file     Read profile from file.',
  '  -n profile-name     Use pre-defined profile.',
  '  -p profile-string   Specify profile on the command line.',
  '  -D key=value        Define a profile parameter.',
  'Exactly one of -f, -n, -p must be specified.',
  ''
].join('\n')
const NESTING_DENIED = 'sandbox-exec: sandbox_apply: Operation not permitted\n'

export interface VerifySandboxBroker {
  readonly socketPath: string
  /** Gate env plus the interception preload, PATH shim and request token. */
  env<T extends Record<string, string | undefined>>(base: T): T
  /** SIGKILL every brokered process group (gate abort/timeout); keeps serving. */
  terminate(): void
  /** Stop serving, kill brokered process groups and remove the socket dir. Idempotent. */
  close(): Promise<void>
}

// ---------------------------------------------------------------------------------------------
// argv and profile validation

type ParsedArgs =
  | { ok: true; profile: { inline: string } | { file: string }; defines: string[]; command: string[] }
  | { ok: false; exitCode: number; stderr: string }

/** BSD getopt("f:n:p:D:") semantics of /usr/bin/sandbox-exec, minus -n (pre-defined profiles). */
export function parseSandboxExecArgs(argv0: string, args: string[]): ParsedArgs {
  const usage = (message = ''): ParsedArgs => ({ ok: false, exitCode: 64, stderr: `${message}${USAGE}` })
  const defines: string[] = []
  const profiles: ({ inline: string } | { file: string })[] = []
  let i = 0
  for (; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { i++; break }
    if (!arg.startsWith('-') || arg === '-') break
    const flag = arg[1]
    if (!'fnpD'.includes(flag)) return usage(`${argv0}: illegal option -- ${flag}\n`)
    let value = arg.slice(2)
    if (!value) {
      if (i + 1 >= args.length) return usage(`${argv0}: option requires an argument -- ${flag}\n`)
      value = args[++i]
    }
    if (flag === 'n') return usage()
    if (flag === 'D') {
      if (!/^[^=]+=/.test(value)) return usage()
      defines.push('-D', value)
    } else profiles.push(flag === 'p' ? { inline: value } : { file: value })
  }
  const command = args.slice(i)
  if (profiles.length !== 1 || !command.length) return usage()
  return { ok: true, profile: profiles[0], defines, command }
}

const RULE_SYMBOLS = ['version', 'allow', 'deny', 'default', 'with', 'report', 'no-report', 'send-signal', 'message', 'errno']
const FILTER_SYMBOLS = [
  'literal', 'subpath', 'prefix', 'regex', 'path', 'require-not', 'require-any', 'require-all', 'require-entitlement',
  'entitlement-value', 'vnode-type', 'file-mode', 'xattr', 'local', 'remote', 'ip', 'ip4', 'ip6', 'tcp', 'tcp4', 'tcp6',
  'udp', 'udp4', 'udp6', 'unix', 'unix-socket', 'path-literal', 'path-regex', 'path-prefix', 'socket-domain', 'socket-type',
  'socket-protocol', 'control-name', 'target', 'same-sandbox', 'self', 'pid', 'global-name', 'global-name-regex',
  'global-name-prefix', 'local-name', 'local-name-regex', 'local-name-prefix', 'xpc-service-name', 'xpc-service-name-regex',
  'ipc-posix-name', 'ipc-posix-name-regex', 'ipc-posix-name-prefix', 'sysctl-name', 'sysctl-name-regex', 'sysctl-name-prefix',
  'preference-domain', 'signing-identifier', 'process-path', 'iokit-user-client-class', 'iokit-registry-entry-class',
  'iokit-property', 'appleevent-destination', 'right-name', 'extension', 'extension-class', 'mount-relative-path',
  'notification-name', 'param', 'string-append'
]
// Every operation permitted in a requested profile is either allowed by the gate, scoped by name
// (all GATE_FILE_WRITE_OPERATIONS, GATE_FILE_LOCK_OPERATIONS + network/signal), or denied by exact
// name (GATE_DENIED_OPERATIONS), so no requested leaf operation can outrank a trailing wildcard deny
// in gateEnforcementRules().
export const ALLOWED_OPERATION_SYMBOLS = [
  ...GATE_ALLOWED_OPERATIONS,
  ...GATE_FILE_WRITE_OPERATIONS,
  ...GATE_FILE_LOCK_OPERATIONS,
  ...GATE_PROCESS_INFO_OPERATIONS,
  'network-bind', 'network-inbound', 'network-outbound', 'signal',
  ...GATE_DENIED_OPERATIONS
] as const
const ALLOWED_SYMBOLS = new Set([...RULE_SYMBOLS, ...FILTER_SYMBOLS, ...ALLOWED_OPERATION_SYMBOLS])
const CONSTANT_SYMBOL = /^(?:(?:AF|PF|SOCK|IPPROTO|SIG)_?[A-Z0-9_]+|REGULAR-FILE|DIRECTORY|SYMLINK|BLOCK-DEVICE|CHARACTER-DEVICE|FIFO|SOCKET|TTY)$/
const IP_PROTOS = new Set(['ip', 'ip4', 'ip6', 'tcp', 'tcp4', 'tcp6', 'udp', 'udp4', 'udp6'])

type SExpr = { kind: 'sym'; value: string } | { kind: 'str'; value: string } | { kind: 'list'; items: SExpr[] }

function parseSExprs(profile: string): SExpr[] | undefined {
  const stack: SExpr[][] = [[]]
  for (let i = 0; i < profile.length;) {
    const c = profile[i]
    if (/\s/.test(c)) { i++; continue }
    if (c === ';') { while (i < profile.length && profile[i] !== '\n' && profile[i] !== '\r') i++; continue }
    if (c === '(') {
      if (stack.length > MAX_PROFILE_DEPTH) return undefined
      stack.push([]); i++; continue
    }
    if (c === ')') {
      if (stack.length < 2) return undefined
      const items = stack.pop()!
      stack[stack.length - 1].push({ kind: 'list', items })
      i++
      continue
    }
    if (c === '"' || (c === '#' && profile[i + 1] === '"')) {
      const raw = c === '#'
      i += raw ? 2 : 1
      let value = ''
      while (i < profile.length && profile[i] !== '"') {
        if (!raw && profile[i] === '\\' && i + 1 < profile.length) { value += profile[i + 1]; i += 2 }
        else { value += profile[i]; i++ }
      }
      if (i >= profile.length) return undefined
      i++
      stack[stack.length - 1].push({ kind: 'str', value })
      continue
    }
    const match = /^[^\s()";]+/.exec(profile.slice(i))!
    i += match[0].length
    stack[stack.length - 1].push({ kind: 'sym', value: match[0] })
  }
  return stack.length === 1 ? stack[0] : undefined
}

function isLocalhostRemoteFilter(node: SExpr): boolean {
  if (node.kind !== 'list' || node.items.length !== 3) return false
  const [dir, proto, addr] = node.items
  if (dir.kind !== 'sym' || dir.value !== 'remote' || proto.kind !== 'sym' || !IP_PROTOS.has(proto.value) || addr.kind !== 'str') return false
  const m = /^localhost:(\*|[1-9]\d{0,4})$/.exec(addr.value)
  return !!m && (m[1] === '*' || Number(m[1]) <= 65535)
}

function containsAllow(node: SExpr): boolean {
  if (node.kind === 'sym') return node.value === 'allow'
  return node.kind === 'list' && node.items.some(containsAllow)
}

/**
 * True only when a validated declarative profile defaults to `(deny default)` and every outbound
 * network rule strictly matches `(allow network-outbound (remote <ip|tcp|udp> "localhost:<port|*>") ...)`.
 * Fails closed (`false`) on any other form. Used to avoid a macOS 26 libsandbox compiler bug where
 * appending `(deny network-outbound (require-not (remote ip "localhost:*")))` breaks an earlier
 * port-specific `(allow network-outbound (remote tcp "localhost:<port>"))`.
 */
export function isStrictlyLoopbackOutbound(profile: string): boolean {
  const forms = parseSExprs(profile)
  if (!forms) return false
  let hasDenyDefault = false
  for (const form of forms) {
    if (form.kind !== 'list' || !form.items.length || form.items[0].kind !== 'sym') return false
    const [head, ...rest] = form.items
    if (rest.some(containsAllow)) return false
    if (head.value === 'deny' && rest.length === 1 && rest[0].kind === 'sym' && rest[0].value === 'default') {
      hasDenyDefault = true
      continue
    }
    if (head.value !== 'allow') continue
    const ops: string[] = []
    let idx = 0
    while (idx < rest.length && rest[idx].kind === 'sym') ops.push((rest[idx++] as { kind: 'sym'; value: string }).value)
    if (ops.includes('default') || ops.includes('network*')) return false
    if (ops.includes('network-outbound')) {
      const filters = rest.slice(idx)
      if (ops.length !== 1 || !filters.length || !filters.every(isLocalhostRemoteFilter)) return false
    }
  }
  return hasDenyDefault
}

/** Accepts only declarative SBPL; returns an error message for anything that could rebind or hide the appended rules. */
export function validateRequestedProfile(profile: string): string | undefined {
  if (Buffer.byteLength(profile) > MAX_PROFILE_BYTES) return 'profile too large'
  if (profile.includes('\0')) return 'invalid null byte'
  let depth = 0
  for (let i = 0; i < profile.length;) {
    const c = profile[i]
    if (/\s/.test(c)) { i++; continue }
    if (c === ';') { while (i < profile.length && profile[i] !== '\n' && profile[i] !== '\r') i++; continue }
    if (c === '(') {
      if (++depth > MAX_PROFILE_DEPTH) return 'profile nesting too deep'
      i++; continue
    }
    if (c === ')') { if (--depth < 0) return 'unbalanced parentheses'; i++; continue }
    if (c === '"' || (c === '#' && profile[i + 1] === '"')) {
      const raw = c === '#'
      i += raw ? 2 : 1
      while (i < profile.length && profile[i] !== '"') i += !raw && profile[i] === '\\' ? 2 : 1
      if (i >= profile.length) return 'unterminated string'
      i++
      continue
    }
    const match = /^[^\s()";]+/.exec(profile.slice(i))!
    const token = match[0]
    i += token.length
    if (token === '#t' || token === '#f' || /^-?\d+$/.test(token)) continue
    if (!ALLOWED_SYMBOLS.has(token) && !CONSTANT_SYMBOL.test(token)) return `'${token}' is not allowed`
  }
  return depth === 0 ? undefined : 'unbalanced parentheses'
}

// ---------------------------------------------------------------------------------------------
// enforcement probe

let supportedOperations: Promise<{ denied: string[]; processInfo: string[]; locks: string[] }> | undefined

function compiles(profile: string): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((done) => {
    execFile(REAL_SANDBOX_EXEC, ['-p', profile, '/usr/bin/true'], { timeout: 10_000 }, (error, _stdout, stderr) => done({ ok: !error, stderr: String(stderr) }))
  })
}

async function filterSupported(all: readonly string[]): Promise<string[]> {
  const list = [...all]
  const deny = (ops: string[]) => `(version 1)\n(allow default)\n${ops.map((op) => `(deny ${op})`).join('\n')}`
  if ((await compiles(deny(list))).ok) return list
  const results = await Promise.all(list.map(async (op) => ({ op, ...(await compiles(deny([op]))) })))
  return results.filter((r) => r.ok || !r.stderr.includes('unbound variable')).map((r) => r.op)
}

/** Drops operation names this macOS does not know (they cannot be exercised there either). */
function gateSupportedOperations(): Promise<{ denied: string[]; processInfo: string[]; locks: string[] }> {
  return supportedOperations ??= (async () => ({
    denied: await filterSupported(GATE_DENIED_OPERATIONS),
    processInfo: await filterSupported(GATE_PROCESS_INFO_OPERATIONS),
    locks: await filterSupported(GATE_FILE_LOCK_OPERATIONS)
  }))()
}

// ---------------------------------------------------------------------------------------------
// framing: 1-byte type, uint32 BE length, payload

function frame(type: string, payload: string | Buffer = ''): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const head = Buffer.alloc(5)
  head[0] = type.charCodeAt(0)
  head.writeUInt32BE(body.length, 1)
  return Buffer.concat([head, body])
}

function frameReader(onFrame: (type: string, body: Buffer) => void, onError: () => void): (chunk: Buffer) => void {
  let pending = Buffer.alloc(0)
  return (chunk) => {
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 5) {
      const length = pending.readUInt32BE(1)
      if (length > MAX_FRAME) { onError(); return }
      if (pending.length < 5 + length) return
      const type = String.fromCharCode(pending[0])
      const body = pending.subarray(5, 5 + length)
      pending = pending.subarray(5 + length)
      onFrame(type, body)
    }
  }
}

// ---------------------------------------------------------------------------------------------
// gate-side files

const FRAME_SOURCE = `function frame(t,p){const b=Buffer.isBuffer(p)?p:Buffer.from(p||'');const h=Buffer.alloc(5);h[0]=t.charCodeAt(0);h.writeUInt32BE(b.length,1);return Buffer.concat([h,b])}`

function shimSource(socketPath: string): string {
  return `'use strict'
// aIDE verification gate: forwards a nested sandbox-exec call to the host-side broker.
const net = require('node:net')
${FRAME_SOURCE}
const SOCKET = ${JSON.stringify(socketPath)}
const SIGNALS = ${JSON.stringify(FORWARDED_SIGNALS)}
const [argv0, ...args] = process.argv.slice(2)
const env = { ...process.env }
const token = env.${TOKEN_ENV} || ''
if (env.AIDE_VSB_STRIP_TOKEN === '1') { delete env.${TOKEN_ENV}; delete env.AIDE_VSB_STRIP_TOKEN }
if (env.AIDE_VSB_ELECTRON === '1') { delete env.ELECTRON_RUN_AS_NODE; delete env.AIDE_VSB_ELECTRON }
process.stdout.on('error', () => {})
process.stderr.on('error', () => {})
let exited = false
const flush = (stream, cb) => {
  if (stream.destroyed || !stream.writable) return cb()
  stream.write('', cb)
}
const finish = (code, signal) => {
  if (exited) return
  exited = true
  try { process.stdin.destroy() } catch {}
  flush(process.stdout, () => flush(process.stderr, () => {
    if (signal) {
      for (const s of SIGNALS) process.removeAllListeners(s)
      try { process.kill(process.pid, signal) } catch {}
      setTimeout(() => process.exit(128 + (require('node:os').constants.signals[signal] || 0)), 200)
    } else process.exit(code == null ? 1 : code)
  }))
}
let connected = false
const queuedSignals = []
const sock = net.connect(SOCKET)
sock.on('connect', () => {
  connected = true
  sock.write(frame('R', JSON.stringify({ token, argv0: argv0 || 'sandbox-exec', args, cwd: process.cwd(), env })))
  for (const s of queuedSignals.splice(0)) sock.write(frame('K', s))
  process.stdin.on('data', (d) => { if (!sock.destroyed) sock.write(frame('I', d)) })
  process.stdin.on('end', () => { if (!sock.destroyed) sock.write(frame('E')) })
  process.stdin.on('error', () => { if (!sock.destroyed) sock.write(frame('E')) })
})
for (const s of SIGNALS) process.on(s, () => {
  if (sock.destroyed) return
  if (connected) sock.write(frame('K', s))
  else queuedSignals.push(s)
})
let pending = Buffer.alloc(0)
sock.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk])
  while (pending.length >= 5) {
    const n = pending.readUInt32BE(1)
    if (pending.length < 5 + n) return
    const t = String.fromCharCode(pending[0]); const b = pending.subarray(5, 5 + n); pending = pending.subarray(5 + n)
    if (t === 'O') { if (!process.stdout.destroyed) process.stdout.write(b) }
    else if (t === 'e') { if (!process.stderr.destroyed) process.stderr.write(b) }
    else if (t === 'Q') { const r = JSON.parse(b.toString()); finish(r.code, r.signal) }
  }
})
const lost = () => { if (!exited) { if (!process.stderr.destroyed) process.stderr.write(${JSON.stringify(NESTING_DENIED)}); finish(71) } }
sock.on('error', lost)
sock.on('close', lost)
`
}

function preloadSource(shimPath: string): string {
  return `'use strict'
// aIDE verification gate: route nested sandbox-exec spawns to the broker shim (fails closed: if
// patching is impossible, the real /usr/bin/sandbox-exec runs and exits 71 inside the gate).
;(() => {
  const SHIM = ${JSON.stringify(shimPath)}
  const REAL = ${JSON.stringify(REAL_SANDBOX_EXEC)}
  const TOKEN_KEY = ${JSON.stringify(TOKEN_ENV)}
  const INHERITED_TOKEN = process.env[TOKEN_KEY] || ''
  const path = require('node:path')
  const fs = require('node:fs')
  const matches = (file) => {
    if (typeof file !== 'string') return false
    if (file === REAL || file === 'sandbox-exec') return true
    if (path.basename(file) !== 'sandbox-exec' || !file.includes('/')) return false
    try { return fs.realpathSync(path.resolve(file)) === REAL } catch { return false }
  }
  const argv = (file, args) => [process.execPath, SHIM, (Array.isArray(args) && args[0]) || file, ...(Array.isArray(args) ? args.slice(1) : [])]
  const envPairs = (pairs) => {
    if (!Array.isArray(pairs)) return pairs
    const extra = []
    if (process.versions.electron && !pairs.some((p) => p.startsWith('ELECTRON_RUN_AS_NODE='))) {
      extra.push('ELECTRON_RUN_AS_NODE=1', 'AIDE_VSB_ELECTRON=1')
    }
    if (INHERITED_TOKEN && !pairs.some((p) => p.startsWith(TOKEN_KEY + '='))) {
      extra.push(TOKEN_KEY + '=' + INHERITED_TOKEN, 'AIDE_VSB_STRIP_TOKEN=1')
    }
    return extra.length ? [...pairs, ...extra] : pairs
  }
  try {
    const sync = process.binding('spawn_sync')
    const spawnSync = sync.spawn
    sync.spawn = function (options) {
      if (options && matches(options.file)) {
        options.args = argv(options.file, options.args)
        options.file = process.execPath
        options.envPairs = envPairs(options.envPairs)
      }
      return spawnSync.apply(this, arguments)
    }
  } catch {}
  try {
    const proto = process.binding('process_wrap').Process.prototype
    const spawn = proto.spawn
    proto.spawn = function (first) {
      const a = [...arguments]
      if (typeof first === 'string') {
        if (matches(first)) { a[1] = argv(first, a[1]); a[0] = process.execPath; a[3] = envPairs(a[3]) }
      } else if (first && matches(first.file)) {
        first.args = argv(first.file, first.args)
        first.file = process.execPath
        first.envPairs = envPairs(first.envPairs)
      }
      return spawn.apply(this, a)
    }
  } catch {}
})()
`
}

function pathShimSource(shimPath: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  const runtime = process.versions.electron
    ? `if command -v node >/dev/null 2>&1; then exec node ${q(shimPath)} sandbox-exec "$@"; fi\nELECTRON_RUN_AS_NODE=1 AIDE_VSB_ELECTRON=1 exec ${q(process.execPath)} ${q(shimPath)} sandbox-exec "$@"`
    : `exec ${q(process.execPath)} ${q(shimPath)} sandbox-exec "$@"`
  return `#!/bin/sh\n# aIDE verification gate: nested sandbox-exec via the host-side broker.\n${runtime}\n`
}

// ---------------------------------------------------------------------------------------------
// broker

interface Request { token: string; argv0: string; args: string[]; cwd: string; env: Record<string, string> }

function parseRequest(body: Buffer): Request | undefined {
  try {
    const value = JSON.parse(body.toString('utf8')) as Request
    const string = (item: unknown): item is string => typeof item === 'string' && !item.includes('\0')
    if (!string(value.token) || !string(value.argv0) || !Array.isArray(value.args) || !value.args.every(string)) return undefined
    if (!string(value.cwd) || !isAbsolute(value.cwd) || !value.env || typeof value.env !== 'object' || Array.isArray(value.env)) return undefined
    if (!Object.entries(value.env).every(([key, item]) => string(key) && !key.includes('=') && string(item))) return undefined
    return value
  } catch { return undefined }
}

function createBrokerDir(): string {
  const preferred = canonicalPath(tmpdir())
  // macOS sockaddr_un.sun_path is limited to 104 bytes; keep the aide-* prefix so tempSandboxRules denies writes here.
  if (join(preferred, 'aide-vsb-XXXXXX', 's').length <= 100) return canonicalPath(mkdtempSync(join(preferred, 'aide-vsb-')))
  try { return canonicalPath(mkdtempSync(join('/tmp', 'aide-vsb-'))) } catch {
    return canonicalPath(mkdtempSync(join(preferred, 'aide-v-')))
  }
}

function hasValidToken(presented: string, expected: Buffer): boolean {
  if (!presented || presented.length > MAX_TOKEN_BYTES) return false
  for (const part of presented.split(',')) {
    const candidate = Buffer.from(part)
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) return true
  }
  return false
}

export async function startVerifySandboxBroker(opts: { root: string; scratchDir: string }): Promise<VerifySandboxBroker> {
  const dir = createBrokerDir()
  chmodSync(dir, 0o700)
  const socketPath = join(dir, 's')
  const token = randomBytes(32).toString('hex')
  const tokenBuf = Buffer.from(token)
  const children = new Set<ChildProcess>()
  const sockets = new Set<Socket>()
  let server: Server | undefined
  let closed = false
  const killGroup = (child: ChildProcess) => {
    if (!child.pid || !children.has(child)) return
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* gone */ } }
  }
  try {
    if (/["\\]/.test(dir)) throw new Error('Unsupported temp path for the sandbox broker')
    const supported = await gateSupportedOperations()
    const baseOpts = { scratchDir: opts.scratchDir, loopback: true, brokerSocket: socketPath }
    const enforcementFull = gateEnforcementRules(opts.root, baseOpts, supported.denied, supported.processInfo, supported.locks).join('\n')
    const enforcementLoopbackOnly = gateEnforcementRules(opts.root, { ...baseOpts, outboundAlreadyLoopbackOnly: true }, supported.denied, supported.processInfo, supported.locks).join('\n')
    const shimPath = join(dir, 'shim.cjs')
    const preloadPath = join(dir, 'preload.cjs')
    mkdirSync(join(dir, 'bin'), { mode: 0o700 })
    writeFileSync(shimPath, shimSource(socketPath), { mode: 0o600 })
    writeFileSync(preloadPath, preloadSource(shimPath), { mode: 0o600 })
    writeFileSync(join(dir, 'bin', 'sandbox-exec'), pathShimSource(shimPath), { mode: 0o700 })

    const commandEnv = (base: Record<string, string>): Record<string, string> => {
      const env = { ...base }
      // sandbox-exec starts outside Seatbelt: dyld injection must be blocked even without SIP.
      for (const key of Object.keys(env)) {
        if (key.startsWith('DYLD_')) delete env[key]
      }
      const tokens = (env[TOKEN_ENV] ?? '').split(',').filter((part) => part && part !== token)
      if (tokens.length) env[TOKEN_ENV] = tokens.join(',')
      else delete env[TOKEN_ENV]
      if (env.NODE_OPTIONS) {
        env.NODE_OPTIONS = env.NODE_OPTIONS.replace(`--require "${preloadPath}"`, '').trim()
        if (!env.NODE_OPTIONS) delete env.NODE_OPTIONS
      }
      if (env.PATH) env.PATH = env.PATH.split(':').filter((part) => part !== join(dir, 'bin')).join(':')
      return env
    }

    const serve = (socket: Socket) => {
      sockets.add(socket)
      let child: ChildProcess | undefined
      let started = false
      let settled = false
      const reply = (type: string, payload?: string | Buffer) => { if (!socket.destroyed) socket.write(frame(type, payload)) }
      const exit = (code: number | null, signal: NodeJS.Signals | null = null) => {
        if (settled) return
        settled = true
        reply('Q', JSON.stringify({ code, signal }))
        socket.end()
      }
      const fail = (exitCode: number, stderr: string) => { reply('e', stderr); exit(exitCode) }
      const start = (request: Request) => {
        if (closed || !hasValidToken(request.token, tokenBuf)) return fail(71, NESTING_DENIED)
        const parsed = parseSandboxExecArgs(request.argv0, request.args)
        if (!parsed.ok) return fail(parsed.exitCode, parsed.stderr)
        let profile: string
        if ('file' in parsed.profile) {
          const profilePath = resolve(request.cwd, parsed.profile.file)
          try {
            const st = statSync(profilePath)
            if (!st.isFile()) return fail(65, `sandbox-exec: ${parsed.profile.file}: Cannot read file\n`)
            if (st.size > MAX_PROFILE_BYTES) return fail(65, `sandbox-exec: ${parsed.profile.file}: Profile too large\n`)
            profile = readFileSync(profilePath, 'utf8')
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            return fail(65, `sandbox-exec: ${parsed.profile.file}: ${code === 'ENOENT' ? 'No such file or directory' : code === 'EACCES' ? 'Permission denied' : 'Cannot read file'}\n`)
          }
        } else profile = parsed.profile.inline
        const invalid = validateRequestedProfile(profile)
        if (invalid) return fail(65, `sandbox-exec: aIDE verification gate accepts only declarative nested profiles: ${invalid}\n`)
        const enforcement = isStrictlyLoopbackOutbound(profile) ? enforcementLoopbackOnly : enforcementFull
        const proc = spawn(REAL_SANDBOX_EXEC, ['-p', `${profile}\n${enforcement}\n`, ...parsed.defines, '--', ...parsed.command], {
          cwd: request.cwd, env: commandEnv(request.env), detached: true, stdio: ['pipe', 'pipe', 'pipe']
        })
        child = proc
        children.add(proc)
        proc.stdout!.on('data', (chunk: Buffer) => reply('O', chunk))
        proc.stderr!.on('data', (chunk: Buffer) => reply('e', chunk))
        proc.stdin!.on('error', () => { /* command closed stdin */ })
        proc.on('error', (error) => {
          children.delete(proc)
          fail(71, `sandbox-exec: ${error.message}\n`)
        })
        // The leader may exit while background descendants still hold its pipes or socket open.
        // Kill the group on exit, before waiting for close or removing it from the active set.
        proc.on('exit', () => killGroup(proc))
        proc.on('close', (code, signal) => {
          children.delete(proc)
          exit(code, signal)
        })
      }
      const read = frameReader((type, body) => {
        if (!started) {
          started = true
          const request = type === 'R' ? parseRequest(body) : undefined
          if (!request) return fail(71, NESTING_DENIED)
          return start(request)
        }
        if (!child) return
        if (type === 'I') child.stdin?.write(body)
        else if (type === 'E') child.stdin?.end()
        else if (type === 'K') {
          const signal = body.toString() as NodeJS.Signals
          if ((FORWARDED_SIGNALS as readonly string[]).includes(signal) && child.pid && children.has(child)) {
            try { process.kill(-child.pid, signal) } catch { /* exited */ }
          }
        }
      }, () => socket.destroy())
      socket.on('data', read)
      socket.on('error', () => { /* shim gone */ })
      // The shim exited or was killed: the brokered command must not outlive it.
      socket.on('close', () => {
        sockets.delete(socket)
        if (child) killGroup(child)
      })
    }

    server = createServer(serve)
    await new Promise<void>((done, reject) => {
      server!.once('error', reject)
      server!.listen(socketPath, () => { server!.off('error', reject); done() })
    })
    server.unref()
    chmodSync(socketPath, 0o600)
  } catch (error) {
    server?.close()
    rmSync(dir, { recursive: true, force: true })
    throw error
  }

  const preload = join(dir, 'preload.cjs')
  return {
    socketPath,
    env(base) {
      const env: Record<string, string | undefined> = { ...base }
      env.NODE_OPTIONS = [env.NODE_OPTIONS, `--require "${preload}"`].filter(Boolean).join(' ')
      env.PATH = [join(dir, 'bin'), env.PATH].filter(Boolean).join(':')
      // Stack with any outer broker token so nested runVerifyCommands() inside a gate also works.
      env[TOKEN_ENV] = env[TOKEN_ENV] ? `${token},${env[TOKEN_ENV]}` : token
      return env as typeof base
    },
    terminate() {
      for (const child of children) killGroup(child)
    },
    async close() {
      if (closed) return
      closed = true
      const pending = [...children].map((child) => new Promise<void>((done) => child.once('close', () => done())))
      for (const child of children) killGroup(child)
      if (pending.length) {
        await Promise.race([Promise.all(pending), new Promise<void>((done) => setTimeout(done, 500))])
      }
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((done) => server!.close(() => done()))
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
