import { execFileSync, spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  TEST_TOOLS_CONTEXT_ENV,
  TEST_TOOLS_DEFAULT_TIMEOUT_SEC,
  TEST_TOOLS_MAX_TIMEOUT_SEC
} from '@shared/testTools'
import { stripPackageManagerEnv } from '../env'
import { withProjectRuby } from '../toolchain/ruby'

const MAX_RETAINED_BYTES = 2 * 1024 * 1024
const PIPE_CLOSE_GRACE_MS = 1000
const DEFAULT_RESPONSE_CHAR_LIMIT = 6000
const DEPENDENCY_CACHE_DIRS = new Set(['.vite', '.vite-temp', '.vitest-cache', '.cache'])
const LINKED_DEPENDENCIES_MARKER = '.aide-verify-dependencies'
const PACKAGE_INSTALL_RE = /^\s*(?:pnpm|npm|yarn|bun)\s+(?:install|i|ci|add|remove|uninstall|update|up)\b/

export interface TestCommandSpec {
  command: string
  reason?: string
}

export type TestCommandStatus = 'passed' | 'failed' | 'timeout' | 'not_found' | 'skipped'

export interface TestCommandResult {
  command: string
  status: TestCommandStatus
  exitCode: number | null
  signal?: NodeJS.Signals | null
  durationMs: number
  logFile: string | null
  passSummary?: string
  failureDetails?: string
  reason?: string
}

export interface RunTestsOptions {
  cwd: string
  /** Run root when executing in a relative subdirectory; defaults to `cwd`. */
  rootCwd?: string
  /** Optional main checkout root for worktree runs so missing gitignored node_modules can be linked transparently. */
  repoPath?: string
  commands: TestCommandSpec[]
  /** One total budget shared by all commands, including setup. */
  timeoutMs?: number
  logDir: string
  signal?: AbortSignal
}

export interface RunTestsOutcome {
  status: 'passed' | 'failed'
  text: string
  results: TestCommandResult[]
}

/** Strips ANSI CSI, OSC and single-character escape sequences. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
}

export function clipExcerpt(text: string, limit: number): string {
  if (text.length <= limit) return text
  const marker = '\n…[truncated]…\n'
  if (limit <= marker.length + 2) return text.slice(0, Math.max(0, limit))
  const head = Math.floor((limit - marker.length) / 2)
  return `${text.slice(0, head)}${marker}${text.slice(-(limit - marker.length - head))}`
}

/** Relevant error lines with context, followed by the tail, retaining chronological order. */
export function summarizeFailure(output: string, limit = 3000): string {
  const lines = stripAnsi(output).split(/\r?\n/)
  const selected = new Set<number>()
  for (let i = 0; i < lines.length; i++) {
    if (/error|fail|panic|exception|✗|×|TS\d{4}|^\s*at /i.test(lines[i])) {
      for (let j = Math.max(0, i - 1); j <= Math.min(lines.length - 1, i + 1); j++) selected.add(j)
    }
  }
  for (let i = Math.max(0, lines.length - 40); i < lines.length; i++) selected.add(i)
  const seen = new Set<string>()
  const excerpt = [...selected]
    .sort((a, b) => a - b)
    .map((i) => lines[i])
    .filter((line) => {
      if (seen.has(line)) return false
      seen.add(line)
      return true
    })
    .join('\n')
    .trim()
  return clipExcerpt(excerpt, limit)
}

/**
 * Resolves an optional relative `cwd` strictly inside `rootCwd`.
 * Rejects absolute paths, `..` traversal, missing directories and symlink escapes.
 */
export function resolveTestCwd(rootCwd: string, relCwd?: string): string {
  if (!rootCwd || rootCwd.includes('\0')) throw new Error('Invalid run root directory')
  const realRoot = realpathSync(rootCwd)
  if (!statSync(realRoot).isDirectory()) throw new Error('Run root is not a directory')
  if (relCwd === undefined) return realRoot
  if (typeof relCwd !== 'string' || relCwd.includes('\0')) throw new Error('cwd must be a valid relative path')
  const trimmed = relCwd.trim()
  if (!trimmed || trimmed === '.') return realRoot
  if (isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('~')) {
    throw new Error('cwd must be relative to the run directory')
  }
  const candidate = resolve(realRoot, trimmed)
  const lexicalRel = relative(realRoot, candidate)
  if (lexicalRel === '..' || lexicalRel.startsWith(`..${sep}`) || isAbsolute(lexicalRel)) {
    throw new Error('cwd must stay inside the run directory')
  }
  if (!existsSync(candidate)) throw new Error(`Directory not found: ${trimmed}`)
  const realCandidate = realpathSync(candidate)
  const realRel = relative(realRoot, realCandidate)
  if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw new Error('cwd symlink escapes the run directory')
  }
  if (!statSync(realCandidate).isDirectory()) throw new Error(`cwd is not a directory: ${trimmed}`)
  return realCandidate
}

