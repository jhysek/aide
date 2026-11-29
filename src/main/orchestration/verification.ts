import { spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { terminalEnv } from '../env'
import { git } from '../git/worktrees'
import { canonicalPath } from '../git/paths'
import { projectShellCommand } from '../chat/shell'
import { startVerifySandboxBroker, type VerifySandboxBroker } from './verifySandboxBroker'
import { withProjectRuby, type ResolvedRuby } from '../toolchain/ruby'
import { clipExcerpt, summarizeFailure } from '../testTools/runner'

export { summarizeFailure }

export interface VerifyCommandResult {
  command: string
  source: 'settings' | 'plan' | 'default'
  status: 'passed' | 'failed' | 'skipped' | 'timeout'
  exitCode: number | null
  durationMs: number
  summary: string
  /** Trimmed failure excerpt; empty on success. */
  output: string
}

export interface VerifyCommand {
  command: string
  source: VerifyCommandResult['source']
  reason?: string
}

const quote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`

/** Tool caches that stay local to a sandboxed worktree instead of being linked to the main checkout. */
const DEPENDENCY_CACHE_DIRS = new Set(['.vite', '.vite-temp', '.vitest-cache', '.cache'])
const LINKED_DEPENDENCIES_MARKER = '.aide-verify-dependencies'

/** Returns true when the directory contains actual packages or bins rather than just tool caches. */
function hasInstalledDependencies(dir: string): boolean {
  try {
    const entries = readdirSync(dir)
    return entries.some((name) => {
      if (DEPENDENCY_CACHE_DIRS.has(name) || name === LINKED_DEPENDENCIES_MARKER) return false
      const stat = lstatSync(join(dir, name), { throwIfNoEntry: false })
      if (!stat) return false
      if (stat.isSymbolicLink() && !existsSync(join(dir, name))) return false
      return true
    })
  } catch {
    return false
  }
}

/**
 * Returns true only when this gate created temporary, Git-ignored dependencies. Unsandboxed gates link
 * the whole directory. Sandboxed (guarded) gates get a real `node_modules` whose entries link to the main
 * checkout: writes through those links stay denied, and caches such as `.vite` are written locally.
 */
export async function prepareVerifyDependencies(worktree: string, repoPath: string, opts: { sandboxed?: boolean } = {}): Promise<boolean> {
  const target = join(worktree, 'node_modules')
  const source = join(repoPath, 'node_modules')
  if (!existsSync(source)) return false
  const existing = lstatSync(target, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) return false
    if (hasInstalledDependencies(target)) return false
    // Check that pre-existing directory is ignored before deleting or modifying it
    try { await git(worktree, ['check-ignore', '-q', 'node_modules/']) } catch { return false }
    if (!opts.sandboxed) rmSync(target, { recursive: true, force: true })
  }
  if (opts.sandboxed) return linkSandboxDependencies(worktree, source, !!existing)
  try {
    await git(worktree, ['check-ignore', '-q', 'node_modules/'])
    symlinkSync(join(repoPath, 'node_modules'), target, 'dir')
  } catch {
    // Without an ignored link, Node defaults will report missing dependencies.
    return false
  }
  try { await git(worktree, ['check-ignore', '-q', 'node_modules']) } catch {
    // A directory-only ignore pattern may stop matching once the path is a symlink.
    rmSync(target)
    return false
  }
  return true
}

async function linkSandboxDependencies(worktree: string, source: string, existing: boolean): Promise<boolean> {
  const target = join(worktree, 'node_modules')
  const createdLinks: string[] = []
  if (!existing) mkdirSync(target)
  try {
    await git(worktree, ['check-ignore', '-q', 'node_modules'])
    for (const name of readdirSync(source)) {
      if (!DEPENDENCY_CACHE_DIRS.has(name) && !lstatSync(join(target, name), { throwIfNoEntry: false })) {
        symlinkSync(join(source, name), join(target, name))
        createdLinks.push(join(target, name))
      }
    }
    writeFileSync(join(target, LINKED_DEPENDENCIES_MARKER), '')
    return true
  } catch {
    if (!existing) {
      rmSync(target, { recursive: true, force: true })
    } else {
      for (const link of createdLinks) {
        try { unlinkSync(link) } catch { /* best effort */ }
      }
      try { unlinkSync(join(target, LINKED_DEPENDENCIES_MARKER)) } catch { /* best effort */ }
    }
    return false
  }
}

/** Give nested/direct sandboxed runs local caches even when an outer gate shares all dependencies. */
export async function localizeSandboxDependencies(worktree: string): Promise<(() => void) | undefined> {
  if (!existsSync(join(worktree, 'package.json'))) return
  const target = join(worktree, 'node_modules')
  const existing = lstatSync(target, { throwIfNoEntry: false })
  if (existing && !existing.isSymbolicLink()) return
  const originalLink = existing ? readlinkSync(target) : undefined
  let source = target
  if (!existing) {
    // Match Node's ancestor lookup when dependencies are installed only in the main checkout.
    for (let parent = dirname(worktree); ; parent = dirname(parent)) {
      source = join(parent, 'node_modules')
      if (existsSync(source) || parent === dirname(parent)) break
    }
  }
  if (!existsSync(source)) return
  source = canonicalPath(source)
  if (originalLink !== undefined) unlinkSync(target)
  let prepared = false
  try {
    prepared = await linkSandboxDependencies(worktree, source, false)
  } finally {
    if (!prepared && originalLink !== undefined) symlinkSync(originalLink, target, 'dir')
  }
  if (!prepared) return
  return () => {
    removeVerifyDependencies(worktree)
    if (originalLink !== undefined) symlinkSync(originalLink, target, 'dir')
  }
}

/** Removes only dependencies created by prepareVerifyDependencies (rm never follows the entry links). */
export function removeVerifyDependencies(worktree: string): void {
  const target = join(worktree, 'node_modules')
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) unlinkSync(target)
  else if (stat?.isDirectory() && existsSync(join(target, LINKED_DEPENDENCIES_MARKER))) rmSync(target, { recursive: true, force: true })
}

export function detectDefaultVerifyCommands(worktree: string, changedFiles: string[]): { command: string; reason?: string }[] {
  const has = (file: string) => existsSync(join(worktree, file))
  const read = (file: string) => has(file) ? readFileSync(join(worktree, file), 'utf8') : ''
  const commands: { command: string; reason?: string }[] = []
  if (has('package.json')) {
    try {
      const pkg = JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8'))
      const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'bun' : 'npm'
      const run = pm === 'npm' ? 'npm run -s' : pm === 'pnpm' ? 'pnpm -s run' : `${pm} run`
      const reason = has('node_modules') ? undefined : 'dependencies not installed'
      const add = (command: string) => commands.push({ command, ...(reason ? { reason } : {}) })
      if (typeof pkg.scripts?.typecheck === 'string' && pkg.scripts.typecheck.trim()) add(`${run} typecheck`)
      else if (has('tsconfig.json') && (pkg.dependencies?.typescript || pkg.devDependencies?.typescript)) {
        // Refuse npm's automatic registry install when the local compiler is missing.
        add(pm === 'npm' ? 'npm exec --no -- tsc --noEmit' : `${pm} exec tsc --noEmit`)
      }
      const test = pkg.scripts?.test
      if (typeof test === 'string' && test.trim() && !/^\s*echo\s+(["'])Error: no test specified\1\s*&&\s*exit\s+1\s*;?\s*$/.test(test)) add(`${run} test`)
    } catch {
      // A malformed manifest must not prevent other stacks from being detected.
    }
  }
  if (has('Cargo.toml')) commands.push({ command: 'cargo check --all-targets --quiet' }, { command: 'cargo test --quiet' })
  if (has('go.mod')) commands.push({ command: 'go build ./... && go vet ./...' }, { command: 'go test ./...' })
  // Restrict file arguments to existing files inside the worktree and quote shell metacharacters.
  const changed = changedFiles.filter((file) => {
    const rel = relative(worktree, resolve(worktree, file))
    return !isAbsolute(file) && rel !== '..' && !rel.startsWith('../') && !/[\x00-\x1f\x7f]/.test(file) && has(file)
  })
  if (has('pyproject.toml') || has('setup.py') || has('requirements.txt') || has('pytest.ini') || has('tox.ini') || has('setup.cfg')) {
    const pythonConfig = ['pyproject.toml', 'setup.py', 'setup.cfg', 'tox.ini', 'requirements.txt'].map(read).join('\n')
      .split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')
    if (has('pytest.ini') || /^\s*\[(?:tool\.pytest(?:\.ini_options)?|tool:pytest|pytest)\]\s*$/m.test(pythonConfig) ||
      /(?:^|[\s"'\[,])pytest(?:[\s"'\],;=<>!~\[]|$)/m.test(pythonConfig)) {
      commands.push({ command: 'python3 -m pytest -q' })
    }
    const files = changed.filter((file) => file.endsWith('.py'))
    if (files.length) commands.push({ command: `python3 -m py_compile ${files.map((f) => quote(`./${f}`)).join(' ')}` })
  }
  if (has('Gemfile')) {
    // Ruby tools are used only when declared in the Gemfile (never Gemfile.lock or bin/ binstubs) and always run via bundle exec.
    const gems = new Set<string>()
    for (const match of read('Gemfile').matchAll(/^\s*gem\s*\(?\s*['"]([^'"]+)['"]/gm)) gems.add(match[1])
    const declares = (name: string) => gems.has(name) || [...gems].some((gem) => gem.startsWith(`${name}-`))
    const rails = has('config/application.rb')
    const rakefile = read('Rakefile')
    // Without evaluating Ruby, a namespace can make even an unindented test task non-root.
    const hasRakeNamespace = rakefile.split('\n').some((line) => !/^\s*#/.test(line) && /\b(?:namespace|in_namespace)\b/.test(line))
    if (declares('rubocop')) commands.push({ command: 'bundle exec rubocop --format simple' })
    if (rails && gems.has('brakeman')) commands.push({ command: 'bundle exec brakeman --quiet --no-pager' })
    if (has('spec') && declares('rspec')) {
      commands.push({ command: 'bundle exec rspec' })
    } else if (rails && has('test') && (gems.has('rails') || gems.has('railties'))) {
      commands.push({ command: 'bundle exec rails test' })
    } else if (gems.has('rake') && has('test') && !hasRakeNamespace && /^\s*(?:task\s*(?:\(?\s*:test\b|['"]test['"])|Rake::TestTask\.new(?:[ \t]*\([ \t]*(?:(?::test|['"]test['"])[ \t]*)?\)|[ \t]+(?::test|['"]test['"])(?=[ \t,{]|$)|(?=[ \t]*(?:do\b|\{|#|$)))|(?:require|load)\s*\(?\s*['"](?:\.\/)?(?:lib\/)?tasks\/test(?:\.rake|\.rb)?['"])/m.test(rakefile)) {
      commands.push({ command: 'bundle exec rake test' })
    }
  }
  if (has('Package.swift')) {
    commands.push({ command: 'swift build' })
    if (has('Tests')) commands.push({ command: 'swift test' })
  }
  const entries = readdirSync(worktree, { withFileTypes: true })
  let jvmTests = false
  if (has('gradlew') || has('pom.xml')) {
    const moduleDirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'vendor', 'build', 'target'].includes(entry.name)).map((entry) => entry.name)
    // Check conventional modules up to two levels deep without traversing dependency or build trees.
    const nestedModules = moduleDirs.flatMap((dir) => readdirSync(join(worktree, dir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'vendor', 'build', 'target'].includes(entry.name))
      .map((entry) => join(dir, entry.name)))
    const jvmRoots = ['', ...moduleDirs, ...nestedModules].filter((dir) => !dir || ['pom.xml', 'build.gradle', 'build.gradle.kts'].some((manifest) => has(join(dir, manifest))))
    jvmTests = jvmRoots.some((dir) => ['java', 'kotlin', 'groovy', 'scala'].some((language) => has(join(dir, 'src/test', language))))
  }
  if (has('gradlew')) {
    commands.push({ command: './gradlew -q assemble' })
    if (jvmTests) commands.push({ command: './gradlew -q test' })
  }
  if (has('pom.xml')) {
    commands.push({ command: 'mvn -q -DskipTests compile' })
    if (jvmTests) commands.push({ command: 'mvn -q test' })
  }
  if (entries.some((entry) => /\.(sln|csproj)$/.test(entry.name))) {
    commands.push({ command: 'dotnet build --nologo -v q' })
    const projects = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.csproj')).map((entry) => entry.name)
    let directories = entries.filter((item) => item.isDirectory() && !item.name.startsWith('.') && !['node_modules', 'vendor', 'bin', 'obj'].includes(item.name)).map((item) => item.name)
    for (let depth = 0; depth < 2; depth++) {
      const next: string[] = []
      for (const directory of directories) {
        for (const item of readdirSync(join(worktree, directory), { withFileTypes: true })) {
          if (item.isFile() && item.name.endsWith('.csproj')) projects.push(join(directory, item.name))
          else if (item.isDirectory() && !item.name.startsWith('.') && !['node_modules', 'vendor', 'bin', 'obj'].includes(item.name)) next.push(join(directory, item.name))
        }
      }
      directories = next
    }
    if (projects.some((project) => /(?:^|[./_-])tests?\.csproj$/i.test(project) || /Tests?\.csproj$/.test(project) || /<IsTestProject>\s*true\s*<\/IsTestProject>|(?:Include|Update)\s*=\s*['"]Microsoft\.NET\.Test\.Sdk['"]/i.test(read(project)))) {
      commands.push({ command: 'dotnet test' })
    }
  }
  if (has('mix.exs')) {
    commands.push({ command: 'mix compile' })
    if (has('test/test_helper.exs')) commands.push({ command: 'mix test' })
  }
  if (has('pubspec.yaml')) {
    const pubspec = readFileSync(join(worktree, 'pubspec.yaml'), 'utf8')
    const flutter = /^\s+flutter\s*:/m.test(pubspec)
    commands.push({ command: flutter ? 'flutter analyze' : 'dart analyze' })
    const dependencies = [...pubspec.matchAll(/^(?:dev_)?dependencies[ \t]*:[ \t]*(?:#.*)?\n((?:^[ \t]+.*(?:\n|$)|^[ \t]*\n)*)/gm)].map((match) => match[1]).join('\n')
    if (has('test') && (flutter ? /^\s+flutter_test\s*:/m : /^\s+test\s*:/m).test(dependencies)) {
      commands.push({ command: flutter ? 'flutter test' : 'dart test' })
    }
  }
  return commands
}

const SHELL_SYNTAX = /[&|;<>`$()\n]/
/** Flags that only narrow which tests run; each takes a value. */
const TEST_FILTER_FLAGS = new Set(['-t', '--testNamePattern', '-k'])

