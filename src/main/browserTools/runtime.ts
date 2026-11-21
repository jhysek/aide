import { spawn } from 'node:child_process'
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_TOOLS_EXECUTABLE_ENV,
  BROWSER_TOOLS_OUTPUT_DIR_ENV
} from '@shared/browserTools'

export interface BrowserPage {
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeout?: number }): Promise<unknown>
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>
  waitForTimeout(timeout: number): Promise<void>
  title(): Promise<string>
  url(): string
  evaluate<T>(fn: () => T): Promise<T>
  screenshot(options: { path: string; fullPage?: boolean; type?: 'png' }): Promise<Buffer>
  on(event: 'pageerror', listener: (err: Error) => void): void
  on(event: 'console', listener: (msg: { type(): string; text(): string }) => void): void
}

export interface BrowserContextLike {
  newPage(): Promise<BrowserPage>
  close(): Promise<void>
}

export interface BrowserLike {
  newContext(options?: { viewport?: { width: number; height: number } | null }): Promise<BrowserContextLike>
  close(): Promise<void>
}

export interface BrowserExecutableInfo {
  executablePath: string
  source: 'env' | 'playwright-headless-shell' | 'playwright-chromium' | 'system'
  label: string
}

export interface RegistryExecutable {
  name: string
  revision?: string
  executablePath(): string | undefined
}

export interface PlaywrightRuntimeDeps {
  registry: {
    findExecutable(name: string): RegistryExecutable | undefined
    install(executables: RegistryExecutable[], opts?: { gc?: boolean }): Promise<void>
    validateHostRequirementsForExecutablesIfNeeded(executables: RegistryExecutable[], sdkLanguage: string): Promise<void>
  }
  defaultCacheDirectory(): string
  chromium: {
    launch(options?: Record<string, unknown>): Promise<BrowserLike>
  }
  inprocessChromium?: {
    launch(options?: Record<string, unknown>): Promise<BrowserLike>
  }
  decorateMCPCommand?(command: unknown): void
  program?: {
    version(v: string): unknown
    name(n: string): unknown
    parseAsync(argv: string[]): Promise<unknown>
  }
  mcpVersion?: string
}

const CHROMIUM_CHANNELS = [
  'chrome',
  'chrome-beta',
  'chrome-dev',
  'chrome-canary',
  'msedge',
  'msedge-beta',
  'msedge-dev',
  'msedge-canary'
] as const

