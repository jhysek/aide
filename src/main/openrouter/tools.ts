import { execFile } from 'node:child_process'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isAidePrivateTempName, type GuardContext } from '@shared/irreversible'
import type { AgentGuardSpec, LaunchProfile } from '../agents/types'
import { checkGuardPath, checkGuardTool, entryBelow, GUARD_INPUT_LIMIT, validateGuardContext } from '../agentGuard/paths'
import { systemTempRoots } from '../agentGuard/temp'
import { agentEnv } from '../env'
import { canonicalPath } from '../git/paths'
import { withProjectRuby } from '../toolchain/ruby'
import type { OpenRouterFunctionTool } from './mcpClient'
import { isOpenRouterSandboxAvailable, runSandboxedBash, spawnShellBounded } from './sandbox'
import { SandboxProxy } from './sandboxProxy'

export const MAX_TOOL_OUTPUT_BYTES = 32 * 1024
const DEFAULT_READ_LINES = 500
const MAX_READ_FILE_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024
const MAX_GLOB_MATCHES = 500
const MAX_GLOB_VISITED = 20_000
const DEFAULT_GREP_LIMIT = 100
const MAX_GREP_LIMIT = 500
const DEFAULT_BASH_TIMEOUT = 60
const MAX_BASH_TIMEOUT = 300

const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

export interface ToolExecResult {
  output: string
  isError: boolean
  images?: string[]
}

const READ_TOOL: OpenRouterFunctionTool = {
  type: 'function',
  function: {
    name: 'Read',
    description: 'Read a text file with line numbers (or inspect an image file if the model supports vision).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file_path: { type: 'string', description: 'Absolute or workspace-relative path to read.' },
        offset: { type: 'integer', description: '1-based starting line number (default 1).' },
        limit: { type: 'integer', description: 'Maximum number of lines to return (default 500).' }
      },
      required: ['file_path']
    }
  }
}

const GLOB_TOOL: OpenRouterFunctionTool = {
  type: 'function',
  function: {
    name: 'Glob',
    description: 'Find files matching a glob pattern (e.g. "**/*.ts") inside the workspace.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pattern: { type: 'string', description: 'Glob pattern using *, **, and ?.' },
        path: { type: 'string', description: 'Optional directory to search (defaults to workspace root).' }
      },
      required: ['pattern']
    }
  }
}

const GREP_TOOL: OpenRouterFunctionTool = {
  type: 'function',
  function: {
    name: 'Grep',
    description: 'Search file contents for a regular expression.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pattern: { type: 'string', description: 'Regular expression pattern to search for.' },
        path: { type: 'string', description: 'Optional file or directory to search (defaults to workspace root).' },
        glob: { type: 'string', description: 'Optional filename glob filter (e.g. "*.ts").' },
        ignore_case: { type: 'boolean', description: 'Case-insensitive search.' },
        limit: { type: 'integer', description: 'Maximum matching lines to return (default 100, max 500).' }
      },
      required: ['pattern']
    }
  }
}

const WRITE_TOOL: OpenRouterFunctionTool = {
  type: 'function',
  function: {
    name: 'Write',
    description: 'Create or overwrite a UTF-8 text file inside the workspace, creating parent directories if needed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file_path: { type: 'string', description: 'Absolute or workspace-relative path to write.' },
        content: { type: 'string', description: 'Full file contents to write.' }
      },
      required: ['file_path', 'content']
    }
  }
}

const EDIT_TOOL: OpenRouterFunctionTool = {
  type: 'function',
  function: {
    name: 'Edit',
    description: 'Replace an exact string in an existing file inside the workspace.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file_path: { type: 'string', description: 'Absolute or workspace-relative path to edit.' },
        old_string: { type: 'string', description: 'Exact text to replace.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' }
      },
      required: ['file_path', 'old_string', 'new_string']
    }
  }
}

const BASH_TOOL: OpenRouterFunctionTool = {
  type: 'function',
  function: {
    name: 'Bash',
    description: 'Run a shell command in the workspace.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        timeout: { type: 'integer', description: 'Timeout in seconds (default 60, max 300).' },
        description: { type: 'string', description: 'Short summary of what the command does.' }
      },
      required: ['command']
    }
  }
}

