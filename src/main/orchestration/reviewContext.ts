import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep, win32 } from 'node:path'
import type { ReviewChangeKind, ReviewContext, ReviewFile, ReviewRange } from '@shared/projectTools'
import type { Provider } from '@shared/types'
import { reviewGit, reviewGitToFile, reviewGitUpTo, reviewRange } from '../git/worktrees'
import { supportsProjectTools } from './runContext'

export const INLINE_DIFF_THRESHOLD = 12_000

const COMMIT_RE = /^[a-f0-9]{40,64}$/
const DIFF_BASE_ARGS = ['diff', '--no-ext-diff', '--no-textconv', '--find-renames', '--submodule=short']

function commits(range: ReviewRange): string[] {
  if (!COMMIT_RE.test(range.baseCommit) || !COMMIT_RE.test(range.headCommit)) {
    throw Error('Invalid captured review commit')
  }
  return [range.baseCommit, range.headCommit]
}

function classifyChange(status: string, oldMode: string, mode: string): ReviewChangeKind {
  if (oldMode === '160000' || mode === '160000') return 'submodule'
  const code = status[0]
  if (code === 'A') return 'added'
  if (code === 'M') return 'modified'
  if (code === 'D') return 'deleted'
  if (code === 'R') return 'renamed'
  if (code === 'C') return 'copied'
  if (code === 'T') return 'typechanged'
  return 'other'
}

/**
 * Discovers every changed file in an immutable commit range using NUL-delimited Git output.
 * Preserves paths containing tabs, newlines, Unicode, and leading hyphens, plus renames, modes,
 * symlinks, submodules, and binary metadata. Never stages or mutates the index/worktree.
 */
export async function reviewManifest(cwd: string, range: ReviewRange): Promise<ReviewFile[]> {
  const commitArgs = commits(range)
  const rawStr = await reviewGit(cwd, [...DIFF_BASE_ARGS, '--raw', '--no-abbrev', '-z', ...commitArgs, '--'])
  const statsStr = await reviewGit(cwd, [...DIFF_BASE_ARGS, '--numstat', '-z', ...commitArgs, '--'])

  if (rawStr.length > 0 && !rawStr.endsWith('\0')) throw Error('Truncated Git raw manifest output')
  if (statsStr.length > 0 && !statsStr.endsWith('\0')) throw Error('Truncated Git numstat output')

  const stats = statsStr.length ? statsStr.slice(0, -1).split('\0') : []
  const counts = new Map<string, { binary: boolean; insertions?: number; deletions?: number }>()
  for (let i = 0; i < stats.length; i++) {
    const entry = stats[i]
    if (!entry) throw Error('Unexpected empty Git numstat record')
    const m = /^([^\t]+)\t([^\t]+)\t([\s\S]*)$/.exec(entry)
    if (!m) throw Error('Incomplete Git numstat output')
    let path = m[3]
    if (!path) {
      // Rename/copy format in `-z`: "<ins>\t<del>\t\0<oldPath>\0<newPath>\0"
      const oldPath = stats[++i]
      path = stats[++i]
      if (!oldPath || !path) throw Error('Incomplete Git rename statistics')
    }
    if (m[1] === '-' && m[2] === '-') {
      counts.set(path, { binary: true })
    } else if (/^\d+$/.test(m[1]) && /^\d+$/.test(m[2])) {
      counts.set(path, { binary: false, insertions: Number(m[1]), deletions: Number(m[2]) })
    } else {
      throw Error('Invalid Git numstat counts')
    }
  }

  const raw = rawStr.length ? rawStr.slice(0, -1).split('\0') : []
  const files: ReviewFile[] = []
  for (let i = 0; i < raw.length; i++) {
    const meta = raw[i]
    const m = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([A-Z]\d*)$/.exec(meta)
    if (!m) throw Error('Incomplete Git manifest metadata')
    const oldPath = raw[++i]
    const isPair = /^[RC]/.test(m[5])
    const path = isPair ? raw[++i] : oldPath
    if (!oldPath || !path || !counts.has(path)) {
      throw Error('Incomplete Git manifest path or statistics')
    }
    files.push({
      id: `f${files.length}`,
      status: m[5],
      changeKind: classifyChange(m[5], m[1], m[2]),
      oldPath,
      path,
      oldMode: m[1],
      mode: m[2],
      oldObject: m[3],
      object: m[4],
      ...counts.get(path)!
    })
  }

  if (files.length !== counts.size) throw Error('Incomplete Git change discovery: raw and numstat mismatch')
  return files
}

