import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Project, Task } from '../src/shared/types'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'
import { BROWSER_TOOLS_EXECUTABLE_ENV, BROWSER_TOOLS_OUTPUT_DIR_ENV, BROWSER_TOOLS_SERVER } from '../src/shared/browserTools'

vi.mock('../src/main/events', () => ({
  emit: {
    taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(),
    chatChanged: vi.fn(), chatCleared: vi.fn(), chatConversationChanged: vi.fn(), chatConversationRemoved: vi.fn()
  }
}))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/projectTools/script', () => ({ projectToolsScript: vi.fn(() => '/app/out/main/projectTools.js') }))
vi.mock('../src/main/browserTools/script', () => ({ browserToolsScript: vi.fn(() => '/app/out/main/browserTools.js') }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { writeSetting } from '../src/main/openrouter/settings'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { cancelTask, isRunning, startTask } from '../src/main/orchestration/pipeline'
import { sendChat } from '../src/main/chat/service'
import { generateTitle, awaitTitle } from '../src/main/orchestration/titles'
import { browserToolsScript } from '../src/main/browserTools/script'
import {
  ensureBrowserExecutable,
  findInstalledBrowserExecutable,
  parseScreenshotArgs,
  parseViewport,
  resolveScreenshotOutputPath,
  type PlaywrightRuntimeDeps
} from '../src/main/browserTools/runtime'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const initRepo = (path: string) => {
  mkdirSync(path, { recursive: true })
  sh(path, 'init', '-q', '-b', 'main')
  sh(path, 'config', 'user.email', 't@example.com')
  sh(path, 'config', 'user.name', 'T')
  writeFileSync(join(path, 'README.md'), '# r\n')
  sh(path, 'add', '-A')
  sh(path, 'commit', '-q', '-m', 'init')
}
const ok = (structured: unknown, finalText = '', sessionId = 's'): AgentResult => ({
  exitCode: 0,
  sessionId,
  finalText,
  structured,
  isError: false,
  cancelled: false
})

let dir: string
let root: string
let project: Project
let calls: { provider: string; opts: AgentRunOptions; browserOutputDir: string | null }[]

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(browserToolsScript).mockReturnValue('/app/out/main/browserTools.js')
  dir = mkdtempSync(join(tmpdir(), 'aide-browser-pipe-'))
  initDb(join(dir, 'data'))
  initAttachments(join(dir, 'attachments'))
  root = join(dir, 'repo')
  initRepo(root)
  project = repo.createProject('app', root)
  calls = []
})

afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

async function settle(taskIds: string[]): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (taskIds.every((id) => !isRunning(id))) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('pipeline did not finish')
}

function mockPipelineAdapters(
  handler?: (provider: string, opts: AgentRunOptions, event: (e: AgentEvent) => void) => AgentResult | Promise<AgentResult>
): void {
  vi.mocked(getAdapter).mockImplementation((provider) => ({
    provider,
    run(opts: AgentRunOptions, event: (e: AgentEvent) => void) {
      const env = opts.mcpServers?.find((s) => s.name === BROWSER_TOOLS_SERVER)?.env
      calls.push({ provider, opts, browserOutputDir: env?.[BROWSER_TOOLS_OUTPUT_DIR_ENV] ?? null })
      const p = (async () => {
        if (handler) return handler(provider, opts, event)
        const props = (opts.jsonSchema as { properties?: Record<string, unknown> })?.properties ?? {}
        if (props.verdict) return ok({ verdict: 'approve', summary: 'fine', comments: [] })
        if (props.tier) return ok({ tier: 'standard', workerIndex: 0, review: true, executor: 'worker', summary: 'plan', instructions: 'Build UI', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [], question: '' })
        writeFileSync(join(opts.cwd, 'ui.html'), '<h1>Hi</h1>\n')
        event({ type: 'result', text: 'done', isError: false })
        return ok(null, 'done', `sess-${provider}-${calls.length}`)
      })()
      return { result: p, cancel: vi.fn() }
    }
  }))
}

