// Local-only macOS packaging. No packager, signing identity lookup or publishing service.
import * as fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const policy = Object.freeze({
  productName: 'aIDE',
  bundleId: 'dev.aide.desktop',
  mainEntries: ['index', 'projectTools', 'browserTools', 'testTools', 'agentTools', 'agentGuard'],
  nativeModules: ['better-sqlite3', 'node-pty']
})
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const json = (io, file) => JSON.parse(io.readFileSync(file, 'utf8'))

export function parseArgs(args, platform, hostArch) {
  const effectiveArgs = args[0] === '--' ? args.slice(1) : args
  let arch
  for (let i = 0; i < effectiveArgs.length; i++) {
    const arg = effectiveArgs[i]
    if (arg === '--help' && effectiveArgs.length === 1) return { help: true }
    let value
    if (arg === '--arch') value = effectiveArgs[++i]
    else if (arg.startsWith('--arch=')) value = arg.slice(7)
    else throw new Error(`Unknown argument: ${arg}. Use --arch arm64|x64 or --help.`)
    if (arch !== undefined) throw new Error('Repeated/conflicting --arch overrides are not supported.')
    if (!['arm64', 'x64'].includes(value)) throw new Error(`Unsupported --arch: ${value ?? '(missing)'}. Only arm64/x64 host builds are supported.`)
    arch = value
  }
  if (platform !== 'darwin') throw new Error('DMG builds require macOS (darwin).')
  if (!['arm64', 'x64'].includes(hostArch)) throw new Error(`Unsupported executing Node architecture: ${hostArch}.`)
  if (arch && arch !== hostArch) throw new Error(`Cross-architecture builds are unsupported: Node is ${hostArch}, requested ${arch}. Use a matching Node/pnpm/Electron installation.`)
  return { arch: arch ?? hostArch }
}

