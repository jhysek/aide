import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { regexLiteral, systemTempRoots, tempSandboxRules } from '../src/main/agentGuard/temp'
import { projectShellCommand } from '../src/main/chat/shell'
import { canonicalPath } from '../src/main/git/paths'
import { buildSandboxProfile, isOpenRouterSandboxAvailable, type SandboxProfileOptions } from '../src/main/openrouter/sandbox'
import { BuiltinToolSuite, isUnguardedTempScratch } from '../src/main/openrouter/tools'

/**
 * System temp roots in the guarded OpenRouter SBPL profile and the approved-command project profile.
 * Kept apart from openrouter-guard-sandbox.test.ts, whose suite needs local listeners, so these
 * ordering and real sandbox-exec checks also run where local port binding is unavailable.
 */
// sandbox-exec cannot be nested inside another Seatbelt sandbox (e.g. an already sandboxed test runner).
const probe = isOpenRouterSandboxAvailable()
  ? spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' })
  : null
const DARWIN_SANDBOX = probe?.status === 0
if (probe && !DARWIN_SANDBOX) console.warn(`sandbox-exec unavailable here (status ${probe.status}): ${probe.stderr.trim()}`)
const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : null)

describe('system temp roots in guarded sandbox profiles', () => {
  const tmp = canonicalPath(tmpdir())
  const allowLine = (path: string) => `(allow file-write* (subpath ${JSON.stringify(path)}))`
  const profileOptions = (overrides: Partial<SandboxProfileOptions> = {}): SandboxProfileOptions => ({
    roots: ['/guard-project'], scratchDir: join(tmp, 'aide-or-sandbox-test'), sandboxDenyWrite: ['/guard-project/.git'],
    uncoveredPaths: ['/guard-project/large.bin'], forbiddenRoots: ['/guard-project/private'], tempRoots: systemTempRoots(), proxyPort: 4321,
    ...overrides
  })

  it('orders temp allow, aide-private deny, npm-cache and scratch/project allows, then existing denies (last match wins)', () => {
    const lines = buildSandboxProfile(profileOptions()).split('\n')
    const at = (line: string) => { const i = lines.indexOf(line); expect(i, line).toBeGreaterThan(-1); return i }
    const regexDeny = `(deny file-write* (regex ${JSON.stringify(`^${tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/aide-`)}))`
    const tempAllow = at(allowLine(tmp))
    expect(tempAllow).toBeLessThan(at(regexDeny))
    if (process.platform === 'darwin') {
      expect(at(allowLine('/private/tmp'))).toBeLessThan(at(regexDeny))
      expect(at(allowLine('/private/var/folders'))).toBeLessThan(at(regexDeny))
      expect(at(`(deny file-write* (regex ${JSON.stringify('^/private/tmp/aide-')}))`)).toBeGreaterThan(tempAllow)
    }
    const npmAllow = at(allowLine(join(tmp, 'aide-npm-cache')))
    expect(npmAllow).toBeGreaterThan(at(regexDeny))
    const scratchAllow = at(allowLine(join(tmp, 'aide-or-sandbox-test')))
    const projectAllow = at(allowLine('/guard-project'))
    expect(scratchAllow).toBeGreaterThan(at(regexDeny))
    expect(projectAllow).toBeGreaterThan(at(regexDeny))
    const lastAllow = Math.max(npmAllow, scratchAllow, projectAllow)
    for (const deny of ['(deny file-write* (subpath "/guard-project/.git"))', '(deny file-write* (subpath "/guard-project/large.bin"))',
      '(deny file-read* file-write* (subpath "/guard-project/private"))']) expect(at(deny)).toBeGreaterThan(lastAllow)
  })

  it('escapes regex metacharacters in the aide-* deny path', () => {
    expect(regexLiteral('/var/x.y+z(1)[a]{2}^$|?*\\')).toBe('/var/x\\.y\\+z\\(1\\)\\[a\\]\\{2\\}\\^\\$\\|\\?\\*\\\\')
    expect(new RegExp(`^${regexLiteral('/tmp/a.b')}/aide-`).test('/tmp/aXb/aide-x')).toBe(false)
    expect(new RegExp(`^${regexLiteral('/tmp/a.b')}/aide-`).test('/tmp/a.b/aide-x')).toBe(true)
  })

  it('emits no temp rules without temp roots and never allows the filesystem root', () => {
    const none = buildSandboxProfile(profileOptions({ tempRoots: [] }))
    expect(none).not.toContain('(regex')
    expect(none).not.toContain(allowLine(tmp))
    expect(none).not.toContain('aide-npm-cache')
    for (const root of ['/', '//', '/.', '/tmp/..']) {
      expect(tempSandboxRules([root]), root).toEqual([])
      const profile = buildSandboxProfile(profileOptions({ tempRoots: [root] }))
      expect(profile).not.toContain(allowLine('/'))
      expect(profile).not.toContain('(regex')
    }
  })

  it('keeps private entries, tmpdir and its ancestors closed to unguarded OpenRouter tools', async () => {
    const cwd = mkdtempSync(join(tmp, 'or-unguarded-cwd-'))
    const privateDir = mkdtempSync(join(tmp, 'aide-private-test-'))
    const privateFile = join(privateDir, 'secret.txt')
    try {
      writeFileSync(privateFile, 'secret')
      const suite = new BuiltinToolSuite({ cwd, profile: 'agent', readOnly: false })
      await suite.init()
      expect((await suite.execute('Write', { file_path: privateFile, content: 'pwned' })).isError).toBe(true)
      expect((await suite.execute('Edit', { file_path: privateFile, old_string: 'secret', new_string: 'pwned' })).isError).toBe(true)
      expect((await suite.execute('Read', { file_path: privateFile })).isError).toBe(true)
      expect(readFileSync(privateFile, 'utf8')).toBe('secret')
      for (let path = tmp; path !== dirname(path); path = dirname(path)) expect(isUnguardedTempScratch(path), path).toBe(false)
      for (const root of systemTempRoots()) expect(isUnguardedTempScratch(canonicalPath(root)), root).toBe(false)
      expect(isUnguardedTempScratch(join(tmp, 'aide-npm-cache', 'entry'))).toBe(true)
    } finally {
      for (const path of [cwd, privateDir]) rmSync(path, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'darwin')('adds the same temp rules to the approved-command project profile', () => {
    const project = realpathSync(mkdtempSync(join(tmp, 'or-temp-shell-')))
    try {
      const launch = projectShellCommand(project, project, 'true')
      const lines = launch.args[1].split('\n')
      const regexDeny = lines.findIndex((line) => line.startsWith('(deny file-write* (regex'))
      expect(lines.indexOf(allowLine(tmp))).toBeGreaterThan(-1)
      expect(lines.indexOf(allowLine(tmp))).toBeLessThan(regexDeny)
      expect(lines.indexOf(allowLine(join(tmp, 'aide-npm-cache')))).toBeGreaterThan(regexDeny)
      expect(lines.indexOf(allowLine(project))).toBe(lines.length - 1)
      // Approved commands keep all networking disabled by default.
      expect(launch.args[1]).not.toContain('network-')
      // A verification run's private TMPDIR (aide-verify-tmp-*) is re-allowed after the aide-* deny.
      const scratch = join(tmp, 'aide-verify-tmp-test')
      const scoped = projectShellCommand(project, project, 'true', scratch, { allowLoopback: true }).args[1].split('\n')
      expect(scoped.indexOf(allowLine(scratch))).toBeGreaterThan(scoped.findIndex((line) => line.startsWith('(deny file-write* (regex')))
      expect(scoped).toContain('(allow network-bind (local ip "localhost:*"))')
      expect(scoped).toContain('(allow network-inbound (local ip "localhost:*"))')
      expect(scoped).toContain('(allow network-outbound (remote ip "localhost:*"))')
      expect(scoped.indexOf(allowLine(project))).toBe(scoped.length - 1)
      expect(lines).not.toContain(allowLine(scratch))
    } finally { rmSync(project, { recursive: true, force: true }) }
  })

  it.skipIf(!DARWIN_SANDBOX)('sandbox-exec writes temp scratch, npm cache, scratchDir and an aide-* project but not aIDE-private temp data', () => {
    const made: string[] = []
    const mk = (prefix: string) => { const p = realpathSync(mkdtempSync(join(tmp, prefix))); made.push(p); return p }
    const scratchTemp = mk('or-temp-scratch-')
    const privateDir = mk('aide-or-temp-private-')
    const project = mk('aide-or-temp-project-')
    const scratchDir = mk('aide-or-sandbox-test-')
    const created = join(tmp, `aide-or-temp-new-${process.pid}`)
    made.push(created)
    mkdirSync(join(tmp, 'aide-npm-cache'), { recursive: true })
    const npmProbe = join(tmp, 'aide-npm-cache', `or-temp-${process.pid}-${Date.now()}`)
    made.push(npmProbe)
    const sh = (profile: string, command: string) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', command], { encoding: 'utf8' }).status
    try {
      const profile = buildSandboxProfile(profileOptions({ roots: [project], scratchDir, sandboxDenyWrite: [], uncoveredPaths: [], forbiddenRoots: [join(project, 'private')] }))
      expect(sh(profile, `echo ok > '${scratchTemp}/a.txt' && mkdir -p '${scratchTemp}/d/e' && rm -rf '${scratchTemp}/d'`)).toBe(0)
      expect(read(join(scratchTemp, 'a.txt'))).toBe('ok\n')
      expect(existsSync(join(scratchTemp, 'd'))).toBe(false)
      expect(sh(profile, `echo no > '${privateDir}/b.txt'`)).not.toBe(0)
      expect(read(join(privateDir, 'b.txt'))).toBeNull()
      expect(sh(profile, `mkdir '${created}'`)).not.toBe(0)
      expect(existsSync(created)).toBe(false)
      expect(sh(profile, `mkdir '${npmProbe}' && echo ok > '${npmProbe}/c'`)).toBe(0)
      expect(read(join(npmProbe, 'c'))).toBe('ok\n')
      expect(sh(profile, `echo ok > '${project}/d.txt' && echo ok > '${scratchDir}/e.txt'`)).toBe(0)
      expect(sh(profile, `mkdir '${project}/.git'`)).not.toBe(0)
      expect(sh(profile, `mkdir '${project}/private'`)).not.toBe(0)

      const shell = projectShellCommand(project, project, `echo ok > '${scratchTemp}/shell.txt'; echo no > '${privateDir}/shell.txt'; true`)
      expect(spawnSync(shell.executable, shell.args, { cwd: shell.cwd, encoding: 'utf8' }).status).toBe(0)
      expect(read(join(scratchTemp, 'shell.txt'))).toBe('ok\n')
      expect(read(join(privateDir, 'shell.txt'))).toBeNull()

      // Approved commands (default projectShellCommand) still deny loopback binding.
      const listenScript = `const s = require('node:net').createServer(); s.once('error', e => { console.error(e.code); process.exit(42); }); s.listen(0, '127.0.0.1', () => { s.close(); process.exit(0); })`
      const noNet = projectShellCommand(project, project, `${JSON.stringify(process.execPath)} -e ${JSON.stringify(listenScript)}`)
      const noNetRes = spawnSync(noNet.executable, noNet.args, { cwd: noNet.cwd, encoding: 'utf8' })
      expect(noNetRes.status).toBe(42)
      expect(noNetRes.stderr).toContain('EPERM')
    } finally {
      for (const path of made) rmSync(path, { recursive: true, force: true })
    }
  })
})
