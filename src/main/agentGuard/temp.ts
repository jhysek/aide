import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { canonicalPath } from '../git/paths'

/** Lexical and canonical system temp roots: /tmp, the macOS per-user TMPDIR parent /var/folders, and os.tmpdir(). */
export function systemTempRoots(): string[] {
  const candidates = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
  const tmp = tmpdir()
  if (isAbsolute(tmp)) candidates.push(resolve(tmp), canonicalPath(tmp))
  // Never treat the filesystem root as a temp root, even for a misconfigured TMPDIR.
  return [...new Set(candidates.filter((path) => resolve(path) !== '/' && canonicalPath(path) !== '/' && existsSync(path)))]
}

/** Fixed aIDE-private temp entries for sandboxes that cannot express an `aide-*` deny with an npm-cache exception. */
export function aidePrivateTempDirs(): string[] {
  const tmp = canonicalPath(tmpdir())
  return [...new Set(['aide-checkpoints', 'aide-codex-overlays'].map((name) => join(tmp, name)))]
}

/** Escapes a literal path for an SBPL/POSIX extended regex. */
export function regexLiteral(path: string): string {
  return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * SBPL rules for temp writes (last match wins): allow the temp roots, then deny aIDE-private
 * `aide-*` entries directly below canonical tmpdir and /private/tmp, then re-allow the shared npm cache.
 * Callers append their own project/scratch allows and trailing denies after these rules.
 */
export function tempSandboxRules(tempRoots: string[]): string[] {
  const scope = tempSandboxScope(tempRoots)
  return [
    ...scope.roots.map((root) => `(allow file-write* ${root})`),
    ...scope.privateEntries.map((entry) => `(deny file-write* ${entry})`),
    ...scope.sharedEntries.map((entry) => `(allow file-write* ${entry})`)
  ]
}

/** SBPL filters behind tempSandboxRules(): writable roots, aIDE-private entries, then re-allowed shared entries. */
export function tempSandboxScope(tempRoots: string[]): { roots: string[]; privateEntries: string[]; sharedEntries: string[] } {
  const roots = [...new Set(tempRoots.filter((p) => isAbsolute(p)).map(canonicalPath).filter((p) => p !== '/'))]
  if (!roots.length) return { roots: [], privateEntries: [], sharedEntries: [] }
  const tmp = canonicalPath(tmpdir())
  const privateParents = [...new Set([tmp, '/private/tmp'])].filter((parent) => roots.some((root) => parent === root || parent.startsWith(root + '/')))
  return {
    roots: roots.map((root) => `(subpath ${sbplString(root)})`),
    privateEntries: privateParents.map((parent) => `(regex ${sbplString(`^${regexLiteral(parent)}/aide-`)})`),
    sharedEntries: privateParents.map((parent) => `(subpath ${sbplString(join(parent, 'aide-npm-cache'))})`)
  }
}

function sbplString(path: string): string {
  if (!path || /[\0\r\n]/.test(path)) throw Error('Invalid sandbox path')
  return JSON.stringify(path)
}
