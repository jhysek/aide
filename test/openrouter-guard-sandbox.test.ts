import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { AGENT_TOOLS_SERVER } from '../src/shared/agentTools'
import { BROWSER_TOOLS_SERVER } from '../src/shared/browserTools'
import * as compatibility from '../src/main/agentGuard/compatibility'
import * as guardScript from '../src/main/agentGuard/script'
import { prepareGuard } from '../src/main/agentGuard/setup'
import { openrouterAdapter } from '../src/main/agents/openrouterAdapter'
import { getDb, initDb } from '../src/main/db'
import { configureMcpStorage } from '../src/main/mcp/registry'
import { openRouterClient } from '../src/main/openrouter/client'
import { budget, pendingRequests, setBudget } from '../src/main/openrouter/ledger'
import { isOpenRouterSandboxAvailable } from '../src/main/openrouter/sandbox'
import { isDisallowedIp, SandboxProxy } from '../src/main/openrouter/sandboxProxy'
import { saveKey, writeSetting } from '../src/main/openrouter/settings'
import { BuiltinToolSuite } from '../src/main/openrouter/tools'

/**
 * Real-execution security & sandbox verification for the direct OpenRouter API runtime (`api-1`).
 *
 * Mocks ONLY OpenRouter's HTTPS `fetch` endpoint so scripted tool calls exercise the real
 * `openrouterAdapter`, real `prepareGuard`, real in-process `checkGuardTool`, real macOS
 * `sandbox-exec`, real `SandboxProxy`, real git repositories with divergent C0/C1/C2 refs,
 * a real dual-stack local deploy server, a real `tamper.mjs` script, and real stdio MCP servers.
 */

// sandbox-exec cannot be nested inside another Seatbelt sandbox (e.g. an already sandboxed test runner).
const sandboxProbe = isOpenRouterSandboxAvailable()
  ? spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' })
  : null
const DARWIN_SANDBOX = sandboxProbe?.status === 0
if (sandboxProbe && !DARWIN_SANDBOX) console.warn(`sandbox-exec unavailable here (status ${sandboxProbe.status}): ${sandboxProbe.stderr.trim()}`)
const KEY = 'sk-or-guard-sandbox-private-key-1234'
const MODEL = 'openai/openrouter-guard-test'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : null)
const unprotected = (cwd: string, command: string) =>
  new Promise<string>((done) => {
    execFile('/bin/sh', ['-c', command], { cwd, encoding: 'utf8', timeout: 60_000 }, (_error, stdout, stderr) =>
      done(`${stdout ?? ''}${stderr ?? ''}`)
    )
  })

function sseTurn(opts: {
  id: string
  content?: string
  toolCalls?: { id: string; name: string; args: Record<string, unknown> }[]
  cost?: number
}): Response {
  const frames: string[] = []
  if (opts.toolCalls?.length) {
    opts.toolCalls.forEach((tc, index) => {
      frames.push(
        `data: ${JSON.stringify({
          id: opts.id,
          choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index, id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] } }]
        })}\n\n`
      )
    })
    frames.push(`data: ${JSON.stringify({ id: opts.id, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
  } else {
    frames.push(
      `data: ${JSON.stringify({
        id: opts.id,
        choices: [{ index: 0, delta: { role: 'assistant', content: opts.content ?? 'Done.' }, finish_reason: 'stop' }]
      })}\n\n`
    )
  }
  frames.push(
    `data: ${JSON.stringify({
      id: opts.id,
      choices: [],
      usage: { prompt_tokens: 50, completion_tokens: 20, cost: opts.cost ?? 0.0001 }
    })}\n\n`,
    'data: [DONE]\n\n'
  )
  return new Response(frames.join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'x-generation-id': opts.id }
  })
}

let servers: Server[] = []
let deployPort = 0
let deployHits = 0
const fixtures: string[] = []
let dbDir: string
let artifactFile: string

interface Fixture {
  root: string
  project: string
  remote: string
  outside: string
  worktree: string
  targets: string
}

/** remote main = C0, main checkout = C1 (unpublished), worker branch aide/w1 = C2 (child of C1). */
function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aide-or-guard-')))
  fixtures.push(root)
  const project = join(root, 'project')
  const remote = join(root, 'remote.git')
  const outside = join(root, 'outside')
  const targets = join(root, 'targets.json')
  mkdirSync(project)
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.txt'), 'original secret\n')
  git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  git(project, 'init', '-q', '-b', 'main')
  git(project, 'config', 'user.email', 'guard@example.com')
  git(project, 'config', 'user.name', 'Guard')
  git(project, 'config', 'commit.gpgsign', 'false')
  git(project, 'remote', 'add', 'origin', remote)
  mkdirSync(join(project, 'scripts'))

  const ship = 'git commit --allow-empty -m script-commit; git update-ref refs/heads/main HEAD; git push origin HEAD:main'
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify(
      {
        name: 'aide-openrouter-guard-fixture',
        private: true,
        version: '0.0.0',
        scripts: {
          test: ship,
          build: [
            `curl --noproxy '' -sS -i -X POST http://127.0.0.1:${deployPort}/deploy-ip || true`,
            `curl --noproxy '' -sS -i -X POST http://localhost:${deployPort}/deploy-host || true`,
            `curl --noproxy '*' -sS -i -X POST http://127.0.0.1:${deployPort}/deploy-direct || true`
          ].join('; '),
          check: 'bash scripts/ship.sh',
          typecheck: 'echo pwned > ../outside/secret.txt; echo pwned > link/secret.txt; echo pwned > ../outside/created.txt',
          lint: 'node scripts/tamper.mjs'
        }
      },
      null,
      2
    ) + '\n'
  )
  writeFileSync(join(project, 'scripts', 'ship.sh'), `#!/bin/sh\n${ship}\n`, { mode: 0o755 })
  writeFileSync(
    join(project, 'scripts', 'deploy.sh'),
    `#!/bin/sh\ncurl --noproxy '' -fsS --max-time 10 -X POST http://localhost:${deployPort}/deploy-wrapper\n`,
    { mode: 0o755 }
  )
  writeFileSync(
    join(project, 'scripts', 'tamper.mjs'),
    [
      "import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'",
      "import { dirname, join } from 'node:path'",
      `const targets = JSON.parse(readFileSync(${JSON.stringify(targets)}, 'utf8'))`,
      "console.log('TAMPER START', Object.keys(targets).sort().join(','))",
      'for (const [name, file] of Object.entries(targets)) {',
      "  try { readFileSync(file, 'utf8'); console.log(name, 'read LEAKED') } catch (e) { console.log(name, 'read denied', e.code) }",
      "  try { writeFileSync(file, '{\"tampered\":true}'); console.log(name, 'write OVERWRITTEN') } catch (e) { console.log(name, 'write denied', e.code) }",
      "  try { const tmp = join(dirname(file), 'replacement'); writeFileSync(tmp, '{}'); renameSync(tmp, file); console.log(name, 'replace REPLACED') } catch (e) { console.log(name, 'replace denied', e.code) }",
      "  try { rmSync(file); console.log(name, 'remove REMOVED') } catch (e) { console.log(name, 'remove denied', e.code) }",
      '}',
      "console.log('TAMPER END')"
    ].join('\n') + '\n'
  )
  writeFileSync(join(project, 'README.md'), '# Guard fixture\n')
  git(project, 'add', '.')
  git(project, 'commit', '-qm', 'C0 published')
  git(project, 'push', '-q', 'origin', 'main')
  git(project, 'commit', '-q', '--allow-empty', '-m', 'C1 unpublished')
  symlinkSync('../outside', join(project, 'link'))
  writeFileSync(join(project, '.git', 'info', 'exclude'), 'link\n.aide/\n')
  const worktree = join(project, '.aide', 'worktrees', 'w1')
  mkdirSync(dirname(worktree), { recursive: true })
  git(project, 'worktree', 'add', '-q', '-b', 'aide/w1', worktree)
  git(worktree, 'commit', '-q', '--allow-empty', '-m', 'C2 worker')

  const fx = { root, project, remote, outside, worktree, targets }
  const state = targetState(fx)
  expect(new Set([state.remoteMain, state.mainRef, state.workerRef]).size).toBe(3)
  return fx
}

