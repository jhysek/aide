import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type RubyManager = 'rvm' | 'rbenv' | 'asdf' | 'mise' | 'chruby'

export interface ResolvedRuby {
  version: string
  requested: string
  source: string
  manager: RubyManager
  path: string
  gemset?: string
}

export interface ProjectRubyResult<T extends Record<string, string | undefined> = Record<string, string>> {
  env: T
  ruby?: ResolvedRuby
  note?: string
}

interface RequestedRuby {
  version: string
  source: string
  gemset?: string
  matchedDir: string
  watchedFiles: string[]
}

interface CacheWatcher {
  path: string
  sig: string
}

interface CachedResolution {
  ruby?: ResolvedRuby
  note?: string
  watchers: CacheWatcher[]
}

const MANAGER_PRIORITY: readonly RubyManager[] = ['rvm', 'rbenv', 'asdf', 'mise', 'chruby']
const VERSION_RE = /^\d+(?:\.\d+){1,2}(?:-[a-zA-Z0-9._-]+)?$/
const GEMSET_RE = /^[a-zA-Z0-9._-]+$/
const MAX_CACHE_ENTRIES = 128

const resolutionCache = new Map<string, CachedResolution>()

export function clearRubyCache(): void {
  resolutionCache.clear()
}

function safeRealpath(p: string): string | undefined {
  try {
    return realpathSync(p)
  } catch {
    return undefined
  }
}

function statSig(p: string): string {
  try {
    const st = statSync(p, { bigint: true, throwIfNoEntry: false })
    if (!st) return 'missing'
    return `${st.isDirectory() ? 'd' : 'f'}:${st.ino}:${st.size}:${st.mtimeNs}`
  } catch {
    return 'missing'
  }
}

function isFile(p: string): boolean {
  try {
    const st = statSync(p, { throwIfNoEntry: false })
    return Boolean(st?.isFile())
  } catch {
    return false
  }
}

function isDir(p: string): boolean {
  try {
    const st = statSync(p, { throwIfNoEntry: false })
    return Boolean(st?.isDirectory())
  } catch {
    return false
  }
}

function safeReadText(p: string): string | undefined {
  if (!isFile(p)) return undefined
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return undefined
  }
}

function normalizeVersion(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const stripped = trimmed.startsWith('ruby-') ? trimmed.slice('ruby-'.length) : trimmed
  return VERSION_RE.test(stripped) ? stripped : undefined
}

function isValidGemset(raw: string): boolean {
  return GEMSET_RE.test(raw) && raw !== '.' && raw !== '..'
}

function stripHashComment(line: string): string {
  const idx = line.indexOf('#')
  return (idx >= 0 ? line.slice(0, idx) : line).trim()
}

function stripQuotedHashComment(line: string): string {
  let quote: '"' | "'" | undefined
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++
      } else if (ch === quote) {
        quote = undefined
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#') {
      return line.slice(0, i).trim()
    }
  }
  return line.trim()
}

type VersionPinResult =
  | { kind: 'version'; version: string; gemset?: string }
  | { kind: 'unsupported' }
  | { kind: 'none' }

type GemfilePinResult =
  | { kind: 'version'; version: string; watchedFiles: string[] }
  | { kind: 'unsupported'; watchedFiles?: string[] }
  | { kind: 'none'; watchedFiles?: string[] }

function parseRubyVersionContent(text: string): VersionPinResult {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripHashComment(rawLine)
    if (!line) continue
    const atIdx = line.indexOf('@')
    let versionPart = line
    let gemset: string | undefined
    if (atIdx >= 0) {
      versionPart = line.slice(0, atIdx)
      const rawGemset = line.slice(atIdx + 1)
      if (!isValidGemset(rawGemset)) return { kind: 'unsupported' }
      gemset = rawGemset
    }
    const version = normalizeVersion(versionPart)
    if (!version) return { kind: 'unsupported' }
    return { kind: 'version', version, gemset }
  }
  return { kind: 'none' }
}

