import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { WORKSPACE_TARGET } from '@shared/types'
import type { ProjectToolsContext, ProjectToolsRepo } from '@shared/projectTools'
import { WORKSPACE_RULE } from '../orchestration/workspace'
import { readIfExists } from './files'
import { cursorPosition, page, PAGE_CHARS } from './paging'
import { authorizedReview, REVIEW_TOOL, reviewChanges } from './review'

/**
 * Pure tool handlers of the built-in `aide_project` MCP server. They run in a separate Node
 * process (ELECTRON_RUN_AS_NODE), so this module must never import Electron, the database or
 * anything with native bindings.
 */

export const MAX_OUTPUT = PAGE_CHARS
export const DEFAULT_LINES = 120
const MAX_DOCS = 300
const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_DESCRIPTION = 4_000
const DOC_SKIP = new Set(['node_modules', '.git', '.aide', 'build', 'out', 'dist', 'vendor', 'Pods', '.venv', 'coverage', '.next', 'target'])

export interface ToolResult {
  content: { type: 'text'; text: string }[]
  isError?: boolean
  structuredContent?: unknown
}

export interface ToolDefinition {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: Record<string, unknown>
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const cursorProp = { type: 'string', description: 'Validated continuation cursor for this resource.' }

const TOOLS: ToolDefinition[] = [
  {
    name: 'project_overview',
    title: 'Project overview',
    description: 'Project layout, visible repositories, hidden repo names and current target.',
    inputSchema: { type: 'object', properties: { cursor: cursorProp }, additionalProperties: false },
    annotations: { ...readOnly, title: 'Project overview' }
  },
  {
    name: 'project_instructions',
    title: 'Project instructions',
    description: 'Verbatim AGENTS.md / CLAUDE.md at repo and/or workspace roots. Read before planning or editing.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['repo', 'workspace', 'all'] },
        cursor: cursorProp
      },
      additionalProperties: false
    },
    annotations: { ...readOnly, title: 'Project instructions' }
  },
  {
    name: 'repository_info',
    title: 'Repository info',
    description: 'Metadata for one visible repository. README is omitted by default; request includeReadme with optional paging.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        includeReadme: { type: 'boolean' },
        readmeOffset: { type: 'integer', minimum: 1 },
        readmeLimit: { type: 'integer', minimum: 1, maximum: 5000 },
        cursor: cursorProp
      },
      required: ['repo'],
      additionalProperties: false
    },
    annotations: { ...readOnly, title: 'Repository info' }
  },
  {
    name: 'list_docs',
    title: 'List docs',
    description: `List documentation files (up to ${MAX_DOCS}) under the project or an optional relative folder.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        cursor: cursorProp
      },
      additionalProperties: false
    },
    annotations: { ...readOnly, title: 'List docs' }
  },
  {
    name: 'read_file',
    title: 'Read file',
    description: `Read a project or worktree text file (default ${DEFAULT_LINES} lines). Continue exact remainder with offset or cursor.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 5000 },
        cursor: cursorProp
      },
      required: ['path'],
      additionalProperties: false
    },
    annotations: { ...readOnly, title: 'Read file' }
  },
  {
    name: 'task_details',
    title: 'Task details',
    description: 'Task identity and available sections by default. Request specific sections; retained history is capped at 10 runs.',
    inputSchema: {
      type: 'object',
      properties: {
        sections: {
          type: 'array',
          items: { type: 'string', enum: ['summary', 'description', 'attachments', 'parent', 'plan', 'history'] }
        },
        historyOffset: { type: 'integer', minimum: 0 },
        historyLimit: { type: 'integer', minimum: 1, maximum: 10 },
        cursor: cursorProp
      },
      additionalProperties: false
    },
    annotations: { ...readOnly, title: 'Task details' }
  }
]

export function listTools(ctx: ProjectToolsContext | null = null): ToolDefinition[] {
  return authorizedReview(ctx) ? [...TOOLS, REVIEW_TOOL] : [...TOOLS]
}

const text = (body: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: body }], ...(isError ? { isError: true } : {}) })
const fail = (body: string): ToolResult => text(body, true)