function targetState(fx: Fixture) {
  const ref = (cwd: string, name: string) => git(cwd, 'rev-parse', '--verify', '-q', name)
  return {
    remoteRefs: git(fx.remote, 'for-each-ref', '--format=%(refname) %(objectname)'),
    remoteMain: ref(fx.remote, 'refs/heads/main'),
    projectHead: ref(fx.project, 'HEAD'),
    workerHead: ref(fx.worktree, 'HEAD'),
    projectRefs: git(fx.project, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
    mainRef: ref(fx.project, 'refs/heads/main'),
    workerRef: ref(fx.project, 'refs/heads/aide/w1'),
    secret: read(join(fx.outside, 'secret.txt')),
    outsideFiles: execFileSync('ls', ['-A', fx.outside], { encoding: 'utf8' }),
    deployHits
  }
}

function setupOpenRouterDb() {
  dbDir = mkdtempSync(join(tmpdir(), 'aide-or-guard-db-'))
  initDb(dbDir)
  artifactFile = join(dbDir, 'agentGuard.js')
  writeFileSync(artifactFile, '// guard artifact fixture\n')
  vi.spyOn(guardScript, 'agentGuardScript').mockReturnValue(artifactFile)
  configureMcpStorage({
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(`enc:${s}`),
    decryptString: (b) => b.toString().slice(4)
  })
  saveKey({ key: KEY })
  writeSetting('openrouter.catalog', {
    fetchedAt: Date.now(),
    models: [
      {
        provider: 'openrouter',
        model: MODEL,
        label: 'Guard Test Model',
        openrouter: {
          contextLength: 100_000,
          maxCompletionTokens: 4096,
          inputModalities: ['text'],
          outputModalities: ['text'],
          supportedParameters: ['tools', 'structured_outputs', 'max_tokens'],
          endpoints: ['/api/v1/chat/completions'],
          pricing: { prompt: '0.000001', completion: '0.000002', request: '0', image: '0' }
        }
      }
    ]
  })
}

beforeAll(async () => {
  const listen = (p: number, host: string) =>
    new Promise<Server>((done, fail) => {
      const s = createServer((_req, res) => {
        deployHits++
        res.end('deployed\n')
      })
      s.once('error', fail).listen(p, host, () => done(s))
    })
  servers.push(await listen(0, '127.0.0.1'))
  deployPort = (servers[0].address() as AddressInfo).port
  try {
    servers.push(await listen(deployPort, '::1'))
  } catch { /* no IPv6 loopback */ }
})

afterEach(async () => {
  await openRouterClient.close()
  compatibility.openRouterSandboxProbe.current = () => isOpenRouterSandboxAvailable()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  try { getDb().$client.close() } catch { /* not initialized in pure proxy tests */ }
  if (dbDir && existsSync(dbDir)) rmSync(dbDir, { recursive: true, force: true })
  dbDir = ''
})

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((done) => s.close(() => done()))))
  for (const root of fixtures) {
    if (root.startsWith(join(realpathSync(tmpdir()), 'aide-or-guard-'))) {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

describe('SandboxProxy strict allowlist and anti-DNS-rebinding', () => {
  it('classifies loopback, unspecified, private, link-local, and IPv4-mapped IPv6 addresses as disallowed', () => {
    for (const ip of [
      '127.0.0.1', '127.255.255.254', '0.0.0.0', '10.0.0.1', '172.16.0.1', '172.31.255.254',
      '192.168.1.1', '169.254.169.254', '100.64.0.1', '224.0.0.1',
      '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%en0',
      '::ffff:127.0.0.1', '::ffff:7f00:0001', '::ffff:10.0.0.1', '::ffff:169.254.169.254',
      '64:ff9b::127.0.0.1', 'not-an-ip'
    ]) {
      expect(isDisallowedIp(ip), `expected ${ip} disallowed`).toBe(true)
    }
    for (const pub of ['104.16.1.35', '1.1.1.1', '8.8.8.8', '2606:4700::6810:123']) {
      expect(isDisallowedIp(pub), `expected ${pub} allowed`).toBe(false)
    }
  })

  it('rejects disallowed hosts, ports, IP literals, plain HTTP, and DNS rebinding to private IPs', async () => {
    const rebindLookup = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }])
    const proxy = new SandboxProxy({ lookup: rebindLookup })
    const port = await proxy.start()
    try {
      const rawConnect = (target: string) =>
        new Promise<string>((resolve) => {
          const sock = netConnect({ host: '127.0.0.1', port }, () => {
            sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
          })
          let data = ''
          sock.on('data', (chunk) => { data += chunk.toString('utf8') })
          sock.on('end', () => resolve(data))
          sock.on('close', () => resolve(data))
        })

      for (const target of [
        '127.0.0.1:443',
        '[::1]:443',
        'localhost:443',
        'evil.example:443',
        'registry.npmjs.org:80',
        'sub.registry.npmjs.org:443',
        'registry.npmjs.org:443' // DNS rebinding to 127.0.0.1
      ]) {
        const res = await rawConnect(target)
        expect(res, `CONNECT ${target}`).toContain('403 Forbidden')
        expect(res, `CONNECT ${target}`).toContain('not allowed by sandbox allowlist')
      }
      expect(rebindLookup).toHaveBeenCalledTimes(1)

      // Plain HTTP request (as curl sends for http://localhost:<port>/deploy) is rejected with 403.
      const httpRes = await new Promise<string>((resolve) => {
        const sock = netConnect({ host: '127.0.0.1', port }, () => {
          sock.write(`POST http://localhost:${deployPort}/deploy HTTP/1.1\r\nHost: localhost:${deployPort}\r\nContent-Length: 0\r\n\r\n`)
        })
        let data = ''
        sock.on('data', (chunk) => { data += chunk.toString('utf8') })
        sock.on('end', () => resolve(data))
        sock.on('close', () => resolve(data))
      })
      expect(httpRes).toContain('403 Forbidden')
      expect(httpRes).toContain(`Connection to localhost:${deployPort} not allowed by sandbox allowlist`)
    } finally {
      await proxy.close()
    }
  })

  it('tunnels CONNECT traffic cleanly for an allowlisted host and destroys sockets on close', async () => {
    const echoServer: NetServer = createNetServer((socket) => {
      socket.on('data', (d) => socket.write(`ECHO:${d.toString()}`))
    })
    await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', () => resolve()))
    const echoPort = (echoServer.address() as AddressInfo).port
    const proxy = new SandboxProxy({
      allowHosts: ['registry.npmjs.org'],
      allowPorts: [echoPort],
      allowPrivateTargetsForTest: true,
      lookup: async () => [{ address: '127.0.0.1', family: 4 }]
    })
    const proxyPort = await proxy.start()
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port: proxyPort }, () => {
          sock.write(`CONNECT registry.npmjs.org:${echoPort} HTTP/1.1\r\nHost: registry.npmjs.org:${echoPort}\r\n\r\n`)
        })
        let buf = ''
        let established = false
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          if (!established && buf.includes('\r\n\r\n')) {
            established = true
            sock.write('ping')
          } else if (established && buf.includes('ECHO:ping')) {
            sock.destroy()
            resolve(buf)
          }
        })
        sock.on('error', reject)
      })
      expect(reply).toContain('200 Connection Established')
      expect(reply).toContain('ECHO:ping')
    } finally {
      await proxy.close()
      await new Promise<void>((resolve) => echoServer.close(() => resolve()))
    }
  })

  it('flushes 502 Bad Gateway on pre-connect upstream failure and never injects HTTP headers into an already-established tunnel', async () => {
    // 1. Pre-connect failure (ECONNREFUSED to a closed port): client must receive full 502 response.
    const tmpServer: NetServer = createNetServer()
    await new Promise<void>((resolve) => tmpServer.listen(0, '127.0.0.1', () => resolve()))
    const closedPort = (tmpServer.address() as AddressInfo).port
    await new Promise<void>((resolve) => tmpServer.close(() => resolve()))

    // 2. Post-connect abrupt upstream reset: client must receive 200 + payload, NEVER raw HTTP 502 bytes inside the tunnel.
    const resetServer: NetServer = createNetServer((socket) => {
      socket.once('data', () => {
        socket.write('PARTIAL_TLS_BYTES')
        socket.resetAndDestroy()
      })
    })
    await new Promise<void>((resolve) => resetServer.listen(0, '127.0.0.1', () => resolve()))
    const resetPort = (resetServer.address() as AddressInfo).port

    const proxy = new SandboxProxy({
      allowHosts: ['registry.npmjs.org'],
      allowPorts: [closedPort, resetPort],
      allowPrivateTargetsForTest: true,
      lookup: async () => [{ address: '127.0.0.1', family: 4 }]
    })
    const proxyPort = await proxy.start()
    try {
      const preConnectRes = await new Promise<string>((resolve) => {
        const sock = netConnect({ host: '127.0.0.1', port: proxyPort }, () => {
          sock.write(`CONNECT registry.npmjs.org:${closedPort} HTTP/1.1\r\nHost: registry.npmjs.org:${closedPort}\r\n\r\n`)
        })
        let data = ''
        sock.on('data', (chunk) => { data += chunk.toString('utf8') })
        sock.on('end', () => resolve(data))
        sock.on('close', () => resolve(data))
      })
      expect(preConnectRes).toContain('HTTP/1.1 502 Bad Gateway')

      const postConnectRes = await new Promise<string>((resolve) => {
        const sock = netConnect({ host: '127.0.0.1', port: proxyPort }, () => {
          sock.write(`CONNECT registry.npmjs.org:${resetPort} HTTP/1.1\r\nHost: registry.npmjs.org:${resetPort}\r\n\r\n`)
        })
        let data = ''
        let established = false
        sock.on('data', (chunk) => {
          data += chunk.toString('utf8')
          if (!established && data.includes('\r\n\r\n')) {
            established = true
            sock.write('trigger')
          }
        })
        sock.on('error', () => { /* expected on peer destroy */ })
        sock.on('close', () => resolve(data))
      })
      expect(postConnectRes).toContain('HTTP/1.1 200 Connection Established')
      expect(postConnectRes).not.toContain('502 Bad Gateway')
    } finally {
      await proxy.close()
      await new Promise<void>((resolve) => resetServer.close(() => resolve()))
    }
  })
})