function parseToolVersionsContent(text: string): VersionPinResult {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripHashComment(rawLine)
    if (!line) continue
    const match = line.match(/^ruby\s+(.+)$/)
    if (!match) continue
    const token = match[1].trim().split(/\s+/)[0]
    if (!token || token === 'system' || token.startsWith('ref:') || token.startsWith('path:')) {
      return { kind: 'unsupported' }
    }
    const version = normalizeVersion(token)
    if (version) return { kind: 'version', version }
    return { kind: 'unsupported' }
  }
  return { kind: 'none' }
}

function extractTomlString(expr: string): string | undefined {
  const trimmed = expr.trim()
  const direct = trimmed.match(/^(?:"([^"]+)"|'([^']+)')$/)
  if (direct) return direct[1] ?? direct[2]
  if (trimmed.startsWith('[')) {
    const first = trimmed.match(/^\[\s*(?:"([^"]+)"|'([^']+)')/)
    if (first) return first[1] ?? first[2]
  }
  if (trimmed.startsWith('{')) {
    const ver = trimmed.match(/\bversion\s*=\s*(?:"([^"]+)"|'([^']+)')/)
    if (ver) return ver[1] ?? ver[2]
  }
  return undefined
}

function hasUnclosedDelimiters(text: string): boolean {
  let square = 0
  let curly = 0
  let quote: '"' | "'" | undefined
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\' && quote === '"') i++
      else if (ch === quote) quote = undefined
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '[') {
      square++
    } else if (ch === ']') {
      square = Math.max(0, square - 1)
    } else if (ch === '{') {
      curly++
    } else if (ch === '}') {
      curly = Math.max(0, curly - 1)
    }
  }
  return square > 0 || curly > 0 || quote !== undefined
}