/** Captures immutable cumulative review range, manifest, and compatible fix range (if base & ancestry hold). */
export async function captureReviewContext(
  repo: string,
  cwd: string,
  previous?: ReviewContext,
  outstandingFindings: string[] = []
): Promise<ReviewContext> {
  const cumulative = await reviewRange(repo, cwd)
  const files = await reviewManifest(cwd, cumulative)
  const ctx: ReviewContext = {
    id: randomUUID(),
    cwd,
    repo,
    cumulative,
    files,
    outstandingFindings: [...outstandingFindings]
  }
  if (previous) {
    ctx.previousReviewedHead = previous.cumulative.headCommit
    ctx.previousReviewedBase = previous.cumulative.baseCommit
    const sameBase = previous.cumulative.baseCommit === cumulative.baseCommit
    const isAncestor = sameBase
      ? await reviewGit(cwd, ['merge-base', '--is-ancestor', previous.cumulative.headCommit, cumulative.headCommit]).then(
          () => true,
          () => false
        )
      : false
    if (sameBase && isAncestor) {
      ctx.fix = { baseCommit: previous.cumulative.headCommit, headCommit: cumulative.headCommit }
      ctx.fixFiles = await reviewManifest(cwd, ctx.fix)
    }
  }
  return ctx
}

/** Verifies the captured review HEAD, base commit, and clean worktree still apply before accepting a verdict. */
export async function validateReviewContext(ctx: ReviewContext): Promise<void> {
  const now = await reviewRange(ctx.repo, ctx.cwd)
  const dirty = await reviewGit(ctx.cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (now.baseCommit !== ctx.cumulative.baseCommit || now.headCommit !== ctx.cumulative.headCommit || dirty.length > 0) {
    throw Error('Stale review context: HEAD, base commit, or worktree changed during review. Worker changes were kept; run review again.')
  }
}

function patchArgs(ctx: ReviewContext, range: 'cumulative' | 'fix', fileId?: string): string[] {
  const selected = range === 'fix' ? ctx.fix : ctx.cumulative
  if (!selected) throw Error('No compatible fix range')
  const files = range === 'fix' ? ctx.fixFiles : ctx.files
  if (!files) throw Error('Missing captured file manifest')
  const file = fileId === undefined ? undefined : files.find((f) => f.id === fileId)
  if (fileId !== undefined && !file) throw Error('Unknown captured file ID')
  return [
    ...DIFF_BASE_ARGS,
    '--patch',
    ...commits(selected),
    '--',
    ...(file ? [...new Set([file.oldPath, file.path])] : [])
  ]
}

export async function reviewPatch(
  ctx: ReviewContext,
  range: 'cumulative' | 'fix' = 'cumulative',
  fileId?: string
): Promise<string> {
  return reviewGit(ctx.cwd, patchArgs(ctx, range, fileId))
}

/**
 * Streams the complete range patch up to `threshold` characters (default 12,000).
 * Returns the complete patch for inlining when within threshold, or `{ inline: false }` without
 * retaining oversized diffs in memory.
 */
export async function reviewInlinePatch(
  ctx: ReviewContext,
  range: 'cumulative' | 'fix' = 'cumulative',
  threshold = INLINE_DIFF_THRESHOLD
): Promise<{ inline: true; patch: string } | { inline: false; totalChars: number }> {
  const res = await reviewGitUpTo(ctx.cwd, patchArgs(ctx, range), threshold)
  return res.exceeds ? { inline: false, totalChars: res.totalChars } : { inline: true, patch: res.output }
}

/**
 * Materializes a private complete review packet on disk (mode 0600 inside a private temp dir),
 * streaming the full textual patch directly from Git so large changes are never clipped.
 */
export async function nativeReviewPacket(
  ctx: ReviewContext,
  range: 'cumulative' | 'fix' = 'cumulative'
): Promise<{ dir: string; file: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'aide-review-'))
  let cleaned = false
  const cleanup = () => {
    if (!cleaned) {
      cleaned = true
      rmSync(dir, { recursive: true, force: true })
    }
  }
  try {
    const file = join(dir, 'review-packet.txt')
    const header = [
      '# Complete Captured Review Packet',
      `# Context ID: ${ctx.id}`,
      `# Cumulative range: ${ctx.cumulative.baseCommit}..${ctx.cumulative.headCommit}`,
      ...(ctx.fix ? [`# Fix range: ${ctx.fix.baseCommit}..${ctx.fix.headCommit}`] : []),
      '',
      '## Captured Manifest & Metadata',
      JSON.stringify(
        {
          id: ctx.id,
          cumulative: ctx.cumulative,
          ...(ctx.previousReviewedHead ? { previousReviewedHead: ctx.previousReviewedHead } : {}),
          ...(ctx.fix ? { fix: ctx.fix, fixFiles: ctx.fixFiles } : {}),
          outstandingFindings: ctx.outstandingFindings,
          files: ctx.files
        },
        null,
        2
      ),
      '',
      `## Complete Textual Patch (${range})`,
      ''
    ].join('\n')
    writeFileSync(file, header, { mode: 0o600 })
    await reviewGitToFile(ctx.cwd, patchArgs(ctx, range), file, 'a')
    if (range === 'fix') {
      writeFileSync(file, '\n\n## Complete Cumulative Patch\n', { flag: 'a', mode: 0o600 })
      await reviewGitToFile(ctx.cwd, patchArgs(ctx, 'cumulative'), file, 'a')
    }
    return { dir, file, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

/**
 * Runtime-verified native review reference readability per provider.
 * Remains false for any runtime until an installed-runtime read-access check confirms support.
 */
export const NATIVE_REVIEW_VERIFIED: Record<Provider, boolean> = {
  codex: false,
  claude: false,
  gemini: true,
  cursor: false,
  openrouter: false
}

/**
 * Whether a reviewer on this provider can be given the complete review: inline in the prompt, through
 * built-in project tools, or as a native review packet.
 */
export function canDeliverReview(
  provider: Provider,
  { wantProjectTools, inlineFits }: { wantProjectTools: boolean; inlineFits: boolean }
): boolean {
  return inlineFits || (wantProjectTools && supportsProjectTools(provider)) || NATIVE_REVIEW_VERIFIED[provider]
}

/**
 * Parses and strictly validates `<changed_files>` from a workspace worker's completed report.
 * Enforces allowed roots, repository boundaries (including hidden and nested repositories),
 * `.git`/`.aide` exclusions, and symlink target validation.
 */
export function workspaceChangedFiles(report: string, root: string, repositories: string[]): string[] {
  const matches = [...report.matchAll(/<changed_files>\s*([\s\S]*?)\s*<\/changed_files>/g)]
  const last = matches.at(-1)
  if (!last) {
    throw Error('Workspace report requires <changed_files> containing a JSON array of workspace-relative paths')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(last[1])
  } catch {
    throw Error('Workspace report <changed_files> must contain valid JSON array of workspace-relative paths')
  }
  if (!Array.isArray(parsed) || parsed.some((p): boolean => typeof p !== 'string')) {
    throw Error('Invalid workspace <changed_files>: expected a JSON array of string paths')
  }
  const paths = parsed as string[]
  const base = realpathSync(root)
  const inside = (rel: string): boolean => rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))

  const repoRoots = repositories.map((r) => {
    const raw = join(base, r)
    try { return { rel: r.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, ''), abs: realpathSync(raw) } } catch {
      return { rel: r.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, ''), abs: raw }
    }
  })

  const normalizedOut: string[] = []
  for (const rawPath of paths) {
    const trimmed = rawPath.trim()
    const posix = trimmed.replace(/\\/g, '/')
    const parts = posix.split('/').filter(Boolean)
    if (
      !trimmed ||
      trimmed.includes('\0') ||
      isAbsolute(trimmed) ||
      win32.isAbsolute(trimmed) ||
      /^[a-z]:/i.test(trimmed) ||
      parts.some((p: string) => p === '..' || p.toLowerCase() === '.git' || p.toLowerCase() === '.aide')
    ) {
      throw Error(`Forbidden workspace report path: ${rawPath}`)
    }
    const candidate = join(base, posix)
    let abs: string
    try {
      abs = realpathSync(candidate)
    } catch {
      throw Error(`Missing or unreadable workspace report file: ${rawPath}`)
    }
    const rel = relative(base, abs)
    if (!inside(rel)) {
      throw Error(`Workspace report escapes allowed workspace root: ${rawPath}`)
    }
    const realParts = rel.split(/[\\/]+/).filter(Boolean)
    if (realParts.some((p: string) => p.toLowerCase() === '.git' || p.toLowerCase() === '.aide')) {
      throw Error(`Workspace report resolves into forbidden metadata: ${rawPath}`)
    }
    if (
      repoRoots.some((r) => inside(relative(r.abs, abs)) || posix === r.rel || posix.startsWith(`${r.rel}/`))
    ) {
      throw Error(`Workspace report crosses a repository boundary: ${rawPath}`)
    }
    // Walk both lexical and resolved ancestors up to base to catch any hidden/nested git repository.
    const checkAncestors = (startDir: string) => {
      let current = startDir
      while (current !== base && inside(relative(base, current))) {
        if (existsSync(join(current, '.git'))) {
          throw Error(`Workspace report enters a repository: ${rawPath}`)
        }
        const next = dirname(current)
        if (next === current) break
        current = next
      }
    }
    checkAncestors(dirname(candidate))
    checkAncestors(dirname(abs))

    let stat
    try {
      stat = statSync(abs)
    } catch {
      throw Error(`Unreadable workspace report file: ${rawPath}`)
    }
    if (!stat.isFile()) {
      throw Error(`Workspace report path is not a regular file: ${rawPath}`)
    }
    normalizedOut.push(parts.filter((p) => p !== '.').join('/'))
  }
  return [...new Set(normalizedOut)]
}