const clipDescription = (t: string) => (t.trim().length > MAX_DESCRIPTION ? `${t.trim().slice(0, MAX_DESCRIPTION)}…` : t.trim())

export async function callTool(name: string, args: unknown, ctx: ProjectToolsContext | null): Promise<ToolResult> {
  const a = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>
  if (name === 'review_changes') {
    try {
      return await reviewChanges(ctx, a)
    } catch (error) {
      return fail(`${name} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (!TOOLS.some((t) => t.name === name)) {
    const names = listTools(ctx).map((t) => t.name).join(', ')
    return fail(`Unknown tool "${name}". Available tools: ${names}.`)
  }
  if (!ctx) return fail('Project context is unavailable for this run. Use your file tools to read the project instead.')
  try {
    switch (name) {
      case 'project_overview': return page('project_overview', projectOverview(ctx), a.cursor)
      case 'project_instructions': return projectInstructionsTool(ctx, a.scope, a.cursor)
      case 'repository_info': return repositoryInfo(ctx, a.repo, a)
      case 'list_docs': return listDocs(ctx, a.path, a.cursor)
      case 'read_file': return readFileTool(ctx, a.path, a.offset, a.limit, a.cursor)
      case 'task_details': return taskDetailsTool(ctx, a)
    }
  } catch (error) {
    return fail(`${name} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  return fail(`Unknown tool "${name}".`)
}

// ---------- paths ----------

function real(path: string): string | null {
  try { return realpathSync(path) } catch { return null }
}

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!!rel && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

const segments = (rel: string) => rel.split(/[\\/]+/).filter(Boolean)

/** A repository the run's cwd is a worktree (or checkout) of, if any. */
function currentRepo(ctx: ProjectToolsContext): string | null {
  return ctx.currentRepo && ctx.currentRepo !== WORKSPACE_TARGET ? ctx.currentRepo : null
}

interface Roots {
  project: string
  cwd: string
  hidden: string[]
}

function roots(ctx: ProjectToolsContext): Roots {
  const project = real(ctx.projectPath) ?? resolve(ctx.projectPath)
  const cwd = real(ctx.cwd) ?? resolve(ctx.cwd)
  const hidden = ctx.hiddenRepos.map((h) => real(join(ctx.projectPath, h)) ?? resolve(ctx.projectPath, h))
  return { project, cwd, hidden }
}

/** Why a resolved real path may not be served, or null when it is fine. */
function refusal(abs: string, r: Roots): string | null {
  // The run's own checkout when it is not the project folder (a worktree, possibly under <repo>/.aide).
  const inCwd = r.cwd !== r.project && inside(abs, r.cwd)
  if (!inCwd && !inside(abs, r.project)) return 'is outside the project folder'
  const parts = segments(relative(inCwd ? r.cwd : r.project, abs))
  if (parts.some((p) => p.toLowerCase() === '.git')) return 'is inside .git metadata'
  // Worktrees of other tasks live under <repo>/.aide; only the run's own cwd is readable there.
  if (!inCwd && parts.some((p) => p === '.aide')) return 'is inside aIDE task data'
  if (r.hidden.some((h) => inside(abs, h) && !inside(r.cwd, h))) return 'is inside a hidden repository'
  return null
}

/** Candidate absolute paths for a user-supplied path, most specific first. */
function candidates(ctx: ProjectToolsContext, input: string): string[] {
  const path = input.trim().replace(/\\/g, '/').replace(/^@/, '')
  if (isAbsolute(path)) return [path]
  const repoPath = currentRepo(ctx)
  const out: string[] = []
  const clean = path.replace(/^(\.\/)+/, '')
  // "<repo>/x" means the run's worktree copy of that repository when the run works in it.
  if (repoPath && repoPath !== '.' && resolve(ctx.cwd) !== resolve(ctx.projectPath) && (clean === repoPath || clean.startsWith(`${repoPath}/`))) {
    out.push(join(ctx.cwd, clean.slice(repoPath.length)))
  }
  if (resolve(ctx.cwd) !== resolve(ctx.projectPath)) out.push(join(ctx.cwd, clean))
  out.push(join(ctx.projectPath, clean))
  return out
}

/** Resolves an existing path; symlinks are followed and the target must stay inside the allowed roots. */
function resolveSafe(ctx: ProjectToolsContext, input: string, kind: 'file' | 'dir'): { abs: string } | { error: string } {
  if (!input.trim()) return { error: 'Path is empty.' }
  if (/[\x00]/.test(input)) return { error: 'Path contains invalid characters.' }
  const r = roots(ctx)
  let firstRefusal: string | null = null
  for (const candidate of candidates(ctx, input)) {
    const abs = real(candidate)
    if (!abs) continue
    const why = refusal(abs, r)
    if (why) { firstRefusal ??= `Refused: "${input}" ${why}.`; continue }
    let stat
    try { stat = statSync(abs) } catch { continue }
    if (kind === 'file' && !stat.isFile()) { firstRefusal ??= `"${input}" is not a file.`; continue }
    if (kind === 'dir' && !stat.isDirectory()) { firstRefusal ??= `"${input}" is not a folder.`; continue }
    return { abs }
  }
  return { error: firstRefusal ?? `"${input}" was not found in the project folder${resolve(ctx.cwd) !== resolve(ctx.projectPath) ? ' or your working directory' : ''}.` }
}

/** A readable label: relative to the project folder, worktree files shown under their repository. */
function label(ctx: ProjectToolsContext, abs: string): string {
  const r = roots(ctx)
  const repoPath = currentRepo(ctx)
  if (r.cwd !== r.project && inside(abs, r.cwd)) {
    const rel = relative(r.cwd, abs).split(sep).join('/')
    return repoPath && repoPath !== '.' ? `${repoPath}/${rel}` : rel || '.'
  }
  if (inside(abs, r.project)) return relative(r.project, abs).split(sep).join('/') || '.'
  return abs
}

// ---------- line indexing & bounded text slices ----------

function computeLineStarts(body: string): number[] {
  const starts = [0]
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 10 && i + 1 < body.length) starts.push(i + 1)
  }
  return starts
}

/** 1-based line number containing character position `pos`. */
function lineAtPosition(lineStarts: number[], pos: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= pos) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

function validatePositiveInt(name: string, value: unknown, max: number): string | null {
  if (value === undefined) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    return `${name} must be an integer between 1 and ${max}.`
  }
  return null
}