// Check every component, including dangling symlinks. Never recursively delete through a link.
export function assertSafePath(root, target, io = fs) {
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || resolve(root, rel) !== target) {
    throw new Error(`Unsafe owned path: ${target}`)
  }
  let current = root
  for (const part of rel.split(sep)) {
    current = join(current, part)
    try {
      if (io.lstatSync(current).isSymbolicLink()) throw new Error(`Refusing symlinked packaging path: ${current}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

// pnpm's isolated store links must remain inside the staged application. Framework links
// inside Electron.app are intentional; the same containment rule is checked there too.
export function assertSelfContained(root, io = fs) {
  const base = io.realpathSync(root)
  function walk(dir) {
    for (const name of io.readdirSync(dir)) {
      const file = join(dir, name)
      const stat = io.lstatSync(file)
      if (stat.isSymbolicLink()) {
        const dest = io.realpathSync(file) // also rejects dangling links
        const rel = relative(base, dest)
        if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(base, rel) !== dest) {
          throw new Error(`Packaged symlink escapes application: ${file} -> ${dest}`)
        }
      } else if (stat.isDirectory()) walk(file)
    }
  }
  walk(root)
}

function requireFile(io, file) {
  try {
    if (io.statSync(file).isFile() && io.statSync(file).size > 0) return
  } catch { /* give a useful input name, not just ENOENT */ }
  throw new Error(`Missing/empty required file: ${file}`)
}

export function defaultResolvePackage(name, from) {
  const req = createRequire(join(from, 'package.json'))
  try {
    return req.resolve(`${name}/package.json`)
  } catch (error) {
    if (error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
  }
  for (const dir of req.resolve.paths(name) ?? []) {
    const candidate = join(dir, ...name.split('/'), 'package.json')
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* try next search path */ }
  }
  throw new Error(`Cannot resolve package ${name} from ${from}`)
}

function defaultRun(command, args, options) {
  return spawnSync(command, args, {
    cwd: options.cwd, env: options.env, encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  })
}

export async function buildDmg({
  root = defaultRoot, args = process.argv.slice(2), platform = process.platform,
  hostArch = process.arch, nodeVersion = process.versions.node, io = fs, run = defaultRun,
  resolvePackage = defaultResolvePackage, env = process.env, log = console.log
} = {}) {
  const parsed = parseArgs(args, platform, hostArch)
  if (parsed.help) {
    log('Usage: pnpm build:dmg [--arch arm64|x64]\nmacOS host architecture only; local ad-hoc signing, no notarization/publishing.')
    return
  }
  const [nodeMajor, nodeMinor] = nodeVersion.split('.').map(Number)
  if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 12)) throw new Error('DMG tooling requires Node >=22.12.0.')
  root = io.realpathSync(root)
  const { arch } = parsed
  const pkg = json(io, join(root, 'package.json'))
  // CFBundleVersion must be a numeric version, and filenames must not contain path syntax.
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error('package.json version must be a numeric major.minor.patch for CFBundleVersion.')
  if (pkg.main !== './out/main/index.js') throw new Error('Unexpected package main; update the DMG layout before packaging.')
  const outputDir = join(root, 'dist', 'dmg')
  const stage = join(outputDir, '.build-dmg')
  const filename = `${policy.productName}-${pkg.version}-${arch}.dmg`
  const output = join(outputDir, filename)
  for (const path of [outputDir, stage, output]) assertSafePath(root, path, io)
  io.mkdirSync(outputDir, { recursive: true })
  // Exclusive staging also acts as a lock. Never erase a concurrent/interrupted build.
  try { io.mkdirSync(stage) } catch (error) {
    throw new Error(`Cannot reserve ${stage}: ${error.message}. If no build is running, inspect/remove that staging directory and retry.`)
  }
  let phase = 'prepare output'
  const commandEnv = { ...env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' }
  const command = (exe, argv, { cwd = root, capture = false, extraEnv = {} } = {}) => {
    const result = run(exe, argv, { cwd, capture, env: { ...commandEnv, ...extraEnv } })
    if (result.error || result.status !== 0) {
      throw new Error(`${exe} failed (${result.error?.message ?? `exit ${result.status}${result.signal ? `, signal ${result.signal}` : ''}`})${result.stderr ? `\n${result.stderr.trim()}` : ''}`)
    }
    return (result.stdout ?? '').trim()
  }
  try {
    if (io.existsSync(output) && !io.lstatSync(output).isFile()) throw new Error(`Expected a regular output file: ${output}`)
    io.rmSync(output, { force: true }) // remove a stale success before any build/preflight can fail
    phase = 'validate prerequisites'
    for (const file of ['pnpm-lock.yaml', 'resources/icon.icns', 'resources/icon.png', 'electron.vite.config.ts']) {
      requireFile(io, join(root, file))
    }
    command('pnpm', ['--version'], { capture: true })
    command('/usr/bin/xcode-select', ['-p'], { capture: true })
    for (const tool of ['/usr/bin/ditto', '/usr/bin/hdiutil', '/usr/bin/codesign', '/usr/bin/lipo', '/usr/libexec/PlistBuddy']) {
      try { io.accessSync(tool, fs.constants.X_OK) } catch { throw new Error(`Missing macOS prerequisite: ${tool}`) }
    }
    const electronPackage = resolvePackage('electron', root)
    const electronRoot = dirname(electronPackage)
    const electronVersion = json(io, electronPackage).version
    const electronApp = join(electronRoot, 'dist', 'Electron.app')
    const electronExe = join(electronApp, 'Contents', 'MacOS', 'Electron')
    requireFile(io, electronExe)
    const rebuildPackage = resolvePackage('@electron/rebuild', root)
    const rebuildManifest = json(io, rebuildPackage)
    const rebuildBin = typeof rebuildManifest.bin === 'string' ? rebuildManifest.bin : rebuildManifest.bin?.['electron-rebuild']
    if (!rebuildBin) throw new Error('Installed @electron/rebuild has no electron-rebuild entry point. Run pnpm install --frozen-lockfile.')
    const rebuildCli = resolve(dirname(rebuildPackage), rebuildBin)
    requireFile(io, rebuildCli)
    const actual = command(electronExe, ['-p', 'JSON.stringify({arch:process.arch,version:process.versions.electron})'], {
      capture: true, extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
    })
    const target = JSON.parse(actual)
    if (target.arch !== arch || target.version !== electronVersion) {
      throw new Error(`Installed Electron mismatch: expected ${electronVersion}/${arch}, got ${target.version}/${target.arch}. Reinstall Electron for the executing Node architecture.`)
    }

    phase = 'build application (pnpm build)'
    command('pnpm', ['build'])
    const built = join(root, 'out')
    for (const entry of policy.mainEntries) requireFile(io, join(built, 'main', `${entry}.js`))
    for (const file of ['preload/index.js', 'renderer/index.html']) requireFile(io, join(built, file))
    assertSelfContained(built, io)

    phase = 'stage Electron and production dependencies'
    const image = join(stage, 'image')
    io.mkdirSync(image)
    const app = join(image, `${policy.productName}.app`)
    command('/usr/bin/ditto', [electronApp, app])
    const resources = join(app, 'Contents', 'Resources')
    io.rmSync(join(resources, 'default_app.asar'), { force: true })
    const appRoot = join(resources, 'app') // intentionally unpacked: native modules and tool scripts are real files
    io.mkdirSync(appRoot)
    // Use the unmodified manifest/lock for frozen resolution; scripts never run during install.
    for (const file of ['package.json', 'pnpm-lock.yaml']) io.copyFileSync(join(root, file), join(appRoot, file))
    command('pnpm', [
      '--dir', appRoot, 'install', '--prod', '--offline', '--frozen-lockfile', '--ignore-scripts',
      '--ignore-workspace', '--config.node-linker=isolated', '--config.package-import-method=copy',
      '--config.side-effects-cache=false', '--config.manage-package-manager-versions=false'
    ])
    // No source, dev dependencies, caches or repository files enter the application.
    // Keep pnpm-lock.yaml until after @electron/rebuild so its project-root search stops at appRoot.
    io.writeFileSync(join(appRoot, 'package.json'), JSON.stringify({
      name: pkg.name, productName: policy.productName, version: pkg.version,
      description: pkg.description, main: pkg.main, dependencies: pkg.dependencies
    }, null, 2) + '\n')
    io.cpSync(built, join(appRoot, 'out'), { recursive: true, verbatimSymlinks: true })
    io.mkdirSync(join(appRoot, 'resources'))
    io.copyFileSync(join(root, 'resources/icon.png'), join(appRoot, 'resources/icon.png'))
    io.copyFileSync(join(root, 'resources/icon.icns'), join(resources, 'aide.icns'))
    assertSelfContained(appRoot, io)
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      const installed = io.realpathSync(resolvePackage(name, appRoot))
      const rel = relative(io.realpathSync(appRoot), installed)
      if (rel === '..' || rel.startsWith(`..${sep}`)) throw new Error(`Production dependency resolves outside staging: ${name}`)
    }

    phase = 'rebuild native modules in staging'
    command(process.execPath, [
      rebuildCli, '--module-dir', appRoot, '--version', electronVersion, '--arch', arch,
      '--force', '--build-from-source', '--only', policy.nativeModules.join(',')
    ], { cwd: appRoot, extraEnv: { npm_config_arch: arch, npm_config_target_arch: arch, npm_config_force_build: '1' } })
    io.rmSync(join(appRoot, 'pnpm-lock.yaml'))
    const nativeDirs = policy.nativeModules.map(name => dirname(resolvePackage(name, appRoot)))
    const helper = join(nativeDirs[1], 'build', 'Release', 'spawn-helper')
    requireFile(io, helper)
    io.chmodSync(helper, 0o755)
    const natives = []
    function collect(dir) {
      for (const name of io.readdirSync(dir)) {
        const file = join(dir, name)
        const stat = io.lstatSync(file)
        if (stat.isDirectory()) collect(file)
        else if (stat.isFile() && name.endsWith('.node')) natives.push(file)
      }
    }
    for (const dir of nativeDirs) {
      const release = join(dir, 'build', 'Release')
      const start = natives.length
      collect(release)
      if (natives.length === start) throw new Error(`No rebuilt .node binary found in ${release}`)
    }
    for (const binary of [...natives, helper]) {
      const arches = command('/usr/bin/lipo', ['-archs', binary], { capture: true }).split(/\s+/)
      if (!arches.includes(arch === 'x64' ? 'x86_64' : 'arm64')) throw new Error(`Native architecture mismatch (${arch}): ${binary}`)
      command('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', binary])
    }

    phase = 'configure and ad-hoc sign app'
    const plist = join(app, 'Contents', 'Info.plist')
    for (const [key, value] of Object.entries({
      CFBundleName: policy.productName, CFBundleDisplayName: policy.productName,
      CFBundleIdentifier: policy.bundleId, CFBundleVersion: pkg.version,
      CFBundleShortVersionString: pkg.version, CFBundleIconFile: 'aide.icns'
    })) command('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist])
    // Keep Electron's helper/framework structure and RunAsNode capability; do not change fuses.
    assertSelfContained(app, io)
    command('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app])
    command('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])

    phase = 'validate packaged runtime'
    const packagedElectron = join(app, 'Contents', 'MacOS', 'Electron')
    // No browser launch/download, agents, credentials or user database in this probe.
    command(packagedElectron, ['-e', `
      const assert = require('node:assert/strict');
      const { createRequire } = require('node:module');
      const req = createRequire(process.argv[1]);
      assert.equal(process.arch, process.argv[2]);
      assert.equal(process.versions.electron, process.argv[3]);
      const db = new (req('better-sqlite3'))(':memory:');
      assert.equal(db.prepare('SELECT 1 AS n').get().n, 1); db.close();
      const mcp = createRequire(req.resolve('@playwright/mcp/package.json'));
      mcp('playwright-core'); mcp('playwright-core/lib/coreBundle'); mcp('playwright-core/lib/utilsBundle');
      req('libsodium-wrappers-sumo');
      const timer = setTimeout(() => { console.error('PTY smoke test timed out'); process.exit(1); }, 10000);
      const pty = req('node-pty').spawn('/bin/sh', ['-c', 'exit 0'], { cwd: process.cwd(), env: { PATH: '/usr/bin:/bin' } });
      pty.onExit(({exitCode}) => { clearTimeout(timer); process.exit(exitCode === 0 ? 0 : 1); });
    `, join(appRoot, 'package.json'), arch, electronVersion], {
      cwd: appRoot, extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
    })
    io.symlinkSync('/Applications', join(image, 'Applications'))
    phase = 'create DMG'
    const pending = join(stage, filename)
    command('/usr/bin/hdiutil', ['create', '-volname', policy.productName, '-srcfolder', image, '-ov', '-format', 'UDZO', pending])
    requireFile(io, pending)
    assertSafePath(root, output, io)
    io.renameSync(pending, output)
    log(`Created ${output}\nLocal ad-hoc signature only; not notarized or distribution-ready.`)
    return output
  } catch (error) {
    throw new Error(`DMG build failed during ${phase}: ${error.message}`, { cause: error })
  } finally {
    assertSafePath(root, stage, io)
    io.rmSync(stage, { recursive: true, force: true })
  }
}

// Importing this file is side-effect free (tests inject subprocesses and fixture IO).
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  buildDmg().catch(error => { console.error(error.message); process.exitCode = 1 })
}