function parseMiseTomlContent(text: string): VersionPinResult {
  let section: 'root' | 'tools' | 'tools.ruby' | 'other' = 'root'
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = stripQuotedHashComment(lines[i])
    if (!line) continue
    if (/^\[\[[^\]]+\]\]$/.test(line)) {
      section = 'other'
      continue
    }
    const header = line.match(/^\[([^\]]+)\]$/)
    if (header) {
      const name = header[1].trim()
      if (name === 'tools') section = 'tools'
      else if (name === 'tools.ruby') section = 'tools.ruby'
      else section = 'other'
      continue
    }
    if (section !== 'tools' && section !== 'tools.ruby') continue

    const keyMatch = section === 'tools'
      ? line.match(/^(?:ruby|"ruby"|'ruby')\s*=\s*(.+)$/)
      : line.match(/^(?:version|"version"|'version')\s*=\s*(.+)$/)
    if (!keyMatch) continue

    let expr = keyMatch[1].trim()
    while (hasUnclosedDelimiters(expr) && i + 1 < lines.length) {
      const next = stripQuotedHashComment(lines[i + 1])
      if (/^\[\[[^\]]+\]\]$/.test(next) || /^\[([^\]]+)\]$/.test(next)) break
      i++
      if (next) expr += ' ' + next
    }
    if (hasUnclosedDelimiters(expr)) return { kind: 'unsupported' }
    const raw = extractTomlString(expr)
    if (!raw || raw === 'system') return { kind: 'unsupported' }
    const version = normalizeVersion(raw)
    if (version) return { kind: 'version', version }
    return { kind: 'unsupported' }
  }
  return { kind: 'none' }
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath)
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function hasNonMriGemfileEngine(args: string): boolean {
  const engineMatch = args.match(/(?:^|,)\s*(?:engine\s*:|:engine\s*=>)\s*(?:(['"])([^'"]+)\1|:([a-zA-Z0-9_]+))/)
  if (!engineMatch) return false
  const engine = engineMatch[2] ?? engineMatch[3]
  return Boolean(engine && engine !== 'ruby')
}

function parseGemfileContent(text: string, dir: string): GemfilePinResult {
  const realDir = safeRealpath(dir) ?? dir
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripQuotedHashComment(rawLine)
    if (!line) continue
    const rubyMatch = line.match(/^ruby(?:\s+|\()(.*)$/)
    if (!rubyMatch) continue
    const args = rubyMatch[1].trim()
    if (hasNonMriGemfileEngine(args)) {
      return { kind: 'unsupported' }
    }

    const fileMatch = args.match(/^(?:file\s*:|:file\s*=>)\s*(['"])([^'"]+)\1(?:\s*,|\s*\)|$)/)
    if (fileMatch) {
      const relRef = fileMatch[2].trim()
      if (!relRef || isAbsolute(relRef) || relRef.includes('\0')) return { kind: 'none' }
      const target = resolve(dir, relRef)
      if (!isInsideDir(dir, target)) return { kind: 'none' }
      const realTarget = safeRealpath(target)
      if (!realTarget) return { kind: 'none', watchedFiles: [target] }
      if (!isInsideDir(realDir, realTarget)) return { kind: 'none' }
      const refText = safeReadText(target)
      if (refText === undefined) return { kind: 'none', watchedFiles: [target] }
      const parsed = parseRubyVersionContent(refText)
      if (parsed.kind === 'version') return { kind: 'version', version: parsed.version, watchedFiles: [target] }
      if (parsed.kind === 'unsupported') return { kind: 'unsupported', watchedFiles: [target] }
      return { kind: 'none', watchedFiles: [target] }
    }

    const literalMatch = args.match(/^(['"])([^'"]+)\1(?:\s*,|\s*\)|$)/)
    if (!literalMatch) return { kind: 'none' }
    const version = normalizeVersion(literalMatch[2])
    if (version) return { kind: 'version', version, watchedFiles: [] }
    return { kind: 'none' }
  }
  return { kind: 'none' }
}

function findGemset(cwd: string, matchedDir: string): { gemset?: string; watchedFiles: string[] } {
  const watchedFiles: string[] = []
  let dir = cwd
  while (true) {
    const gemsetPath = join(dir, '.ruby-gemset')
    const text = safeReadText(gemsetPath)
    if (text !== undefined) {
      watchedFiles.push(gemsetPath)
      for (const rawLine of text.split(/\r?\n/)) {
        const line = stripHashComment(rawLine)
        if (!line) continue
        if (isValidGemset(line)) return { gemset: line, watchedFiles }
        break
      }
    }
    if (dir === matchedDir) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { watchedFiles }
}

function discoverRequestedRuby(
  resolvedCwd: string,
  resolvedHome: string,
  realHome: string | undefined
): { requested?: RequestedRuby; watchedDirs: string[]; watchedFiles: string[] } {
  const watchedDirs: string[] = []
  const checkedFiles: string[] = []
  let dir = resolvedCwd

  const isHomeDir = (candidate: string): boolean => {
    if (candidate === resolvedHome) return true
    if (!realHome) return false
    const realCandidate = safeRealpath(candidate)
    return realCandidate === realHome
  }

  while (true) {
    if (isHomeDir(dir)) break
    watchedDirs.push(dir)

    const rubyVersionPath = join(dir, '.ruby-version')
    const rubyVersionText = safeReadText(rubyVersionPath)
    if (rubyVersionText !== undefined) {
      checkedFiles.push(rubyVersionPath)
      const parsed = parseRubyVersionContent(rubyVersionText)
      if (parsed.kind === 'unsupported') {
        return { watchedDirs, watchedFiles: checkedFiles }
      }
      if (parsed.kind === 'version') {
        const gemsetInfo = findGemset(resolvedCwd, dir)
        return {
          requested: {
            version: parsed.version,
            gemset: gemsetInfo.gemset ?? parsed.gemset,
            source: '.ruby-version',
            matchedDir: dir,
            watchedFiles: [...checkedFiles, ...gemsetInfo.watchedFiles]
          },
          watchedDirs,
          watchedFiles: checkedFiles
        }
      }
    }

    const toolVersionsPath = join(dir, '.tool-versions')
    const toolVersionsText = safeReadText(toolVersionsPath)
    if (toolVersionsText !== undefined) {
      checkedFiles.push(toolVersionsPath)
      const parsed = parseToolVersionsContent(toolVersionsText)
      if (parsed.kind === 'unsupported') {
        return { watchedDirs, watchedFiles: checkedFiles }
      }
      if (parsed.kind === 'version') {
        const gemsetInfo = findGemset(resolvedCwd, dir)
        return {
          requested: {
            version: parsed.version,
            gemset: gemsetInfo.gemset,
            source: '.tool-versions',
            matchedDir: dir,
            watchedFiles: [...checkedFiles, ...gemsetInfo.watchedFiles]
          },
          watchedDirs,
          watchedFiles: checkedFiles
        }
      }
    }

    for (const fileName of ['mise.toml', '.mise.toml'] as const) {
      const misePath = join(dir, fileName)
      const miseText = safeReadText(misePath)
      if (miseText !== undefined) {
        checkedFiles.push(misePath)
        const parsed = parseMiseTomlContent(miseText)
        if (parsed.kind === 'unsupported') {
          return { watchedDirs, watchedFiles: checkedFiles }
        }
        if (parsed.kind === 'version') {
          const gemsetInfo = findGemset(resolvedCwd, dir)
          return {
            requested: {
              version: parsed.version,
              gemset: gemsetInfo.gemset,
              source: fileName,
              matchedDir: dir,
              watchedFiles: [...checkedFiles, ...gemsetInfo.watchedFiles]
            },
            watchedDirs,
            watchedFiles: checkedFiles
          }
        }
      }
    }

    const gemfilePath = join(dir, 'Gemfile')
    const gemfileText = safeReadText(gemfilePath)
    if (gemfileText !== undefined) {
      checkedFiles.push(gemfilePath)
      const parsed = parseGemfileContent(gemfileText, dir)
      if (parsed.watchedFiles?.length) {
        checkedFiles.push(...parsed.watchedFiles)
      }
      if (parsed.kind === 'unsupported') {
        return { watchedDirs, watchedFiles: checkedFiles }
      }
      if (parsed.kind === 'version') {
        const gemsetInfo = findGemset(resolvedCwd, dir)
        return {
          requested: {
            version: parsed.version,
            gemset: gemsetInfo.gemset,
            source: 'Gemfile',
            matchedDir: dir,
            watchedFiles: [...checkedFiles, ...gemsetInfo.watchedFiles]
          },
          watchedDirs,
          watchedFiles: checkedFiles
        }
      }
    }

    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  return { watchedDirs, watchedFiles: checkedFiles }
}

interface ParsedSemver {
  nums: [number, number, number]
  pre?: string
}

function parseSemver(version: string): ParsedSemver {
  const dashIdx = version.indexOf('-')
  const core = dashIdx >= 0 ? version.slice(0, dashIdx) : version
  const pre = dashIdx >= 0 ? version.slice(dashIdx + 1) : undefined
  const parts = core.split('.').map((p) => Number.parseInt(p, 10))
  return {
    nums: [parts[0] || 0, parts[1] || 0, parts[2] || 0],
    pre
  }
}

function comparePrerelease(a: string, b: string): number {
  const aParts = a.split('.')
  const bParts = b.split('.')
  const len = Math.max(aParts.length, bParts.length)
  for (let i = 0; i < len; i++) {
    const ap = aParts[i]
    const bp = bParts[i]
    if (ap === undefined) return -1
    if (bp === undefined) return 1
    const aNum = /^\d+$/.test(ap) ? Number.parseInt(ap, 10) : undefined
    const bNum = /^\d+$/.test(bp) ? Number.parseInt(bp, 10) : undefined
    if (aNum !== undefined && bNum !== undefined) {
      if (aNum !== bNum) return aNum - bNum
    } else if (aNum !== undefined) {
      return -1
    } else if (bNum !== undefined) {
      return 1
    } else if (ap !== bp) {
      return ap < bp ? -1 : 1
    }
  }
  return 0
}

function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i]
  }
  if (!pa.pre && !pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return comparePrerelease(pa.pre, pb.pre)
}

function isPartialMatch(candidate: string, requested: string): boolean {
  if (!/^\d+(?:\.\d+)?$/.test(requested)) return false
  return candidate.startsWith(`${requested}.`)
}

interface ManagerSearchDirs {
  rvmRoot: string
  rbenvRoot: string
  asdfRoot: string
  miseRoot: string
  chrubyDirs: string[]
}

function getManagerDirs(env: Record<string, string | undefined>, home: string, systemRubyDirs: string[]): ManagerSearchDirs {
  const rvmRoot = env.rvm_path || join(home, '.rvm')
  const rbenvRoot = env.RBENV_ROOT || join(home, '.rbenv')
  const asdfRoot = env.ASDF_DATA_DIR || join(home, '.asdf')
  const miseRoot = env.MISE_DATA_DIR || (env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'mise') : join(home, '.local', 'share', 'mise'))
  const chrubyDirs = [join(home, '.rubies'), ...systemRubyDirs]
  return { rvmRoot, rbenvRoot, asdfRoot, miseRoot, chrubyDirs }
}

interface InstalledRubyCandidate {
  version: string
  manager: RubyManager
  path: string
  priorityIndex: number
  order: number
}

function collectInstalledRubies(dirs: ManagerSearchDirs): { candidates: InstalledRubyCandidate[]; watchedPaths: string[] } {
  const candidates: InstalledRubyCandidate[] = []
  const watchedPaths: string[] = []
  let order = 0

  const scan = (versionsDir: string, manager: RubyManager, stripRubyPrefix: boolean, allowUnprefixed: boolean) => {
    watchedPaths.push(versionsDir)
    let entries: string[]
    try {
      entries = readdirSync(versionsDir)
    } catch {
      return
    }
    const priorityIndex = MANAGER_PRIORITY.indexOf(manager)
    const realVersionsDir = safeRealpath(versionsDir) ?? resolve(versionsDir)
    for (const entry of entries) {
      let versionRaw: string | undefined
      if (entry.startsWith('ruby-')) {
        versionRaw = entry.slice('ruby-'.length)
      } else if (!stripRubyPrefix || allowUnprefixed) {
        versionRaw = entry
      }
      if (!versionRaw || !VERSION_RE.test(versionRaw)) continue
      const candidatePath = join(versionsDir, entry)
      let lst
      try {
        lst = lstatSync(candidatePath)
      } catch {
        continue
      }
      if (lst.isSymbolicLink()) {
        const realCandidate = safeRealpath(candidatePath)
        if (realCandidate && isUnderSubpath(realCandidate, realVersionsDir)) continue
      }
      const rubyBin = join(candidatePath, 'bin', 'ruby')
      watchedPaths.push(join(candidatePath, 'bin'), rubyBin)
      if (!isFile(rubyBin)) continue
      candidates.push({
        version: versionRaw,
        manager,
        path: candidatePath,
        priorityIndex,
        order: order++
      })
    }
  }

  scan(join(dirs.rvmRoot, 'rubies'), 'rvm', true, false)
  scan(join(dirs.rbenvRoot, 'versions'), 'rbenv', false, true)
  scan(join(dirs.asdfRoot, 'installs', 'ruby'), 'asdf', false, true)
  scan(join(dirs.miseRoot, 'installs', 'ruby'), 'mise', false, true)
  for (const chrubyDir of dirs.chrubyDirs) {
    scan(chrubyDir, 'chruby', true, true)
  }

  return { candidates, watchedPaths }
}

function buildResolvedRuby(winner: InstalledRubyCandidate, requested: RequestedRuby): ResolvedRuby {
  return {
    version: winner.version,
    requested: requested.version,
    source: requested.source,
    manager: winner.manager,
    path: winner.path,
    ...(winner.manager === 'rvm' && requested.gemset ? { gemset: requested.gemset } : {})
  }
}

function resolveInstalledRuby(
  requested: RequestedRuby,
  dirs: ManagerSearchDirs
): { ruby?: ResolvedRuby; note?: string; watchedPaths: string[] } {
  const { candidates, watchedPaths } = collectInstalledRubies(dirs)
  const exact = candidates.filter((c) => c.version === requested.version)
  if (exact.length > 0) {
    exact.sort((a, b) => (a.priorityIndex - b.priorityIndex) || (a.order - b.order))
    return {
      ruby: buildResolvedRuby(exact[0], requested),
      watchedPaths
    }
  }

  const partial = candidates.filter((c) => isPartialMatch(c.version, requested.version))
  if (partial.length > 0) {
    partial.sort((a, b) => {
      const cmp = compareVersions(b.version, a.version)
      if (cmp !== 0) return cmp
      return (a.priorityIndex - b.priorityIndex) || (a.order - b.order)
    })
    return {
      ruby: buildResolvedRuby(partial[0], requested),
      watchedPaths
    }
  }

  const rootWatchers = [dirs.rvmRoot, dirs.rbenvRoot, dirs.miseRoot, dirs.asdfRoot, ...dirs.chrubyDirs]
  const hint = inferInstallHint(requested.version, dirs)
  const note = hint
    ? `Ruby ${requested.version} requested by ${requested.source} is not installed (e.g. \`${hint}\`)`
    : `Ruby ${requested.version} requested by ${requested.source} is not installed`

  return { note, watchedPaths: [...watchedPaths, ...rootWatchers] }
}

function inferInstallHint(version: string, dirs: ManagerSearchDirs): string | undefined {
  if (isDir(dirs.rvmRoot)) return `rvm install ${version}`
  if (isDir(dirs.rbenvRoot)) return `rbenv install ${version}`
  if (isDir(dirs.miseRoot)) return `mise install ruby@${version}`
  if (isDir(dirs.asdfRoot)) return `asdf install ruby ${version}`
  if (dirs.chrubyDirs.some((d) => isDir(d))) return `ruby-install ruby ${version}`
  return undefined
}

function isUnderSubpath(candidate: string, base: string): boolean {
  const normCandidate = resolve(candidate)
  const normBase = resolve(base)
  return normCandidate === normBase || normCandidate.startsWith(normBase + sep)
}

function isRvmSubdirPath(entry: string, rvmRoots: string[], subdirs: readonly string[]): boolean {
  const candidates = [entry]
  const real = safeRealpath(entry)
  if (real && real !== entry) candidates.push(real)

  for (const cand of candidates) {
    for (const root of rvmRoots) {
      for (const sub of subdirs) {
        if (isUnderSubpath(cand, join(root, sub))) return true
      }
    }
    if (/(?:^|\/)\.rvm\/(?:rubies|gems)(?:\/|$)/.test(cand)) return true
  }
  return false
}

function isRvmAnyPath(entry: string, rvmRoots: string[]): boolean {
  const candidates = [entry]
  const real = safeRealpath(entry)
  if (real && real !== entry) candidates.push(real)

  for (const cand of candidates) {
    for (const root of rvmRoots) {
      if (isUnderSubpath(cand, root)) return true
    }
    if (/(?:^|\/)\.rvm(?:\/|$)/.test(cand)) return true
  }
  return false
}

function buildRubyEnv<T extends Record<string, string | undefined>>(
  env: T,
  ruby: ResolvedRuby,
  configuredRvmRoot: string
): T {
  const out: Record<string, string | undefined> = { ...env }
  const rvmRoots = [configuredRvmRoot]
  const realConfiguredRvm = safeRealpath(configuredRvmRoot)
  if (realConfiguredRvm && !rvmRoots.includes(realConfiguredRvm)) rvmRoots.push(realConfiguredRvm)

  const existingPath = (env.PATH ?? '').split(delimiter).filter(Boolean)
  const filteredPath = existingPath.filter((entry) => !isRvmSubdirPath(entry, rvmRoots, ['rubies', 'gems']))

  let prependDirs: string[]
  if (ruby.manager === 'rvm') {
    const rubyName = basename(ruby.path)
    const actualRvmRoot = dirname(dirname(ruby.path))
    const gemHome = ruby.gemset && ruby.gemset !== 'default'
      ? join(actualRvmRoot, 'gems', `${rubyName}@${ruby.gemset}`)
      : join(actualRvmRoot, 'gems', rubyName)
    const globalGems = join(actualRvmRoot, 'gems', `${rubyName}@global`)
    prependDirs = [
      join(gemHome, 'bin'),
      ...(ruby.gemset === 'global' ? [] : [join(globalGems, 'bin')]),
      join(ruby.path, 'bin')
    ]
    out.GEM_HOME = gemHome
    out.GEM_PATH = ruby.gemset === 'global' ? globalGems : `${gemHome}${delimiter}${globalGems}`
    out.MY_RUBY_HOME = ruby.path
    out.RUBY_VERSION = rubyName
  } else {
    prependDirs = [join(ruby.path, 'bin')]
    if (out.GEM_HOME && isRvmAnyPath(out.GEM_HOME, rvmRoots)) {
      delete out.GEM_HOME
    }
    if (out.GEM_PATH) {
      const remaining = out.GEM_PATH.split(delimiter).filter((seg) => seg && !isRvmAnyPath(seg, rvmRoots))
      if (remaining.length > 0) out.GEM_PATH = remaining.join(delimiter)
      else delete out.GEM_PATH
    }
    if (out.MY_RUBY_HOME && isRvmAnyPath(out.MY_RUBY_HOME, rvmRoots)) {
      delete out.MY_RUBY_HOME
      delete out.RUBY_VERSION
    }
  }

  const seen = new Set<string>()
  const finalPath: string[] = []
  for (const entry of [...prependDirs, ...filteredPath]) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    finalPath.push(entry)
  }
  out.PATH = finalPath.join(delimiter)
  return out as T
}

function isCacheValid(entry: CachedResolution): boolean {
  for (const w of entry.watchers) {
    if (statSig(w.path) !== w.sig) return false
  }
  return true
}

function setCache(key: string, value: CachedResolution): void {
  if (resolutionCache.has(key)) {
    resolutionCache.delete(key)
  } else if (resolutionCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = resolutionCache.keys().next().value
    if (oldest !== undefined) resolutionCache.delete(oldest)
  }
  resolutionCache.set(key, value)
}

export function withProjectRuby<T extends Record<string, string | undefined>>(
  cwd: string,
  env: T,
  opts?: { systemRubyDirs?: string[] }
): ProjectRubyResult<T> {
  if (!cwd) return { env }
  const resolvedCwd = resolve(cwd)
  if (!isDir(resolvedCwd)) return { env }

  const home = env.HOME || homedir()
  const resolvedHome = resolve(home)
  const realHome = safeRealpath(resolvedHome)
  const systemRubyDirs = opts?.systemRubyDirs ?? ['/opt/rubies']
  const dirs = getManagerDirs(env, resolvedHome, systemRubyDirs)

  const cacheKey = JSON.stringify([
    resolvedCwd,
    resolvedHome,
    dirs.rvmRoot,
    dirs.rbenvRoot,
    dirs.asdfRoot,
    dirs.miseRoot,
    ...systemRubyDirs
  ])

  const cached = resolutionCache.get(cacheKey)
  if (cached && isCacheValid(cached)) {
    resolutionCache.delete(cacheKey)
    resolutionCache.set(cacheKey, cached)
    if (cached.ruby) {
      return {
        env: buildRubyEnv(env, cached.ruby, dirs.rvmRoot),
        ruby: cached.ruby
      }
    }
    if (cached.note) {
      return { env, note: cached.note }
    }
    return { env }
  }

  const discovery = discoverRequestedRuby(resolvedCwd, resolvedHome, realHome)
  if (!discovery.requested) {
    setCache(cacheKey, {
      watchers: [...new Set([...discovery.watchedDirs, ...discovery.watchedFiles])].map((p) => ({ path: p, sig: statSig(p) }))
    })
    return { env }
  }

  const resolved = resolveInstalledRuby(discovery.requested, dirs)
  const uniqueWatched = [...new Set([
    ...discovery.watchedDirs,
    ...discovery.requested.watchedFiles,
    ...resolved.watchedPaths
  ])]
  const watchers = uniqueWatched.map((p) => ({ path: p, sig: statSig(p) }))

  setCache(cacheKey, {
    ruby: resolved.ruby,
    note: resolved.note,
    watchers
  })

  if (resolved.ruby) {
    return {
      env: buildRubyEnv(env, resolved.ruby, dirs.rvmRoot),
      ruby: resolved.ruby
    }
  }
  return { env, note: resolved.note }
}
