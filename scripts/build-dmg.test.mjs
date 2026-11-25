import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertSafePath, assertSelfContained, buildDmg, defaultResolvePackage, parseArgs, policy } from './build-dmg.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Orchestration fixtures are entirely in memory: not even nested node_modules/out/dist
// directories are written on disk. Only the focused filesystem tests below use real,
// covered scripts/.dmg-test-* fixtures. No subprocess is executed by these tests.
class MemoryIO {
  nodes = new Map([['/', { type: 'dir' }]])
  writes = []
  failAccess
  error(code, file) { return Object.assign(new Error(`${code}: ${file}`), { code }) }
  canonical(file, followLast = true, depth = 0) {
    if (depth > 40) throw this.error('ELOOP', file)
    const parts = resolve(file).split(sep).filter(Boolean)
    let current = '/'
    for (let i = 0; i < parts.length; i++) {
      current = join(current, parts[i])
      const node = this.nodes.get(current)
      if (node?.type === 'link' && (followLast || i < parts.length - 1)) {
        return this.canonical(resolve(dirname(current), node.target, ...parts.slice(i + 1)), true, depth + 1)
      }
    }
    return current
  }
  node(file, follow = true) {
    const node = this.nodes.get(this.canonical(file, follow))
    if (!node) throw this.error('ENOENT', file)
    return node
  }
  stat(node) {
    return {
      isFile: () => node.type === 'file', isDirectory: () => node.type === 'dir',
      isSymbolicLink: () => node.type === 'link', size: node.data?.length ?? 0
    }
  }
  lstatSync = file => this.stat(this.node(file, false))
  statSync = file => this.stat(this.node(file))
  realpathSync = file => { this.node(file); return this.canonical(file) }
  existsSync = file => { try { this.node(file); return true } catch { return false } }
  accessSync = file => { if (file === this.failAccess) throw this.error('ENOENT', file) }
  mkdirSync = (file, options = {}) => {
    file = this.canonical(file, false)
    if (this.nodes.has(file)) {
      if (options.recursive && this.node(file).type === 'dir') return
      throw this.error('EEXIST', file)
    }
    if (options.recursive) this.mkdirSync(dirname(file), options)
    else this.node(dirname(file))
    this.nodes.set(file, { type: 'dir' }); this.writes.push(file)
  }
  writeFileSync = (file, data) => {
    this.node(dirname(file))
    this.nodes.set(this.canonical(file), { type: 'file', data: String(data) }); this.writes.push(file)
  }
  readFileSync = file => this.node(file).data
  copyFileSync = (src, dest) => this.writeFileSync(dest, this.readFileSync(src))
  readdirSync = dir => {
    dir = this.realpathSync(dir)
    return [...this.nodes.keys()].filter(file => file !== dir && dirname(file) === dir).map(file => file.slice(dir.length + 1))
  }
  symlinkSync = (target, file) => { this.node(dirname(file)); this.nodes.set(this.canonical(file, false), { type: 'link', target }) }
  cpSync = (src, dest) => {
    const node = this.node(src, false)
    if (node.type === 'link') this.symlinkSync(node.target, dest)
    else if (node.type === 'file') this.copyFileSync(src, dest)
    else {
      this.mkdirSync(dest, { recursive: true })
      for (const name of this.readdirSync(src)) this.cpSync(join(src, name), join(dest, name))
    }
  }
  rmSync = (file, { recursive = false, force = false } = {}) => {
    file = this.canonical(file, false)
    if (!this.nodes.has(file) && !force) throw this.error('ENOENT', file)
    const node = this.nodes.get(file)
    if (node?.type === 'dir' && !recursive) throw this.error('EISDIR', file)
    for (const key of this.nodes.keys()) {
      if (key === file || (recursive && node?.type === 'dir' && key.startsWith(file + sep))) this.nodes.delete(key)
    }
    this.writes.push(file)
  }
  chmodSync = (file, mode) => { this.node(file).mode = mode }
  renameSync = (src, dest) => { this.nodes.set(this.canonical(dest), this.node(src)); this.rmSync(src) }
}

