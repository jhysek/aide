import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { analyzeCommand, deny, REGENERABLE_DIRS, type CommandPath, type GuardContext, type GuardVerdict } from '../../shared/irreversible'
import { canonicalPath } from '../git/paths'

export const GUARD_INPUT_LIMIT = 1024 * 1024
const TIME_LIMIT = 2_000

const inside = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a)
const privatePart = (path: string) => path.split(sep).some((part) =>
  ['.git', '.codex', '.claude', '.aws', '.ssh', '.gnupg'].includes(part))

/** Physical filesystem resolution; logical shell cd is checked separately below. */
function canonicalTarget(path: string, cwd: string): string {
  const raw = isAbsolute(path) ? path : `${cwd}${sep}${path}`
  if (raw.length > 16_384) throw Error('Tool path is too long')
  const parts = raw.split(sep).filter(Boolean)
  if (parts.length > 256) throw Error('Tool path is too deep')
  let target: string = sep
  for (const part of parts) target = canonicalPath(join(target, part))
  return target
}

export function validateGuardContext(value: unknown): GuardContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid guard context')
  const ctx = value as GuardContext
  const keys = ['roots', 'repos', 'forbiddenRoots', 'uncoveredPaths', 'allowGitCommit', 'looseSnapshot']
  if (Object.keys(ctx).some((key) => !keys.includes(key))) throw Error('Unknown guard context field')
  for (const key of ['roots', 'repos', 'forbiddenRoots', 'uncoveredPaths'] as const) {
    if (!Array.isArray(ctx[key]) || ctx[key].length > 2_000 || ctx[key].some((p) =>
      typeof p !== 'string' || !isAbsolute(p) || p.includes('\0') || p.length > 16_384)) throw Error(`Invalid guard ${key}`)
  }
  if (!ctx.roots.length || typeof ctx.allowGitCommit !== 'boolean' || typeof ctx.looseSnapshot !== 'boolean') throw Error('Incomplete guard context')
  return ctx
}

/** Resolve existing parents as well as the target, and retain lexical checks for symlink aliases. */
export function checkGuardPath(path: string, ctx: GuardContext, cwd: string, kind: CommandPath['kind'] = 'write', deadline = Date.now() + TIME_LIMIT): GuardVerdict {
  try {
    if (!path || path.includes('\0') || !isAbsolute(cwd)) throw Error('Invalid tool path')
    if (Date.now() >= deadline) throw Error('Guard path validation timed out')
    const lexical = resolve(cwd, path), canonical = canonicalTarget(path, cwd)
    const logical = canonicalPath(lexical)
    // A symlink followed by '..' can make shell cd -L and OS chdir disagree. Do not guess.
    if (kind === 'cwd' && canonical !== logical) throw Error('Ambiguous logical and physical working directory')
    const boundaries = [
      ...ctx.forbiddenRoots.map((path) => ({ path, private: true })),
      ...ctx.uncoveredPaths.map((path) => ({ path, private: false }))
    ]
    for (const boundary of boundaries) {
      const canonBoundary = canonicalPath(boundary.path)
      const blocked = kind === 'cwd' || (kind === 'read' && !boundary.private) ? inside : overlaps
      if (blocked(resolve(boundary.path), lexical) || blocked(canonBoundary, canonical)) throw Error('Private or uncovered path')
    }
    if (kind === 'read') return { allow: true }
    if (privatePart(path) || privatePart(lexical) || privatePart(canonical)) throw Error('Git metadata or private configuration')
    if (!ctx.roots.some((root) => inside(canonicalPath(root), canonical) && inside(canonicalPath(root), logical))) throw Error('Write outside guarded roots')

    const repo = [...ctx.repos].sort((a, b) => b.length - a.length).find((root) => inside(canonicalPath(root), canonical))
    // Never silently treat an unregistered nested repository as loose snapshot content.
    let parent = existsSync(canonical) && lstatSync(canonical).isDirectory() ? canonical : dirname(canonical)
    while (ctx.roots.some((root) => inside(canonicalPath(root), canonicalPath(parent)))) {
      if (existsSync(join(parent, '.git')) && (!repo || canonicalPath(parent) !== canonicalPath(repo))) throw Error('Uncheckpointed repository boundary')
      if (parent === dirname(parent)) break
      parent = dirname(parent)
    }
    if (kind === 'cwd') return { allow: true }
    if (ctx.roots.some((root) => inside(canonical, canonicalPath(root)))) throw Error('Cannot replace a guarded root')
    const root = ctx.roots.find((r) => inside(canonicalPath(r), canonical))!
    const regenerable = relative(canonicalPath(root), canonical).split(sep).some((part) => REGENERABLE_DIRS.includes(part))
    // Regenerable directories are an exception for deletion only, not arbitrary edits to ignored files.
    if (!repo && !ctx.looseSnapshot && !(regenerable && kind === 'delete')) throw Error('No checkpoint coverage')
    if (repo && !(regenerable && kind === 'delete')) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw Error('Guard path validation timed out')
      const repoRelative = relative(canonicalPath(repo), canonical) || '.'
      // A not-yet-created directory must still match directory-only gitignore patterns.
      const ignoreTarget = kind === 'write-directory' ? repoRelative + '/' : repoRelative
      const ignored = spawnSync('git', ['check-ignore', '--no-index', '-q', '--', ignoreTarget], {
        cwd: repo, timeout: remaining, maxBuffer: 64 * 1024, encoding: 'utf8',
        // Inherited git overrides must not redirect check-ignore to another repository/index.
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
      })
      if (ignored.error || (ignored.status !== 0 && ignored.status !== 1)) throw Error('Cannot establish gitignore coverage')
      if (ignored.status === 0) throw Error('Gitignored path has no checkpoint coverage')
    }
    if (kind === 'write-directory') {
      if (existsSync(canonical) && !lstatSync(canonical).isDirectory()) throw Error('Expected a directory output target')
      if (existsSync(canonical)) {
        for (const name of readdirSync(canonical)) {
          const child = join(canonical, name)
          // Directory symlinks are not traversed: the file check rejects a directory target.
          const childKind = lstatSync(child).isDirectory() ? 'write-directory' : 'write'
          const verdict = checkGuardPath(child, ctx, cwd, childKind, deadline)
          if (!verdict.allow) return verdict
        }
      }
      return { allow: true }
    }
    // A directory can contain ignored data, private config or symlinks even if the directory itself is covered.
    if (existsSync(lexical) && lstatSync(lexical).isDirectory()) {
      if (kind !== 'delete') throw Error('Expected a file write target')
      if (!regenerable) {
        for (const name of readdirSync(lexical)) {
          const verdict = checkGuardPath(join(lexical, name), ctx, cwd, kind, deadline)
          if (!verdict.allow) return verdict
        }
      }
    }
    return { allow: true }
  } catch (error) { return deny(error instanceof Error ? error.message : 'Path validation failed') }
}

