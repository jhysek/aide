import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

/** Shared macOS seatbelt (`sandbox-exec`) helper for read-only agent runs. */
function tryRealpath(p: string): string {
  try { return realpathSync(p) } catch { return p }
}

/** Paths that must remain read-only for the agent CLI and any child shell in read-only mode. */
function readOnlySandboxPaths(cwd: string): string[] {
  const paths = new Set<string>([cwd, tryRealpath(cwd)])
  try {
    const dotGit = join(cwd, '.git')
    if (statSync(dotGit).isFile()) {
      const m = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)
      if (m) {
        const gitdir = resolve(cwd, m[1].trim())
        paths.add(gitdir)
        paths.add(tryRealpath(gitdir))
        if (basename(dirname(gitdir)) === 'worktrees') {
          const common = dirname(dirname(gitdir))
          paths.add(common)
          paths.add(tryRealpath(common))
        }
      }
    }
  } catch { /* cwd may not exist in unit tests or may not be a worktree */ }
  return [...paths]
}

export function readOnlySandboxProfile(cwd: string): string {
  const subpaths = readOnlySandboxPaths(cwd).map((p) => `(subpath ${JSON.stringify(p)})`).join(' ')
  return `(version 1)\n(allow default)\n(deny file-write* ${subpaths})`
}