interface CommandKey {
  key: string
  script?: string
  args: string[]
}

/** Maps the ways of invoking a package.json script to one key; anything unrecognized keys as its own text. */
function commandKey(command: string, scripts: Record<string, string>): CommandKey {
  const text = command.trim().replace(/\s+/g, ' ')
  const asScript = (script: string, rest: string): CommandKey => {
    const args = rest.split(' ').filter(Boolean)
    if (args[0] === '--') args.shift()
    return { key: [`script:${script}`, ...args].join(' '), script, args }
  }
  const literal: CommandKey = { key: text, args: [] }
  // Compound commands may do more than the script they start with.
  const compound = SHELL_SYNTAX.test(command.trim())
  const invocation = /^(pnpm|npm|yarn|bun)(?: -s| --silent)*( run)?(?: -s| --silent)* (\S+)(.*)$/.exec(text)
  if (invocation && !compound) {
    const [, pm, run, word, rest] = invocation
    const name = !run && pm === 'npm' && word === 't' ? 'test' : word
    // `bun test` is Bun's own test runner rather than the `test` script.
    const bare = pm === 'npm' ? ['test', 'start', 'stop', 'restart'].includes(name) : !(pm === 'bun' && name === 'test')
    if ((run || bare) && Object.hasOwn(scripts, name)) return asScript(name, rest)
  }
  const direct = text.replace(/^(?:pnpm exec|pnpm|yarn|bunx|npx|npm exec --no --) /, '')
  // Prefer the longest body so a more specific script wins over its prefix.
  for (const [name, body] of Object.entries(scripts).sort((a, b) => b[1].length - a[1].length)) {
    if (!body) continue
    if (direct === body || text === body) return asScript(name, '')
    if (compound) continue
    const prefix = [direct, text].find((candidate) => candidate.startsWith(`${body} `))
    if (prefix) return asScript(name, prefix.slice(body.length + 1))
  }
  return literal
}