function boundedTextFile(
  resource: string,
  displayLabel: string,
  body: string,
  rawOffset: unknown,
  rawLimit: unknown,
  cursor: unknown,
  prefixHeader?: string
): ToolResult {
  const offsetErr = validatePositiveInt('offset', rawOffset, Number.MAX_SAFE_INTEGER)
  if (offsetErr) return fail(offsetErr)
  const limitErr = validatePositiveInt('limit', rawLimit, 5000)
  if (limitErr) return fail(limitErr)

  const lineStarts = computeLineStarts(body)
  const totalLines = lineStarts.length
  const offset = (rawOffset as number | undefined) ?? 1
  const limit = (rawLimit as number | undefined) ?? DEFAULT_LINES

  if (cursor === undefined && offset > totalLines) {
    return fail(`"${displayLabel}" has only ${totalLines} lines; offset ${offset} is past the end.`)
  }

  const start = cursorPosition(cursor, resource, body) ?? lineStarts[offset - 1]
  let end = start
  for (let count = 0; count < limit && end < body.length; count++) {
    const nl = body.indexOf('\n', end)
    end = nl < 0 ? body.length : nl + 1
  }

  const header = (s: number, e: number) => {
    const startLine = lineAtPosition(lineStarts, s)
    const endLine = e > s ? lineAtPosition(lineStarts, Math.max(s, e - 1)) : startLine
    return [prefixHeader, `${displayLabel} (lines ${startLine}-${endLine} of ${totalLines})`].filter(Boolean).join('\n\n')
  }

  return page(resource, body, cursor, {
    start,
    end,
    header,
    nextLineFor: (pos) => (pos === 0 || body.charCodeAt(pos - 1) === 10 ? lineAtPosition(lineStarts, pos) : undefined),
    extraFor: (s, e) => {
      const sLine = lineAtPosition(lineStarts, s)
      const eLine = e > s ? lineAtPosition(lineStarts, Math.max(s, e - 1)) : sLine
      const withinLine = e < body.length && body.charCodeAt(e - 1) !== 10
      return { startLine: sLine, endLine: eLine, totalLines, ...(withinLine ? { withinLine: true } : {}) }
    }
  })
}