/** Returns a concise one-line pass count summary when recognizable, otherwise an empty string. */
export function extractPassSummary(output: string): string {
  const clean = stripAnsi(output).replace(/\r\n/g, '\n').replace(/\r/g, '\n')

  // Vitest: `Tests  42 passed (42)` or `Tests  42 passed | 2 skipped (44)`
  const vitestTests = [...clean.matchAll(/^\s*Tests\s+(\d+\s+passed(?:\s*\|\s*\d+\s+(?:skipped|todo))?(?:\s*\(\d+\))?)\s*$/gm)]
  if (vitestTests.length) {
    return `Tests ${vitestTests.at(-1)![1].replace(/\s+/g, ' ').trim()}`
  }

  // Jest: `Tests:       42 passed, 42 total`
  const jestTests = [...clean.matchAll(/^\s*Tests:\s+(.+passed.+)$/gm)]
  if (jestTests.length) {
    return `Tests: ${jestTests.at(-1)![1].replace(/\s+/g, ' ').trim()}`
  }

  // pytest: `====== 42 passed in 3.10s ======` or `42 passed, 1 skipped in 0.45s`
  const pytestMatches = [
    ...clean.matchAll(/^\s*=*\s*(\d+\s+passed(?:,\s*\d+\s+(?:skipped|xfailed|xpassed|deselected|warnings?))*\s+in\s+[\d.]+s(?:\s*\([^)]+\))?)\s*=*\s*$/gm)
  ]
  if (pytestMatches.length) {
    return pytestMatches.at(-1)![1].replace(/\s+/g, ' ').trim()
  }

  // Go test: count `ok  pkg/name  0.123s`
  const goOk = clean.match(/^ok\s+\S+/gm)
  if (goOk?.length) {
    return `${goOk.length} package${goOk.length === 1 ? '' : 's'} ok`
  }

  // Cargo test: sum `test result: ok. N passed; 0 failed; M ignored; ...`
  const cargoMatches = [...clean.matchAll(/^test result:\s+ok\.\s+(\d+)\s+passed;\s+0\s+failed;\s+(\d+)\s+ignored/gm)]
  if (cargoMatches.length) {
    let passed = 0
    let ignored = 0
    for (const m of cargoMatches) {
      passed += Number(m[1])
      ignored += Number(m[2])
    }
    return `${passed} passed${ignored ? `, ${ignored} ignored` : ''}`
  }

  // RSpec: `12 examples, 0 failures`
  const rspecMatch = clean.match(/(\d+\s+examples?,\s+0\s+failures?(?:,\s+\d+\s+pending)?)/)
  if (rspecMatch) return rspecMatch[1]

  // Minitest / Rails: `12 runs, 34 assertions, 0 failures, 0 errors, 0 skips`
  const minitestMatch = clean.match(/(\d+\s+runs?,\s+\d+\s+assertions?,\s+0\s+failures?,\s+0\s+errors?(?:,\s+\d+\s+skips?)?)/)
  if (minitestMatch) return minitestMatch[1]

  // Node native test runner: `# tests 10` / `# pass 10` / `# fail 0`
  const nodeTests = clean.match(/^# tests (\d+)$/m)
  const nodePass = clean.match(/^# pass (\d+)$/m)
  const nodeFail = clean.match(/^# fail 0$/m)
  if (nodeTests && nodePass && nodeFail) {
    return `${nodePass[1]}/${nodeTests[1]} passed`
  }

  return ''
}

function isNodeLibraryFrame(line: string): boolean {
  return (
    /(?:^|[\s/\\(])node_modules[/\\]/.test(line) ||
    /\bnode:internal\b/.test(line) ||
    /\(internal\/[^)]+\)/.test(line) ||
    /\bprocessTicksAndRejections\b/.test(line)
  )
}

function isStackFrameLine(line: string): boolean {
  return /^\s*(?:at\s+|❯\s+\S+:\d+:\d+)/.test(line)
}

function dedupeExtractedLines(lines: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  let lastBlank = false
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    const trimmed = line.trim()
    if (!trimmed) {
      if (!lastBlank && out.length > 0) {
        out.push('')
        lastBlank = true
      }
      continue
    }
    lastBlank = false
    // Assertion diffs and source excerpts can contain meaningful repeated lines.
    const structural =
      /^\s/.test(line) ||
      trimmed.length <= 4 ||
      /^[+\-|>]\s/.test(trimmed) ||
      /^\d+\s*\|/.test(trimmed) ||
      /^(?:Expected|Received|AssertionError|Error|Failure|Failed):/i.test(trimmed)
    if (!structural) {
      if (seen.has(line)) continue
      seen.add(line)
    }
    out.push(line)
  }
  while (out.length && !out.at(-1)) out.pop()
  return out
}

function extractVitestJest(lines: string[]): string | null {
  const hasMarker = lines.some(
    (l) =>
      (/^\s*FAIL +\S/.test(l) && !/^FAIL\t/.test(l)) ||
      /^\s*●\s+/.test(l) ||
      /⎯+\s*(?:Failed Tests|Failed Suites|Unhandled Errors)\b/.test(l) ||
      (/^\s*(?:×|✗)\s+\S/.test(l) && lines.some((x) => /AssertionError|Expected|Received|Test Files|Test Suites/i.test(x)))
  )
  if (!hasMarker) return null

  const out: string[] = []
  // Prefer the dedicated Vitest failure section when present so passing/progress output above it is dropped.
  const sectionStart = lines.findIndex((l) => /⎯+\s*(?:Failed Tests|Failed Suites|Unhandled Errors)\b/.test(l))
  const startIdx = sectionStart >= 0 ? sectionStart : 0

  let inFailure = sectionStart >= 0
  let stackFramesInBlock = 0

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    // Always drop passing/skipped/banner lines.
    if (/^\s*(?:PASS\s+\S|✓\s+|√\s+|↓\s+|RUN\s+v|RERUN\b|stdout\s+\|)/.test(line)) {
      if (/^\s*PASS\s+\S/.test(line)) inFailure = false
      continue
    }

    // Vitest section dividers.
    if (/^⎯+\s*(?:Failed Tests|Failed Suites|Unhandled Errors)\b/.test(trimmed)) {
      inFailure = true
      stackFramesInBlock = 0
      continue
    }
    if (/^⎯+\[\d+\/\d+\]⎯+$/.test(trimmed)) {
      stackFramesInBlock = 0
      continue
    }
    if (/^⎯{6,}$/.test(trimmed)) {
      continue
    }

    // Start of a FAIL or ● block.
    if (/^\s*FAIL\s+\S/.test(line) || /^\s*●\s+/.test(line) || /^\s*(?:×|✗)\s+\S/.test(line)) {
      inFailure = true
      stackFramesInBlock = 0
      out.push(line)
      continue
    }

    // Keep summary lines at the end (Test Files / Test Suites / Tests with failed counts).
    if (/^\s*(?:Test Files|Test Suites|Tests|Errors|Snapshots):?\s+.*\bfailed\b/i.test(line)) {
      out.push(line)
      continue
    }
    if (/^\s*(?:Start at|Duration|Time|Ran all test suites|Snapshots:|Test Files\s+\d+\s+passed)/.test(line)) {
      inFailure = false
      continue
    }

    if (!inFailure) continue

    if (isStackFrameLine(line)) {
      if (isNodeLibraryFrame(line)) continue
      if (stackFramesInBlock >= 5) continue
      stackFramesInBlock++
      out.push(line)
      continue
    }

    // Drop pure Jest console boilerplate and trailing runner hints.
    if (/^\s*(?:console\.(?:log|info|debug)|Ran all test suites|Watch Usage)/.test(line)) continue

    out.push(line)
  }

  const deduped = dedupeExtractedLines(out)
  return deduped.length ? deduped.join('\n') : null
}