describe('pipeline browser integration', () => {
  it('attaches aide_browser only to workers (including resume and projectTools=false) and excludes read-only/image/chat/title', async () => {
    repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        projectTools: false,
        agents: {
          ...project.settings.agents,
          orchestrator: { provider: 'claude', model: 'claude-opus-5-5' },
          workers: [{ provider: 'codex', model: 'gpt-6.1-sol', tier: 'standard' }],
          reviewer: { provider: 'claude', model: 'claude-opus-5-5' },
          imageGenerator: { provider: 'codex', model: 'gpt-6.1-sol' }
        }
      }
    })
    let reviewCount = 0
    mockPipelineAdapters((provider, opts, event) => {
      const props = (opts.jsonSchema as { properties?: Record<string, unknown> })?.properties ?? {}
      if (props.title) return ok({ title: 'Short Title' })
      if (props.tier) {
        return ok({
          tier: 'standard',
          workerIndex: 0,
          review: true,
          executor: 'worker',
          summary: 'plan',
          instructions: 'Build UI',
          acceptanceCriteria: [],
          verificationCommands: [],
          targetFiles: [],
          referenceFiles: [],
          images: [{ path: 'hero.png', prompt: 'A hero' }],
          question: ''
        })
      }
      if (props.verdict) {
        reviewCount++
        return reviewCount === 1
          ? ok({ verdict: 'changes', summary: 'Fix mobile', comments: ['Check 360px'] })
          : ok({ verdict: 'approve', summary: 'Looks good', comments: [] })
      }
      if (opts.profile === 'image') {
        writeFileSync(join(opts.cwd, 'hero.png'), 'png')
        return ok(null, 'saved hero.png')
      }
      writeFileSync(join(opts.cwd, `work-${calls.length}.txt`), 'ok\n')
      event({ type: 'result', text: 'done', isError: false })
      return ok(null, 'done', `worker-sess-${provider}`)
    })

    const task = repo.createTask({ projectId: project.id, title: '', description: 'Check responsive UI' })
    startTask(task.id)
    await settle([task.id])
    await awaitTitle(task.id)

    // Also drive chat (read-only) and standalone title.
    sendChat(project.id, 'What does this project do?')
    await vi.waitFor(() => expect(calls.some((c) => c.opts.profile === 'chat')).toBe(true))
    const t2 = repo.createTask({ projectId: project.id, title: '', description: 'Another task' })
    generateTitle(t2.id)
    await awaitTitle(t2.id)

    const workerCalls = calls.filter((c) => c.opts.profile === 'worker')
    const nonWorkerCalls = calls.filter((c) => c.opts.profile !== 'worker')
    expect(workerCalls).toHaveLength(2) // initial + fix round (resumed)
    expect(workerCalls[1].opts.resumeSessionId).toBe('worker-sess-codex')

    for (const w of workerCalls) {
      expect(w.opts.mcpServers?.map((s) => s.name)).toContain(BROWSER_TOOLS_SERVER)
      expect(w.opts.systemAppend).toContain('aide_browser')
      expect(w.opts.systemAppend).toContain('browser_navigate')
      expect(w.opts.systemAppend).toContain('browser_resize')
      expect(w.opts.systemAppend).toContain('browser_take_screenshot')
      expect(w.browserOutputDir).toBeTruthy()
      expect(existsSync(w.browserOutputDir!)).toBe(false) // cleaned up in finally
    }
    expect(workerCalls[0].browserOutputDir).not.toBe(workerCalls[1].browserOutputDir)

    for (const nw of nonWorkerCalls) {
      expect(nw.opts.mcpServers?.some((s) => s.name === BROWSER_TOOLS_SERVER) ?? false).toBe(false)
      expect(nw.opts.systemAppend ?? '').not.toContain('aide_browser')
      expect(nw.opts.systemAppend ?? '').not.toContain('browserTools.js')
    }
    expect(nonWorkerCalls.map((c) => c.opts.profile)).toEqual(expect.arrayContaining(['title', 'read-only', 'image', 'chat']))
  }, 15_000)

  it('gives agy workers CLI fallback instructions without mcpServers and switches cleanly on fallback', async () => {
    repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        agents: {
          ...project.settings.agents,
          orchestrator: { provider: 'claude', model: 'claude-opus-5-5' },
          workers: [
            { provider: 'claude', model: 'claude-sonnet-5-5', tier: 'standard' },
            { provider: 'gemini', model: 'gemini-4-neon-medium', tier: 'standard' }
          ],
          reviewer: { provider: 'codex', model: 'gpt-6.1-sol' }
        }
      }
    })
    mockPipelineAdapters((provider, opts, event) => {
      const props = (opts.jsonSchema as { properties?: Record<string, unknown> })?.properties ?? {}
      if (props.verdict) return ok({ verdict: 'approve', summary: 'ok', comments: [] })
      if (props.tier) return ok({ tier: 'standard', workerIndex: 0, review: true, executor: 'worker', summary: 'plan', instructions: 'Build UI', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [], question: '' })
      if (provider === 'claude') {
        return { exitCode: 1, sessionId: null, finalText: '', structured: null, isError: true, cancelled: false, rateLimited: true, errorMessage: 'usage limit reached' }
      }
      writeFileSync(join(opts.cwd, 'ui.html'), '<h1>agy</h1>\n')
      event({ type: 'result', text: 'done', isError: false })
      return ok(null, 'done')
    })

    const task = repo.createTask({ projectId: project.id, title: 'Fallback UI', description: 'Verify mobile' })
    startTask(task.id)
    await settle([task.id])

    const workers = calls.filter((c) => c.opts.profile === 'worker')
    expect(workers.map((w) => w.provider)).toEqual(['claude', 'gemini'])

    // Claude got MCP aide_browser.
    expect(workers[0].opts.mcpServers?.map((s) => s.name)).toContain(BROWSER_TOOLS_SERVER)
    expect(workers[0].opts.systemAppend).toContain('`aide_browser` MCP server')

    // Fallback to agy got NO mcpServers, NO aide_browser MCP, and got the CLI fallback command + --add-dir via readablePaths.
    expect(workers[1].opts.mcpServers).toBeUndefined()
    expect(workers[1].opts.systemAppend).toContain('screenshot --url <url> --viewport 1280x800')
    expect(workers[1].opts.systemAppend).toContain('/app/out/main/browserTools.js')
    expect(workers[1].opts.systemAppend).toContain('ELECTRON_RUN_AS_NODE=1')
    expect(workers[1].opts.readablePaths?.some((p) => p.includes('aide-browser-'))).toBe(true)
  }, 15_000)

  it('gives concurrent workers isolated artifact dirs and cleans up on error and cancellation', async () => {
    repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        agents: {
          ...project.settings.agents,
          orchestrator: { provider: 'claude', model: 'claude-opus-5-5' },
          workers: [{ provider: 'codex', model: 'gpt-6.1-sol', tier: 'standard' }],
          reviewer: { provider: 'claude', model: 'claude-opus-5-5' }
        }
      }
    })
    let releaseWorker!: () => void
    const seenOutputDirs: string[] = []
    let workersReady!: () => void
    const started = new Promise<void>((resolve) => { workersReady = resolve })
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run(opts: AgentRunOptions, event: (e: AgentEvent) => void) {
        const env = opts.mcpServers?.find((s) => s.name === BROWSER_TOOLS_SERVER)?.env
        const outDir = env?.[BROWSER_TOOLS_OUTPUT_DIR_ENV]
        if (outDir) {
          seenOutputDirs.push(outDir)
          expect(existsSync(outDir)).toBe(true)
          if (seenOutputDirs.length === 2) workersReady()
        }
        const props = (opts.jsonSchema as { properties?: Record<string, unknown> })?.properties ?? {}
        if (props.tier) {
          return {
            result: Promise.resolve(ok({ tier: 'standard', workerIndex: 0, review: false, executor: 'worker', summary: 'p', instructions: 'do', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [], question: '' })),
            cancel: vi.fn()
          }
        }
        // Task 1 ("Concurrent 1") waits until cancelled; Task 2 ("Concurrent 2") fails.
        if (opts.prompt.includes('Concurrent 1')) {
          let cancelled = false
          return {
            result: new Promise<AgentResult>((resolve) => {
              releaseWorker = () => resolve({ exitCode: null, sessionId: null, finalText: '', structured: null, isError: true, cancelled })
            }),
            cancel: () => { cancelled = true; releaseWorker() }
          }
        }
        event({ type: 'stderr', text: 'boom' })
        return { result: Promise.reject(new Error('worker crashed')), cancel: vi.fn() }
      }
    }))

    const t1 = repo.createTask({ projectId: project.id, title: 'Concurrent 1', description: 'One' })
    const t2 = repo.createTask({ projectId: project.id, title: 'Concurrent 2', description: 'Two' })
    startTask(t1.id)
    startTask(t2.id)
    await started
    expect(seenOutputDirs).toHaveLength(2)
    expect(new Set(seenOutputDirs).size).toBe(2)

    cancelTask(t1.id)
    await settle([t1.id, t2.id])

    for (const d of seenOutputDirs) expect(existsSync(d)).toBe(false)
  }, 15_000)

  it('sets --image-responses omit on aide_browser for text-only OpenRouter workers and restores images for vision/Claude', async () => {
    const textModel = 'openrouter/text-coder'
    const visionModel = 'openrouter/vision-coder'
    writeSetting('openrouter.catalog', {
      fetchedAt: Date.now(),
      models: [
        {
          provider: 'openrouter', model: textModel, label: 'Text',
          openrouter: { contextLength: 10000, maxCompletionTokens: 1000, inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools'], pricing: { prompt: '0.000001', completion: '0.000002' } }
        },
        {
          provider: 'openrouter', model: visionModel, label: 'Vision',
          openrouter: { contextLength: 10000, maxCompletionTokens: 1000, inputModalities: ['text', 'image'], outputModalities: ['text'], supportedParameters: ['tools'], pricing: { prompt: '0.000001', completion: '0.000002' } }
        }
      ]
    })
    writeSetting('openrouter.enabledModels', [textModel, visionModel])
    repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        agents: {
          ...project.settings.agents,
          orchestrator: { provider: 'claude', model: 'claude-opus-5-5' },
          workers: [
            { provider: 'openrouter', model: textModel, tier: 'standard' },
            { provider: 'openrouter', model: visionModel, tier: 'standard' },
            { provider: 'claude', model: 'claude-sonnet-5-5', tier: 'standard' }
          ],
          reviewer: { provider: 'claude', model: 'claude-opus-5-5' }
        }
      }
    })
    mockPipelineAdapters((provider, opts, event) => {
      const props = (opts.jsonSchema as { properties?: Record<string, unknown> })?.properties ?? {}
      if (props.verdict) return ok({ verdict: 'approve', summary: 'ok', comments: [] })
      if (props.tier) return ok({ tier: 'standard', workerIndex: 0, review: true, executor: 'worker', summary: 'plan', instructions: 'Build UI', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [], question: '' })
      if (provider === 'openrouter' && opts.model === textModel) {
        return { exitCode: 1, sessionId: null, finalText: '', structured: null, isError: true, cancelled: false, rateLimited: true, errorMessage: 'rate limit' }
      }
      writeFileSync(join(opts.cwd, 'ui.html'), '<h1>ok</h1>\n')
      event({ type: 'result', text: 'done', isError: false })
      return ok(null, 'done')
    })

    const task = repo.createTask({ projectId: project.id, title: 'OR browser', description: 'Check UI' })
    startTask(task.id, { workerIndex: 0 })
    await settle([task.id])

    const workers = calls.filter((c) => c.opts.profile === 'worker')
    expect(workers.map((w) => [w.provider, w.opts.model])).toEqual([
      ['openrouter', textModel],
      ['claude', 'claude-sonnet-5-5']
    ])

    const textBrowser = workers[0].opts.mcpServers?.find((s) => s.name === BROWSER_TOOLS_SERVER)
    expect(textBrowser?.args).toEqual(['/app/out/main/browserTools.js', '--image-responses', 'omit'])
    expect(workers[0].opts.systemAppend).toContain('Image responses are disabled for this text-only model')

    const claudeBrowser = workers[1].opts.mcpServers?.find((s) => s.name === BROWSER_TOOLS_SERVER)
    expect(claudeBrowser?.args).toEqual(['/app/out/main/browserTools.js'])
    expect(workers[1].opts.systemAppend).not.toContain('Image responses are disabled')

    // Also verify vision-capable OpenRouter worker keeps image responses enabled.
    calls = []
    repo.updateProject(project.id, {
      settings: {
        ...repo.getProject(project.id).settings,
        agents: { ...repo.getProject(project.id).settings.agents, workers: [{ provider: 'openrouter', model: visionModel, tier: 'standard' }] }
      }
    })
    const t2 = repo.createTask({ projectId: project.id, title: 'OR vision', description: 'Check UI' })
    startTask(t2.id)
    await settle([t2.id])
    const visionWorker = calls.find((c) => c.opts.profile === 'worker')!
    expect(visionWorker.opts.mcpServers?.find((s) => s.name === BROWSER_TOOLS_SERVER)?.args).toEqual(['/app/out/main/browserTools.js'])
  }, 15_000)
})

