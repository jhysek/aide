import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestToolsContext } from '@shared/testTools'

export interface TestToolsRunDir {
  dir: string
  contextFile: string
  logDir: string
  /** Anchor path inside logDir so adapter `--add-dir` / `readableRoots` grants read access to full logs only. */
  readableLogAnchor: string
  cleanup: () => void
}

/** Creates an isolated per-run private directory outside the repository for test runner context and full logs. */
export function createTestToolsRunDir(input: {
  cwd: string
  defaultCommands: { command: string; reason?: string }[]
  repoPath?: string
}): TestToolsRunDir {
  const dir = mkdtempSync(join(tmpdir(), 'aide-tests-'))
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    chmodSync(dir, 0o700)
    const logDir = join(dir, 'logs')
    mkdirSync(logDir, { mode: 0o700, recursive: true })
    const contextFile = join(dir, 'context.json')
    const ctx: TestToolsContext = {
      cwd: input.cwd,
      defaultCommands: input.defaultCommands,
      logDir,
      ...(input.repoPath ? { repoPath: input.repoPath } : {})
    }
    writeFileSync(contextFile, JSON.stringify(ctx), { mode: 0o600 })
    return {
      dir,
      contextFile,
      logDir,
      readableLogAnchor: join(logDir, 'output.log'),
      cleanup
    }
  } catch (error) {
    cleanup()
    throw error
  }
}