function extractPytest(lines: string[]): string | null {
  const hasMarker = lines.some(
    (l) =>
      /^=+\s*(?:FAILURES|ERRORS|short test summary info)\s*=+$/i.test(l.trim()) ||
      /^FAILED\s+\S+::\S+/.test(l)
  )
  if (!hasMarker) return null

  const out: string[] = []
  let section: 'none' | 'failures' | 'errors' | 'summary' = 'none'
  let skipSiteFrame = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (/^=+\s*FAILURES\s*=+$/i.test(trimmed)) {
      section = 'failures'
      skipSiteFrame = false
      out.push(trimmed)
      continue
    }
    if (/^=+\s*ERRORS\s*=+$/i.test(trimmed)) {
      section = 'errors'
      skipSiteFrame = false
      out.push(trimmed)
      continue
    }
    if (/^=+\s*short test summary info\s*=+$/i.test(trimmed)) {
      section = 'summary'
      skipSiteFrame = false
      out.push(trimmed)
      continue
    }
    if (/^=+\s*warnings summary\s*=+$/i.test(trimmed) || /^-- Docs:/.test(trimmed)) {
      section = 'none'
      continue
    }
    if (/^=+\s*\d+\s+(?:failed|error).*=+$/i.test(trimmed)) {
      out.push(trimmed)
      section = 'none'
      continue
    }

    if (section === 'failures' || section === 'errors') {
      if (/^_{3,}\s+.+\s+_{3,}$/.test(trimmed)) {
        skipSiteFrame = false
        out.push(trimmed)
        continue
      }
      if (/^_ _ _ /.test(trimmed)) {
        skipSiteFrame = false
        continue
      }
      if (/^(?:\/|[A-Za-z]:\\).*(?:site-packages|dist-packages|lib\/python\d)/.test(trimmed)) {
        skipSiteFrame = true
        continue
      }
      if (skipSiteFrame) {
        if (/^(?:E\s+|>\s+|\S+\.py:\d+:)/.test(trimmed) && !/(?:site-packages|dist-packages)/.test(trimmed)) {
          skipSiteFrame = false
        } else {
          continue
        }
      }
      out.push(line)
      continue
    }

    if (section === 'summary') {
      if (/^(?:FAILED|ERROR)\s+/.test(trimmed)) out.push(trimmed)
      continue
    }

    // Outside formal sections (e.g. pytest -q without full banner): keep FAILED/ERROR lines and assertion details.
    if (/^(?:FAILED|ERROR)\s+\S+/.test(trimmed) || /^E\s+/.test(line)) {
      out.push(line)
    }
  }

  const deduped = dedupeExtractedLines(out)
  return deduped.length ? deduped.join('\n') : null
}