const manifest = JSON.parse(fs.readFileSync(join(repo, 'package.json'), 'utf8'))
function harness({ arch = 'arm64', omitBuilt, fail, electronArch = arch, nativeArch = arch } = {}) {
  const io = new MemoryIO()
  const root = join(repo, 'scripts', 'virtual checkout with spaces')
  const outputDir = join(root, 'dist/dmg')
  const stage = join(outputDir, '.build-dmg')
  const app = join(stage, 'image/aIDE.app')
  const appRoot = join(app, 'Contents/Resources/app')
  const output = join(outputDir, `aIDE-${manifest.version}-${arch}.dmg`)
  const calls = []
  const put = (file, data = 'fixture') => { io.mkdirSync(dirname(file), { recursive: true }); io.writeFileSync(file, data) }
  put(join(root, 'package.json'), JSON.stringify(manifest))
  for (const file of ['pnpm-lock.yaml', 'resources/icon.icns', 'resources/icon.png', 'electron.vite.config.ts', 'src/secret.ts', '.git/config', '.aide/private']) put(join(root, file))
  const tools = join(root, 'installed-tools')
  put(join(tools, 'electron/package.json'), JSON.stringify({ version: '45.3.2' }))
  const electronApp = join(tools, 'electron/dist/Electron.app')
  for (const file of ['Contents/MacOS/Electron', 'Contents/Info.plist', 'Contents/Resources/default_app.asar']) put(join(electronApp, file))
  put(join(tools, 'rebuild/package.json'), JSON.stringify({ bin: { 'electron-rebuild': 'lib/cli.js' } }))
  put(join(tools, 'rebuild/lib/cli.js'))
  put(output, 'stale DMG')
  put(join(root, 'dist/unrelated.txt'), 'keep')
  put(join(outputDir, 'other-version.dmg'), 'keep too')
  const resolvePackage = (name, from) => {
    if (from === root) return join(tools, name === 'electron' ? 'electron/package.json' : 'rebuild/package.json')
    return join(from, 'node_modules', name, 'package.json')
  }
  const run = (exe, args, options) => {
    calls.push({ exe, args, ...options })
    if (fail?.(exe, args, options)) return { status: 17, stderr: 'fixture failure' }
    let stdout = ''
    if (exe.endsWith('/MacOS/Electron') && args[0] === '-p') stdout = JSON.stringify({ arch: electronArch, version: '45.3.2' })
    if (exe === 'pnpm' && args[0] === 'build') {
      for (const file of [...policy.mainEntries.map(name => `main/${name}.js`), 'main/chunks/shared.js', 'preload/index.js', 'renderer/index.html', 'renderer/assets/ui.css']) {
        if (file !== omitBuilt) put(join(root, 'out', file))
      }
    }
    if (exe === '/usr/bin/ditto') io.cpSync(args[0], args[1])
    if (exe === 'pnpm' && args.includes('install')) {
      // Model pnpm's internal production links/transitive files, not a fake flat copy.
      for (const name of [...Object.keys(manifest.dependencies), 'playwright-core']) {
        const pkgDir = join(appRoot, 'node_modules/.pnpm', name.replaceAll('/', '+'), 'node_modules', name)
        put(join(pkgDir, 'package.json'), JSON.stringify({ name }))
        put(join(pkgDir, 'runtime.js'))
        const link = join(appRoot, 'node_modules', name)
        io.mkdirSync(dirname(link), { recursive: true })
        io.symlinkSync(relative(dirname(link), pkgDir), link)
      }
      put(join(appRoot, 'node_modules/.pnpm/playwright-core/node_modules/playwright-core/lib/coreBundle.js'))
    }
    if (exe === process.execPath && args.includes('--module-dir')) {
      for (const name of policy.nativeModules) put(join(appRoot, 'node_modules', name, 'build/Release', `${name}.node`))
      put(join(appRoot, 'node_modules/node-pty/build/Release/spawn-helper'))
    }
    if (exe === '/usr/bin/lipo') stdout = nativeArch === 'x64' ? 'x86_64' : nativeArch
    if (exe === '/usr/bin/hdiutil') put(args.at(-1), 'new DMG')
    return { status: 0, stdout }
  }
  const options = { root, io, run, resolvePackage, platform: 'darwin', hostArch: arch, args: [], env: { PATH: '/fixture tools', KEEP: 'yes' }, log() {} }
  io.writes = []
  return { io, root, stage, output, outputDir, app, appRoot, calls, put, options }
}

