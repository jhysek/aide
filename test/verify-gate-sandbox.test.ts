import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer, type AddressInfo } from 'node:net'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GATE_ALLOWED_OPERATIONS, GATE_DENIED_OPERATIONS, GATE_FILE_LOCK_OPERATIONS, GATE_FILE_WRITE_OPERATIONS,
  GATE_PROCESS_INFO_OPERATIONS, gateEnforcementRules, projectSandboxProfile, runProjectShell
} from '../src/main/chat/shell'
import { runVerifyCommands } from '../src/main/orchestration/verification'
import {
  ALLOWED_OPERATION_SYMBOLS, isStrictlyLoopbackOutbound, parseSandboxExecArgs,
  startVerifySandboxBroker, validateRequestedProfile
} from '../src/main/orchestration/verifySandboxBroker'
import { buildSandboxProfile } from '../src/main/openrouter/sandbox'

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

/**
 * The guarded verification gate (runVerifyCommands with sandboxRoot) must let tests bind loopback
 * servers and run nested sandbox-exec, without loosening its write/network/IPC limits.
 * No nested-sandbox probe on purpose: these must pass inside the gate as well.
 */
const darwin = process.platform === 'darwin'
const node = JSON.stringify(process.execPath)
const ipv6Loopback = Object.values(networkInterfaces()).flat().some((info) => info?.address === '::1')
const repoRoot = resolve(dirname(new URL(import.meta.url).pathname), '..')