// ---------- tools ----------

function repoLine(r: ProjectToolsRepo, current: string | null): string {
  const facts = [`branch ${r.branch ?? 'unknown'}`, r.origin ? `origin ${r.origin}` : 'no origin']
  if (r.isNew) facts.push('no commits yet')
  if (r.manifests.length) facts.push(`manifests: ${r.manifests.join(', ')}`)
  const desc = clipDescription(r.description)
  return `- ${r.path}${r.path === current ? ' (current)' : ''} — ${facts.join(', ')}${desc ? `\n  Description (written by the user): ${desc.split('\n').join('\n  ')}` : ''}`
}

export function projectOverview(ctx: ProjectToolsContext): string {
  const lines = [`Project: ${ctx.projectName}`, `Project folder: ${ctx.projectPath}`]
  if (ctx.kind === 'single' && ctx.isGitRepo) lines.push('Layout: the project folder is a single git repository.')
  else lines.push(`Layout: the project folder is a workspace (not a git repository) containing ${ctx.repos.length} visible ${ctx.repos.length === 1 ? 'repository' : 'repositories'}.`)
  if (!ctx.isGitRepo) lines.push('', WORKSPACE_RULE)
  lines.push('', 'Repositories:', ...(ctx.repos.length ? ctx.repos.map((r) => repoLine(r, ctx.currentRepo)) : ['(none)']))
  if (ctx.hiddenRepos.length) lines.push('', `Hidden repositories (do not change, not readable): ${ctx.hiddenRepos.join(', ')}`)
  const current = ctx.currentRepo === WORKSPACE_TARGET
    ? 'workspace files directly in the project folder (no repository)'
    : ctx.currentRepo === '.' ? 'the project repository' : ctx.currentRepo ?? 'not chosen yet (the project folder)'
  lines.push('', `This run works in: ${current}`, `Working directory: ${ctx.cwd}`)
  return lines.join('\n')
}

function projectInstructionsTool(ctx: ProjectToolsContext, rawScope: unknown, cursor?: unknown): ToolResult {
  const scope = rawScope === 'repo' || rawScope === 'workspace' ? rawScope : 'all'
  const repoPath = currentRepo(ctx)
  const r = roots(ctx)
  const repoRoots: string[] = []
  if (repoPath && repoPath !== '.') repoRoots.push(ctx.cwd, join(ctx.projectPath, repoPath))
  else if (repoPath === '.' || ctx.isGitRepo) repoRoots.push(ctx.cwd, ctx.projectPath)
  const sections: string[] = []
  const notes: string[] = []
  const readFrom = (dirs: string[], heading: string, labelFor: (name: string) => string) => {
    const files: string[] = []
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      for (const dir of dirs) {
        const abs = real(join(dir, name))
        if (!abs || refusal(abs, r)) continue
        const body = readIfExists(abs)
        if (body?.trim()) { files.push(`<project_file path="${labelFor(name)}">\n${body}\n</project_file>`); break }
      }
    }
    if (files.length) sections.push(`${heading}\n\n${files.join('\n\n')}`)
    return files.length
  }
  if (scope !== 'workspace') {
    if (!repoRoots.length) notes.push('This run has no current repository; use repository_info or read_file for a specific repository\'s AGENTS.md / CLAUDE.md.')
    else if (!readFrom(repoRoots, 'Instructions from the repository root:', (n) => repoPath && repoPath !== '.' ? `${repoPath}/${n}` : n)) notes.push('The repository root has no AGENTS.md or CLAUDE.md.')
  }
  const workspaceIsRepo = repoRoots.length > 0 && resolve(repoRoots.at(-1)!) === resolve(ctx.projectPath)
  if (scope !== 'repo' && !workspaceIsRepo) {
    if (!ctx.isGitRepo) sections.push(`Workspace rule: ${WORKSPACE_RULE}`)
    if (!readFrom([ctx.projectPath], 'Instructions from the project folder (it contains the repositories and describes how they fit together):', (n) => n)) notes.push('The project folder has no AGENTS.md or CLAUDE.md.')
  }
  const body = [...sections, ...notes].join('\n\n') || 'No project instruction files found.'
  return page(`project_instructions:${scope}`, body, cursor)
}