function onlyNarrows(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    if (TEST_FILTER_FLAGS.has(args[i])) {
      if (++i >= args.length) return false
    } else if (args[i].startsWith('-') && !args[i].startsWith('--testNamePattern=')) return false
  }
  return true
}

/** Drops commands that repeat an earlier one, or only rerun a subset of a script that already runs in full. Keeps order. */
export function dedupeVerifyCommands(worktree: string, specs: VerifyCommand[]): { commands: VerifyCommand[]; dropped: { command: string; coveredBy: string }[] } {
  const scripts: Record<string, string> = {}
  try {
    const pkg = JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8'))
    for (const [name, body] of Object.entries(pkg?.scripts ?? {})) {
      if (typeof body === 'string') scripts[name] = body.trim().replace(/\s+/g, ' ')
    }
  } catch {
    // Without a readable manifest only textual duplicates are detected.
  }
  const keyed = specs.map((spec) => ({ spec, ...commandKey(spec.command, scripts) }))
  const commands: VerifyCommand[] = []
  const dropped: { command: string; coveredBy: string }[] = []
  for (const [i, entry] of keyed.entries()) {
    const full = entry.script && entry.args.length && onlyNarrows(entry.args)
      ? keyed.find((other) => other.key === `script:${entry.script}`)
      : undefined
    const covering = full ?? keyed.slice(0, i).find((other) => other.key === entry.key)
    if (covering) dropped.push({ command: entry.spec.command, coveredBy: covering.spec.command })
    else commands.push(entry.spec)
  }
  return { commands, dropped }
}