const PLATFORM_EXTRA_PATHS: Partial<Record<NodeJS.Platform, { label: string; path: string }[]>> = {
  darwin: [{ label: 'chromium-app', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' }],
  linux: [
    { label: 'chromium', path: '/usr/bin/chromium' },
    { label: 'chromium-browser', path: '/usr/bin/chromium-browser' },
    { label: 'google-chrome', path: '/usr/bin/google-chrome' },
    { label: 'snap-chromium', path: '/snap/bin/chromium' }
  ]
}

let cachedDeps: PlaywrightRuntimeDeps | null = null

export function loadPlaywrightRuntime(): PlaywrightRuntimeDeps {
  if (cachedDeps) return cachedDeps
  const req = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
  const mcpPkgJson = req.resolve('@playwright/mcp/package.json')
  const mcpReq = createRequire(mcpPkgJson)
  const mcpPkg = mcpReq('./package.json') as { version?: string }
  const coreBundle = mcpReq('playwright-core/lib/coreBundle') as {
    registry: {
      registry: PlaywrightRuntimeDeps['registry']
      defaultCacheDirectory: () => string
    }
    inprocess: {
      playwright: {
        chromium: NonNullable<PlaywrightRuntimeDeps['inprocessChromium']>
      }
    }
    tools: {
      decorateMCPCommand: NonNullable<PlaywrightRuntimeDeps['decorateMCPCommand']>
    }
  }
  const utilsBundle = mcpReq('playwright-core/lib/utilsBundle') as {
    program: NonNullable<PlaywrightRuntimeDeps['program']>
  }
  const pw = mcpReq('playwright-core') as {
    chromium: PlaywrightRuntimeDeps['chromium']
  }

  cachedDeps = {
    registry: coreBundle.registry.registry,
    defaultCacheDirectory: coreBundle.registry.defaultCacheDirectory,
    chromium: pw.chromium,
    inprocessChromium: coreBundle.inprocess.playwright.chromium,
    decorateMCPCommand: coreBundle.tools.decorateMCPCommand,
    program: utilsBundle.program,
    mcpVersion: mcpPkg.version ?? '0.0.0'
  }
  return cachedDeps
}

export function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Fast filesystem-only lookup of a supported Chromium-family executable. Never downloads or spawns a browser. */
export function findInstalledBrowserExecutable(
  deps: Pick<PlaywrightRuntimeDeps, 'registry'> = loadPlaywrightRuntime(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): BrowserExecutableInfo | null {
  const override = env[BROWSER_TOOLS_EXECUTABLE_ENV]?.trim()
  if (override) {
    return isExecutableFile(override)
      ? { executablePath: override, source: 'env', label: BROWSER_TOOLS_EXECUTABLE_ENV }
      : null
  }

  const pwHeadless = deps.registry.findExecutable('chromium-headless-shell')?.executablePath()
  if (pwHeadless && isExecutableFile(pwHeadless)) {
    return { executablePath: pwHeadless, source: 'playwright-headless-shell', label: 'chromium-headless-shell' }
  }

  const pwChromium = deps.registry.findExecutable('chromium')?.executablePath()
  if (pwChromium && isExecutableFile(pwChromium)) {
    return { executablePath: pwChromium, source: 'playwright-chromium', label: 'chromium' }
  }

  for (const channel of CHROMIUM_CHANNELS) {
    const candidate = deps.registry.findExecutable(channel)?.executablePath()
    if (candidate && isExecutableFile(candidate)) {
      return { executablePath: candidate, source: 'system', label: channel }
    }
  }

  for (const extra of PLATFORM_EXTRA_PATHS[platform] ?? []) {
    if (isExecutableFile(extra.path)) {
      return { executablePath: extra.path, source: 'system', label: extra.label }
    }
  }

  return null
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function withInstallLock<T>(lockDir: string, fn: () => Promise<T>): Promise<T> {
  let dir = lockDir
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    dir = tmpdir()
  }
  let lockPath = join(dir, 'aide-playwright-install.lock')
  const deadline = Date.now() + 180_000
  let fd: number | null = null
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx')
      writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (fd !== null) {
        try { closeSync(fd) } catch { /* ignore */ }
        try { unlinkSync(lockPath) } catch { /* ignore */ }
        fd = null
      }
      // mkdir succeeds for an existing cache directory even when it is read-only or
      // sandboxed. Fall back when creating the lock is denied too, without skipping locking.
      if (['EACCES', 'EPERM', 'EROFS'].includes(code ?? '') && dir !== tmpdir()) {
        dir = tmpdir()
        lockPath = join(dir, 'aide-playwright-install.lock')
        continue
      }
      if (code !== 'EEXIST') throw err
      let stale = false
      try {
        const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number; ts?: number }
        const age = Date.now() - (raw.ts ?? 0)
        if (age > 600_000 || (typeof raw.pid === 'number' && !isProcessAlive(raw.pid))) stale = true
      } catch {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 600_000) stale = true
        } catch { /* disappeared */ }
      }
      if (stale) {
        try { unlinkSync(lockPath) } catch { /* raced */ }
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for concurrent Playwright browser installation lock (${lockPath}).`)
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  try {
    return await fn()
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
    try { unlinkSync(lockPath) } catch { /* ignore */ }
  }
}

export function browserInstallRemediation(cause: string, scriptPath?: string): string {
  const manualInstall = scriptPath
    ? `ELECTRON_RUN_AS_NODE=1 "${process.execPath}" "${scriptPath}" install-browser`
    : 'npx playwright install chromium-headless-shell'
  return [
    `Headless browser unavailable: ${cause}.`,
    `Fix: install Google Chrome or Chromium, run \`${manualInstall}\` (with network access), or set \`${BROWSER_TOOLS_EXECUTABLE_ENV}\` to a valid Chrome/Chromium executable.`
  ].join(' ')
}

/**
 * Redirects stdout and console logging to stderr while running Playwright's installer so
 * progress output never corrupts MCP JSON-RPC stdout or CLI JSON stdout.
 */
async function withStdoutRedirectedToStderr<T>(fn: () => Promise<T>): Promise<T> {
  const origStdoutWrite = process.stdout.write.bind(process.stdout)
  const origConsoleLog = console.log
  const origConsoleInfo = console.info
  const origConsoleDebug = console.debug
  const prevExitCode = process.exitCode
  process.stdout.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
    if (typeof encoding === 'function') return process.stderr.write(chunk, encoding)
    return process.stderr.write(chunk, encoding, cb)
  }) as typeof process.stdout.write
  console.log = console.error
  console.info = console.error
  console.debug = console.error
  try {
    return await fn()
  } finally {
    process.stdout.write = origStdoutWrite
    console.log = origConsoleLog
    console.info = origConsoleInfo
    console.debug = origConsoleDebug
    process.exitCode = prevExitCode
  }
}