function findRepo(ctx: ProjectToolsContext, raw: unknown): { repo: ProjectToolsRepo } | { error: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'Pass "repo": a repository path from project_overview.' }
  const path = raw.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.'
  if (ctx.hiddenRepos.includes(path)) return { error: `Repository "${path}" is hidden in the project settings: it is not readable and must not be changed.` }
  const repo = ctx.repos.find((r) => r.path === path)
  if (!repo) return { error: `Unknown repository "${path}". Visible repositories: ${ctx.repos.map((r) => r.path).join(', ') || '(none)'}.` }
  return { repo }
}

function repositoryInfo(ctx: ProjectToolsContext, raw: unknown, a: Record<string, unknown>): ToolResult {
  const found = findRepo(ctx, raw)
  if ('error' in found) return fail(found.error)
  if (a.includeReadme !== undefined && typeof a.includeReadme !== 'boolean') {
    return fail('includeReadme must be a boolean.')
  }
  const { repo } = found
  const dir = repo.path === ctx.currentRepo ? ctx.cwd : join(ctx.projectPath, repo.path)
  const r = roots(ctx)
  const readSafeLocal = (name: string): { abs: string; body: string } | { error: string } | null => {
    const abs = real(join(dir, name))
    if (!abs) return null
    const why = refusal(abs, r)
    if (why) return { error: `Refused: "${name}" ${why}.` }
    let stat
    try { stat = statSync(abs) } catch { return null }
    if (!stat.isFile()) return null
    if (stat.size > MAX_FILE_BYTES) return { error: `"${name}" is too large (${stat.size} bytes); use native file tools.` }
    if (isBinary(abs)) return { error: `"${name}" is binary.` }
    const body = readIfExists(abs)
    return body === null ? null : { abs, body }
  }

  const lines = [
    `Repository: ${repo.path}${repo.path === ctx.currentRepo ? ' (current; files read from your working directory)' : ''}`,
    `Branch: ${repo.branch ?? 'unknown'}`,
    `Origin: ${repo.origin ?? 'none'}`,
    `Manifests: ${repo.manifests.join(', ') || '(none)'}`
  ]
  if (repo.isNew) lines.push('State: new repository with no commits yet; it is empty.')
  lines.push('', `Description (written by the user): ${clipDescription(repo.description) || '(none)'}`)

  const pkg = readSafeLocal('package.json')
  if (pkg && 'body' in pkg) {
    try {
      const json = JSON.parse(pkg.body) as Record<string, unknown>
      const info: Record<string, unknown> = {}
      for (const key of ['name', 'description', 'scripts'] as const) if (json[key] !== undefined) info[key] = json[key]
      lines.push('', 'package.json:', JSON.stringify(info, null, 2))
    } catch { lines.push('', 'package.json: (invalid JSON)') }
  }

  const readmePath = repo.path === '.' ? 'README.md' : `${repo.path}/README.md`
  const readmeAbs = real(join(dir, 'README.md'))
  const hasReadme = !!readmeAbs && !refusal(readmeAbs, r)
  if (!a.includeReadme) {
    const omissions = hasReadme ? [`README.md omitted by default; pass includeReadme=true (optional readmeOffset/readmeLimit) or read_file("${readmePath}")`] : []
    lines.push('', hasReadme ? `README.md: omitted by default. Pass includeReadme=true (optional readmeOffset/readmeLimit) or read_file("${readmePath}").` : 'README.md: (none)')
    return page(`repository_info:${repo.path}`, lines.join('\n'), a.cursor, { omissions })
  }

  const readme = readSafeLocal('README.md')
  if (!readme) {
    lines.push('', 'README.md: (none)')
    return page(`repository_info:${repo.path}:readme`, lines.join('\n'), a.cursor)
  }
  if ('error' in readme) {
    lines.push('', `README.md: ${readme.error}`)
    return page(`repository_info:${repo.path}:readme`, lines.join('\n'), a.cursor, { omissions: [readme.error] })
  }

  const metaHeader = a.cursor === undefined ? lines.join('\n') : `Repository: ${repo.path} (README continuation)`
  return boundedTextFile(
    `repository_info:${repo.path}:readme`,
    `README: ${label(ctx, readme.abs)}`,
    readme.body,
    a.readmeOffset,
    a.readmeLimit,
    a.cursor,
    metaHeader
  )
}