function extractGoTest(lines: string[]): string | null {
  const hasMarker = lines.some(
    (l) => /^--- FAIL:\s+/.test(l) || /^FAIL\t\S+/.test(l) || /^panic:\s*/.test(l)
  )
  if (!hasMarker) return null

  const out: string[] = []
  let runBuffer: string[] = []
  let inFailBlock = false
  let inPanic = false
  let sawGoroutine = false
  let panicProjectFrames = 0

  for (const line of lines) {
    if (/^===\s*(?:RUN|PAUSE|CONT)\s+/.test(line)) {
      runBuffer = []
      inFailBlock = false
      inPanic = false
      sawGoroutine = false
      continue
    }
    if (/^--- PASS:\s+/.test(line) || /^--- SKIP:\s+/.test(line)) {
      runBuffer = []
      inFailBlock = false
      continue
    }
    if (/^(?:ok|\?)\s+\S+/.test(line) || line.trim() === 'PASS') {
      runBuffer = []
      inFailBlock = false
      inPanic = false
      sawGoroutine = false
      continue
    }
    if (/^--- FAIL:\s+/.test(line)) {
      inFailBlock = true
      inPanic = false
      sawGoroutine = false
      out.push(line)
      for (const buffered of runBuffer) out.push(buffered)
      runBuffer = []
      continue
    }
    if (/^panic:\s*/.test(line)) {
      inPanic = true
      sawGoroutine = false
      inFailBlock = false
      panicProjectFrames = 0
      out.push(line)
      continue
    }
    if (/^#\s+\S+/.test(line)) {
      inFailBlock = true
      inPanic = false
      sawGoroutine = false
      out.push(line)
      continue
    }
    if (/^FAIL\t\S+/.test(line)) {
      inFailBlock = false
      inPanic = false
      sawGoroutine = false
      out.push(line)
      continue
    }
    if (inPanic) {
      if (!line.trim()) {
        if (sawGoroutine) inPanic = false
        continue
      }
      if (/^goroutine \d+ /.test(line)) {
        sawGoroutine = true
        out.push(line)
        continue
      }
      if (/(?:^|[\s/\\])(?:runtime|testing)\/[^/\s]+\.go:\d+/.test(line)) continue
      if (/\.go:\d+/.test(line)) {
        if (panicProjectFrames >= 6) continue
        panicProjectFrames++
      }
      out.push(line)
      continue
    }
    if (inFailBlock) {
      if (/^\s+/.test(line) || /^\S+\.go:\d+:/.test(line)) {
        out.push(line)
      } else {
        inFailBlock = false
      }
      continue
    }
    // Buffer indented test logs that arrive before `--- FAIL:` in `-v` mode.
    if (/^\s+\S+\.go:\d+:/.test(line) || /^\s{4,}\S/.test(line)) {
      runBuffer.push(line)
      if (runBuffer.length > 50) runBuffer.shift()
    }
  }

  const deduped = dedupeExtractedLines(out)
  return deduped.length ? deduped.join('\n') : null
}

function extractCargoTest(lines: string[]): string | null {
  const hasTestFailure = lines.some(
    (l) => l.trim() === 'failures:' || /^thread '.*' panicked at /.test(l) || /^test result:\s+FAILED\./.test(l)
  )
  const hasCompileError = !hasTestFailure && lines.some((l) => /^error(?:\[E\d+\])?:/.test(l))
  if (!hasTestFailure && !hasCompileError) return null

  const out: string[] = []
  if (hasTestFailure) {
    let inFailures = false
    for (const line of lines) {
      const trimmed = line.trim()
      if (/^(?:Compiling|Checking|Finished|Running|Doc-tests)\s+/.test(trimmed)) continue
      if (/^test\s+\S+\s+\.\.\.\s+(?:ok|ignored)$/.test(trimmed)) continue
      if (/^running\s+\d+\s+tests?$/.test(trimmed)) continue
      if (trimmed === 'failures:') {
        inFailures = true
        out.push(line)
        continue
      }
      if (/^test result:\s+FAILED\./.test(trimmed)) {
        inFailures = false
        out.push(line)
        continue
      }
      if (/^thread '.*' panicked at /.test(line)) {
        inFailures = true
        out.push(line)
        continue
      }
      if (inFailures) out.push(line)
    }
  } else {
    let inError = false
    for (const line of lines) {
      if (/^error(?:\[E\d+\])?:/.test(line)) {
        inError = true
        out.push(line)
        continue
      }
      if (inError) {
        if (/^(?:warning(?:\[.*\])?:|Compiling|Checking|Finished)/.test(line)) {
          inError = false
          continue
        }
        if (/^\s*(?:-->|\d*\s*\||= (?:note|help):|help:)/.test(line) || !line.trim()) {
          out.push(line)
        } else {
          inError = false
        }
      }
    }
  }

  const deduped = dedupeExtractedLines(out)
  return deduped.length ? deduped.join('\n') : null
}

