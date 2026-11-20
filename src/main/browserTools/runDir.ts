import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface BrowserRunDir {
  dir: string
  outputDir: string
  /** Anchor path inside outputDir so adapter `--add-dir` grants read access to outputDir. */
  readableAnchor: string
  cleanup: () => void
}

/** Creates an isolated per-run private directory outside the repository for browser artifacts. */
export function createBrowserRunDir(): BrowserRunDir {
  const dir = mkdtempSync(join(tmpdir(), 'aide-browser-'))
  const outputDir = join(dir, 'output')
  mkdirSync(outputDir, { mode: 0o700, recursive: true })
  let cleaned = false
  return {
    dir,
    outputDir,
    readableAnchor: join(outputDir, 'screenshot.png'),
    cleanup: () => {
      if (cleaned) return
      cleaned = true
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