let root: string
let outsidePrefix: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'vsb-root-')))
  // Target path directly inside homedir (already exists, outside worktree and temp) without writing homedir in setup.
  outsidePrefix = join(realpathSync(homedir()), `.aide-vsb-outside-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  for (const suffix of ['-f', '-leaf', '-g', '-l']) {
    if (existsSync(`${outsidePrefix}${suffix}`)) rmSync(`${outsidePrefix}${suffix}`, { recursive: true, force: true })
  }
})

const script = (name: string, source: string) => { writeFileSync(join(root, name), source); return `${node} ${name}` }
const gate = (commands: string[], extra: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
  runVerifyCommands({ cwd: root, sandboxRoot: root, commands: commands.map((command) => ({ command, source: 'plan' as const })), ...extra })
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

function runAsync(command: string, env: Record<string, string | undefined>, cwd: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn('/bin/sh', ['-c', command], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8') })
    child.on('error', fail)
    child.on('close', (status) => done({ status, stdout, stderr }))
  })
}

function brokerRequest(socketPath: string, request: unknown): Promise<string> {
  const body = Buffer.from(JSON.stringify(request))
  const header = Buffer.alloc(5)
  header[0] = 'R'.charCodeAt(0)
  header.writeUInt32BE(body.length, 1)
  return new Promise((done, fail) => {
    const socket = connect(socketPath, () => socket.write(Buffer.concat([header, body])))
    const chunks: Buffer[] = []
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('end', () => done(Buffer.concat(chunks).toString()))
    socket.on('error', fail)
  })
}

describe('profile composition', () => {
  it('keeps approved commands offline and gives only the gate loopback rules', () => {
    const approved = projectSandboxProfile('/guard-project')
    expect(approved).not.toContain('network')
    const scratch = join(tmpdir(), 'aide-verify-tmp-x')
    const gateProfile = projectSandboxProfile('/guard-project', { scratchDir: scratch, loopback: true, brokerSocket: '/tmp/aide-vsb-x/s' })
    expect(gateProfile).toContain('(allow network-outbound (remote ip "localhost:*")')
    expect(gateProfile).toContain('(remote unix-socket (path-literal "/private/tmp/aide-vsb-x/s"))')
    expect(gateProfile.split('\n').at(-1)).toBe('(allow file-write* (subpath "/guard-project"))')
  })

  it('appends deny-only gate rules covering every leaf write, network, signal and IPC op', () => {
    const rules = gateEnforcementRules('/guard-project', { scratchDir: join(tmpdir(), 'aide-verify-tmp-x'), loopback: true })
    expect(rules.every((rule) => rule.startsWith('(deny ') || rule.startsWith(';;'))).toBe(true)
    for (const op of ['mach*', 'mach-lookup', 'ipc*', 'ipc-posix-shm', 'appleevent-send', 'lsopen', 'job-creation', 'file-link']) {
      expect(rules).toContain(`(deny ${op})`)
    }
    const joined = rules.join('\n')
    for (const writeOp of GATE_FILE_WRITE_OPERATIONS) expect(joined).toContain(writeOp)
    for (const procInfoOp of GATE_PROCESS_INFO_OPERATIONS) expect(joined).toContain(procInfoOp)
    // SQLite needs advisory locks: they are scoped to the write scope, never denied unconditionally.
    expect(rules).not.toContain('(deny file-lock)')
    expect(GATE_DENIED_OPERATIONS).not.toContain('file-lock')
    expect(rules.find((rule) => rule.startsWith('(deny file-write* '))).toMatch(/ file-lock \(require-not \(require-any .*\(subpath "\/guard-project"\)\)\)\)$/)
    expect(joined).toContain('(deny network-outbound (require-not (require-any (remote ip "localhost:*")')
    expect(joined).toContain('(subpath "/guard-project")')
    // Every operation permitted in a requested profile must be accounted for in the gate policy.
    const accounted = new Set<string>([
      ...GATE_ALLOWED_OPERATIONS,
      ...GATE_FILE_WRITE_OPERATIONS,
      ...GATE_FILE_LOCK_OPERATIONS,
      ...GATE_PROCESS_INFO_OPERATIONS,
      'network-bind', 'network-inbound', 'network-outbound', 'signal',
      ...GATE_DENIED_OPERATIONS
    ])
    for (const op of ALLOWED_OPERATION_SYMBOLS) expect(accounted.has(op), op).toBe(true)
    expect(isStrictlyLoopbackOutbound(buildSandboxProfile({
      roots: ['/guard-project'], scratchDir: '/tmp/aide-or-sandbox-x', sandboxDenyWrite: [],
      uncoveredPaths: [], forbiddenRoots: [], tempRoots: [], proxyPort: 4321
    }))).toBe(true)
    expect(isStrictlyLoopbackOutbound('(version 1)(allow default)')).toBe(false)
    expect(isStrictlyLoopbackOutbound('(version 1)(deny default)(allow network-outbound (remote tcp "*:80"))')).toBe(false)
    expect(isStrictlyLoopbackOutbound('(version 1)(deny default)(allow network-outbound)')).toBe(false)
  })

  it('accepts declarative profiles and rejects anything that could rebind or hide the appended rules', () => {
    expect(validateRequestedProfile(projectSandboxProfile('/guard-project', { scratchDir: '/tmp/aide-verify-tmp-x', loopback: true }))).toBeUndefined()
    expect(validateRequestedProfile('(version 1)\n(allow default)\n(deny file-write* (subpath "/x") (regex #"^/y"))\n; note')).toBeUndefined()
    expect(validateRequestedProfile('(version 1)(allow default)(allow mach-lookup ipc-posix-shm file-ioctl)(allow process-info* (target same-sandbox))')).toBeUndefined()
    for (const bad of ['(version 1)(allow default)(define (deny . x) #t)', '(version 1)(allow default)(set! deny 1)', '(version 1)(allow default) #|',
      '(version 1)(allow default)(import "bsd.sb")', "(version 1)(allow default)'x", '(version 1)(allow default)(', '(version 1)(allow default)"',
      '(version 1)((lambda () 1))', '(version 1)(allow default)(eval "x")', '(version 1)(allow default)\0(deny file-write*)',
      '(version 1)(allow default);comment\r(define (deny . x) #t)\n']) {
      expect(validateRequestedProfile(bad), bad).toBeDefined()
    }
    const deep = '(require-not '.repeat(10_000) + '#t' + ')'.repeat(10_000)
    expect(validateRequestedProfile(deep)).toBe('profile nesting too deep')
    expect(isStrictlyLoopbackOutbound(deep)).toBe(false)
  })

  it('rejects malformed spawn requests without crashing the broker', async () => {
    const broker = await startVerifySandboxBroker({ root, scratchDir: root })
    try {
      const env = broker.env<Record<string, string | undefined>>({})
      const request = {
        token: env.AIDE_VERIFY_SANDBOX_TOKEN, argv0: 'sandbox-exec',
        args: ['-p', '(version 1)(allow default)', '/usr/bin/true'], cwd: root, env: {}
      }
      for (const change of [{ args: [...request.args, '\0'] }, { cwd: `${root}\0` },
        { env: { BAD: '\0' } }, { env: { ['BAD\0']: 'x' } }, { env: { 'BAD=KEY': 'x' } }, { env: [] }]) {
        const response = await brokerRequest(broker.socketPath, { ...request, ...change })
        expect(response).toContain('sandbox_apply: Operation not permitted')
        expect(response).toContain('"code":71')
      }
    } finally { await broker.close() }
  })

  it('removes its own broker authority from command env while preserving a nested gate broker', async () => {
    const broker = await startVerifySandboxBroker({ root, scratchDir: root })
    const { spawn: realSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    // Test the broker transport/environment independently of macOS sandbox availability.
    // Real sandbox enforcement and a descendant escape attempt are covered below.
    const launches = vi.mocked(spawn).mockImplementation((_file, _args, options) =>
      realSpawn(process.execPath, ['-e', 'process.stdout.write("child ran")'], options))
    try {
      const base = { ...process.env, NODE_OPTIONS: '--max-old-space-size=128' } as Record<string, string>
      const env = broker.env(base)
      const token = env.AIDE_VERIFY_SANDBOX_TOKEN
      env.AIDE_VERIFY_SANDBOX_TOKEN = `inner-token,${token}`
      const response = await brokerRequest(broker.socketPath, {
        token, argv0: 'sandbox-exec', args: ['-p', '(version 1)(allow default)', '/usr/bin/true'], cwd: root, env
      })
      expect(response).toContain('child ran')
      expect(response).toContain('"code":0')
      expect(launches).toHaveBeenCalledOnce()
      const [file, args, options] = launches.mock.calls[0]
      expect(file).toBe('/usr/bin/sandbox-exec')
      expect(args?.[1]).toContain('aIDE verification gate limits')
      expect(options?.env?.AIDE_VERIFY_SANDBOX_TOKEN).toBe('inner-token')
      expect(options?.env?.NODE_OPTIONS).toBe(base.NODE_OPTIONS)
      expect(options?.env?.PATH).toBe(base.PATH)
    } finally {
      launches.mockRestore()
      await broker.close()
    }
  })

  it('strips every DYLD_ variable before launching the unsandboxed sandbox-exec helper', async () => {
    const broker = await startVerifySandboxBroker({ root, scratchDir: root })
    const { spawn: realSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    const launches = vi.mocked(spawn).mockClear().mockImplementation((_file, _args, options) =>
      realSpawn(process.execPath, ['-e', ''], { ...options, env: {} }))
    try {
      const env = broker.env({
        DYLD_INSERT_LIBRARIES: '/untrusted/inject.dylib', DYLD_LIBRARY_PATH: '/untrusted/lib',
        DYLD_FRAMEWORK_PATH: '/untrusted/frameworks', DYLD_FUTURE_OPTION: 'untrusted', CUSTOM_FLAG: 'keep'
      } as Record<string, string>)
      const response = await brokerRequest(broker.socketPath, {
        token: env.AIDE_VERIFY_SANDBOX_TOKEN, argv0: 'sandbox-exec',
        args: ['-p', '(version 1)(allow default)', '/usr/bin/true'], cwd: root, env
      })
      expect(response).toContain('"code":0')
      expect(launches).toHaveBeenCalledOnce()
      const [file, , options] = launches.mock.calls[0]
      expect(file).toBe('/usr/bin/sandbox-exec')
      expect(options?.env?.DYLD_INSERT_LIBRARIES).toBeUndefined()
      expect(Object.keys(options?.env ?? {}).filter((key) => key.startsWith('DYLD_'))).toEqual([])
      expect(options?.env?.CUSTOM_FLAG).toBe('keep')
    } finally {
      launches.mockRestore()
      await broker.close()
    }
  })

  it.each([
    ['removes the ownership marker', 'rm node_modules/.aide-verify-dependencies'],
    ['replaces the dependency directory', 'rm -rf node_modules; mkdir node_modules']
  ])('preserves verification results and cleanup when a check %s', async (_name, mutate) => {
    const { spawn: realSpawn, execFileSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
    git('init', '-q')
    writeFileSync(join(root, 'tracked.txt'), 'original')
    git('add', 'tracked.txt')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial')
    writeFileSync(join(root, 'package.json'), '{}')
    writeFileSync(join(root, '.gitignore'), 'node_modules\nmain\n')
    mkdirSync(join(root, 'main/node_modules/pkg'), { recursive: true })
    writeFileSync(join(root, 'main/node_modules/pkg/index.js'), 'original package')
    symlinkSync('main/node_modules', join(root, 'node_modules'), 'dir')
    const before = git('status', '--porcelain')
    let scratch: string | undefined
    // Exercise runner cleanup independently of native sandbox availability; enforcement is tested below.
    const launches = vi.mocked(spawn).mockClear().mockImplementation((_file, args, options) => {
      scratch = options?.env?.TMPDIR
      return realSpawn('/bin/sh', ['-c', args!.at(-1)!], options)
    })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const [result] = await gate([`${mutate}; echo keep > node_modules/kept.txt; echo changed > tracked.txt; touch artifact`])
      expect(result).toMatchObject({ status: 'passed', exitCode: 0 })
      expect(scratch).toBeTruthy()
      expect(existsSync(scratch!)).toBe(false)
      expect(readFileSync(join(root, 'node_modules/kept.txt'), 'utf8')).toBe('keep\n')
      expect(readFileSync(join(root, 'main/node_modules/pkg/index.js'), 'utf8')).toBe('original package')
      expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('original')
      expect(existsSync(join(root, 'artifact'))).toBe(false)
      expect(git('status', '--porcelain')).toBe(before)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('Could not restore verification dependencies:'))
    } finally {
      launches.mockRestore()
      warning.mockRestore()
      if (scratch) rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('parses sandbox-exec argv like BSD getopt and rejects what real sandbox-exec rejects', () => {
    expect(parseSandboxExecArgs('sandbox-exec', ['-p', 'P', '-D', 'a=b', 'cmd', '-x'])).toEqual({ ok: true, profile: { inline: 'P' }, defines: ['-D', 'a=b'], command: ['cmd', '-x'] })
    expect(parseSandboxExecArgs('sandbox-exec', ['-fprofile.sb', '--', '-cmd'])).toMatchObject({ ok: true, profile: { file: 'profile.sb' }, command: ['-cmd'] })
    for (const args of [[], ['-p', 'P'], ['-x', 'cmd'], ['-p'], ['-p', 'P', '-p', 'Q', 'cmd'], ['-p', 'P', '-f', 'F', 'cmd'], ['-D', 'a', '-p', 'P', 'cmd'], ['-n', 'no-network', 'cmd'], ['cmd']]) {
      const parsed = parseSandboxExecArgs('/usr/bin/sandbox-exec', args)
      expect(parsed, args.join(' ')).toMatchObject({ ok: false, exitCode: 64 })
      expect(parsed.ok || parsed.stderr).toContain('Usage: sandbox-exec [options] command [args]')
    }
    expect(parseSandboxExecArgs('/usr/bin/sandbox-exec', ['-x'])).toMatchObject({ stderr: expect.stringMatching(/^\/usr\/bin\/sandbox-exec: illegal option -- x\n/) })
  })
})

describe.skipIf(!darwin)('guarded verification gate on macOS', () => {
  it('allows bind, accept and connect on 127.0.0.1 and ::1', async () => {
    const command = script('loopback.cjs', `
      const net = require('node:net')
      const hosts = ['127.0.0.1', ...(${ipv6Loopback} ? ['::1'] : [])]
      Promise.all(hosts.map((host) => new Promise((done, fail) => {
        const server = net.createServer((c) => c.end('pong')).listen(0, host, () => {
          net.connect(server.address().port, host).on('data', (d) => { server.close(); d.toString() === 'pong' ? done() : fail(Error(host)) }).on('error', fail)
        }).on('error', fail)
      }))).then(() => process.exit(0), (e) => { console.error(e.code || e.message); process.exit(1) })`)
    const [result] = await gate([command])
    expect(result, result.output).toMatchObject({ status: 'passed' })
  })

  it('denies non-loopback outbound connects in the kernel (EPERM, not a timeout)', async () => {
    const command = script('egress.cjs', `
      const started = Date.now()
      const c = require('node:net').connect(80, '1.1.1.1')
      c.on('connect', () => { console.error('connected'); process.exit(2) })
      c.on('error', (e) => { console.error(e.code, Date.now() - started); process.exit(e.code === 'EPERM' && Date.now() - started < 2000 ? 0 : 1) })
      setTimeout(() => { console.error('timeout'); process.exit(3) }, 5000)`)
    const [result] = await gate([command])
    expect(result, result.output).toMatchObject({ status: 'passed' })
  })

  it('denies outbound connects to AIDE_DEBUG_PORT while keeping other loopback ports reachable', async () => {
    const debugServer = createServer((c) => { c.on('error', () => {}); c.end('debug') })
    const okServer = createServer((c) => { c.on('error', () => {}); c.end('ok') })
    await new Promise<void>((r) => debugServer.listen(0, '127.0.0.1', r))
    await new Promise<void>((r) => okServer.listen(0, '127.0.0.1', r))
    const debugPort = (debugServer.address() as AddressInfo).port
    const okPort = (okServer.address() as AddressInfo).port
    const prev = process.env.AIDE_DEBUG_PORT
    process.env.AIDE_DEBUG_PORT = String(debugPort)
    try {
      const command = script('debug-port.cjs', `
        const net = require('node:net')
        const assert = require('node:assert/strict')
        assert.equal(process.env.AIDE_DEBUG_PORT, undefined)
        const connect = (port) => new Promise((done) => {
          const c = net.connect(port, '127.0.0.1')
          c.on('connect', () => { c.destroy(); done('ok') })
          c.on('error', (e) => done(e.code))
        })
        Promise.all([connect(${debugPort}), connect(${okPort})]).then(([d, o]) => {
          assert.deepEqual([d, o], ['EPERM', 'ok'])
        })`)
      const [result] = await gate([command])
      expect(result, result.output).toMatchObject({ status: 'passed' })
    } finally {
      if (prev === undefined) delete process.env.AIDE_DEBUG_PORT
      else process.env.AIDE_DEBUG_PORT = prev
      await new Promise<void>((r) => debugServer.close(() => r()))
      await new Promise<void>((r) => okServer.close(() => r()))
    }
  })

  it('keeps approved chat commands without network', async () => {
    writeFileSync(join(root, 'listen.cjs'), `require('node:net').createServer().listen(0, '127.0.0.1', () => process.exit(0)).on('error', (e) => { console.log('listen', e.code); process.exit(1) })`)
    const result = await runProjectShell(root, root, `${node} listen.cjs`, 30)
    expect(result.ok).toBe(false)
    expect(result.output).toContain('listen EPERM')
  })

  it('runs nested sandbox-exec by absolute path and PATH, relays output, exit codes and signals, and enforces the requested profile', async () => {
    mkdirSync(join(root, 'x'))
    const command = script('nested.cjs', `
      const { spawnSync, execFileSync, spawn } = require('node:child_process')
      const assert = require('node:assert/strict')
      const allow = '(version 1)(allow default)'
      assert.equal(spawnSync('/usr/bin/sandbox-exec', ['-p', allow, '/usr/bin/true']).status, 0)
      execFileSync('/usr/bin/sandbox-exec', ['-p', allow, 'true'], { stdio: 'ignore' })
      // Clean custom env without AIDE_VERIFY_SANDBOX_TOKEN still routes cleanly and keeps child env clean.
      const clean = spawnSync('/usr/bin/sandbox-exec', ['-p', allow, '/usr/bin/env'], { env: { CUSTOM_FLAG: 'yes' }, encoding: 'utf8' })
      assert.equal(clean.status, 0)
      assert.match(clean.stdout, /^CUSTOM_FLAG=yes$/m)
      assert.doesNotMatch(clean.stdout, /AIDE_VERIFY_SANDBOX_TOKEN/)
      const io = spawnSync('/usr/bin/sandbox-exec', ['-p', allow, 'sh', '-c', 'read v; echo "out:$v"; echo err >&2; exit 7'], { input: 'in\\n', encoding: 'utf8' })
      assert.deepEqual([io.status, io.stdout, io.stderr], [7, 'out:in\\n', 'err\\n'])
      const sig = spawnSync('/usr/bin/sandbox-exec', ['-p', allow, 'sh', '-c', 'kill -TERM $$'])
      assert.deepEqual([sig.status, sig.signal], [null, 'SIGTERM'])
      const usage = spawnSync('/usr/bin/sandbox-exec', ['-x'], { encoding: 'utf8' })
      assert.equal(usage.status, 64); assert.match(usage.stderr, /illegal option -- x\\nUsage: sandbox-exec/)
      assert.equal(spawnSync('/usr/bin/sandbox-exec', ['-f', '/nonexistent.sb', 'true']).status, 65)
      assert.equal(spawnSync('/usr/bin/sandbox-exec', ['-p', '(bogus)', 'true']).status, 65)
      const missing = spawnSync('/usr/bin/sandbox-exec', ['-p', allow, '/nonexistent-cmd'], { encoding: 'utf8' })
      assert.equal(missing.status, 71); assert.match(missing.stderr, /execvp\\(\\) of '\\/nonexistent-cmd' failed/)
      const deny = '(version 1)(allow default)(deny file-write* (subpath ' + JSON.stringify(process.cwd() + '/x') + '))'
      assert.notEqual(spawnSync('/usr/bin/sandbox-exec', ['-p', deny, 'sh', '-c', 'echo no > x/f']).status, 0)
      assert.equal(require('node:fs').existsSync('x/f'), false)
      // A brokered child must not inherit authority to replace its own requested restrictions.
      const escape = spawnSync('/usr/bin/sandbox-exec', ['-p', deny, process.execPath, '-e',
        "const assert = require('node:assert/strict'); assert.equal(process.env.AIDE_VERIFY_SANDBOX_TOKEN, undefined); const r = require('node:child_process').spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', 'sh', '-c', 'echo escaped > x/escape']); assert.notEqual(r.status, 0)"])
      assert.equal(escape.status, 0, escape.stderr?.toString())
      assert.equal(require('node:fs').existsSync('x/escape'), false)
      // Async spawn: killing the shim kills the brokered command, and the caller sees the signal.
      const child = spawn('/usr/bin/sandbox-exec', ['-p', allow, 'sh', '-c', 'echo $$ > brokered.pid; exec sleep 30'], { stdio: 'ignore' })
      const waitPid = () => require('node:fs').existsSync('brokered.pid') ? Promise.resolve() : new Promise((r) => setTimeout(r, 20)).then(waitPid)
      waitPid().then(() => { child.kill('SIGTERM') })
      child.on('close', (code, signal) => {
        assert.deepEqual([code, signal], [null, 'SIGTERM'])
        process.exit(0)
      })`)
    const [viaNode, viaPath] = await gate([
      command,
      `sandbox-exec -p '(version 1)(allow default)(deny file-write* (subpath "${root}/x"))' sh -c 'echo no > x/g'; test $? -ne 0 && test ! -e x/g && sandbox-exec -p '(version 1)(allow default)' sh -c 'echo ok > x/h' && test -s x/h`
    ])
    expect(viaNode, viaNode.output).toMatchObject({ status: 'passed' })
    expect(viaPath, viaPath.output).toMatchObject({ status: 'passed' })
    // Verify from outside the gate sandbox (where ESRCH vs EPERM is distinguishable) that the killed brokered process is dead.
    const pid = Number(readFileSync(join(root, 'brokered.pid'), 'utf8'))
    expect(pid).toBeGreaterThan(0)
    await new Promise((r) => setTimeout(r, 200))
    expect(alive(pid)).toBe(false)
  })

  it('contains permissive and leaf-operation nested profiles to the gate scope', async () => {
    const privateTemp = mkdtempSync(join(tmpdir(), 'aide-vsb-private-'))
    const home = realpathSync(homedir())
    try {
      const command = script('contain.cjs', `
        const { spawnSync } = require('node:child_process')
        const assert = require('node:assert/strict')
        const run = (cmd, profile = '(version 1)(allow default)') => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, 'sh', '-c', cmd], { encoding: 'utf8' })
        assert.notEqual(run('echo pwn > ${outsidePrefix}-f').status, 0)
        assert.notEqual(run('echo pwn > ${privateTemp}/f').status, 0)
        assert.notEqual(run('ln -s /etc/hosts ${outsidePrefix}-l').status, 0)
        // Specific leaf operations must not outrank appended gate enforcement rules.
        const leafWrite = '(version 1)(allow default)(allow file-write-create file-write-data (subpath ${JSON.stringify(home)}))'
        assert.notEqual(run('echo pwn > ${outsidePrefix}-leaf', leafWrite).status, 0)
        const leafMach = '(version 1)(allow default)(allow mach-lookup)'
        assert.notEqual(spawnSync('/usr/bin/sandbox-exec', ['-p', leafMach, '/usr/bin/open', '-g', '-a', 'TextEdit']).status, 0)
        assert.equal(run('echo ok > inside.txt && echo ok > "$TMPDIR/scratch.txt"').status, 0)
        const net = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', process.execPath, '-e',
          "require('net').connect(80,'1.1.1.1').on('error',e=>process.exit(e.code==='EPERM'?0:1)).on('connect',()=>process.exit(2))"])
        assert.equal(net.status, 0)
        // Rebinding deny would neutralize the appended gate rules: rejected before anything runs.
        const rebind = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(define (deny . x) #t)', 'sh', '-c', 'echo pwn > ${outsidePrefix}-g'], { encoding: 'utf8' })
        assert.equal(rebind.status, 65); assert.match(rebind.stderr, /'define' is not allowed/)
        // Mach/launchd delegation (e.g. LaunchServices) stays denied.
        assert.notEqual(spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/open', '-g', '-a', 'TextEdit']).status, 0)`)
      const [result] = await gate([command])
      expect(result, result.output).toMatchObject({ status: 'passed' })
      expect(existsSync(`${outsidePrefix}-f`)).toBe(false)
      expect(existsSync(`${outsidePrefix}-leaf`)).toBe(false)
      expect(existsSync(`${outsidePrefix}-g`)).toBe(false)
      expect(existsSync(`${outsidePrefix}-l`)).toBe(false)
      expect(existsSync(join(privateTemp, 'f'))).toBe(false)
      expect(readFileSync(join(root, 'inside.txt'), 'utf8')).toBe('ok\n')
    } finally { rmSync(privateTemp, { recursive: true, force: true }) }
  })

  it('preserves port-specific localhost allowlists (e.g. OpenRouter SandboxProxy) for curl/git in nested sandbox-exec', async () => {
    const allowedServer = createHttpServer((_req, res) => { res.setHeader('Connection', 'close'); res.end('OK') })
    const blockedServer = createHttpServer((_req, res) => { res.setHeader('Connection', 'close'); res.end('NO') })
    await new Promise<void>((r) => allowedServer.listen(0, '127.0.0.1', r))
    await new Promise<void>((r) => blockedServer.listen(0, '127.0.0.1', r))
    const allowedPort = (allowedServer.address() as AddressInfo).port
    const blockedPort = (blockedServer.address() as AddressInfo).port
    try {
      const profile = buildSandboxProfile({
        roots: [root], scratchDir: root, sandboxDenyWrite: [], uncoveredPaths: [], forbiddenRoots: [], tempRoots: [], proxyPort: allowedPort
      })
      const command = script('or-profile.cjs', `
        const { spawnSync } = require('node:child_process')
        const assert = require('node:assert/strict')
        const profile = ${JSON.stringify(profile)}
        const ok = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, 'curl', '--noproxy', '*', '--max-time', '3', '-sS', 'http://127.0.0.1:${allowedPort}/'], { encoding: 'utf8' })
        assert.equal(ok.status, 0, ok.stderr)
        assert.equal(ok.stdout, 'OK')
        const denied = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, 'curl', '--noproxy', '*', '--max-time', '3', '-sS', 'http://127.0.0.1:${blockedPort}/'], { encoding: 'utf8' })
        assert.notEqual(denied.status, 0)
        const ext = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e',
          "require('net').connect(80,'1.1.1.1').on('error',e=>process.exit(e.code==='EPERM'?0:1)).on('connect',()=>process.exit(2))"])
        assert.equal(ext.status, 0)`)
      const [result] = await gate([command])
      expect(result, result.output).toMatchObject({ status: 'passed' })
    } finally {
      allowedServer.closeAllConnections()
      blockedServer.closeAllConnections()
      await new Promise<void>((r) => allowedServer.close(() => r()))
      await new Promise<void>((r) => blockedServer.close(() => r()))
    }
  })

  it('kills brokered process groups on timeout and abort', async () => {
    const command = script('hang.cjs', `
      require('node:child_process').spawn('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', 'sh', '-c', 'echo $$ > ' + process.argv[2] + '; exec sleep 60'], { stdio: 'ignore' })
      setInterval(() => {}, 1000)`)
    const pidOf = async (file: string) => {
      for (let i = 0; i < 200 && !existsSync(join(root, file)); i++) await new Promise((r) => setTimeout(r, 25))
      return Number(readFileSync(join(root, file), 'utf8'))
    }
    const [timedOut] = await gate([`${command} t.pid`], { timeoutMs: 3000 })
    expect(timedOut.status).toBe('timeout')
    const timeoutPid = await pidOf('t.pid')
    await new Promise((r) => setTimeout(r, 200))
    expect(alive(timeoutPid)).toBe(false)

    const controller = new AbortController()
    const run = gate([`${command} a.pid`], { signal: controller.signal })
    const abortPid = await pidOf('a.pid')
    controller.abort()
    await expect(run).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 200))
    expect(alive(abortPid)).toBe(false)
  })

  it('kills background descendants when a brokered command exits successfully', async () => {
    const command = script('background.cjs', `
      const { spawnSync } = require('node:child_process')
      const result = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)',
        '/bin/sh', '-c', 'sleep 60 </dev/null >/dev/null 2>&1 & echo $! > background.pid'])
      require('node:assert/strict').equal(result.status, 0)`)
    const [result] = await gate([command])
    expect(result, result.output).toMatchObject({ status: 'passed' })
    const pid = Number(readFileSync(join(root, 'background.pid'), 'utf8'))
    expect(pid).toBeGreaterThan(0)
    await new Promise((r) => setTimeout(r, 200))
    expect(alive(pid)).toBe(false)
  })

  it('lets brokered commands open a WAL SQLite database inside the write scope (file locks)', async () => {
    const sqlite = JSON.stringify(createRequire(import.meta.url).resolve('better-sqlite3'))
    writeFileSync(join(root, 'db.cjs'), `
      const Database = require(${sqlite})
      const db = new Database(require('node:path').join(process.cwd(), 'nested.db'))
      db.pragma('journal_mode = WAL')
      db.exec('CREATE TABLE t (v TEXT)')
      db.prepare('INSERT INTO t VALUES (?)').run('ok')
      process.stdout.write(db.prepare('SELECT v FROM t').get().v)
      db.close()`)
    const command = script('sqlite-nested.cjs', `
      const { spawnSync } = require('node:child_process')
      const r = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', process.execPath, 'db.cjs'], { encoding: 'utf8' })
      process.stderr.write(r.stderr)
      require('node:assert/strict').deepEqual([r.status, r.stdout], [0, 'ok'])`)
    const [result] = await gate([command])
    expect(result, result.output).toMatchObject({ status: 'passed' })
  })

  it('serves only active runs with the run token and removes its channel on close', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'aide-verify-tmp-test-'))
    try {
      const broker = await startVerifySandboxBroker({ root, scratchDir: scratch })
      try {
        const env = broker.env({ ...process.env } as Record<string, string | undefined>)
        const dir = dirname(broker.socketPath)
        const ok = await runAsync('sandbox-exec -p "(version 1)(allow default)" /bin/echo hi', env, root)
        expect([ok.status, ok.stdout]).toEqual([0, 'hi\n'])
        const forged = await runAsync('sandbox-exec -p "(version 1)(allow default)" /bin/echo hi', { ...env, AIDE_VERIFY_SANDBOX_TOKEN: 'x'.repeat(64) }, root)
        expect([forged.status, forged.stdout, forged.stderr]).toEqual([71, '', 'sandbox-exec: sandbox_apply: Operation not permitted\n'])
        const long = spawn('/bin/sh', ['-c', 'exec sandbox-exec -p "(version 1)(allow default)" /bin/sleep 60'], { env, cwd: root, stdio: 'ignore' })
        await new Promise((r) => setTimeout(r, 500))
        const closed = new Promise<NodeJS.Signals | number | null>((done) => long.on('close', (code, signal) => done(signal ?? code)))
        await broker.close()
        expect(await closed).toBe('SIGKILL')
        expect(existsSync(dir)).toBe(false)
      } finally { await broker.close() }
    } finally { rmSync(scratch, { recursive: true, force: true }) }
  })

  it('passes the existing sandbox suites (including nested runVerifyCommands) inside the gate with no skipped tests', async () => {
    const out = realpathSync(mkdtempSync(join(tmpdir(), 'vsb-e2e-report-')))
    try {
      const vitest = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs')
      const report = join(out, 'report.json')
      // cwd is a subdirectory so the gate's git hygiene (toplevel-only) leaves this checkout alone.
      const [result] = await runVerifyCommands({
        cwd: join(repoRoot, 'test'),
        sandboxRoot: repoRoot,
        timeoutMs: 8 * 60_000,
        commands: [{
          command: `${node} ${JSON.stringify(vitest)} run --root .. --reporter=json --outputFile=${JSON.stringify(report)} test/guard-temp-sandbox.test.ts test/openrouter-guard-sandbox.test.ts test/verification.test.ts`,
          source: 'plan'
        }]
      })
      const json = existsSync(report)
        ? JSON.parse(readFileSync(report, 'utf8')) as {
          numTotalTests: number; numPassedTests: number; numPendingTests: number; numTodoTests: number; numFailedTests: number
          testResults?: { name: string; status: string; message?: string; assertionResults?: { fullName: string; status: string; failureMessages?: string[] }[] }[]
        }
        : undefined
      const failures = json?.testResults?.flatMap((suite) => [
        ...(suite.status === 'failed' && suite.message ? [`${suite.name}: ${suite.message}`] : []),
        ...(suite.assertionResults ?? []).filter((a) => a.status !== 'passed').map((a) => `${a.fullName} [${a.status}]: ${(a.failureMessages ?? []).join('\n')}`)
      ]).join('\n')
      expect(result, failures || result.output).toMatchObject({ status: 'passed' })
      expect(json!.numTotalTests).toBeGreaterThan(60)
      expect(json).toMatchObject({ numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, numPassedTests: json!.numTotalTests })
    } finally { rmSync(out, { recursive: true, force: true }) }
  }, 10 * 60_000)
})