export function checkGuardCommand(command: string, ctx: GuardContext, cwd: string): GuardVerdict {
  try {
    // The Node layer resolves filesystem aliases; shared classification remains purely lexical.
    const cwdVerdict = checkGuardPath(cwd, ctx, cwd, 'cwd')
    if (!cwdVerdict.allow) return cwdVerdict
    const result = analyzeCommand(command, ctx, cwd)
    if (!result.allow) return result
    const deadline = Date.now() + TIME_LIMIT
    for (const target of result.paths) {
      const verdict = checkGuardPath(target.path, ctx, target.cwd, target.kind, deadline)
      if (!verdict.allow) return verdict
    }
    return { allow: true }
  } catch { return deny('Cannot resolve command paths') }
}

/** Bash input fields that cannot widen the sandbox (dangerouslyDisableSandbox is accepted only when not true). */
const BASH_INPUT_KEYS = new Set(['command', 'description', 'timeout', 'run_in_background', 'dangerouslyDisableSandbox'])

/** The hook accepts only the native tools its launch profile has explicitly exposed. */
export function checkGuardTool(input: unknown, ctx: GuardContext): GuardVerdict {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid hook input')
    const event = input as Record<string, unknown>
    if (event.hook_event_name !== 'PreToolUse' || typeof event.cwd !== 'string' || !isAbsolute(event.cwd)) throw Error('Invalid hook event or cwd')
    if (!event.tool_input || typeof event.tool_input !== 'object' || Array.isArray(event.tool_input)) throw Error('Invalid tool input')
    const tool = event.tool_input as Record<string, unknown>
    if (event.tool_name === 'Bash') {
      if (typeof tool.command !== 'string' || tool.dangerouslyDisableSandbox === true) throw Error('Invalid or unsandboxed Bash request')
      // Fail closed on any other field: auto mode's per-command `allowed_domains` opens sandbox network
      // hosts for one command (smoke-proven deploy via a project script), and new CLI fields may widen more.
      const extra = Object.keys(tool).find((key) => !BASH_INPUT_KEYS.has(key))
      if (extra !== undefined) throw Error(`Bash parameter is not allowed in guarded runs: ${extra.slice(0, 40)}`)
      return checkGuardCommand(tool.command, ctx, event.cwd)
    }
    if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(String(event.tool_name))) {
      const path = event.tool_name === 'NotebookEdit' ? tool.notebook_path : tool.file_path
      if (typeof path !== 'string') throw Error('Missing write target')
      return checkGuardPath(path, ctx, event.cwd)
    }
    if (['Read', 'Glob', 'Grep'].includes(String(event.tool_name))) {
      const path = tool.file_path ?? tool.path ?? event.cwd
      if (typeof path !== 'string') throw Error('Invalid read target')
      return checkGuardPath(path, ctx, event.cwd, 'read')
    }
    if (['WebSearch', 'WebFetch', 'TodoWrite'].includes(String(event.tool_name))) return { allow: true }
    throw Error('Tool is not covered by the agent guard')
  } catch (error) { return deny(error instanceof Error ? error.message : 'Tool validation failed') }
}