function isRubyLibraryFrame(line: string): boolean {
  return /(?:\/\.rvm\/|\/\.rbenv\/|\/\.asdf\/|\/\.mise\/|\/gems\/|\/ruby\/\d+\.\d+)/.test(line)
}

function extractRubyTest(lines: string[]): string | null {
  const hasRspec = lines.some((l) => l.trim() === 'Failures:' || l.trim() === 'Failed examples:')
  const hasMinitest = lines.some((l) => /^\s*\d+\)\s+(?:Failure|Error):/.test(l) || /^(?:Failure|Error):$/.test(l.trim()))
  if (!hasRspec && !hasMinitest) return null

  const out: string[] = []
  if (hasRspec) {
    let capture = false
    let frames = 0
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed === 'Failures:' || trimmed === 'Failed examples:') {
        capture = true
        frames = 0
        out.push(trimmed)
        continue
      }
      if (/^\d+\s+examples?,\s+\d+\s+failures?/.test(trimmed)) {
        out.push(trimmed)
        capture = false
        continue
      }
      if (/^Finished in /.test(trimmed)) continue
      if (!capture) continue
      if (/^\s*#\s+\S+:\d+:in\s+/.test(line)) {
        if (isRubyLibraryFrame(line)) continue
        if (frames >= 5) continue
        frames++
      } else if (/^\s*\d+\)\s+/.test(line)) {
        frames = 0
      }
      out.push(line)
    }
  } else {
    let capture = false
    let frames = 0
    for (const line of lines) {
      const trimmed = line.trim()
      if (/^\s*\d+\)\s+(?:Failure|Error):/.test(line) || /^(?:Failure|Error):$/.test(trimmed)) {
        capture = true
        frames = 0
        out.push(line)
        continue
      }
      if (/^\d+\s+runs?,\s+\d+\s+assertions?/.test(trimmed)) {
        out.push(trimmed)
        capture = false
        continue
      }
      if (!capture) continue
      if (/^\s+\S+\.rb:\d+:in\s+/.test(line)) {
        if (isRubyLibraryFrame(line)) continue
        if (frames >= 5) continue
        frames++
      }
      out.push(line)
    }
  }

  const deduped = dedupeExtractedLines(out)
  return deduped.length ? deduped.join('\n') : null
}

function extractTsc(lines: string[]): string | null {
  const hasTs = lines.some((l) => /\berror TS\d+:/.test(l))
  if (!hasTs) return null

  const out: string[] = []
  let inContinuation = false
  for (const line of lines) {
    if (/\berror TS\d+:/.test(line)) {
      inContinuation = true
      out.push(line)
    } else if (inContinuation && /^\s{2,}\S/.test(line)) {
      out.push(line)
    } else {
      inContinuation = false
    }
  }

  const deduped = dedupeExtractedLines(out)
  return deduped.length ? deduped.join('\n') : null
}

function extractEslint(lines: string[]): string | null {
  const stylishErrorRe = /^\s*\d+:\d+\s+error\s+/
  const compactErrorRe = /^.+:\s+line\s+\d+,\s+col\s+\d+,\s+Error\s+-/
  const hasEslint = lines.some((l) => stylishErrorRe.test(l) || compactErrorRe.test(l))
  if (!hasEslint) return null

  const out: string[] = []
  let currentFile: string | null = null
  let fileEmitted = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      currentFile = null
      fileEmitted = false
      continue
    }
    if (compactErrorRe.test(line)) {
      out.push(line)
      continue
    }
    if (stylishErrorRe.test(line)) {
      if (currentFile && !fileEmitted) {
        out.push(currentFile)
        fileEmitted = true
      }
      out.push(line)
      continue
    }
    if (/^\s*\d+:\d+\s+warning\s+/.test(line)) continue
    if (/^[✖×]\s+\d+\s+problems?\s+\(/.test(trimmed)) {
      out.push(trimmed)
      continue
    }
    // Potential file header line (unindented path).
    if (!/^\s/.test(line) && (trimmed.includes('/') || trimmed.includes('\\') || /\.[cm]?[jt]sx?$/.test(trimmed))) {
      currentFile = trimmed
      fileEmitted = false
    }
  }

  const deduped = dedupeExtractedLines(out)
  return deduped.length ? deduped.join('\n') : null
}

/**
 * Strips ANSI and extracts only failure details for common test/typecheck/lint runners
 * (vitest/jest, pytest, go test, cargo test, rspec/minitest, tsc, eslint), falling back
 * to `summarizeFailure`. Output is deduplicated and clipped to `limit` chars.
 */
