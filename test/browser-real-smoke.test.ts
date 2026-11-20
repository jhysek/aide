import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { geminiAdapter } from '../src/main/agents/geminiAdapter'
import { builtinBrowserTools } from '../src/main/mcp/inject'
import { browserCliInstructions, browserMcpInstructions } from '../src/main/browserTools/instructions'
import { createBrowserRunDir } from '../src/main/browserTools/runDir'
import type { AgentEvent } from '../src/shared/types'

const require = createRequire(join(process.cwd(), 'package.json'))
const electronPath = require('electron') as unknown as string
const browserScript = join(process.cwd(), 'out/main/browserTools.js')

function pngDimensions(buf: Buffer): { width: number; height: number } {
  expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

async function withHttpServer<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>AIDE Smoke Page</title>
  <style>body{margin:0;font-family:sans-serif}.box{padding:16px;background:#222;color:#fff}</style></head>
  <body><div class="box">AIDE_SMOKE_MARKER</div></body></html>`
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
  try {
    return await fn(`http://127.0.0.1:${addr.port}/`)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

/**
 * Opt-in real-provider smoke tests: drives the installed `codex` (workspace-write + aide_browser MCP)
 * and `agy` (writable CLI fallback) against a local HTTP server at 360x800 and 1280x800.
 * Run with: AIDE_BROWSER_SMOKE=1 pnpm exec vitest run test/browser-real-smoke.test.ts
 */
describe.skipIf(!process.env.AIDE_BROWSER_SMOKE)('real provider browser smoke', () => {
  it('Codex worker in workspace-write opens localhost, resizes 360x800 & 1280x800, and saves valid PNGs via aide_browser', async () => {
    await withHttpServer(async (url) => {
      const workdir = mkdtempSync(join(tmpdir(), 'aide-codex-browser-'))
      const browserRun = createBrowserRunDir()
      const events: AgentEvent[] = []
      try {
        const mcp = builtinBrowserTools(browserRun.outputDir, browserScript, electronPath)
        const res = await codexAdapter.run({
          profile: 'worker',
          cwd: workdir,
          model: process.env.AIDE_SMOKE_CODEX_MODEL || 'gpt-6.1-terra',
          readOnly: false,
          webSearch: false,
          skipProjectDocs: true,
          effort: 'low',
          mcpServers: [mcp],
          systemAppend: browserMcpInstructions(browserRun.outputDir),
          prompt: [
            `Use the aide_browser MCP tools to open ${url}.`,
            '1) Navigate to the URL and verify the text AIDE_SMOKE_MARKER is present.',
            '2) Resize the viewport to 360x800 and call browser_take_screenshot (omit filename).',
            '3) Resize the viewport to 1280x800 and call browser_take_screenshot (omit filename).',
            '4) Call browser_close and reply with a one-line summary including the exact marker text you saw.'
          ].join('\n')
        }, (e) => events.push(e)).result

        expect(res.isError, `Codex failed: ${res.errorMessage}\nstderr/events: ${JSON.stringify(events)}`).toBe(false)
        expect(res.finalText).toContain('AIDE_SMOKE_MARKER')
        const pngs = readdirSync(browserRun.outputDir).filter((f) => f.endsWith('.png'))
        expect(pngs.length, `events: ${JSON.stringify(events.filter((e) => e.type === 'tool' || e.type === 'tool_result'))}`).toBeGreaterThanOrEqual(2)
        const dims = pngs.map((f) => pngDimensions(readFileSync(join(browserRun.outputDir, f))))
        expect(dims, `finalText=${res.finalText}\nevents=${JSON.stringify(events)}`).toEqual(
          expect.arrayContaining([{ width: 360, height: 800 }, { width: 1280, height: 800 }])
        )
      } finally {
        browserRun.cleanup()
        rmSync(workdir, { recursive: true, force: true })
      }
    })
  }, 120_000)

  it('agy worker uses the bundled Playwright CLI fallback to capture 360x800 and 1280x800 screenshots', async () => {
    await withHttpServer(async (url) => {
      const workdir = mkdtempSync(join(tmpdir(), 'aide-agy-browser-'))
      const browserRun = createBrowserRunDir()
      const events: AgentEvent[] = []
      try {
        const res = await geminiAdapter.run({
          profile: 'worker',
          cwd: workdir,
          model: process.env.AIDE_SMOKE_AGY_MODEL || 'gemini-3.8-flash-medium',
          readOnly: false,
          readablePaths: [browserRun.readableAnchor],
          systemAppend: browserCliInstructions({
            execPath: electronPath,
            script: browserScript,
            outputDir: browserRun.outputDir
          }),
          prompt: [
            `Use the Playwright CLI fallback command from <instructions> to take two screenshots of ${url}:`,
            '1) --viewport 360x800 --out mobile.png',
            '2) --viewport 1280x800 --out desktop.png',
            'Reply concisely with the resulting screenshot paths and dimensions.'
          ].join('\n')
        }, (e) => events.push(e)).result

        expect(res.isError, `agy failed: ${res.errorMessage}\nstderr/events: ${JSON.stringify(events)}`).toBe(false)
        const mobile = join(browserRun.outputDir, 'mobile.png')
        const desktop = join(browserRun.outputDir, 'desktop.png')
        expect(pngDimensions(readFileSync(mobile))).toEqual({ width: 360, height: 800 })
        expect(pngDimensions(readFileSync(desktop))).toEqual({ width: 1280, height: 800 })
      } finally {
        browserRun.cleanup()
        rmSync(workdir, { recursive: true, force: true })
      }
    })
  }, 120_000)
})