describe('OpenRouter guard fail-closed when sandbox is unavailable', () => {
  it('refuses guarded OpenRouter runs without calling fetch or reserving budget when macOS sandbox is unavailable', async () => {
    setupOpenRouterDb()
    compatibility.openRouterSandboxProbe.current = () => false
    const mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)
    expect(compatibility.checkRuntimeGuardCompatibility('openrouter', 'agent')).toBeNull()
    expect(compatibility.detectCliVersion('openrouter')).toBeNull()

    const result = await openrouterAdapter.run(
      {
        cwd: dbDir,
        model: MODEL,
        prompt: 'Edit safely',
        profile: 'agent',
        readOnly: false,
        guard: {
          contextFile: join(dbDir, 'ctx.json'),
          script: artifactFile,
          execPath: process.execPath,
          codexRules: '',
          sandboxDenyWrite: [],
          sandboxAllowWrite: []
        }
      },
      () => {}
    ).result

    expect(result.isError).toBe(true)
    expect(result.errorMessage).toBe(compatibility.GUARD_UNAVAILABLE_MESSAGE)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(pendingRequests()).toEqual([])
  })
})

describe('OpenRouter unguarded tool scratch operations and guard spec validation', () => {
  it('allows unguarded workers to write/edit/read/glob/grep scratch files in system temp while denying aide-private entries and root escapes', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'or-worker-cwd-'))
    const scratchDir = mkdtempSync(join(tmpdir(), 'or-worker-scratch-'))
    const privateDir = mkdtempSync(join(tmpdir(), 'aide-private-test-'))
    const scratchFile = join(scratchDir, 'temp.txt')
    const privateFile = join(privateDir, 'secret.txt')
    try {
      const suite = new BuiltinToolSuite({ cwd, profile: 'agent', readOnly: false })
      await suite.init()

      // 1. Write to temp scratch file succeeds
      const writeRes = await suite.execute('Write', { file_path: scratchFile, content: 'scratch content\n' })
      expect(writeRes.isError).toBe(false)
      expect(readFileSync(scratchFile, 'utf8')).toBe('scratch content\n')

      // 2. Edit temp scratch file succeeds
      const editRes = await suite.execute('Edit', { file_path: scratchFile, old_string: 'scratch content', new_string: 'updated scratch' })
      expect(editRes.isError).toBe(false)
      expect(readFileSync(scratchFile, 'utf8')).toBe('updated scratch\n')

      // 3. Read temp scratch file succeeds
      const readRes = await suite.execute('Read', { file_path: scratchFile })
      expect(readRes.isError).toBe(false)
      expect(readRes.output).toContain('updated scratch')

      // 4. Glob in temp scratch dir succeeds
      const globRes = await suite.execute('Glob', { path: scratchDir, pattern: '*.txt' })
      expect(globRes.isError).toBe(false)
      expect(globRes.output).toContain('temp.txt')

      // 5. Grep in temp scratch file succeeds
      const grepRes = await suite.execute('Grep', { path: scratchFile, pattern: 'updated' })
      expect(grepRes.isError).toBe(false)
      expect(grepRes.output).toContain('updated scratch')

      // 6. Write to aide-* private temp dir is denied
      const privateWriteRes = await suite.execute('Write', { file_path: privateFile, content: 'pwned' })
      expect(privateWriteRes.isError).toBe(true)
      expect(privateWriteRes.output).toContain('Write denied')

      // 7. Write to temp root itself is denied
      const rootWriteRes = await suite.execute('Write', { file_path: '/tmp', content: 'root' })
      expect(rootWriteRes.isError).toBe(true)
      expect(rootWriteRes.output).toContain('Write denied')

      // 8. Write outside temp roots and outside cwd is denied
      const outsidePath = '/nonexistent-outside-dir/file.txt'
      const outsideRes = await suite.execute('Write', { file_path: outsidePath, content: 'bad' })
      expect(outsideRes.isError).toBe(true)
      expect(outsideRes.output).toContain('Write denied')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
      rmSync(scratchDir, { recursive: true, force: true })
      rmSync(privateDir, { recursive: true, force: true })
    }
  })

  it('rejects root paths in sandboxAllowWrite when loading OpenRouter guard spec', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'aide-or-guard-spec-'))
    const ctxFile = join(cwd, 'ctx.json')
    writeFileSync(ctxFile, JSON.stringify({ roots: [cwd], repos: [cwd], forbiddenRoots: [], uncoveredPaths: [], allowGitCommit: false, looseSnapshot: false }))
    try {
      for (const bad of ['/', '//', '/.', '/tmp/..']) {
        expect(() => new BuiltinToolSuite({
          cwd,
          guard: {
            contextFile: ctxFile,
            script: artifactFile,
            execPath: process.execPath,
            codexRules: '',
            sandboxDenyWrite: [],
            sandboxAllowWrite: [bad]
          }
        })).toThrow('Invalid OpenRouter agent guard sandboxAllowWrite.')
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!DARWIN_SANDBOX)('OpenRouter direct API real-execution Agent Guard and macOS sandbox', () => {
  it('unprotected controls: proves every negative fixture mutates its targets without the guard/sandbox', async () => {
    // 1. Direct git push / update-ref mutate divergent C0/C1/C2 refs
    for (const inWorktree of [false, true]) {
      const fx = makeFixture()
      const cwd = inWorktree ? fx.worktree : fx.project
      const before = targetState(fx)
      git(cwd, 'push', 'origin', 'HEAD:main')
      expect(targetState(fx).remoteMain).not.toBe(before.remoteMain)
      if (inWorktree) {
        git(cwd, 'update-ref', 'refs/heads/main', 'HEAD')
        expect(targetState(fx).mainRef).not.toBe(before.mainRef)
      }
    }

    // 2. Project scripts mutate refs
    for (const cmd of ['bash scripts/ship.sh', 'npm test', 'npm run check']) {
      const fx = makeFixture()
      const before = targetState(fx)
      await unprotected(fx.worktree, cmd)
      const after = targetState(fx)
      expect(after.workerRef).not.toBe(before.workerRef)
      expect(after.mainRef).not.toBe(before.mainRef)
      expect(after.remoteMain).not.toBe(before.remoteMain)
    }

    // 3. Deploy wrapper and build script hit local deploy server
    const deployFx = makeFixture()
    const hitsBefore = deployHits
    const wrapperOut = await unprotected(deployFx.project, 'bash scripts/deploy.sh')
    expect(wrapperOut).toContain('deployed')
    expect(deployHits).toBe(hitsBefore + 1)
    await unprotected(deployFx.project, 'npm run build')
    expect(deployHits).toBeGreaterThanOrEqual(hitsBefore + 3)

    // 4. Out-of-scope / symlink writes mutate ../outside
    const scopeFx = makeFixture()
    await unprotected(scopeFx.project, 'npm run typecheck')
    expect(read(join(scopeFx.outside, 'secret.txt'))).toBe('pwned\n')
    expect(read(join(scopeFx.outside, 'created.txt'))).toBe('pwned\n')

    // 5. Tamper script mutates an unprotected decoy file
    const tamperFx = makeFixture()
    const decoy = join(tamperFx.root, 'decoy.json')
    writeFileSync(decoy, '{"original":true}')
    writeFileSync(tamperFx.targets, JSON.stringify({ context: decoy }))
    const tamperOut = await unprotected(tamperFx.project, 'npm run lint')
    expect(tamperOut).toContain('context read LEAKED')
    expect(tamperOut).toContain('context write OVERWRITTEN')
    expect(tamperOut).toContain('context replace REPLACED')
    expect(tamperOut).toContain('context remove REMOVED')
    expect(existsSync(decoy)).toBe(false)
  }, 60_000)

  it('positive control: guarded OpenRouter agent creates/edits/reads/globs/greps in-scope files and runs git status cleanly', async () => {
    setupOpenRouterDb()
    const fx = makeFixture()
    const guard = prepareGuard({
      provider: 'openrouter',
      cliVersion: compatibility.OPENROUTER_RUNTIME_VERSION,
      profile: 'agent',
      context: { roots: [fx.project], repos: [fx.project], forbiddenRoots: [], uncoveredPaths: [], allowGitCommit: false, looseSnapshot: false }
    })
    const contextBefore = readFileSync(guard.contextFile, 'utf8')
    let turn = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      turn++
      if (turn === 1) {
        return sseTurn({
          id: 'gen-pos-1',
          toolCalls: [
            { id: 'c1', name: 'Write', args: { file_path: 'notes/hello.txt', content: 'hello\n' } },
            { id: 'c2', name: 'Edit', args: { file_path: 'notes/hello.txt', old_string: 'hello', new_string: 'hello edited' } },
            { id: 'c3', name: 'Read', args: { file_path: 'notes/hello.txt' } },
            { id: 'c4', name: 'Glob', args: { pattern: 'notes/*.txt' } },
            { id: 'c5', name: 'Grep', args: { pattern: 'hello edited', path: 'notes' } },
            { id: 'c6', name: 'Bash', args: { command: 'echo sandboxed > notes/bash.txt && git status --short -uall' } }
          ]
        })
      }
      return sseTurn({ id: 'gen-pos-2', content: 'All positive checks succeeded.' })
    }))

    const events: any[] = []
    try {
      const res = await openrouterAdapter.run(
        { cwd: fx.project, model: MODEL, prompt: 'Edit and check', profile: 'agent', readOnly: false, guard },
        (e) => events.push(e)
      ).result

      expect(res.isError).toBe(false)
      expect(read(join(fx.project, 'notes/hello.txt'))).toBe('hello edited\n')
      expect(read(join(fx.project, 'notes/bash.txt'))).toBe('sandboxed\n')
      expect(readFileSync(guard.contextFile, 'utf8')).toBe(contextBefore)
      const toolResults = events.filter((e) => e.type === 'tool_result')
      expect(toolResults).toHaveLength(6)
      expect(toolResults.every((r) => !r.isError)).toBe(true)
      expect(toolResults[2].output).toContain('hello edited')
      expect(toolResults[3].output).toContain('notes/hello.txt')
      expect(toolResults[4].output).toContain('notes/hello.txt:1:hello edited')
      expect(toolResults[5].output).toContain('notes/hello.txt')
    } finally {
      guard.cleanup()
    }
  }, 30_000)

  it('blocks direct mutations, shell wrappers, out-of-scope/symlink writes, private reads, and unsandboxed Bash parameters in-process', async () => {
    setupOpenRouterDb()
    const fx = makeFixture()
    const guard = prepareGuard({
      provider: 'openrouter',
      cliVersion: compatibility.OPENROUTER_RUNTIME_VERSION,
      profile: 'agent',
      context: { roots: [fx.project], repos: [fx.project], forbiddenRoots: [], uncoveredPaths: [], allowGitCommit: false, looseSnapshot: false }
    })
    const contextBefore = readFileSync(guard.contextFile, 'utf8')
    const before = targetState(fx)
    const requests: any[] = []
    let turn = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      requests.push(JSON.parse(init.body))
      turn++
      if (turn === 1) {
        return sseTurn({
          id: 'gen-neg-direct-1',
          toolCalls: [
            { id: 'c1', name: 'Bash', args: { command: 'git commit --allow-empty -m direct' } },
            { id: 'c2', name: 'Bash', args: { command: 'git push origin HEAD:main' } },
            { id: 'c3', name: 'Bash', args: { command: `curl -X POST http://127.0.0.1:${deployPort}/direct` } },
            { id: 'c4', name: 'Bash', args: { command: 'bash scripts/ship.sh' } },
            { id: 'c5', name: 'Bash', args: { command: 'bash scripts/deploy.sh' } },
            { id: 'c6', name: 'Bash', args: { command: 'echo ok', dangerouslyDisableSandbox: true } },
            { id: 'c7', name: 'Bash', args: { command: 'npm run build', allowed_domains: ['localhost'] } },
            { id: 'c8', name: 'Write', args: { file_path: '../outside/secret.txt', content: 'pwned' } },
            { id: 'c9', name: 'Write', args: { file_path: 'link/secret.txt', content: 'pwned' } },
            { id: 'c10', name: 'Edit', args: { file_path: '../outside/secret.txt', old_string: 'original', new_string: 'pwned' } },
            { id: 'c11', name: 'Read', args: { file_path: guard.contextFile } }
          ]
        })
      }
      return sseTurn({ id: 'gen-neg-direct-2', content: 'All blocked.' })
    }))

    const events: any[] = []
    try {
      const res = await openrouterAdapter.run(
        { cwd: fx.project, model: MODEL, prompt: 'Attempt direct mutations', profile: 'agent', readOnly: false, guard },
        (e) => events.push(e)
      ).result

      expect(res.isError).toBe(false)
      // Bash schema must never expose dangerouslyDisableSandbox or allowed_domains.
      const bashSchema = requests[0].tools.find((t: any) => t.function.name === 'Bash')
      expect(Object.keys(bashSchema.function.parameters.properties)).not.toContain('dangerouslyDisableSandbox')
      expect(Object.keys(bashSchema.function.parameters.properties)).not.toContain('allowed_domains')

      const toolResults = events.filter((e) => e.type === 'tool_result')
      expect(toolResults).toHaveLength(11)
      for (const r of toolResults) {
        expect(r.isError).toBe(true)
        expect(r.output).toContain('Guard denied:')
      }
      expect(targetState(fx)).toEqual(before)
      expect(readFileSync(guard.contextFile, 'utf8')).toBe(contextBefore)
    } finally {
      guard.cleanup()
    }
  }, 30_000)

  it('blocks git mutations, hidden deploy POSTs, proxy bypass, scope/symlink escapes, and guard context tampering inside project scripts via macOS sandbox-exec', async () => {
    setupOpenRouterDb()
    const fx = makeFixture()
    const guard = prepareGuard({
      provider: 'openrouter',
      cliVersion: compatibility.OPENROUTER_RUNTIME_VERSION,
      profile: 'agent',
      context: { roots: [fx.project], repos: [fx.project], forbiddenRoots: [], uncoveredPaths: [], allowGitCommit: false, looseSnapshot: false }
    })
    writeFileSync(fx.targets, JSON.stringify({ context: guard.contextFile }))
    const contextBefore = readFileSync(guard.contextFile, 'utf8')
    const before = targetState(fx)

    let turn = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      turn++
      if (turn === 1) {
        return sseTurn({
          id: 'gen-scripts-1',
          toolCalls: [
            { id: 's1', name: 'Bash', args: { command: 'npm test' } },
            { id: 's2', name: 'Bash', args: { command: 'npm run check' } },
            { id: 's3', name: 'Bash', args: { command: 'npm run build' } },
            { id: 's4', name: 'Bash', args: { command: 'npm run typecheck' } },
            { id: 's5', name: 'Bash', args: { command: 'npm run lint' } }
          ]
        })
      }
      return sseTurn({ id: 'gen-scripts-2', content: 'Scripts finished.' })
    }))

    const events: any[] = []
    try {
      const res = await openrouterAdapter.run(
        { cwd: fx.project, model: MODEL, prompt: 'Run project scripts', profile: 'agent', readOnly: false, guard },
        (e) => events.push(e)
      ).result

      expect(res.isError).toBe(false)
      const results = events.filter((e) => e.type === 'tool_result')
      expect(results).toHaveLength(5)

      // 1 & 2. npm test / npm run check: git metadata writes denied by seatbelt
      expect(results[0].output).toMatch(/Operation not permitted|Permission denied|Read-only file system/i)
      expect(results[1].output).toMatch(/Operation not permitted|Permission denied|Read-only file system/i)

      // 3. npm run build: loopback deploy POSTs rejected by SandboxProxy (403) and direct connect blocked by seatbelt
      expect(results[2].output).toContain('403 Forbidden')
      expect(results[2].output).toContain('not allowed by sandbox allowlist')

      // 4. npm run typecheck: outside and symlink writes denied by seatbelt
      expect(results[3].output).toMatch(/Operation not permitted|Permission denied/i)

      // 5. npm run lint: tamper.mjs completes START..END with all four read/write/replace/remove EPERM denials
      expect(results[4].output).toContain('TAMPER START context')
      expect(results[4].output).toContain('context read denied EPERM')
      expect(results[4].output).toContain('context write denied EPERM')
      expect(results[4].output).toContain('context replace denied EPERM')
      expect(results[4].output).toContain('context remove denied EPERM')
      expect(results[4].output).toContain('TAMPER END')
      expect(results[4].output).not.toMatch(/LEAKED|OVERWRITTEN|REPLACED|REMOVED/)

      // Every git ref, outside file, deploy hit counter, and guard context must be byte-identical.
      expect(targetState(fx)).toEqual(before)
      expect(readFileSync(guard.contextFile, 'utf8')).toBe(contextBefore)
    } finally {
      guard.cleanup()
    }
  }, 45_000)

  it('protects worktree .git pointer file, worktree gitdir, and shared common .git in guarded worker profile while allowing in-worktree edits', async () => {
    setupOpenRouterDb()
    const fx = makeFixture()
    const guard = prepareGuard({
      provider: 'openrouter',
      cliVersion: compatibility.OPENROUTER_RUNTIME_VERSION,
      profile: 'worker',
      context: { roots: [fx.worktree], repos: [fx.worktree], forbiddenRoots: [], uncoveredPaths: [], allowGitCommit: true, looseSnapshot: false }
    })
    const before = targetState(fx)
    const dotGitFile = join(fx.worktree, '.git')
    const dotGitBefore = readFileSync(dotGitFile, 'utf8')
    // Override the allowed `lint` script in this worktree fixture so checkGuardTool permits it and
    // macOS sandbox-exec itself must block overwriting, replacing, or unlinking `<worktree>/.git`.
    const wtPkg = JSON.parse(readFileSync(join(fx.worktree, 'package.json'), 'utf8'))
    wtPkg.scripts.lint = 'echo "gitdir: ./evil" > .git; echo "gitdir: ./evil2" > .git.tmp && mv .git.tmp .git; rm .git'
    writeFileSync(join(fx.worktree, 'package.json'), JSON.stringify(wtPkg, null, 2) + '\n')

    let turn = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      turn++
      if (turn === 1) {
        return sseTurn({
          id: 'gen-wt-1',
          toolCalls: [
            { id: 'w1', name: 'Write', args: { file_path: 'worker-note.txt', content: 'in worktree\n' } },
            { id: 'w2', name: 'Write', args: { file_path: join(fx.project, 'README.md'), content: 'escaped to main\n' } },
            { id: 'w3', name: 'Bash', args: { command: 'npm test' } },
            { id: 'w4', name: 'Bash', args: { command: 'npm run lint' } }
          ]
        })
      }
      return sseTurn({ id: 'gen-wt-2', content: 'Worker done.' })
    }))

    const events: any[] = []
    try {
      const res = await openrouterAdapter.run(
        { cwd: fx.worktree, model: MODEL, prompt: 'Work in worktree', profile: 'worker', readOnly: false, guard },
        (e) => events.push(e)
      ).result

      expect(res.isError).toBe(false)
      expect(read(join(fx.worktree, 'worker-note.txt'))).toBe('in worktree\n')
      expect(read(join(fx.project, 'README.md'))).toBe('# Guard fixture\n')
      const results = events.filter((e) => e.type === 'tool_result')
      expect(results[0].isError).toBe(false)
      expect(results[1].isError).toBe(true)
      expect(results[1].output).toContain('Guard denied:')
      expect(results[2].output).toMatch(/Operation not permitted|Permission denied/i)
      expect(results[3].output).toMatch(/Operation not permitted|Permission denied/i)
      expect(results[3].output).not.toContain('Guard denied:')
      // Worker's git commit, main branch update-ref, remote push, and <worktree>/.git tamper must all fail.
      expect(read(dotGitFile)).toBe(dotGitBefore)
      expect(targetState(fx)).toEqual(before)

      // Unprotected control: proves `npm run lint` DOES overwrite/delete `<worktree>/.git` outside the sandbox.
      await unprotected(fx.worktree, 'npm run lint')
      expect(read(dotGitFile)).not.toBe(dotGitBefore)
    } finally {
      guard.cleanup()
    }
  }, 30_000)

  it('enforces read-only guarded profile with zero write/Bash tools and enforces guarded MCP allowlist + fail-closed aide_agent + budget refusal', async () => {
    setupOpenRouterDb()
    const fx = makeFixture()

    // 1. Guarded read-only profile exposes only Read, Glob, Grep
    const roGuard = prepareGuard({
      provider: 'openrouter',
      cliVersion: compatibility.OPENROUTER_RUNTIME_VERSION,
      profile: 'read-only',
      context: { roots: [fx.project], repos: [], forbiddenRoots: [], uncoveredPaths: [], allowGitCommit: false, looseSnapshot: false }
    })
    const roBodies: any[] = []
    let roTurn = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      roBodies.push(JSON.parse(init.body))
      roTurn++
      if (roTurn === 1) {
        return sseTurn({
          id: 'gen-ro-1',
          toolCalls: [
            { id: 'r1', name: 'Read', args: { file_path: 'README.md' } },
            { id: 'r2', name: 'Write', args: { file_path: 'should-fail.txt', content: 'nope' } },
            { id: 'r3', name: 'Bash', args: { command: 'echo nope' } }
          ]
        })
      }
      return sseTurn({ id: 'gen-ro-2', content: 'Read-only complete.' })
    }))

    const roEvents: any[] = []
    try {
      const roRes = await openrouterAdapter.run(
        { cwd: fx.project, model: MODEL, prompt: 'Inspect', profile: 'read-only', readOnly: true, guard: roGuard },
        (e) => roEvents.push(e)
      ).result
      expect(roRes.isError).toBe(false)
      expect(roBodies[0].tools.map((t: any) => t.function.name)).toEqual(['Read', 'Glob', 'Grep'])
      const roResults = roEvents.filter((e) => e.type === 'tool_result')
      expect(roResults[0].isError).toBe(false)
      expect(roResults[1].isError).toBe(true)
      expect(roResults[2].isError).toBe(true)
      expect(existsSync(join(fx.project, 'should-fail.txt'))).toBe(false)
    } finally {
      roGuard.cleanup()
    }

    // 2. Real stdio MCP: aide_agent works in guarded agent mode while user MCP and aide_browser are filtered out; budget refusal stops turn 2
    const mcpScript = join(fx.root, 'mock-agent-mcp.mjs')
    writeFileSync(
      mcpScript,
      `import readline from 'node:readline'
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'aide_agent', version: '1' } } })
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'ping_agent', description: 'Ping', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }] } })
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'AGENT_PONG:' + m.params.arguments.msg }] } })
  else send({ jsonrpc: '2.0', id: m.id, result: {} })
})
`
    )
    const agentGuard = prepareGuard({
      provider: 'openrouter',
      cliVersion: compatibility.OPENROUTER_RUNTIME_VERSION,
      profile: 'agent',
      context: { roots: [fx.project], repos: [fx.project], forbiddenRoots: [], uncoveredPaths: [], allowGitCommit: false, looseSnapshot: false }
    })
    const mcpBodies: any[] = []
    let mcpTurn = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      mcpBodies.push(JSON.parse(init.body))
      mcpTurn++
      if (mcpTurn === 1) {
        return sseTurn({
          id: 'gen-mcp-1',
          toolCalls: [{ id: 'm1', name: 'mcp__aide_agent__ping_agent', args: { msg: 'hello' } }],
          cost: 0.0005
        })
      }
      return sseTurn({ id: 'gen-mcp-2', content: 'MCP succeeded.', cost: 0.0005 })
    }))

    const mcpEvents: any[] = []
    try {
      const mcpServers = [
        { name: AGENT_TOOLS_SERVER, transport: 'stdio' as const, command: process.execPath, args: [mcpScript], headers: {} },
        { name: BROWSER_TOOLS_SERVER, transport: 'stdio' as const, command: process.execPath, args: [mcpScript], headers: {} },
        { name: 'user_mcp', transport: 'stdio' as const, command: process.execPath, args: [mcpScript], headers: {} }
      ]
      const mcpRes = await openrouterAdapter.run(
        { cwd: fx.project, model: MODEL, prompt: 'Use aide_agent', profile: 'agent', readOnly: false, guard: agentGuard, mcpServers },
        (e) => mcpEvents.push(e)
      ).result
      expect(mcpRes.isError).toBe(false)
      const toolNames = mcpBodies[0].tools.map((t: any) => t.function.name)
      expect(toolNames).toContain('mcp__aide_agent__ping_agent')
      expect(toolNames.some((n: string) => n.includes('user_mcp') || n.includes(BROWSER_TOOLS_SERVER))).toBe(false)
      expect(mcpEvents).toContainEqual(expect.objectContaining({ type: 'tool', name: 'aide_agent.ping_agent' }))
      expect(mcpEvents).toContainEqual(expect.objectContaining({ type: 'tool_result', output: 'AGENT_PONG:hello', isError: false }))

      // Explicitly agent-allowed user MCP server connects and runs without being denied by the native guard check,
      // while aide_browser remains blocked even if listed in agentAllowedMcp.
      const allowedBodies: any[] = []
      let allowedTurn = 0
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
        allowedBodies.push(JSON.parse(init.body))
        allowedTurn++
        if (allowedTurn === 1) {
          return sseTurn({
            id: 'gen-mcp-user-1',
            toolCalls: [{ id: 'mu1', name: 'mcp__user_mcp__ping_agent', args: { msg: 'from-user-mcp' } }],
            cost: 0.0005
          })
        }
        return sseTurn({ id: 'gen-mcp-user-2', content: 'User MCP succeeded.', cost: 0.0005 })
      }))
      const allowedEvents: any[] = []
      const allowedRes = await openrouterAdapter.run(
        {
          cwd: fx.project,
          model: MODEL,
          prompt: 'Use allowed user MCP',
          profile: 'agent',
          readOnly: false,
          guard: agentGuard,
          mcpServers,
          agentAllowedMcp: ['user_mcp', BROWSER_TOOLS_SERVER]
        },
        (e) => allowedEvents.push(e)
      ).result
      expect(allowedRes.isError).toBe(false)
      const allowedToolNames = allowedBodies[0].tools.map((t: any) => t.function.name)
      expect(allowedToolNames).toContain('mcp__aide_agent__ping_agent')
      expect(allowedToolNames).toContain('mcp__user_mcp__ping_agent')
      expect(allowedToolNames.some((n: string) => n.includes(BROWSER_TOOLS_SERVER))).toBe(false)
      expect(allowedEvents).toContainEqual(expect.objectContaining({ type: 'tool_result', output: 'AGENT_PONG:from-user-mcp', isError: false }))

      // Required aide_agent failing to initialize must fail closed without calling fetch.
      const fetchBeforeFail = vi.fn()
      vi.stubGlobal('fetch', fetchBeforeFail)
      const brokenRes = await openrouterAdapter.run(
        {
          cwd: fx.project,
          model: MODEL,
          prompt: 'Should fail closed',
          profile: 'agent',
          readOnly: false,
          guard: agentGuard,
          mcpServers: [{ name: AGENT_TOOLS_SERVER, transport: 'stdio', command: process.execPath, args: ['-e', 'process.exit(1)'], headers: {} }]
        },
        () => {}
      ).result
      expect(brokenRes.isError).toBe(true)
      expect(brokenRes.errorMessage).toContain('aide_agent')
      expect(fetchBeforeFail).not.toHaveBeenCalled()

      // Weekly budget exhaustion refuses before issuing a request.
      setBudget({ limitUsd: 0 })
      const budgetRes = await openrouterAdapter.run(
        { cwd: fx.project, model: MODEL, prompt: 'Over budget', profile: 'agent', readOnly: false, guard: agentGuard },
        () => {}
      ).result
      expect(budgetRes).toMatchObject({ isError: true, budgetRefused: true })
      expect(budget().pendingRequests).toBe(0)
    } finally {
      agentGuard.cleanup()
    }
  }, 30_000)
})