/** Porcelain -z avoids quoting ambiguities (including spaces, renames and newlines). */
function statusPaths(status: string): { path: string; untracked: boolean }[] {
  const parts = status.split('\0')
  const paths: { path: string; untracked: boolean }[] = []
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue
    const code = parts[i].slice(0, 2)
    paths.push({ path: parts[i].slice(3), untracked: code === '??' })
    if (/[RC]/.test(code)) paths.push({ path: parts[++i], untracked: false })
  }
  return paths
}

async function hygieneSnapshot(cwd: string): Promise<(() => Promise<void>) | undefined> {
  let before: string
  let tracked: Set<string>
  let staged: string
  let unstaged: string
  try {
    const toplevel = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim()
    if (canonicalPath(toplevel) !== canonicalPath(cwd)) return undefined
    before = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    tracked = new Set((await git(cwd, ['ls-tree', '-r', '--name-only', '-z', 'HEAD'])).split('\0').filter(Boolean))
    staged = await git(cwd, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv'])
    unstaged = await git(cwd, ['diff', '--binary', '--no-ext-diff', '--no-textconv'])
  } catch { return undefined }
  const original = statusPaths(before)
  const untracked = new Set(original.filter((p) => p.untracked).map((p) => p.path))
  return async () => {
    const after = statusPaths(await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']))
    const paths = [...new Set([...original, ...after].filter((p) => !p.untracked).map((p) => p.path))]
    if (paths.length) {
      await git(cwd, ['reset', '-q', 'HEAD', '--', ...paths])
      const restore = paths.filter((path) => tracked.has(path))
      if (restore.length) await git(cwd, ['checkout', '--', ...restore])
    }
    // Include gate-created files that were staged, and directories reported as untracked.
    for (const { path } of [...after, ...statusPaths(await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']))]) {
      if (!tracked.has(path) && !untracked.has(path)) {
        rmSync(join(cwd, path), { recursive: true, force: true })
      }
    }
    if (staged || unstaged) {
      const dir = mkdtempSync(join(tmpdir(), 'aide-verify-'))
      try {
        const patch = join(dir, 'original.patch')
        if (staged) {
          writeFileSync(patch, staged)
          await git(cwd, ['apply', '--index', patch])
        }
        if (unstaged) {
          writeFileSync(patch, unstaged)
          await git(cwd, ['apply', patch])
        }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    }
  }
}

export async function runVerifyCommands(opts: {
  cwd: string
  commands: VerifyCommand[]
  signal?: AbortSignal
  onProgress?: (command: string) => void
  onToolchain?: (info: { ruby?: ResolvedRuby; note?: string }) => void
  /** Override only for runner tests. */
  timeoutMs?: number
  /** Guarded tasks write only their worktree/temp, with loopback test servers and brokered nested sandboxes; external network stays denied. */
  sandboxRoot?: string
}): Promise<VerifyCommandResult[]> {
  const cleanup = await hygieneSnapshot(opts.cwd)
  const results: VerifyCommandResult[] = []
  const excerptLimit = Math.min(3000, Math.floor(8000 / Math.max(1, opts.commands.length)))
  const toolchain = withProjectRuby(opts.cwd, { ...terminalEnv(), CI: '1' })
  if (toolchain.ruby || toolchain.note) opts.onToolchain?.({ ruby: toolchain.ruby, note: toolchain.note })
  // Sandboxed checks get a private TMPDIR: the shared tmpdir's aide-* entries stay aIDE-private,
  // but test fixtures may use any name inside this per-run directory.
  let scratchDir: string | undefined
  // Nested sandbox-exec for sandboxed checks (see verifySandboxBroker.ts); absent without sandboxRoot.
  let broker: VerifySandboxBroker | undefined
  let restoreDependencies: (() => void) | undefined
  try {
    if (opts.sandboxRoot) {
      restoreDependencies = await localizeSandboxDependencies(canonicalPath(opts.sandboxRoot))
      scratchDir = mkdtempSync(join(tmpdir(), 'aide-verify-tmp-'))
      chmodSync(scratchDir, 0o700)
      // Sandboxed checks get loopback network; no aIDE secret may ride along (see shell.ts loopbackRules).
      toolchain.env = { ...toolchain.env, TMPDIR: scratchDir } as typeof toolchain.env
      delete (toolchain.env as Record<string, string | undefined>).AIDE_OPENROUTER_GATEWAY_TOKEN
      delete (toolchain.env as Record<string, string | undefined>).AIDE_DEBUG_PORT
      if (process.platform === 'darwin') {
        try {
          broker = await startVerifySandboxBroker({ root: opts.sandboxRoot, scratchDir })
          toolchain.env = broker.env(toolchain.env)
        } catch (error) {
          // Fail closed: without the broker a nested sandbox-exec simply hits the real binary (exit 71).
          console.warn(`Nested sandbox-exec is unavailable in this verification run: ${(error as Error).message}`)
        }
      }
    }
    for (const spec of opts.commands) {
      opts.signal?.throwIfAborted()
      opts.onProgress?.(spec.command)
      if (spec.reason) {
        results.push({ command: spec.command, source: spec.source, status: 'skipped', exitCode: null, durationMs: 0, summary: spec.reason, output: '' })
        continue
      }
      const started = Date.now()
      const launch = opts.sandboxRoot ? projectShellCommand(opts.sandboxRoot, opts.cwd, spec.command, { scratchDir, loopback: true, brokerSocket: broker?.socketPath })
        : { cwd: opts.cwd, executable: process.env.SHELL || '/bin/zsh', args: ['-c', spec.command] }
      const result = await new Promise<VerifyCommandResult>((resolve) => {
        const child = spawn(launch.executable, launch.args, {
          cwd: launch.cwd, env: toolchain.env, detached: true, stdio: ['ignore', 'pipe', 'pipe']
        })
        let output = Buffer.alloc(0)
        let timedOut = false
        let spawnError: Error | undefined
        const retain = (chunk: Buffer) => { output = Buffer.concat([output, chunk]).subarray(-1024 * 1024) }
        child.stdout.on('data', retain)
        child.stderr.on('data', retain)
        const kill = () => {
          if (child.pid) {
            try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
          }
          // Brokered nested sandboxes run outside this process group.
          broker?.terminate()
        }
        const timeout = setTimeout(() => { timedOut = true; kill() }, opts.timeoutMs ?? 10 * 60 * 1000)
        opts.signal?.addEventListener('abort', kill, { once: true })
        if (opts.signal?.aborted) kill()
        child.on('error', (error) => { spawnError = error })
        child.on('close', (exitCode, signal) => {
          clearTimeout(timeout)
          opts.signal?.removeEventListener('abort', kill)
          // Ensure no brokered child spawned by this command outlives it into the next command.
          broker?.terminate()
          const status = timedOut ? 'timeout' : exitCode === 127 || (spawnError as NodeJS.ErrnoException)?.code === 'ENOENT'
            ? 'skipped' : exitCode === 0 && !spawnError && !signal ? 'passed' : 'failed'
          const excerpt = summarizeFailure(output.toString('utf8') || spawnError?.message || '')
          const summary = status === 'passed' ? 'Passed' : status === 'skipped' ? 'not found' : timedOut
            ? 'Timed out' : (excerpt.split('\n').find((line) => /error|fail|panic|exception|TS\d{4}/i.test(line)) || excerpt.split('\n').at(-1) || `Exited ${exitCode}${signal ? ` (${signal})` : ''}`).slice(0, 200)
          resolve({ command: spec.command, source: spec.source, status, exitCode, durationMs: Date.now() - started, summary, output: status === 'passed' ? '' : clipExcerpt(excerpt, excerptLimit) })
        })
      })
      opts.signal?.throwIfAborted()
      results.push(result)
    }
    return results
  } finally {
    await broker?.close()
    try {
      restoreDependencies?.()
    } catch (error) {
      // Checks may replace node_modules or remove its ownership marker; preserve their entry.
      console.warn(`Could not restore verification dependencies: ${(error as Error).message}`)
    }
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true })
    await cleanup?.()
  }
}