export function truncateToolOutput(text: string, limit = MAX_TOOL_OUTPUT_BYTES): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= limit) return text
  let end = limit
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  const head = bytes.subarray(0, end).toString('utf8')
  return `${head}\n… (truncated ${bytes.length - end} bytes)`
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

/** Allows unguarded workers to use system temp scratch space while denying private aIDE temp data and temp roots. */
export function isUnguardedTempScratch(target: string): boolean {
  const temps = [...new Set(systemTempRoots().flatMap((r) => [resolve(r), canonicalPath(r)]))]
  if (!temps.some((root) => root !== target && inside(root, target))) return false
  const tmp = tmpdir()
  const protectedDirs = [...new Set([...temps, resolve(tmp), canonicalPath(tmp)])]
  if (protectedDirs.some((dir) => inside(target, dir) || target === dir)) return false
  if (protectedDirs.some((parent) => isAidePrivateTempName(entryBelow(parent, target)))) return false
  return true
}

function loadGuardSpec(guard: AgentGuardSpec): { context: GuardContext; sandboxDenyWrite: string[] } {
  if (typeof guard.contextFile !== 'string' || !guard.contextFile.trim() || !isAbsolute(guard.contextFile) || guard.contextFile.includes('\0')) {
    throw Error('Invalid OpenRouter agent guard contextFile.')
  }
  for (const field of ['sandboxDenyWrite', 'sandboxAllowWrite'] as const) {
    const paths: unknown = guard[field]
    if (!Array.isArray(paths) || paths.some((p) =>
      typeof p !== 'string' || !p.trim() || !isAbsolute(p) || p.includes('\0') || (field === 'sandboxAllowWrite' && (resolve(p) === '/' || canonicalPath(p) === '/')))) {
      throw Error(`Invalid OpenRouter agent guard ${field}.`)
    }
  }
  let fd: number | undefined
  try {
    fd = openSync(guard.contextFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > GUARD_INPUT_LIMIT || (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())) {
      throw Error('Invalid or non-private guard context file.')
    }
    const buf = Buffer.alloc(GUARD_INPUT_LIMIT + 1)
    let size = 0, count: number
    do {
      count = readSync(fd, buf, size, buf.length - size, null)
      size += count
      if (size > GUARD_INPUT_LIMIT) throw Error('Guard context limit exceeded.')
    } while (count > 0)
    const ctx = validateGuardContext(JSON.parse(buf.toString('utf8', 0, size)))
    ctx.forbiddenRoots = [...ctx.forbiddenRoots, resolve(guard.contextFile)]
    return { context: ctx, sandboxDenyWrite: guard.sandboxDenyWrite.map(canonicalPath) }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  let rx = '^'
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i]
    if (c === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') { rx += '(?:.*/)?'; i += 2 }
        else { rx += '.*'; i += 1 }
      } else {
        rx += '[^/]*'
      }
    } else if (c === '?') {
      rx += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(c)) {
      rx += '\\' + c
    } else {
      rx += c
    }
  }
  rx += '$'
  return new RegExp(rx)
}

export interface BuiltinToolSuiteOptions {
  cwd: string
  readOnly: boolean
  profile?: LaunchProfile
  allowImages: boolean
  readablePaths?: string[]
  referenceFiles?: string[]
  images?: string[]
  guard?: AgentGuardSpec
}

export class BuiltinToolSuite {
  readonly definitions: OpenRouterFunctionTool[]
  readonly names: Set<string>
  private readonly canonicalCwd: string
  private readonly readableRoots: string[]
  private readonly readableFiles: string[]
  private readonly guardState?: { context: GuardContext; sandboxDenyWrite: string[] }
  private proxy?: SandboxProxy