function listDocs(ctx: ProjectToolsContext, raw: unknown, cursor?: unknown): ToolResult {
  const r = roots(ctx)
  let start = r.project
  if (typeof raw === 'string' && raw.trim() && raw.trim() !== '.') {
    const repo = ctx.hiddenRepos.find((h) => raw.trim().replace(/\/+$/, '') === h)
    if (repo) return fail(`Repository "${repo}" is hidden in the project settings: it is not readable.`)
    const resolved = resolveSafe(ctx, raw, 'dir')
    if ('error' in resolved) return fail(resolved.error)
    start = resolved.abs
  }
  const found: string[] = []
  let more = false
  const walk = (dir: string, depth: number, underDocs: boolean): void => {
    if (more || depth > 10) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()) || a.name.localeCompare(b.name))
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      const abs = join(dir, e.name)
      if (e.isDirectory()) {
        if (DOC_SKIP.has(e.name) || e.name.startsWith('.')) continue
        if (r.hidden.some((h) => inside(abs, h))) continue
        walk(abs, depth + 1, underDocs || e.name.toLowerCase() === 'docs')
        if (more) return
      } else if (e.isFile() && (underDocs || /\.(md|mdx|txt)$/i.test(e.name))) {
        if (found.length >= MAX_DOCS) { more = true; return }
        found.push(label(ctx, abs))
      }
    }
  }
  walk(start, 0, segments(relative(r.project, start)).some((p) => p.toLowerCase() === 'docs'))
  if (!found.length) return text(`No docs found under ${label(ctx, start)}.`)
  const bodyLines = found.map((f) => `- ${f}`)
  const omissions: string[] = []
  if (more) {
    const note = `more than ${MAX_DOCS} entries; pass a narrower path`
    bodyLines.push(`…(${note})`)
    omissions.push(note)
  }
  return page(`list_docs:${label(ctx, start)}`, bodyLines.join('\n'), cursor, { omissions })
}

function isBinary(abs: string): boolean {
  const fd = openSync(abs, 'r')
  try {
    const buf = Buffer.alloc(8192)
    const n = readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, n).includes(0)
  } finally { closeSync(fd) }
}

function readFileTool(ctx: ProjectToolsContext, raw: unknown, rawOffset: unknown, rawLimit: unknown, cursor?: unknown): ToolResult {
  if (typeof raw !== 'string') return fail('Pass "path": a file path relative to the project folder.')
  const resolved = resolveSafe(ctx, raw, 'file')
  if ('error' in resolved) return fail(resolved.error)
  const { abs } = resolved
  const size = statSync(abs).size
  if (size > MAX_FILE_BYTES) return fail(`"${raw}" is too large (${size} bytes); use native file tools.`)
  if (isBinary(abs)) return fail(`"${raw}" is a binary file; only text files can be read.`)
  const body = readIfExists(abs)
  if (body === null) throw Error('File became unreadable')
  const fileLabel = label(ctx, abs)
  return boundedTextFile(`read_file:${fileLabel}`, `File: ${fileLabel}`, body, rawOffset, rawLimit, cursor)
}

const TASK_SECTIONS = ['summary', 'description', 'attachments', 'parent', 'plan', 'history'] as const