async function runInstallSubprocess(scriptPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath, 'install-browser', '--locked'], {
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      process.stderr.write(chunk)
      output = (output + text).slice(-4000)
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    const killChild = () => {
      if (child.exitCode === null && !child.killed) {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
      }
    }
    process.once('SIGTERM', killChild)
    process.once('SIGINT', killChild)
    child.on('error', (err) => {
      process.off('SIGTERM', killChild)
      process.off('SIGINT', killChild)
      rejectPromise(err)
    })
    child.on('close', (code, signal) => {
      process.off('SIGTERM', killChild)
      process.off('SIGINT', killChild)
      if (code === 0) {
        resolvePromise()
        return
      }
      const tail = output.trim().split('\n').slice(-4).join(' | ')
      rejectPromise(new Error(tail || `install-browser exited with ${signal ?? code}`))
    })
  })
}

/**
 * Resolves an available Chrome/Chromium executable, or performs a controlled first-use install
 * of Playwright's matching headless Chromium binary when none is installed.
 */
export async function ensureBrowserExecutable(opts: {
  deps?: PlaywrightRuntimeDeps
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  forceInstall?: boolean
  skipLock?: boolean
  scriptPath?: string
} = {}): Promise<BrowserExecutableInfo> {
  const deps = opts.deps ?? loadPlaywrightRuntime()
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform

  const override = env[BROWSER_TOOLS_EXECUTABLE_ENV]?.trim()
  if (override) {
    if (isExecutableFile(override)) {
      return { executablePath: override, source: 'env', label: BROWSER_TOOLS_EXECUTABLE_ENV }
    }
    throw new Error(
      browserInstallRemediation(
        `${BROWSER_TOOLS_EXECUTABLE_ENV} points to a missing or non-executable file (${override})`,
        opts.scriptPath
      )
    )
  }

  if (!opts.forceInstall) {
    const existing = findInstalledBrowserExecutable(deps, env, platform)
    if (existing) return existing
  }

  const target =
    deps.registry.findExecutable('chromium-headless-shell') ??
    deps.registry.findExecutable('chromium')
  if (!target) {
    throw new Error(
      browserInstallRemediation(
        'Playwright registry has no chromium-headless-shell or chromium descriptor for this platform',
        opts.scriptPath
      )
    )
  }

  const cacheDir = (() => {
    try { return deps.defaultCacheDirectory() } catch { return tmpdir() }
  })()

  const runInstall = async () => {
    if (!opts.forceInstall) {
      const raced = findInstalledBrowserExecutable(deps, env, platform)
      if (raced) return raced
    }
    try {
      if (!opts.deps && !opts.forceInstall && opts.scriptPath && existsSync(opts.scriptPath)) {
        await runInstallSubprocess(opts.scriptPath, env)
      } else {
        await withStdoutRedirectedToStderr(async () => {
          await deps.registry.install([target], { gc: false })
          if (platform === 'linux') {
            await deps.registry.validateHostRequirementsForExecutablesIfNeeded([target], 'javascript').catch((e) => {
              throw new Error(`missing Linux host dependencies: ${e instanceof Error ? e.message : String(e)}`)
            })
          }
        })
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(
        browserInstallRemediation(
          `no supported Chrome/Chromium was found and installing Playwright ${target.name} (${target.revision ?? 'bundled'}) failed (${detail})`,
          opts.scriptPath
        )
      )
    }
    const installedPath = target.executablePath()
    if (!installedPath || !isExecutableFile(installedPath)) {
      throw new Error(
        browserInstallRemediation(
          `Playwright ${target.name} installation finished without a usable executable at ${installedPath ?? '(unknown)'}`,
          opts.scriptPath
        )
      )
    }
    return {
      executablePath: installedPath,
      source: target.name === 'chromium-headless-shell' ? 'playwright-headless-shell' : 'playwright-chromium',
      label: target.name
    } satisfies BrowserExecutableInfo
  }

  return opts.skipLock ? await runInstall() : await withInstallLock(cacheDir, runInstall)
}

export interface ScreenshotCliArgs {
  url: string
  viewport: { width: number; height: number }
  out?: string
  fullPage: boolean
  waitMs?: number
  waitFor?: string
}

export function parseViewport(raw: string): { width: number; height: number } {
  const m = raw.trim().match(/^(\d+)[xX,](\d+)$/)
  if (!m) throw new Error(`Invalid viewport "${raw}". Expected <width>x<height>, e.g. 360x800 or 1280x800.`)
  const width = Number(m[1])
  const height = Number(m[2])
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || width > 10_000 || height < 1 || height > 10_000) {
    throw new Error(`Invalid viewport dimensions "${raw}". Width and height must be integers between 1 and 10000.`)
  }
  return { width, height }
}