describe('browser runtime resolution & CLI parsing', () => {
  let fakeDir: string
  beforeEach(() => {
    fakeDir = mkdtempSync(join(tmpdir(), 'aide-browser-rt-'))
  })
  afterEach(() => {
    rmSync(fakeDir, { recursive: true, force: true })
  })

  function fakeExe(name: string): string {
    const p = join(fakeDir, name)
    writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    return p
  }

  function makeDeps(paths: Record<string, string | undefined>, installFn?: (execs: { name: string }[]) => Promise<void>): PlaywrightRuntimeDeps {
    return {
      registry: {
        findExecutable: (name) => name in paths ? { name, revision: '1255', executablePath: () => paths[name] } : undefined,
        install: installFn ?? (async () => {}),
        validateHostRequirementsForExecutablesIfNeeded: async () => {}
      },
      defaultCacheDirectory: () => fakeDir,
      chromium: { launch: vi.fn() as unknown as PlaywrightRuntimeDeps['chromium']['launch'] }
    }
  }

  it('prefers env override, then Playwright headless-shell/chromium, then system Chrome without installing', async () => {
    const envBin = fakeExe('env-chrome')
    const pwHeadless = fakeExe('pw-headless')
    const sysChrome = fakeExe('sys-chrome')
    const install = vi.fn()

    const deps = makeDeps({ 'chromium-headless-shell': pwHeadless, chrome: sysChrome }, install)
    expect(findInstalledBrowserExecutable(deps, { [BROWSER_TOOLS_EXECUTABLE_ENV]: envBin })).toMatchObject({ executablePath: envBin, source: 'env' })
    expect(findInstalledBrowserExecutable(deps, {})).toMatchObject({ executablePath: pwHeadless, source: 'playwright-headless-shell' })

    const onlySys = makeDeps({ chrome: sysChrome }, install)
    expect(findInstalledBrowserExecutable(onlySys, {})).toMatchObject({ executablePath: sysChrome, source: 'system', label: 'chrome' })
    const ensured = await ensureBrowserExecutable({ deps: onlySys, env: {} })
    expect(ensured.executablePath).toBe(sysChrome)
    expect(install).not.toHaveBeenCalled()
  })

  it('performs controlled first-use install when missing, and formats actionable errors on failure', async () => {
    const targetPath = join(fakeDir, 'installed-headless-shell')
    const deps = makeDeps(
      { 'chromium-headless-shell': targetPath },
      async () => { writeFileSync(targetPath, '#!/bin/sh\n', { mode: 0o755 }) }
    )
    expect(findInstalledBrowserExecutable(deps, {}, 'linux')).toBeNull()
    const installed = await ensureBrowserExecutable({ deps, env: {}, platform: 'linux', scriptPath: '/app/out/main/browserTools.js' })
    expect(installed).toMatchObject({ executablePath: targetPath, source: 'playwright-headless-shell' })

    const failingDeps = makeDeps(
      { 'chromium-headless-shell': join(fakeDir, 'missing') },
      async () => { throw new Error('ECONNREFUSED offline') }
    )
    await expect(
      ensureBrowserExecutable({ deps: failingDeps, env: {}, platform: 'linux', scriptPath: '/app/out/main/browserTools.js' })
    ).rejects.toThrow(/Headless browser unavailable:.*ECONNREFUSED offline.*install-browser/)

    await expect(
      ensureBrowserExecutable({ deps: failingDeps, env: { [BROWSER_TOOLS_EXECUTABLE_ENV]: join(fakeDir, 'nope') } })
    ).rejects.toThrow(/AIDE_BROWSER_EXECUTABLE_PATH.*missing or non-executable/)
  })

  it('installs with a temp lock when an existing cache directory is not writable', async () => {
    const cacheDir = join(fakeDir, 'read-only-cache')
    mkdirSync(cacheDir)
    chmodSync(cacheDir, 0o500)
    const targetPath = join(fakeDir, 'installed-headless-shell')
    const install = vi.fn(async () => { writeFileSync(targetPath, '#!/bin/sh\n', { mode: 0o755 }) })
    const deps = makeDeps({ 'chromium-headless-shell': targetPath }, install)
    deps.defaultCacheDirectory = () => cacheDir
    try {
      await expect(ensureBrowserExecutable({ deps, env: {}, platform: 'linux' })).resolves.toMatchObject({ executablePath: targetPath })
      expect(install).toHaveBeenCalledTimes(1)
    } finally {
      chmodSync(cacheDir, 0o700)
    }
  })

  it('redirects install logs and progress bars away from stdout and preserves process.exitCode', async () => {
    const targetPath = join(fakeDir, 'installed-headless-shell')
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    const origStdoutWrite = process.stdout.write.bind(process.stdout)
    const origStderrWrite = process.stderr.write.bind(process.stderr)
    const origLog = console.log
    const origError = console.error
    const prevExitCode = process.exitCode

    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    console.log = (...args: unknown[]) => {
      process.stdout.write(args.join(' ') + '\n')
    }
    console.error = (...args: unknown[]) => {
      stderrChunks.push(args.join(' ') + '\n')
    }

    try {
      const deps = makeDeps(
        { 'chromium-headless-shell': targetPath },
        async () => {
          console.log('Downloading Chromium Headless Shell from https://example.test')
          process.stdout.write('|■■■■■■■■| 100% of 90.0 MiB\n')
          writeFileSync(targetPath, '#!/bin/sh\n', { mode: 0o755 })
        }
      )
      const installed = await ensureBrowserExecutable({ deps, env: {}, platform: 'linux' })
      expect(installed.executablePath).toBe(targetPath)
      expect(stdoutChunks).toEqual([])
      expect(stderrChunks.join('')).toContain('Downloading Chromium Headless Shell')
      expect(stderrChunks.join('')).toContain('100% of 90.0 MiB')

      const failingDeps = makeDeps(
        { 'chromium-headless-shell': join(fakeDir, 'still-missing') },
        async () => {
          console.log('Downloading failed attempt')
          process.exitCode = 1
          throw new Error('network down')
        }
      )
      process.exitCode = 0
      await expect(ensureBrowserExecutable({ deps: failingDeps, env: {}, platform: 'linux' })).rejects.toThrow(/network down/)
      expect(stdoutChunks).toEqual([])
      expect(process.exitCode).toBe(0)
    } finally {
      process.stdout.write = origStdoutWrite
      process.stderr.write = origStderrWrite
      console.log = origLog
      console.error = origError
      process.exitCode = prevExitCode
    }
  })

  it.skipIf(!existsSync(join(process.cwd(), 'out/main/browserTools.js')))('keeps MCP stdout pure JSON-RPC during first-use install without a pre-installed browser', async () => {
    const { spawn } = await import('node:child_process')
    const binPath = join(fakeDir, 'chromium-headless-shell')
    const builtScript = join(process.cwd(), 'out/main/browserTools.js')
    const preload = join(fakeDir, 'preload-no-browser.cjs')
    writeFileSync(preload, `
const fs = require('node:fs');
const Module = require('node:module');
const origLoad = Module._load;
Module._load = function(request, parent, isMain) {
  const loaded = origLoad.apply(this, arguments);
  if (request === 'playwright-core/lib/coreBundle' && loaded && loaded.registry && !loaded.__aidePatched) {
    loaded.__aidePatched = true;
    loaded.registry.registry.findExecutable = (name) => {
      if (name === 'chromium-headless-shell') {
        return { name, revision: '1255', executablePath: () => ${JSON.stringify(binPath)} };
      }
      if (name === 'chromium') return undefined;
      return { name, revision: '0', executablePath: () => undefined };
    };
    loaded.registry.registry.install = async () => {
      console.log('Downloading Chromium Headless Shell from https://example.test');
      process.stdout.write('|■■■■■■■■| 100% of 90.0 MiB\\n');
      fs.writeFileSync(${JSON.stringify(binPath)}, '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });
    };
    loaded.inprocess.playwright.chromium.launch = async (opts) => {
      if (!fs.existsSync(opts.executablePath)) throw new Error('missing executable');
      const fakeFrame = {
        _ariaSnapshot: async () => '- heading "OK" [level=1]',
        url: () => 'http://127.0.0.1:1/',
        webmcp: { tools: async () => [] }
      };
      const fakePage = {
        url: () => 'http://127.0.0.1:1/',
        title: async () => 'Test',
        goto: async () => null,
        setViewportSize: async () => {},
        waitForLoadState: async () => {},
        setDefaultTimeout: () => {},
        setDefaultNavigationTimeout: () => {},
        screenshot: async () => Buffer.from(''),
        close: async () => {},
        on: () => {},
        off: () => {},
        once: () => {},
        addListener: () => {},
        removeListener: () => {},
        consoleMessages: async () => [],
        pageErrors: async () => [],
        requests: async () => [],
        isClosed: () => false,
        mainFrame: () => fakeFrame,
        frames: () => [fakeFrame],
        context: () => fakeContext,
        evaluate: async () => ({ tools: [] }),
        ariaSnapshot: async () => '- heading "OK" [level=1]',
        _snapshotForAI: async () => ({ full: '- heading "OK" [level=1]', incremental: '- heading "OK" [level=1]' })
      };
      const fakeContext = {
        newPage: async () => fakePage,
        pages: () => [fakePage],
        browser: () => fakeBrowser,
        on: () => {},
        off: () => {},
        once: () => {},
        close: async () => {},
        setDefaultTimeout: () => {},
        setDefaultNavigationTimeout: () => {},
        addInitScript: async () => {},
        debugger: { pausedDetails: () => null, on: () => {}, off: () => {} },
        tracing: { start: async () => {}, stop: async () => {} }
      };
      const fakeBrowser = {
        _guid: 'fake-browser',
        contexts: () => [fakeContext],
        newContext: async () => fakeContext,
        browserType: () => ({ connect: async () => fakeBrowser }),
        bind: async () => ({ endpoint: 'fake-endpoint' }),
        close: async () => {},
        on: () => {},
        once: () => {}
      };
      return fakeBrowser;
    };
  }
  return loaded;
};
`)
    const nodeOpts = [process.env.NODE_OPTIONS, `-r ${preload}`].filter(Boolean).join(' ')
    const child = spawn(process.execPath, ['-r', preload, builtScript], {
      env: { ...process.env, NODE_OPTIONS: nodeOpts, AIDE_BROWSER_OUTPUT_DIR: join(fakeDir, 'out') },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const stdoutLines: string[] = []
    let stdoutBuf = ''
    let stderrBuf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk
      let nl: number
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim()
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (line) stdoutLines.push(line)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { stderrBuf += chunk })

    const replies: Record<number, any> = {}
    const waitReply = (id: number) => vi.waitFor(() => {
      for (const line of stdoutLines) {
        const parsed = JSON.parse(line)
        if (parsed.id === id) replies[id] = parsed
      }
      expect(replies[id], `Missing MCP reply ${id}; exit=${child.exitCode}; stderr=${stderrBuf}`).toBeDefined()
      return replies[id]
    }, { timeout: 5000 })

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) + '\n')
    await waitReply(1)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n')
    expect(existsSync(binPath)).toBe(false)

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:1/' } } }) + '\n')
    const navReply = await waitReply(2)
    expect(navReply.result?.isError, `navReply=${JSON.stringify(navReply)} stderr=${stderrBuf}`).not.toBe(true)
    child.stdin.end()
    await new Promise<void>((r) => child.on('close', () => r()))

    expect(existsSync(binPath)).toBe(true)
    expect(stderrBuf).toContain('Downloading Chromium Headless Shell')
    expect(stderrBuf).toContain('100% of 90.0 MiB')
    expect(stdoutLines.length).toBeGreaterThanOrEqual(2)
    for (const line of stdoutLines) {
      const msg = JSON.parse(line)
      expect(msg.jsonrpc).toBe('2.0')
    }
    if (stdoutBuf.trim()) {
      expect(JSON.parse(stdoutBuf.trim()).jsonrpc).toBe('2.0')
    }
  }, 15_000)

  it('parses screenshot CLI arguments and restricts relative output paths inside outputDir', () => {
    expect(parseViewport('360x800')).toEqual({ width: 360, height: 800 })
    expect(() => parseViewport('bad')).toThrow(/Invalid viewport/)

    const parsed = parseScreenshotArgs(['--url', 'http://localhost:3000/app', '--viewport', '360x800', '--out', 'mobile.png', '--full-page'])
    expect(parsed).toEqual({ url: 'http://localhost:3000/app', viewport: { width: 360, height: 800 }, out: 'mobile.png', fullPage: true, waitMs: undefined, waitFor: undefined })
    expect(() => parseScreenshotArgs(['--url', 'file:///etc/passwd'])).toThrow(/Unsupported URL protocol/)

    const outDir = join(fakeDir, 'out')
    expect(resolveScreenshotOutputPath(outDir, { width: 360, height: 800 }, 'mobile.png')).toBe(join(outDir, 'mobile.png'))
    expect(() => resolveScreenshotOutputPath(outDir, { width: 360, height: 800 }, '../escape.png')).toThrow(/must stay inside outputDir/)
  })
})