test('manifest entry points and stable packaging policy', () => {
  assert.equal(manifest.scripts['build:dmg'], 'node scripts/build-dmg.mjs')
  assert.equal(manifest.scripts['test:dmg'], 'node --test scripts/build-dmg.test.mjs')
  assert.equal(policy.productName, 'aIDE')
  assert.equal(policy.bundleId, 'dev.aide.desktop')
  const config = fs.readFileSync(join(repo, 'electron.vite.config.ts'), 'utf8')
  for (const name of policy.mainEntries) assert.match(config, new RegExp(`\\b${name}:`))
  assert.equal(manifest.main, './out/main/index.js')
})

test('arguments/platform/Node validation occurs before any filesystem write or subprocess', async () => {
  const cases = [
    { platform: 'linux' }, { hostArch: 'ia32' }, { args: ['--arch', 'x64'] },
    { args: ['--arch=universal'] }, { args: ['--arch'] }, { args: ['--arch='] },
    { args: ['--wat'] }, { args: ['--arch=arm64', '--arch=arm64'] },
    { args: ['--arch=arm64', '--arch=x64'] }, { args: ['--', '--', '--arch=arm64'] },
    { args: ['--arch=arm64', '--'] }, { args: ['--', '--wat'] },
    { nodeVersion: '22.11.0' }
  ]
  for (const overrides of cases) {
    const h = harness()
    await assert.rejects(buildDmg({ ...h.options, ...overrides }))
    assert.deepEqual(h.io.writes, [])
    assert.deepEqual(h.calls, [])
  }
  assert.deepEqual(parseArgs([], 'darwin', 'x64'), { arch: 'x64' })
  assert.deepEqual(parseArgs(['--'], 'darwin', 'x64'), { arch: 'x64' })
  assert.deepEqual(parseArgs(['--arch=x64'], 'darwin', 'x64'), { arch: 'x64' })
  assert.deepEqual(parseArgs(['--', '--arch=arm64'], 'darwin', 'arm64'), { arch: 'arm64' })
  assert.deepEqual(parseArgs(['--', '--arch', 'x64'], 'darwin', 'x64'), { arch: 'x64' })
  assert.deepEqual(parseArgs(['--', '--help'], 'linux', 'x64'), { help: true })
  const h = harness()
  await buildDmg({ ...h.options, platform: 'linux', args: ['--help'] })
  assert.deepEqual(h.io.writes, [])
})