export function parseScreenshotArgs(args: string[]): ScreenshotCliArgs {
  let url: string | undefined
  let viewport: { width: number; height: number } = { ...BROWSER_DEFAULT_VIEWPORT }
  let out: string | undefined
  let fullPage = false
  let waitMs: number | undefined
  let waitFor: string | undefined

  const nextVal = (i: number, flag: string): string => {
    if (i + 1 >= args.length) throw new Error(`Missing value for ${flag}.`)
    return args[i + 1]
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--url') {
      url = nextVal(i++, arg)
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length)
    } else if (arg === '--viewport' || arg === '--viewport-size') {
      viewport = parseViewport(nextVal(i++, arg))
    } else if (arg.startsWith('--viewport=')) {
      viewport = parseViewport(arg.slice('--viewport='.length))
    } else if (arg.startsWith('--viewport-size=')) {
      viewport = parseViewport(arg.slice('--viewport-size='.length))
    } else if (arg === '--out' || arg === '-o') {
      out = nextVal(i++, arg)
    } else if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length)
    } else if (arg === '--full-page') {
      fullPage = true
    } else if (arg === '--wait-ms') {
      const n = Number(nextVal(i++, arg))
      if (!Number.isFinite(n) || n < 0 || n > 30_000) throw new Error('--wait-ms must be between 0 and 30000.')
      waitMs = n
    } else if (arg === '--wait-for') {
      waitFor = nextVal(i++, arg)
    } else if (!arg.startsWith('-') && !url) {
      url = arg
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  if (!url) throw new Error('Missing URL. Pass --url <http(s)://...> or a positional URL.')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`Invalid URL: ${url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only http:// and https:// URLs are supported.`)
  }
  return { url: parsed.toString(), viewport, out, fullPage, waitMs, waitFor }
}

export function resolveScreenshotOutputPath(outputDir: string, viewport: { width: number; height: number }, out?: string): string {
  const defaultName = `page-${viewport.width}x${viewport.height}-${Date.now()}-${process.pid}.png`
  if (!out?.trim()) return join(outputDir, defaultName)
  const trimmed = out.trim()
  if (isAbsolute(trimmed)) return trimmed
  const resolved = resolve(outputDir, trimmed)
  const base = resolve(outputDir)
  if (resolved !== base && !resolved.startsWith(base + (process.platform === 'win32' ? '\\' : '/'))) {
    throw new Error(`Relative --out path must stay inside outputDir (${outputDir}): ${out}`)
  }
  return resolved
}

export interface ScreenshotCliResult {
  ok: true
  url: string
  title: string
  viewport: { width: number; height: number }
  screenshot: string
  scrollWidth: number
  innerWidth: number
  consoleErrors: string[]
  pageErrors: string[]
  browserSource: BrowserExecutableInfo['source']
}

/** Runs the CLI fallback (`screenshot`) using the bundled Playwright runtime and browser resolver. */
export async function runScreenshotCli(
  rawArgs: string[],
  opts: { deps?: PlaywrightRuntimeDeps; env?: NodeJS.ProcessEnv; scriptPath?: string } = {}
): Promise<ScreenshotCliResult> {
  const deps = opts.deps ?? loadPlaywrightRuntime()
  const env = opts.env ?? process.env
  const parsed = parseScreenshotArgs(rawArgs)

  let tempOutputDir: string | null = null
  const outputDir = env[BROWSER_TOOLS_OUTPUT_DIR_ENV]?.trim() || (() => {
    tempOutputDir = join(tmpdir(), `aide-browser-cli-${process.pid}-${Date.now()}`)
    mkdirSync(tempOutputDir, { mode: 0o700, recursive: true })
    return tempOutputDir
  })()
  mkdirSync(outputDir, { mode: 0o700, recursive: true })

  const outPath = resolveScreenshotOutputPath(outputDir, parsed.viewport, parsed.out)
  mkdirSync(dirname(outPath), { recursive: true })

  const exe = await ensureBrowserExecutable({ deps: opts.deps, env, scriptPath: opts.scriptPath })
  const browser = await deps.chromium.launch({
    headless: true,
    executablePath: exe.executablePath
  })
  try {
    const context = await browser.newContext({ viewport: parsed.viewport })
    try {
      const page = await context.newPage()
      const consoleErrors: string[] = []
      const pageErrors: string[] = []
      page.on('console', (msg) => {
        if (msg.type() === 'error' && consoleErrors.length < 20) consoleErrors.push(msg.text())
      })
      page.on('pageerror', (err) => {
        if (pageErrors.length < 20) pageErrors.push(err.message)
      })
      await page.goto(parsed.url, { waitUntil: 'load', timeout: 30_000 })
      if (parsed.waitFor) await page.waitForSelector(parsed.waitFor, { timeout: 15_000 })
      if (parsed.waitMs) await page.waitForTimeout(parsed.waitMs)
      await page.screenshot({ path: outPath, fullPage: parsed.fullPage, type: 'png' })
      const dims = await page.evaluate(() => {
        const g = globalThis as unknown as {
          document?: { documentElement?: { scrollWidth?: number } }
          window?: { innerWidth?: number }
        }
        const innerWidth = g.window?.innerWidth ?? 0
        return {
          scrollWidth: g.document?.documentElement?.scrollWidth ?? innerWidth,
          innerWidth
        }
      })
      return {
        ok: true,
        url: page.url(),
        title: await page.title(),
        viewport: parsed.viewport,
        screenshot: outPath,
        scrollWidth: dims.scrollWidth,
        innerWidth: dims.innerWidth,
        consoleErrors,
        pageErrors,
        browserSource: exe.source
      }
    } finally {
      await context.close().catch(() => {})
    }
  } finally {
    await browser.close().catch(() => {})
    if (tempOutputDir && dirname(outPath) !== tempOutputDir) {
      rmSync(tempOutputDir, { recursive: true, force: true })
    }
  }
}