export function taskDetails(ctx: ProjectToolsContext, a: Record<string, unknown> = {}): { body: string; omissions: string[] } {
  const t = ctx.task
  if (!t) {
    return {
      body: 'This run has no task (for example project chat or a run outside the task pipeline). Use project_overview and project_instructions for project context.',
      omissions: []
    }
  }
  if (a.sections !== undefined && (!Array.isArray(a.sections) || a.sections.some((v) => typeof v !== 'string' || !(TASK_SECTIONS as readonly string[]).includes(v)))) {
    throw Error(`Invalid sections: allowed values are ${TASK_SECTIONS.join(', ')}.`)
  }
  const sections = [...new Set((a.sections ?? []) as string[])]
  const omitted = TASK_SECTIONS.filter((s) => !sections.includes(s))
  const available = [
    'summary',
    `description (${t.description.length} chars)`,
    `attachments (${t.attachments.length})`,
    `parent (${t.parentTitle || t.parentDescription ? 'present' : 'none'})`,
    `plan (${t.planInstructions ? 'present' : 'none'})`,
    `history (${t.history.length} retained${t.totalHistoryCount && t.totalHistoryCount > t.history.length ? ` of ${t.totalHistoryCount} completed runs` : ''}, cap 10)`
  ]
  const out = [
    `Task ${t.id}: ${t.title}`,
    `Available sections: ${available.join(', ')}`,
    `Omitted sections: ${omitted.join(', ') || 'none'}`
  ]
  const omissions: string[] = omitted.length ? [`omitted sections: ${omitted.join(', ')}`] : []

  if (sections.includes('summary')) out.push('', `Title: ${t.title}`)
  if (sections.includes('description')) out.push('', 'Description:', t.description || '(empty)')
  if (sections.includes('attachments')) out.push('', 'Attached files:', ...(t.attachments.length ? t.attachments.map((p) => `- ${p}`) : ['(none)']))
  if (sections.includes('parent')) {
    out.push('', 'Parent request:', ...(t.parentTitle || t.parentDescription ? [t.parentTitle ?? '', t.parentDescription ?? ''].filter(Boolean) : ['(none)']))
  }
  if (sections.includes('plan')) out.push('', 'Orchestrator plan:', t.planInstructions ?? '(none)', ...(t.acceptanceCriteria?.length ? ['', 'Acceptance criteria:', ...t.acceptanceCriteria.map((c, i) => `AC${i + 1}. ${c}`)] : []))
  if (sections.includes('history')) {
    const limit = a.historyLimit ?? 3
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10) {
      throw Error('historyLimit must be an integer between 1 and 10.')
    }
    const defaultOffset = Math.max(0, t.history.length - limit)
    const offset = a.historyOffset ?? defaultOffset
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > t.history.length) {
      throw Error(`historyOffset must be an integer between 0 and ${t.history.length}.`)
    }
    const end = Math.min(t.history.length, offset + limit)
    const totalNote = t.totalHistoryCount && t.totalHistoryCount > t.history.length
      ? ` Retained window holds the latest ${t.history.length} of ${t.totalHistoryCount} completed runs (max 10; not complete task history).`
      : ' Snapshot history retains at most 10 completed runs (not guaranteed to be complete task history).'
    out.push(
      '',
      `Retained history (${offset}..${end} of ${t.history.length}, chronological):${totalNote}`,
      ...(offset > 0 ? [`Earlier retained entries available via historyOffset=0, historyLimit=${offset}.`] : []),
      ...(end < t.history.length ? [`Later retained entries available via historyOffset=${end}, historyLimit=${t.history.length - end}.`] : [])
    )
    if (offset > 0) omissions.push(`earlier retained history entries 0..${offset} (use historyOffset=0)`)
    if (end < t.history.length) omissions.push(`later retained history entries ${end}..${t.history.length} (use historyOffset=${end})`)
    const slice = t.history.slice(offset, end)
    if (!slice.length) out.push('(no entries in selected range)')
    for (const h of slice) {
      out.push(`- ${h.role}${h.verdict ? ` (${h.verdict})` : ''}: ${h.summary}`)
      for (const c of h.comments ?? []) out.push(`    • ${c}`)
    }
  }
  return { body: out.join('\n'), omissions }
}

function taskDetailsTool(ctx: ProjectToolsContext, a: Record<string, unknown>): ToolResult {
  const { body, omissions } = taskDetails(ctx, a)
  const key = `task_details:${JSON.stringify([ctx.task?.id ?? null, a.sections ?? [], a.historyOffset ?? null, a.historyLimit ?? null])}`
  return page(key, body, a.cursor, { omissions })
}