for (const arch of ['arm64', 'x64']) test(`successful ${arch} host orchestration, isolated production install, native handling and local signing`, async () => {
  const h = harness({ arch })
  h.options.args = ['--arch', arch]
  const output = await buildDmg(h.options)
  assert.equal(output, h.output)
  assert.equal(h.io.readFileSync(output), 'new DMG')
  assert.equal(h.io.existsSync(h.stage), false)
  assert.equal(h.io.readFileSync(join(h.root, 'dist/unrelated.txt')), 'keep')
  assert.equal(h.io.readFileSync(join(h.outputDir, 'other-version.dmg')), 'keep too')
  const install = h.calls.find(c => c.args.includes('install'))
  for (const arg of ['--prod', '--offline', '--frozen-lockfile', '--ignore-scripts', '--ignore-workspace', '--config.node-linker=isolated', '--config.package-import-method=copy', '--config.side-effects-cache=false']) assert.ok(install.args.includes(arg), arg)
  assert.equal(install.args[1], h.appRoot) // spaces remain one argv element
  const rebuild = h.calls.find(c => c.args.includes('--module-dir'))
  assert.equal(rebuild.cwd, h.appRoot)
  assert.equal(rebuild.args[rebuild.args.indexOf('--arch') + 1], arch)
  assert.equal(rebuild.args[rebuild.args.indexOf('--version') + 1], '45.3.2')
  assert.equal(rebuild.args.at(-1), 'better-sqlite3,node-pty')
  assert.ok(rebuild.args.includes('--force'))
  assert.ok(rebuild.args.includes('--build-from-source'))
  assert.equal(rebuild.env.npm_config_arch, arch)
  assert.equal(rebuild.env.npm_config_force_build, '1')
  const signatures = h.calls.filter(c => c.exe === '/usr/bin/codesign' && c.args.includes('--sign'))
  assert.equal(signatures.length, 4) // two native modules, helper, entire app
  for (const c of signatures) {
    assert.equal(c.args[c.args.indexOf('--sign') + 1], '-')
    assert.ok(c.args.includes('--timestamp=none'))
  }
  const plist = h.calls.filter(c => c.exe.endsWith('/PlistBuddy')).map(c => c.args[1])
  assert.ok(plist.includes(`Set :CFBundleVersion ${manifest.version}`))
  assert.ok(plist.includes('Set :CFBundleIdentifier dev.aide.desktop'))
  assert.ok(plist.includes('Set :CFBundleIconFile aide.icns'))
  const probe = h.calls.find(c => c.exe.endsWith('/MacOS/Electron') && c.args[0] === '-e')
  assert.equal(probe.env.ELECTRON_RUN_AS_NODE, '1')
  assert.ok(probe.args[1].includes("mcp('playwright-core/lib/coreBundle')"))
  assert.ok(probe.args[1].includes("req('node-pty').spawn"))
  for (const c of h.calls) assert.equal(c.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, '1')
  assert.deepEqual(h.calls.at(-1).args.slice(0, 8), ['create', '-volname', 'aIDE', '-srcfolder', join(h.stage, 'image'), '-ov', '-format', 'UDZO'])
})

test('staged contents preserve entire output and real production closure, excluding checkout files', async () => {
  const h = harness()
  const run = h.options.run
  h.options.run = (exe, args, options) => {
    if (exe === process.execPath && args.includes('--module-dir')) {
      assert.equal(h.io.existsSync(join(h.appRoot, 'pnpm-lock.yaml')), true)
    }
    if (exe === '/usr/bin/hdiutil') {
      const packaged = JSON.parse(h.io.readFileSync(join(h.appRoot, 'package.json')))
      assert.deepEqual(packaged.dependencies, manifest.dependencies)
      assert.equal(packaged.devDependencies, undefined)
      assert.equal(packaged.scripts, undefined)
      for (const file of ['out/main/chunks/shared.js', 'out/renderer/assets/ui.css', 'out/preload/index.js', 'resources/icon.png', ...policy.mainEntries.map(n => `out/main/${n}.js`)]) assert.ok(h.io.existsSync(join(h.appRoot, file)), file)
      for (const file of ['src', '.git', '.aide', 'pnpm-lock.yaml', 'node_modules/electron', 'node_modules/@electron/rebuild']) assert.equal(h.io.existsSync(join(h.appRoot, file)), false, file)
      assert.ok(h.io.existsSync(join(h.appRoot, 'node_modules/playwright-core/lib/coreBundle.js')))
      assert.equal(h.io.node(join(h.appRoot, 'node_modules/node-pty/build/Release/spawn-helper')).mode, 0o755)
      assert.equal(h.io.lstatSync(join(h.stage, 'image/Applications')).isSymbolicLink(), true)
      assertSelfContained(h.app, h.io)
    }
    return run(exe, args, options)
  }
  await buildDmg(h.options)
})