  constructor(private readonly opts: BuiltinToolSuiteOptions) {
    this.canonicalCwd = canonicalPath(opts.cwd)
    if (opts.guard) {
      this.guardState = loadGuardSpec(opts.guard)
    }

    const roots = [this.canonicalCwd]
    const files: string[] = []
    for (const p of opts.readablePaths ?? []) {
      try {
        const canon = canonicalPath(p)
        if (existsSync(canon) && lstatSync(canon).isDirectory()) roots.push(canon)
        else roots.push(canonicalPath(dirname(canon)))
      } catch { /* ignore unreadable path entry */ }
    }
    for (const p of [...(opts.referenceFiles ?? []), ...(opts.images ?? [])]) {
      try {
        const canon = canonicalPath(p)
        if (existsSync(canon) && lstatSync(canon).isDirectory()) roots.push(canon)
        else files.push(canon)
      } catch { /* ignore */ }
    }
    this.readableRoots = [...new Set(roots)]
    this.readableFiles = [...new Set(files)]

    if (opts.profile === 'title') {
      this.definitions = []
    } else if (opts.readOnly) {
      this.definitions = [READ_TOOL, GLOB_TOOL, GREP_TOOL]
    } else {
      this.definitions = [READ_TOOL, GLOB_TOOL, GREP_TOOL, WRITE_TOOL, EDIT_TOOL, BASH_TOOL]
    }
    this.names = new Set(this.definitions.map((t) => t.function.name))
  }

  has(name: string): boolean {
    return this.names.has(name)
  }

  async init(): Promise<void> {
    if (this.guardState && !this.opts.readOnly && this.opts.profile !== 'title') {
      if (!isOpenRouterSandboxAvailable()) {
        throw Error('OpenRouter guarded execution requires macOS sandbox-exec, which is unavailable on this platform.')
      }
      this.proxy = new SandboxProxy()
      await this.proxy.start()
    }
  }

  async close(): Promise<void> {
    if (this.proxy) {
      await this.proxy.close()
      this.proxy = undefined
    }
  }

  private canReadUnguarded(target: string): boolean {
    return this.readableRoots.some((root) => inside(root, target)) || this.readableFiles.includes(target) || isUnguardedTempScratch(target)
  }

  private canReadPath(target: string): boolean {
    if (this.guardState) {
      return checkGuardPath(target, this.guardState.context, this.canonicalCwd, 'read').allow
    }
    return this.canReadUnguarded(target)
  }

  private resolveTarget(rawPath: string): string {
    if (!rawPath || rawPath.includes('\0')) throw Error('Invalid path.')
    const abs = isAbsolute(rawPath) ? rawPath : resolve(this.canonicalCwd, rawPath)
    return canonicalPath(abs)
  }

  async execute(name: string, rawArgs: unknown, signal?: AbortSignal): Promise<ToolExecResult> {
    if (!this.names.has(name)) {
      return { isError: true, output: `Tool "${name}" is not available in this mode.` }
    }
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      return { isError: true, output: `Invalid arguments for ${name}: expected a JSON object.` }
    }

    // In guarded mode, validate EVERY built-in tool call against Agent Guard before execution.
    if (this.guardState) {
      const verdict = checkGuardTool(
        { hook_event_name: 'PreToolUse', cwd: this.canonicalCwd, tool_name: name, tool_input: rawArgs },
        this.guardState.context
      )
      if (!verdict.allow) {
        return { isError: true, output: `Guard denied: ${verdict.reason}` }
      }
    }