/** Starts the official Playwright MCP server over stdio with headless, isolated, and lazy browser resolution. */
export async function runMcpServer(
  rawArgs: string[],
  opts: { deps?: PlaywrightRuntimeDeps; env?: NodeJS.ProcessEnv; scriptPath?: string } = {}
): Promise<void> {
  const deps = opts.deps ?? loadPlaywrightRuntime()
  const env = opts.env ?? process.env

  let ownedOutputDir: string | null = null
  const outputDir = env[BROWSER_TOOLS_OUTPUT_DIR_ENV]?.trim() || (() => {
    ownedOutputDir = join(tmpdir(), `aide-browser-mcp-${process.pid}-${Date.now()}`)
    mkdirSync(ownedOutputDir, { mode: 0o700, recursive: true })
    return ownedOutputDir
  })()
  mkdirSync(outputDir, { mode: 0o700, recursive: true })

  const cleanupOwned = () => {
    if (ownedOutputDir) {
      rmSync(ownedOutputDir, { recursive: true, force: true })
      ownedOutputDir = null
    }
  }
  process.on('exit', cleanupOwned)

  // Fast synchronous check avoids launching or downloading at MCP startup; if absent,
  // install/resolve happens lazily on the first tool call inside inprocess.playwright.chromium.launch.
  const installed = findInstalledBrowserExecutable(deps, env)

  const inprocessChromium = deps.inprocessChromium
  if (inprocessChromium) {
    const origLaunch = inprocessChromium.launch.bind(inprocessChromium)
    let resolvedPromise: Promise<BrowserExecutableInfo> | null = null
    inprocessChromium.launch = async (launchOpts: Record<string, unknown> = {}) => {
      if (typeof launchOpts.executablePath === 'string' && launchOpts.executablePath) {
        return origLaunch({ ...launchOpts, channel: undefined })
      }
      resolvedPromise ??= ensureBrowserExecutable({ deps: opts.deps, env, scriptPath: opts.scriptPath }).catch((err) => {
        resolvedPromise = null
        throw err
      })
      const exe = await resolvedPromise
      return origLaunch({ ...launchOpts, channel: undefined, executablePath: exe.executablePath })
    }
  }

  const program = deps.program!
  program.version(`Version ${deps.mcpVersion ?? '0.0.0'}`)
  program.name('aide-browser')
  deps.decorateMCPCommand!(program)

  const hasFlag = (name: string) => rawArgs.some((a) => a === name || a.startsWith(`${name}=`))
  const defaultArgs: string[] = [
    '--browser', 'chromium',
    '--headless',
    '--isolated',
    '--viewport-size', `${BROWSER_DEFAULT_VIEWPORT.width}x${BROWSER_DEFAULT_VIEWPORT.height}`
  ]
  if (!hasFlag('--output-dir')) defaultArgs.push('--output-dir', outputDir)
  if (installed && !hasFlag('--executable-path')) defaultArgs.push('--executable-path', installed.executablePath)

  await program.parseAsync(['node', 'aide-browser', ...defaultArgs, ...rawArgs])
}