test('missing required resources, build entries and tools have named diagnostics and remove stale output', async () => {
  for (const file of ['pnpm-lock.yaml', 'resources/icon.icns', 'resources/icon.png', 'electron.vite.config.ts', 'installed-tools/electron/dist/Electron.app/Contents/MacOS/Electron', 'installed-tools/rebuild/lib/cli.js']) {
    const h = harness()
    h.io.rmSync(join(h.root, file))
    await assert.rejects(buildDmg(h.options), /validate prerequisites: Missing\/empty required file:/)
    assert.equal(h.io.existsSync(h.output), false)
    assert.equal(h.io.existsSync(h.stage), false)
    assert.equal(h.calls.some(c => c.args[0] === 'build'), false)
  }
  for (const omitBuilt of [...policy.mainEntries.map(n => `main/${n}.js`), 'preload/index.js', 'renderer/index.html']) {
    const h = harness({ omitBuilt })
    await assert.rejects(buildDmg(h.options), /build application .*Missing\/empty required file:/)
    assert.equal(h.io.existsSync(h.output), false)
    assert.equal(h.io.existsSync(h.stage), false)
  }
  const h = harness()
  h.io.failAccess = '/usr/bin/hdiutil'
  await assert.rejects(buildDmg(h.options), /Missing macOS prerequisite: \/usr\/bin\/hdiutil/)
})

test('each subprocess failure reports phase/status and cleans staging without a stale DMG', async () => {
  const failures = [
    ['validate prerequisites', (e, a) => e === 'pnpm' && a[0] === '--version'],
    ['validate prerequisites', e => e.endsWith('xcode-select')],
    ['validate prerequisites', (e, a) => e.endsWith('/MacOS/Electron') && a[0] === '-p'],
    ['build application', (e, a) => e === 'pnpm' && a[0] === 'build'],
    ['stage Electron', e => e.endsWith('/ditto')],
    ['stage Electron', (e, a) => a.includes('install')],
    ['rebuild native', (e, a) => a.includes('--module-dir')],
    ['rebuild native', e => e.endsWith('/lipo')],
    ['configure and ad-hoc', e => e.endsWith('/PlistBuddy')],
    ['configure and ad-hoc', (e, a) => e.endsWith('/codesign') && a.includes('--deep')],
    ['validate packaged runtime', (e, a) => e.endsWith('/MacOS/Electron') && a[0] === '-e'],
    ['create DMG', e => e.endsWith('/hdiutil')]
  ]
  for (const [phase, fail] of failures) {
    const h = harness({ fail })
    await assert.rejects(buildDmg(h.options), error => error.message.includes(phase) && error.message.includes('exit 17') && error.message.includes('fixture failure'))
    assert.equal(h.io.existsSync(h.output), false)
    assert.equal(h.io.existsSync(h.stage), false)
    assert.equal(h.io.readFileSync(join(h.outputDir, 'other-version.dmg')), 'keep too')
  }
  const h = harness()
  h.options.run = () => ({ status: null, error: new Error('spawn pnpm ENOENT') })
  await assert.rejects(buildDmg(h.options), /validate prerequisites: pnpm failed \(spawn pnpm ENOENT\)/)
})

test('Electron and native architecture mismatches fail rather than produce an unusable artifact', async () => {
  const h = harness({ electronArch: 'x64' })
  await assert.rejects(buildDmg(h.options), /Installed Electron mismatch: expected 45.3.2\/arm64/)
  assert.equal(h.calls.some(c => c.args[0] === 'build'), false)
  const native = harness({ nativeArch: 'x86_64' })
  await assert.rejects(buildDmg(native.options), /Native architecture mismatch/)
  assert.equal(native.io.existsSync(native.output), false)
})