export function extractFailureDetails(output: string, limit = DEFAULT_RESPONSE_CHAR_LIMIT): string {
  const clean = stripAnsi(output).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = clean.split('\n')

  const extractors = [
    extractGoTest,
    extractPytest,
    extractCargoTest,
    extractRubyTest,
    extractVitestJest,
    extractTsc,
    extractEslint
  ]

  for (const extract of extractors) {
    const extracted = extract(lines)
    if (extracted) return clipExcerpt(extracted, limit)
  }

  return summarizeFailure(clean, limit)
}

function formatDurationSec(durationMs: number): string {
  const sec = durationMs / 1000
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`
}

export function formatTestRunResponse(
  results: TestCommandResult[],
  opts: { timeoutMs?: number; maxChars?: number } = {}
): { status: 'passed' | 'failed'; text: string } {
  const maxChars = opts.maxChars ?? DEFAULT_RESPONSE_CHAR_LIMIT
  const allPassed = results.length > 0 && results.every((r) => r.status === 'passed')
  const status: 'passed' | 'failed' = allPassed ? 'passed' : 'failed'
  // Passing commands must not consume the failure detail budget or crowd errors out of the response.
  const visibleResults = allPassed ? results : results.filter((r) => r.status !== 'passed')

  const failedEntries = visibleResults.filter((r) => r.status === 'failed')
  const fixedLines: string[] = []
  for (const r of visibleResults) {
    const dur = formatDurationSec(r.durationMs)
    if (r.status === 'passed') {
      fixedLines.push(`PASSED: ${r.command} (${dur})${r.passSummary ? ` - ${r.passSummary}` : ''}`)
    } else if (r.status === 'timeout') {
      const limitSec = opts.timeoutMs ? Math.round(opts.timeoutMs / 1000) : Math.round(r.durationMs / 1000)
      fixedLines.push(`TIMEOUT: ${r.command} (after ${limitSec}s)${r.logFile ? ` - Full log: ${r.logFile}` : ''}`)
    } else if (r.status === 'not_found') {
      const codeTag = r.exitCode !== null ? `, exit ${r.exitCode}` : ''
      fixedLines.push(`NOT FOUND: ${r.command} (command not found${codeTag})${r.logFile ? ` - Full log: ${r.logFile}` : ''}`)
    } else if (r.status === 'skipped') {
      fixedLines.push(`SKIPPED: ${r.command} (${r.reason || 'skipped'})`)
    } else {
      const exitTag = r.exitCode !== null ? `exit ${r.exitCode}` : r.signal ? `signal ${r.signal}` : 'failed'
      fixedLines.push(`FAILED: ${r.command} (${exitTag}, ${dur})`)
      if (r.logFile) fixedLines.push(`Full log: ${r.logFile}`)
    }
  }

  const overhead = fixedLines.reduce((sum, l) => sum + l.length + 1, 0) + failedEntries.length * 4
  const detailBudget = failedEntries.length
    ? Math.max(200, Math.floor((maxChars - overhead) / failedEntries.length))
    : maxChars

  const blocks: string[] = []
  for (const r of visibleResults) {
    const dur = formatDurationSec(r.durationMs)
    if (r.status === 'passed') {
      blocks.push(`PASSED: ${r.command} (${dur})${r.passSummary ? ` - ${r.passSummary}` : ''}`)
    } else if (r.status === 'timeout') {
      const limitSec = opts.timeoutMs ? Math.round(opts.timeoutMs / 1000) : Math.round(r.durationMs / 1000)
      blocks.push(`TIMEOUT: ${r.command} (after ${limitSec}s)${r.logFile ? ` - Full log: ${r.logFile}` : ''}`)
    } else if (r.status === 'not_found') {
      const codeTag = r.exitCode !== null ? `, exit ${r.exitCode}` : ''
      blocks.push(`NOT FOUND: ${r.command} (command not found${codeTag})${r.logFile ? ` - Full log: ${r.logFile}` : ''}`)
    } else if (r.status === 'skipped') {
      blocks.push(`SKIPPED: ${r.command} (${r.reason || 'skipped'})`)
    } else {
      const exitTag = r.exitCode !== null ? `exit ${r.exitCode}` : r.signal ? `signal ${r.signal}` : 'failed'
      const header = `FAILED: ${r.command} (${exitTag}, ${dur})`
      const details = r.failureDetails ? clipExcerpt(r.failureDetails, detailBudget) : '(no output)'
      const footer = r.logFile ? `Full log: ${r.logFile}` : ''
      blocks.push([header, details, footer].filter(Boolean).join('\n'))
    }
  }

  const text = clipExcerpt(blocks.join('\n\n'), maxChars)
  return { status, text }
}

function buildTestEnv(effectiveCwd: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith('ELECTRON_') || k === 'CLAUDECODE' || k === TEST_TOOLS_CONTEXT_ENV) continue
    env[k] = v
  }
  stripPackageManagerEnv(env)
  const pathParts = new Set((env.PATH ?? '').split(delimiter).filter(Boolean))
  for (const extra of ['/opt/homebrew/bin', '/usr/local/bin', `${homedir()}/.local/bin`]) {
    pathParts.add(extra)
  }
  env.PATH = [...pathParts].join(delimiter)
  const resolved = withProjectRuby(effectiveCwd, env).env
  resolved.CI = '1'
  resolved.NO_COLOR = '1'
  resolved.FORCE_COLOR = '0'
  return resolved
}

function hasInstalledNodeDeps(dir: string): boolean {
  try {
    return readdirSync(dir).some((name) => {
      if (DEPENDENCY_CACHE_DIRS.has(name) || name === LINKED_DEPENDENCIES_MARKER) return false
      const full = join(dir, name)
      const stat = lstatSync(full, { throwIfNoEntry: false })
      if (!stat) return false
      if (stat.isSymbolicLink() && !existsSync(full)) return false
      return true
    })
  } catch {
    return false
  }
}

/**
 * When running in a fresh git worktree that has no `node_modules` yet, temporarily links
 * gitignored entries from the main checkout's `node_modules` (keeping tool caches local)
 * so `pnpm test` / `npm test` work immediately without mutating main or polluting `git status`.
 */
function prepareWorktreeNodeModules(targetDir: string, sourceRepoDir: string): () => void {
  try {
    if (!existsSync(join(targetDir, 'package.json'))) return () => {}
    const source = join(sourceRepoDir, 'node_modules')
    if (!existsSync(source) || !statSync(source).isDirectory()) return () => {}
    if (realpathSync(targetDir) === realpathSync(sourceRepoDir)) return () => {}

    const target = join(targetDir, 'node_modules')
    const existing = lstatSync(target, { throwIfNoEntry: false })
    if (existing) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) return () => {}
      if (hasInstalledNodeDeps(target)) return () => {}
    }

    // Check directory ignore first (matches both `node_modules/` and `node_modules` in .gitignore).
    execFileSync('git', ['check-ignore', '-q', 'node_modules/'], { cwd: targetDir, stdio: 'ignore' })

    const createdLinks: string[] = []
    if (!existing) mkdirSync(target)
    try {
      // Confirm the real directory itself is ignored before linking entries into it.
      execFileSync('git', ['check-ignore', '-q', 'node_modules'], { cwd: targetDir, stdio: 'ignore' })
      for (const name of readdirSync(source)) {
        if (!DEPENDENCY_CACHE_DIRS.has(name) && !lstatSync(join(target, name), { throwIfNoEntry: false })) {
          const linkPath = join(target, name)
          symlinkSync(join(source, name), linkPath)
          createdLinks.push(linkPath)
        }
      }
      writeFileSync(join(target, LINKED_DEPENDENCIES_MARKER), '')
    } catch {
      if (!existing) {
        rmSync(target, { recursive: true, force: true })
      } else {
        for (const link of createdLinks) {
          try { unlinkSync(link) } catch { /* best effort */ }
        }
        try { unlinkSync(join(target, LINKED_DEPENDENCIES_MARKER)) } catch { /* best effort */ }
      }
      return () => {}
    }

    let cleaned = false
    return () => {
      if (cleaned) return
      cleaned = true
      try {
        if (!existing) {
          if (existsSync(join(target, LINKED_DEPENDENCIES_MARKER))) {
            rmSync(target, { recursive: true, force: true })
          }
        } else {
          for (const link of createdLinks) {
            try { unlinkSync(link) } catch { /* best effort */ }
          }
          try { unlinkSync(join(target, LINKED_DEPENDENCIES_MARKER)) } catch { /* best effort */ }
        }
      } catch {
        /* best effort */
      }
    }
  } catch {
    return () => {}
  }
}

let logSequence = 0

function createLogPath(logDir: string, index: number): string {
  mkdirSync(logDir, { recursive: true, mode: 0o700 })
  logSequence++
  return join(logDir, `${Date.now()}-${logSequence}-${index + 1}.log`)
}

function retainTailBuffer(chunks: Buffer[], size: number, chunk: Buffer, limit: number): number {
  chunks.push(chunk)
  size += chunk.length
  while (size > limit) {
    const first = chunks.shift()!
    const excess = Math.min(first.length, size - limit)
    if (excess < first.length) chunks.unshift(first.subarray(excess))
    size -= excess
  }
  return size
}

/**
 * Runs test/check commands sequentially in `cwd` using the user's shell within one timeout budget.
 * The MCP/CLI entry point validates commands against the irreversible-command policy first.
 * Writes complete stdout+stderr of each command to `logDir/<timestamp>-<seq>-<n>.log` while keeping
 * only the last 2 MB in memory for pass/failure extraction.
 */
export async function runTests(opts: RunTestsOptions): Promise<RunTestsOutcome> {
  const defaultMs = TEST_TOOLS_DEFAULT_TIMEOUT_SEC * 1000
  const maxMs = TEST_TOOLS_MAX_TIMEOUT_SEC * 1000
  const timeoutMs = Math.max(1, Math.min(maxMs, opts.timeoutMs ?? defaultMs))
  const deadline = Date.now() + timeoutMs
  opts.signal?.throwIfAborted()
  const shell = process.env.SHELL || '/bin/zsh'
  const rootCwd = opts.rootCwd ?? opts.cwd
  const env = buildTestEnv(opts.cwd)

  const shouldLinkDeps = Boolean(opts.repoPath) && !opts.commands.some((c) => PACKAGE_INSTALL_RE.test(c.command))
  const cleanups: Array<() => void> = []
  const results: TestCommandResult[] = []
  try {
    if (shouldLinkDeps && opts.repoPath) {
      cleanups.push(prepareWorktreeNodeModules(rootCwd, opts.repoPath))
      const rel = relative(realpathSync(rootCwd), realpathSync(opts.cwd))
      if (rel && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel)) {
        const subRepo = join(opts.repoPath, rel)
        if (existsSync(subRepo)) cleanups.push(prepareWorktreeNodeModules(opts.cwd, subRepo))
      }
    }
    for (let i = 0; i < opts.commands.length; i++) {
      opts.signal?.throwIfAborted()
      const spec = opts.commands[i]
      if (spec.reason) {
        results.push({
          command: spec.command,
          status: 'skipped',
          exitCode: null,
          durationMs: 0,
          logFile: null,
          reason: spec.reason
        })
        continue
      }

      if (Date.now() >= deadline) {
        results.push({ command: spec.command, status: 'timeout', exitCode: null, durationMs: 0, logFile: null })
        break
      }
      const logFile = createLogPath(opts.logDir, i)
      const logFd = openSync(logFile, 'w', 0o600)
      const started = Date.now()

      const result = await new Promise<TestCommandResult>((resolveResult) => {
        const child = spawn(shell, ['-c', spec.command], {
          cwd: opts.cwd,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe']
        })

        const chunks: Buffer[] = []
        let retainedBytes = 0
        let timedOut = false
        let spawnError: Error | undefined
        let fdClosed = false
        let settled = false
        let pipesDestroyed = false
        let pipeCloseTimer: NodeJS.Timeout | undefined

        const closeLog = () => {
          if (fdClosed) return
          fdClosed = true
          try { closeSync(logFd) } catch { /* ignore */ }
        }

        const onData = (chunk: Buffer) => {
          if (!fdClosed) {
            try { writeSync(logFd, chunk) } catch { /* ignore log write errors */ }
          }
          retainedBytes = retainTailBuffer(chunks, retainedBytes, chunk, MAX_RETAINED_BYTES)
        }

        child.stdout.on('data', onData)
        child.stderr.on('data', onData)

        const killGroup = () => {
          if (settled || pipeCloseTimer) return
          if (child.pid) {
            try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
          }
          // A daemon in a different session can retain these pipes after the command exits.
          // Bound draining so timeout/cancellation still reaches the runner's finally cleanup.
          pipeCloseTimer = setTimeout(() => {
            pipesDestroyed = true
            child.stdout.destroy()
            child.stderr.destroy()
            if (child.exitCode !== null || child.signalCode !== null) finish(child.exitCode, child.signalCode)
          }, PIPE_CLOSE_GRACE_MS)
        }

        const timer = setTimeout(() => {
          timedOut = true
          killGroup()
        }, Math.max(1, deadline - Date.now()))

        const onAbort = () => killGroup()
        opts.signal?.addEventListener('abort', onAbort, { once: true })
        if (opts.signal?.aborted) killGroup()

        child.on('error', (err) => {
          spawnError = err
          if (!fdClosed) {
            try { writeSync(logFd, `${err.message}\n`) } catch { /* ignore */ }
          }
        })

        const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          clearTimeout(pipeCloseTimer)
          opts.signal?.removeEventListener('abort', onAbort)
          closeLog()

          const durationMs = Date.now() - started
          const rawOutput = Buffer.concat(chunks).toString('utf8') || spawnError?.message || ''
          const status: TestCommandStatus = timedOut
            ? 'timeout'
            : exitCode === 127 || (spawnError as NodeJS.ErrnoException)?.code === 'ENOENT'
              ? 'not_found'
              : exitCode === 0 && !spawnError && !signal
                ? 'passed'
                : 'failed'

          const passSummary = status === 'passed' ? extractPassSummary(rawOutput) : undefined
          const failureDetails = status === 'failed' ? extractFailureDetails(rawOutput) : undefined

          resolveResult({
            command: spec.command,
            status,
            exitCode,
            signal,
            durationMs,
            logFile,
            ...(passSummary ? { passSummary } : {}),
            ...(failureDetails ? { failureDetails } : {})
          })
        }
        child.on('exit', (exitCode, signal) => {
          if (pipesDestroyed) finish(exitCode, signal)
        })
        child.on('close', finish)
      })

      opts.signal?.throwIfAborted()
      results.push(result)
      if (result.status === 'timeout') break
    }
  } finally {
    while (cleanups.length) cleanups.pop()?.()
  }

  const formatted = formatTestRunResponse(results, { timeoutMs })
  return { status: formatted.status, text: formatted.text, results }
}