    const args = rawArgs as Record<string, unknown>
    try {
      switch (name) {
        case 'Read': return this.runRead(args)
        case 'Glob': return this.runGlob(args)
        case 'Grep': return await this.runGrep(args, signal)
        case 'Write': return this.runWrite(args)
        case 'Edit': return this.runEdit(args)
        case 'Bash': return await this.runBash(args, signal)
        default: return { isError: true, output: `Unsupported tool: ${name}` }
      }
    } catch (error) {
      return { isError: true, output: truncateToolOutput(error instanceof Error ? error.message : 'Tool execution failed.') }
    }
  }

  private runRead(args: Record<string, unknown>): ToolExecResult {
    if (typeof args.file_path !== 'string' || !args.file_path.trim()) {
      return { isError: true, output: 'Read requires a non-empty file_path.' }
    }
    const target = this.resolveTarget(args.file_path)
    if (!this.canReadPath(target)) {
      return { isError: true, output: `Access denied: cannot read ${args.file_path}` }
    }
    if (!existsSync(target)) return { isError: true, output: `File not found: ${args.file_path}` }
    const stat = lstatSync(target)
    if (stat.isDirectory()) return { isError: true, output: `Path is a directory: ${args.file_path}` }

    const mime = IMAGE_EXT_MIME[extname(target).toLowerCase()]
    if (mime) {
      if (!this.opts.allowImages) {
        return { isError: false, output: `Image file ${args.file_path} (${stat.size} bytes). Selected model cannot read image inputs.` }
      }
      if (stat.size > MAX_IMAGE_FILE_BYTES) {
        return { isError: true, output: `Image file exceeds ${MAX_IMAGE_FILE_BYTES} bytes.` }
      }
      const dataUrl = `data:${mime};base64,${readFileSync(target).toString('base64')}`
      return { isError: false, output: `Read image ${args.file_path} (${mime}, ${stat.size} bytes).`, images: [dataUrl] }
    }

    if (stat.size > MAX_READ_FILE_BYTES) {
      return { isError: true, output: `File is too large (${stat.size} bytes). Use Grep or specify a narrower file.` }
    }
    const text = readFileSync(target, 'utf8')
    const lines = text.split('\n')
    const offset = typeof args.offset === 'number' && Number.isInteger(args.offset) && args.offset >= 1 ? args.offset : 1
    const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit >= 1 ? Math.min(args.limit, 2000) : DEFAULT_READ_LINES
    const startIdx = offset - 1
    if (startIdx >= lines.length && lines.length > 0) {
      return { isError: false, output: `(file has ${lines.length} lines; offset ${offset} is past EOF)` }
    }
    const slice = lines.slice(startIdx, startIdx + limit)
    const numbered = slice.map((line, i) => `${startIdx + i + 1}: ${line}`).join('\n')
    const header = `Showing lines ${offset}-${startIdx + slice.length} of ${lines.length}`
    return { isError: false, output: truncateToolOutput(`${header}\n${numbered}`) }
  }

  private runWrite(args: Record<string, unknown>): ToolExecResult {
    if (typeof args.file_path !== 'string' || !args.file_path.trim()) {
      return { isError: true, output: 'Write requires a non-empty file_path.' }
    }
    if (typeof args.content !== 'string') {
      return { isError: true, output: 'Write requires a string content.' }
    }
    const target = this.resolveTarget(args.file_path)
    const inWorkspace = inside(this.canonicalCwd, target)
    if (!this.guardState && !inWorkspace && !isUnguardedTempScratch(target)) {
      return { isError: true, output: `Write denied: ${args.file_path} is outside workspace root.` }
    }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, args.content, 'utf8')
    const bytes = Buffer.byteLength(args.content, 'utf8')
    const rel = relative(this.canonicalCwd, target) || args.file_path
    return { isError: false, output: `Wrote ${bytes} bytes to ${rel}` }
  }

  private runEdit(args: Record<string, unknown>): ToolExecResult {
    if (typeof args.file_path !== 'string' || !args.file_path.trim()) {
      return { isError: true, output: 'Edit requires a non-empty file_path.' }
    }
    if (typeof args.old_string !== 'string' || !args.old_string) {
      return { isError: true, output: 'Edit requires a non-empty old_string.' }
    }
    if (typeof args.new_string !== 'string') {
      return { isError: true, output: 'Edit requires a string new_string.' }
    }
    const target = this.resolveTarget(args.file_path)
    const inWorkspace = inside(this.canonicalCwd, target)
    if (!this.guardState && !inWorkspace && !isUnguardedTempScratch(target)) {
      return { isError: true, output: `Edit denied: ${args.file_path} is outside workspace root.` }
    }
    if (!existsSync(target) || lstatSync(target).isDirectory()) {
      return { isError: true, output: `File not found: ${args.file_path}` }
    }
    const content = readFileSync(target, 'utf8')
    const parts = content.split(args.old_string)
    const count = parts.length - 1
    if (count === 0) return { isError: true, output: 'Edit failed: old_string not found in file.' }
    if (count > 1 && args.replace_all !== true) {
      return { isError: true, output: `Edit failed: old_string matched ${count} times. Provide more context or set replace_all: true.` }
    }
    const updated = args.replace_all === true
      ? parts.join(args.new_string)
      : parts[0] + args.new_string + parts.slice(1).join(args.old_string)
    writeFileSync(target, updated, 'utf8')
    const rel = relative(this.canonicalCwd, target) || args.file_path
    return { isError: false, output: `Edited ${rel} (${args.replace_all === true ? count : 1} replacement${args.replace_all === true && count > 1 ? 's' : ''}).` }
  }

  private runGlob(args: Record<string, unknown>): ToolExecResult {
    if (typeof args.pattern !== 'string' || !args.pattern.trim()) {
      return { isError: true, output: 'Glob requires a non-empty pattern.' }
    }
    const base = typeof args.path === 'string' && args.path.trim() ? this.resolveTarget(args.path) : this.canonicalCwd
    if (!this.canReadPath(base)) return { isError: true, output: `Access denied: ${args.path ?? '.'}` }
    if (!existsSync(base) || !lstatSync(base).isDirectory()) {
      return { isError: true, output: `Directory not found: ${args.path ?? '.'}` }
    }

    const pattern = args.pattern.trim()
    const regex = globToRegExp(pattern)
    const skipGit = !pattern.includes('.git')
    const skipNodeModules = !pattern.includes('node_modules')
    const matches: string[] = []
    let visited = 0
    let hitCap = false

    const walk = (dir: string) => {
      if (matches.length >= MAX_GLOB_MATCHES || visited >= MAX_GLOB_VISITED) { hitCap = true; return }
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (matches.length >= MAX_GLOB_MATCHES || visited >= MAX_GLOB_VISITED) { hitCap = true; return }
        visited++
        if (entry.name === '.git' && skipGit) continue
        if (entry.name === 'node_modules' && skipNodeModules) continue
        const full = join(dir, entry.name)
        if (entry.isSymbolicLink()) continue
        if (this.guardState && !this.canReadPath(full)) continue
        const relPosix = relative(base, full).split(sep).join('/')
        if (entry.isDirectory()) {
          walk(full)
        } else if (regex.test(relPosix) || (!pattern.includes('/') && regex.test(entry.name))) {
          matches.push(relPosix)
        }
      }
    }
    walk(base)
    if (!matches.length) return { isError: false, output: 'No files matched.' }
    const suffix = hitCap ? '\n… (result limit reached)' : ''
    return { isError: false, output: truncateToolOutput(matches.join('\n') + suffix) }
  }

  private async runGrep(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolExecResult> {
    if (typeof args.pattern !== 'string' || !args.pattern) {
      return { isError: true, output: 'Grep requires a non-empty pattern.' }
    }
    const target = typeof args.path === 'string' && args.path.trim() ? this.resolveTarget(args.path) : this.canonicalCwd
    if (!this.canReadPath(target)) return { isError: true, output: `Access denied: ${args.path ?? '.'}` }
    if (!existsSync(target)) return { isError: true, output: `Path not found: ${args.path ?? '.'}` }

    const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit >= 1
      ? Math.min(args.limit, MAX_GREP_LIMIT)
      : DEFAULT_GREP_LIMIT
    const ignoreCase = args.ignore_case === true
    const globFilter = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : undefined

    const rgArgs = ['--no-heading', '--line-number', '--color=never', '--with-filename', '--max-count', String(limit)]
    if (ignoreCase) rgArgs.push('-i')
    if (globFilter) rgArgs.push('--glob', globFilter)
    rgArgs.push('--', args.pattern, target)

    const rgResult = await new Promise<{ missing: boolean; code: number | null; stdout: string; stderr: string }>((resolvePromise) => {
      const child = execFile('rg', rgArgs, { cwd: this.canonicalCwd, env: agentEnv(), maxBuffer: 2 * 1024 * 1024, timeout: 15_000 }, (error, stdout, stderr) => {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT') {
          resolvePromise({ missing: true, code: null, stdout: '', stderr: '' })
          return
        }
        const exitCode = typeof (error as any)?.code === 'number' ? (error as any).code : error ? 2 : 0
        resolvePromise({ missing: false, code: exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      })
      const onAbort = () => { child.kill('SIGKILL') }
      signal?.addEventListener('abort', onAbort, { once: true })
      child.once('close', () => signal?.removeEventListener('abort', onAbort))
    })

    if (!rgResult.missing) {
      if (rgResult.code === 1) return { isError: false, output: 'No matches found.' }
      if (rgResult.code !== 0) return { isError: true, output: truncateToolOutput(rgResult.stderr.trim() || 'Grep failed.') }
      const filtered: string[] = []
      for (const line of rgResult.stdout.split('\n')) {
        if (!line) continue
        const match = line.match(/^(.*?):(\d+):(.*)$/)
        if (match) {
          const filePath = canonicalPath(isAbsolute(match[1]) ? match[1] : resolve(this.canonicalCwd, match[1]))
          if (!this.canReadPath(filePath)) continue
          const rel = relative(this.canonicalCwd, filePath) || match[1]
          filtered.push(`${rel}:${match[2]}:${match[3]}`)
        } else {
          filtered.push(line)
        }
        if (filtered.length >= limit) break
      }
      return { isError: false, output: truncateToolOutput(filtered.length ? filtered.join('\n') : 'No matches found.') }
    }

    // Pure-Node fallback when ripgrep (`rg`) is unavailable.
    let regex: RegExp
    try { regex = new RegExp(args.pattern, ignoreCase ? 'i' : '') } catch (e) {
      return { isError: true, output: `Invalid regex pattern: ${e instanceof Error ? e.message : String(e)}` }
    }
    const globRegex = globFilter ? globToRegExp(globFilter) : null
    const matches: string[] = []
    const searchFile = (filePath: string) => {
      if (matches.length >= limit) return
      if (!this.canReadPath(filePath)) return
      const rel = relative(this.canonicalCwd, filePath).split(sep).join('/')
      if (globRegex && !globRegex.test(rel) && !globRegex.test(filePath.split(sep).pop() ?? '')) return
      let stat
      try { stat = lstatSync(filePath) } catch { return }
      if (!stat.isFile() || stat.size > MAX_READ_FILE_BYTES) return
      let buf: Buffer
      try { buf = readFileSync(filePath) } catch { return }
      if (buf.subarray(0, 8192).includes(0)) return // skip binary files
      const lines = buf.toString('utf8').split('\n')
      for (let i = 0; i < lines.length && matches.length < limit; i++) {
        if (regex.test(lines[i])) matches.push(`${rel}:${i + 1}:${lines[i]}`)
      }
    }
    const stat = lstatSync(target)
    if (stat.isFile()) {
      searchFile(target)
    } else {
      let visited = 0
      const walk = (dir: string) => {
        if (matches.length >= limit || visited >= MAX_GLOB_VISITED) return
        let entries
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const entry of entries) {
          if (matches.length >= limit || visited >= MAX_GLOB_VISITED) return
          visited++
          if (entry.name === '.git' || entry.name === 'node_modules' || entry.isSymbolicLink()) continue
          const full = join(dir, entry.name)
          if (entry.isDirectory()) walk(full)
          else searchFile(full)
        }
      }
      walk(target)
    }
    return { isError: false, output: truncateToolOutput(matches.length ? matches.join('\n') : 'No matches found.') }
  }

  private async runBash(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolExecResult> {
    if (typeof args.command !== 'string' || !args.command.trim()) {
      return { isError: true, output: 'Bash requires a non-empty command string.' }
    }
    if (args.run_in_background === true) {
      return { isError: true, output: 'Background Bash commands are not supported.' }
    }
    const rawTimeout = typeof args.timeout === 'number' && Number.isFinite(args.timeout) ? Math.trunc(args.timeout) : DEFAULT_BASH_TIMEOUT
    const timeoutSec = Math.max(1, Math.min(MAX_BASH_TIMEOUT, rawTimeout))

    if (this.guardState) {
      if (!this.proxy || !this.proxy.port) {
        return { isError: true, output: 'Sandbox proxy is not running; command was not executed.' }
      }
      const res = await runSandboxedBash({
        command: args.command,
        cwd: this.canonicalCwd,
        timeoutSec,
        guardContext: this.guardState.context,
        sandboxDenyWrite: this.guardState.sandboxDenyWrite,
        proxyPort: this.proxy.port,
        signal,
        outputLimit: MAX_TOOL_OUTPUT_BYTES
      })
      return { isError: !res.ok, output: res.output || (res.ok ? '(no output)' : 'Command failed.') }
    }

    const res = await spawnShellBounded({
      executable: '/bin/sh',
      args: ['-c', args.command],
      cwd: this.canonicalCwd,
      env: withProjectRuby(this.canonicalCwd, agentEnv()).env,
      timeoutSec,
      signal,
      outputLimit: MAX_TOOL_OUTPUT_BYTES
    })
    return { isError: !res.ok, output: res.output || (res.ok ? '(no output)' : 'Command failed.') }
  }
}