test('missing native outputs/helper and escaping/missing production dependencies are rejected', async () => {
  for (const missing of ['helper', 'binary', 'dependency']) {
    const h = harness()
    const run = h.options.run
    h.options.run = (exe, args, options) => {
      const result = run(exe, args, options)
      if (missing === 'dependency' && args.includes('install')) {
        h.io.rmSync(join(h.appRoot, 'node_modules/ws'))
        h.io.symlinkSync(join(h.root, 'installed-tools'), join(h.appRoot, 'node_modules/ws'))
      }
      if (args.includes('--module-dir')) {
        if (missing === 'helper') h.io.rmSync(join(h.appRoot, 'node_modules/node-pty/build/Release/spawn-helper'))
        if (missing === 'binary') h.io.rmSync(join(h.appRoot, 'node_modules/better-sqlite3/build/Release/better-sqlite3.node'))
      }
      return result
    }
    await assert.rejects(buildDmg(h.options), /Missing\/empty required file:|No rebuilt \.node binary|Packaged symlink escapes/)
    assert.equal(h.io.existsSync(h.output), false)
    assert.equal(h.io.existsSync(h.stage), false)
  }
})

test('unsafe cleanup paths and concurrent/interrupted staging are refused without deleting other files', async () => {
  for (const target of ['dist', 'dist/dmg', 'dist/dmg/.build-dmg', `dist/dmg/aIDE-${manifest.version}-arm64.dmg`]) {
    const h = harness()
    const path = join(h.root, target)
    h.io.rmSync(path, { recursive: true, force: true })
    h.put(join(h.root, 'precious/keep'), 'safe')
    h.io.symlinkSync(join(h.root, 'precious'), path)
    h.io.writes = []
    await assert.rejects(buildDmg(h.options), /Refusing symlinked packaging path/)
    assert.deepEqual(h.io.writes, [])
    assert.equal(h.io.readFileSync(join(h.root, 'precious/keep')), 'safe')
  }
  const h = harness()
  h.put(join(h.stage, 'in-progress'), 'do not erase')
  await assert.rejects(buildDmg(h.options), /Cannot reserve.*If no build is running/)
  assert.equal(h.io.readFileSync(join(h.stage, 'in-progress')), 'do not erase')
  assert.equal(h.io.readFileSync(h.output), 'stale DMG') // competing invocation must not affect active build
})

test('defaultResolvePackage resolves installed packages even when exports omits ./package.json', () => {
  for (const name of ['electron', '@electron/rebuild', ...Object.keys(manifest.dependencies)]) {
    const pkgPath = defaultResolvePackage(name, repo)
    assert.equal(fs.statSync(pkgPath).isFile(), true, name)
    assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).name, name)
  }
  assert.throws(() => defaultResolvePackage('@nonexistent/pkg-for-dmg-test', repo), /Cannot find module/)
})

test('real filesystem containment: internal relative links work; escaping/dangling/cleanup links do not', () => {
  const fixture = fs.mkdtempSync(join(repo, 'scripts', '.dmg-test-'))
  try {
    const tree = join(fixture, 'application')
    fs.mkdirSync(tree)
    fs.mkdirSync(join(tree, 'closure'))
    fs.writeFileSync(join(tree, 'closure/runtime.js'), 'test fixture')
    fs.symlinkSync('closure', join(tree, 'internal'))
    assertSelfContained(tree)
    assertSafePath(fixture, join(fixture, 'safe-output', 'artifact.dmg'))
    for (const bad of [fixture, resolve(fixture, '../escape')]) assert.throws(() => assertSafePath(fixture, bad), /Unsafe owned path/)
    fs.symlinkSync('../outside', join(tree, 'escape'))
    fs.mkdirSync(join(fixture, 'outside'))
    assert.throws(() => assertSelfContained(tree), /symlink escapes/)
    assert.throws(() => assertSafePath(fixture, join(tree, 'escape', 'anything')), /symlinked packaging path/)
    fs.unlinkSync(join(tree, 'escape'))
    fs.symlinkSync('does-not-exist', join(tree, 'dangling'))
    assert.throws(() => assertSelfContained(tree), /ENOENT/)
    assert.throws(() => assertSafePath(fixture, join(tree, 'dangling')), /symlinked packaging path/)
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true })
  }
})
