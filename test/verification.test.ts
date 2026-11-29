import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getVerifyCommands } from '../src/shared/deployCommands'
import { ORCHESTRATOR_SCHEMA, dispatchSchema, parseDispatch, parseVerificationCommands, repoTaskDescription, reviewerFixPrompt, reviewerPrompt, verificationFailurePrompt } from '../src/main/orchestration/prompts'
import { parsePlan } from '../src/main/orchestration/pipeline'
import { dedupeVerifyCommands, detectDefaultVerifyCommands, localizeSandboxDependencies, prepareVerifyDependencies, removeVerifyDependencies, runVerifyCommands, summarizeFailure, type VerifyCommandResult } from '../src/main/orchestration/verification'
import { clearRubyCache, type ResolvedRuby } from '../src/main/toolchain/ruby'
import type { Task } from '../src/shared/types'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aide-verify-test-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
const file = (name: string, content = '') => writeFileSync(join(dir, name), content)
const detect = (changed: string[] = []) => detectDefaultVerifyCommands(dir, changed)
const sh = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
function initRepo() {
  sh('init', '-q')
  file('tracked.txt', 'original\n')
  sh('add', '.')
  sh('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial')
}
const run = (commands: string[], extra: Partial<Parameters<typeof runVerifyCommands>[0]> = {}) =>
  runVerifyCommands({ cwd: dir, commands: commands.map((command) => ({ command, source: 'settings' })), ...extra })

describe('verification configuration', () => {
  it('parses settings with own-property safety, blank lines and comments', () => {
    expect(getVerifyCommands({ app: ' # comment\n\n npm test \r\n npm run typecheck\n' }, 'app')).toEqual(['npm test', 'npm run typecheck'])
    expect(getVerifyCommands(undefined, '.')).toEqual([])
    expect(getVerifyCommands(Object.create({ inherited: 'danger' }), 'inherited')).toEqual([])
    expect(getVerifyCommands({}, 'toString')).toEqual([])
  })
  it('sanitizes, deduplicates and caps planned commands', () => {
    expect(parseVerificationCommands(null)).toEqual([])
    const input = [1, '', ' npm test ', 'npm test', 'x\ny', 'x\ry', 'x\ty', 'x\0y', 'x\x7fy', 'x'.repeat(301), 'true', 'false', 'echo ok', 'ignored']
    expect(parseVerificationCommands(input)).toEqual(['npm test', 'true', 'false', 'echo ok'])
    const plan = parsePlan({ structured: { instructions: 'do', verificationCommands: input }, finalText: '' })
    expect(plan.verificationCommands).toEqual(parseVerificationCommands(input))
    expect(parsePlan({ structured: null, finalText: '' }).verificationCommands).toEqual([])
    expect(ORCHESTRATOR_SCHEMA.required).toContain('verificationCommands')
    expect(dispatchSchema().properties.assignments.items.required).toContain('verificationCommands')
    const assignment = parseDispatch({ structured: { assignments: [{ repo: 'app', instructions: 'do', verificationCommands: input }] }, finalText: '' }, ['app']).assignments[0]
    expect(assignment.verificationCommands).toEqual(plan.verificationCommands)
    expect(repoTaskDescription({ title: 't', description: '' } as Task, assignment, [])).toContain('Verification commands:\n- npm test')
  })
})

describe('stack detection', () => {
  it('selects typecheck and test, skips lint/build, and uses the lockfile manager', () => {
    file('package.json', JSON.stringify({ scripts: { typecheck: 'tsc', test: 'vitest run', build: 'vite build', lint: 'eslint' } }))
    expect(detect().map((c) => c.command)).toEqual(['npm run -s typecheck', 'npm run -s test'])
    expect(detect().every((c) => c.reason === 'dependencies not installed')).toBe(true)
    file('pnpm-lock.yaml')
    mkdirSync(join(dir, 'node_modules'))
    expect(detect()).toEqual([{ command: 'pnpm -s run typecheck' }, { command: 'pnpm -s run test' }])
  })
  it.each([undefined, 'yarn@1.0.0', 'yarn@2.0.0'])('uses portable Yarn script commands with packageManager %s', (packageManager) => {
    file('package.json', JSON.stringify({ packageManager, scripts: { typecheck: 'tsc', test: 'vitest run' } }))
    file('yarn.lock')
    if (packageManager === 'yarn@2.0.0') file('.yarnrc.yml', 'nodeLinker: node-modules\n')
    mkdirSync(join(dir, 'node_modules'))
    expect(detect()).toEqual([{ command: 'yarn run typecheck' }, { command: 'yarn run test' }])
  })
  it('ignores the npm placeholder and refuses compiler downloads for stale dependencies', () => {
    file('package.json', JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' }, devDependencies: { typescript: '*' } }))
    expect(detect()).toEqual([])
    file('tsconfig.json', '{}')
    mkdirSync(join(dir, 'node_modules'))
    expect(detect()).toEqual([{ command: 'npm exec --no -- tsc --noEmit' }])
  })
  it.each([
    ['Package.swift', 'swift build'], ['gradlew', './gradlew -q assemble'], ['pom.xml', 'mvn -q -DskipTests compile'],
    ['project.csproj', 'dotnet build --nologo -v q'], ['mix.exs', 'mix compile'], ['pubspec.yaml', 'dart analyze']
  ])('detects %s', (manifest, command) => {
    file(manifest)
    expect(detect()).toEqual([{ command }])
  })
  it.each([
    ['Cargo.toml', ['cargo check --all-targets --quiet', 'cargo test --quiet']],
    ['go.mod', ['go build ./... && go vet ./...', 'go test ./...']]
  ])('adds native tests for %s', (manifest, commands) => {
    file(manifest)
    expect(detect().map((c) => c.command)).toEqual(commands)
  })
  it('detects Ruby tools only from Gemfile declarations, ignoring lockfiles, binstubs, comments, and partial names', () => {
    file('Gemfile', "# gem 'rubocop'\ngem 'not-rubocop'\ngem 'brakeman-extra'\ngem 'rspecish'\n")
    mkdirSync(join(dir, 'config'))
    file('config/application.rb')
    mkdirSync(join(dir, 'spec'))
    expect(detect()).toEqual([])
    file('Gemfile.lock', 'GEM\n  specs:\n    rubocop-rails (2.0)\n    brakeman (6.0)\n    rspec-core (3.0)\n')
    mkdirSync(join(dir, 'bin'))
    for (const name of ['rubocop', 'brakeman', 'rspec']) file(`bin/${name}`)
    expect(detect()).toEqual([])
    file('Gemfile', "gem 'rubocop-rails'\ngem 'brakeman'\ngem 'rspec-core'\n")
    expect(detect().map((c) => c.command)).toEqual(['bundle exec rubocop --format simple', 'bundle exec brakeman --quiet --no-pager', 'bundle exec rspec'])
    rmSync(join(dir, 'config/application.rb'))
    expect(detect().map((c) => c.command)).not.toContain('bundle exec brakeman --quiet --no-pager')
  })
  it('detects gems declared inside indented group blocks', () => {
    file('Gemfile', "group :development do\n  gem 'rubocop', require: false\nend\n")
    expect(detect().map((c) => c.command)).toEqual(['bundle exec rubocop --format simple'])
  })
  it('chooses one Ruby test runner using conventional evidence', () => {
    file('Gemfile', "gem 'rails'\ngem 'rake'\ngem 'rspec-rails'\ngem 'rubocop-performance'\ngem 'brakeman'\n")
    mkdirSync(join(dir, 'spec'))
    mkdirSync(join(dir, 'test'))
    mkdirSync(join(dir, 'config'))
    file('config/application.rb')
    file('Rakefile', 'require "rake/testtask"\nRake::TestTask.new\n')
    expect(detect().map((c) => c.command)).toEqual(['bundle exec rubocop --format simple', 'bundle exec brakeman --quiet --no-pager', 'bundle exec rspec'])
    rmSync(join(dir, 'spec'), { recursive: true })
    expect(detect().at(-1)?.command).toBe('bundle exec rails test')
    file('Gemfile', "gem 'rake'\ngem 'rubocop-performance'\ngem 'brakeman'\n")
    expect(detect().map((c) => c.command)).not.toContain('bundle exec rails test')
    file('Gemfile', "gem 'railties'\ngem 'rake'\ngem 'rubocop-performance'\ngem 'brakeman'\n")
    expect(detect().at(-1)?.command).toBe('bundle exec rails test')
    file('Gemfile', "gem 'rails'\ngem 'rake'\ngem 'rspec-rails'\ngem 'rubocop-performance'\ngem 'brakeman'\n")
    rmSync(join(dir, 'config/application.rb'))
    expect(detect().at(-1)?.command).toBe('bundle exec rake test')
    file('Gemfile', "gem 'rails'\ngem 'rubocop-performance'\ngem 'brakeman'\n")
    expect(detect().map((c) => c.command)).not.toContain('bundle exec rake test')
    file('Gemfile', "gem 'rails'\ngem 'rake'\ngem 'rspec-rails'\ngem 'rubocop-performance'\ngem 'brakeman'\n")
    file('Rakefile', '# task :test\ntask :testing\n')
    expect(detect().map((c) => c.command)).toEqual(['bundle exec rubocop --format simple'])
    file('Rakefile', 'require "rake/testtask"\n')
    expect(detect().map((c) => c.command)).toEqual(['bundle exec rubocop --format simple'])
    for (const declaration of ['Rake::TestTask.new(:unit)', "Rake::TestTask.new('unit')", 'Rake::TestTask.new :unit do']) {
      file('Rakefile', declaration)
      expect(detect().map((c) => c.command)).toEqual(['bundle exec rubocop --format simple'])
    }
    for (const declaration of ['Rake::TestTask.new()', 'Rake::TestTask.new(:test)', 'Rake::TestTask.new "test" do']) {
      file('Rakefile', declaration)
      expect(detect().at(-1)?.command).toBe('bundle exec rake test')
    }
    for (const declaration of ['Rake::TestTask.new(:test)', 'task :test', 'load "tasks/test.rake"']) {
      file('Rakefile', `namespace :unit do\n${declaration}\nend\n`)
      expect(detect().map((c) => c.command)).toEqual(['bundle exec rubocop --format simple'])
    }
    file('Rakefile', 'namespace group do\nRake::TestTask.new(:test)\nend\n')
    expect(detect().map((c) => c.command)).toEqual(['bundle exec rubocop --format simple'])
    file('Rakefile', '# namespace :unit do\nRake::TestTask.new(:test)\n')
    expect(detect().at(-1)?.command).toBe('bundle exec rake test')
    file('Rakefile', 'load "tasks/test.rake"\n')
    expect(detect().at(-1)?.command).toBe('bundle exec rake test')
    file('Rakefile', 'task :test do\nend\n')
    expect(detect().at(-1)?.command).toBe('bundle exec rake test')
  })
  it('emits no Ruby commands for an empty Gemfile with changed Ruby files', () => {
    file('Gemfile')
    file('a.rb')
    expect(detect(['a.rb'])).toEqual([])
  })
  it('keeps Node and Rails checks within the pipeline command limit', () => {
    file('package.json', JSON.stringify({ scripts: { typecheck: 'tsc', test: 'test' } }))
    file('Gemfile', "gem 'rubocop'\ngem 'brakeman'\ngem 'rspec'\n")
    mkdirSync(join(dir, 'config'))
    file('config/application.rb')
    mkdirSync(join(dir, 'spec'))
    for (const name of ['a.rb', 'b.rb', 'c.rb']) file(name)
    expect(detect(['a.rb', 'b.rb', 'c.rb']).map((c) => c.command)).toEqual([
      'npm run -s typecheck', 'npm run -s test', 'bundle exec rubocop --format simple',
      'bundle exec brakeman --quiet --no-pager', 'bundle exec rspec'
    ])
  })
  it.each([
    ['Package.swift', 'Tests', 'swift test'],
    ['gradlew', 'src/test/kotlin', './gradlew -q test'],
    ['pom.xml', 'src/test/java', 'mvn -q test'],
    ['mix.exs', 'test/test_helper.exs', 'mix test']
  ])('detects conventional test suite for %s', (manifest, marker, command) => {
    file(manifest)
    expect(detect().map((c) => c.command)).not.toContain(command)
    if (marker.endsWith('.exs')) { mkdirSync(join(dir, 'test')); file(marker) } else mkdirSync(join(dir, marker), { recursive: true })
    expect(detect().map((c) => c.command)).toContain(command)
  })
  it.each([
    ['gradlew', 'app', 'build.gradle.kts', './gradlew -q test'],
    ['pom.xml', 'modules/library', 'pom.xml', 'mvn -q test']
  ])('detects conventional tests in %s modules', (manifest, module, moduleManifest, command) => {
    file(manifest)
    mkdirSync(join(dir, module, 'src/test/java'), { recursive: true })
    expect(detect().map((c) => c.command)).not.toContain(command)
    file(join(module, moduleManifest))
    expect(detect().map((c) => c.command)).toContain(command)
  })
  it('requires pytest configuration or dependency evidence', () => {
    file('pyproject.toml', '# pytest\ndependencies = ["pytest-cov"]\n')
    expect(detect()).toEqual([])
    file('pyproject.toml', '[tool.pytest.ini_options]\n')
    expect(detect()).toEqual([{ command: 'python3 -m pytest -q' }])
    file('pyproject.toml', 'dependencies = ["pytest>=7"]\n')
    expect(detect()).toEqual([{ command: 'python3 -m pytest -q' }])
    file('pyproject.toml', '')
    file('pytest.ini')
    expect(detect()).toEqual([{ command: 'python3 -m pytest -q' }])
  })
  it('requires a .NET test project', () => {
    file('app.sln')
    mkdirSync(join(dir, 'app'))
    file('app/app.csproj', '<Project/>')
    expect(detect().map((c) => c.command)).toEqual(['dotnet build --nologo -v q'])
    mkdirSync(join(dir, 'tests'))
    file('tests/checks.csproj', '<Project><PackageReference Include="Microsoft.NET.Test.Sdk" /></Project>')
    expect(detect().map((c) => c.command)).toEqual(['dotnet build --nologo -v q', 'dotnet test'])
  })
  it('detects a nested .NET test project without traversing generated directories', () => {
    file('app.sln')
    mkdirSync(join(dir, 'tests/App.Tests'), { recursive: true })
    file('tests/App.Tests/App.csproj', '<Project/>')
    mkdirSync(join(dir, 'tests/obj'), { recursive: true })
    file('tests/obj/Generated.Tests.csproj')
    expect(detect().map((c) => c.command)).toEqual(['dotnet build --nologo -v q'])
    file('tests/App.Tests/App.Tests.csproj', '<Project/>')
    expect(detect().map((c) => c.command)).toEqual(['dotnet build --nologo -v q', 'dotnet test'])
  })
  it.each([
    ['dart', 'dev_dependencies:\n  test: any\n', 'dart test'],
    ['flutter', 'dependencies:\n  flutter:\n    sdk: flutter\ndev_dependencies:\n  flutter_test:\n    sdk: flutter\n', 'flutter test']
  ])('requires suite and dependency for %s tests', (_stack, pubspec, command) => {
    file('pubspec.yaml', pubspec)
    expect(detect().map((c) => c.command)).not.toContain(command)
    mkdirSync(join(dir, 'test'))
    expect(detect().map((c) => c.command)).toContain(command)
    file('pubspec.yaml', '')
    expect(detect().map((c) => c.command)).not.toContain(command)
    file('pubspec.yaml', 'other:\n  test: any\n')
    expect(detect().map((c) => c.command)).not.toContain(command)
  })
  it('uses dependency-free syntax checks only for changed existing Python/Ruby files', () => {
    file('pyproject.toml')
    file("a'b.py")
    file('untouched.py')
    file('Gemfile')
    file('changed.rb')
    expect(detect()).toEqual([])
    const commands = detect(["a'b.py", 'deleted.py', '../outside.py', 'changed.rb']).map((c) => c.command)
    expect(commands).toEqual(["python3 -m py_compile './a'\\''b.py'"])
    file('pubspec.yaml', 'dependencies:\n  flutter:\n    sdk: flutter\n')
    expect(detect().at(-1)?.command).toBe('flutter analyze')
  })
  it('returns no commands for an unknown stack', () => { expect(detect()).toEqual([]) })
  it('links main checkout dependencies only when the symlink itself is ignored', async () => {
    initRepo()
    const main = join(dir, 'main')
    mkdirSync(join(main, 'node_modules'), { recursive: true })
    expect(await prepareVerifyDependencies(dir, main)).toBe(false)
    expect(existsSync(join(dir, 'node_modules'))).toBe(false)
    file('.gitignore', 'node_modules/\nmain\n')
    expect(await prepareVerifyDependencies(dir, main)).toBe(false)
    expect(existsSync(join(dir, 'node_modules'))).toBe(false)
    file('.gitignore', 'node_modules\nmain\n')
    expect(await prepareVerifyDependencies(dir, main)).toBe(true)
    expect(await prepareVerifyDependencies(dir, main)).toBe(false)
    expect(lstatSync(join(dir, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(sh('status', '--porcelain')).not.toContain('node_modules')
  })
  it('gives sandboxed gates a real ignored node_modules with per-entry links and local caches', async () => {
    initRepo()
    const main = join(dir, 'main')
    const nm = join(dir, 'node_modules')
    for (const entry of ['.bin', 'pkg', '@scope/inner', '.vite', '.vitest-cache']) mkdirSync(join(main, 'node_modules', entry), { recursive: true })
    writeFileSync(join(main, 'node_modules/pkg/index.js'), 'x')
    writeFileSync(join(main, 'node_modules/.modules.yaml'), 'layout')
    expect(await prepareVerifyDependencies(dir, main, { sandboxed: true })).toBe(false)
    expect(existsSync(nm)).toBe(false)
    // A directory-only pattern matches the real directory (unlike a whole-directory symlink).
    file('.gitignore', 'node_modules/\nmain\n')
    expect(await prepareVerifyDependencies(dir, main, { sandboxed: true })).toBe(true)
    expect(lstatSync(nm).isSymbolicLink()).toBe(false)
    expect(lstatSync(nm).isDirectory()).toBe(true)
    for (const entry of ['.bin', 'pkg', '@scope', '.modules.yaml']) expect(lstatSync(join(nm, entry)).isSymbolicLink(), entry).toBe(true)
    expect(readFileSync(join(nm, 'pkg/index.js'), 'utf8')).toBe('x')
    expect(existsSync(join(nm, '.vite'))).toBe(false)
    expect(existsSync(join(nm, '.vitest-cache'))).toBe(false)
    expect(sh('status', '--porcelain')).not.toContain('node_modules')
    expect(await prepareVerifyDependencies(dir, main, { sandboxed: true })).toBe(false)
    mkdirSync(join(nm, '.vite'))
    writeFileSync(join(nm, '.vite/cache'), 'local')
    removeVerifyDependencies(dir)
    expect(existsSync(nm)).toBe(false)
    expect(readFileSync(join(main, 'node_modules/pkg/index.js'), 'utf8')).toBe('x')
    // Never removes a node_modules directory the gate did not create.
    mkdirSync(nm)
    writeFileSync(join(nm, 'own.js'), 'own')
    removeVerifyDependencies(dir)
    expect(readFileSync(join(nm, 'own.js'), 'utf8')).toBe('own')
  })
  it('links dependencies even when worktree node_modules already exists with only cache directories', async () => {
    initRepo()
    file('.gitignore', 'node_modules/\nmain\n')
    const main = join(dir, 'main')
    mkdirSync(join(main, 'node_modules/pkg'), { recursive: true })
    writeFileSync(join(main, 'node_modules/pkg/index.js'), 'x')
    const nm = join(dir, 'node_modules')
    mkdirSync(join(nm, '.vitest-cache'), { recursive: true })
    // Sandboxed gate links into existing cache directory without overwriting caches
    expect(await prepareVerifyDependencies(dir, main, { sandboxed: true })).toBe(true)
    expect(existsSync(join(nm, '.vitest-cache'))).toBe(true)
    expect(lstatSync(join(nm, 'pkg')).isSymbolicLink()).toBe(true)
    removeVerifyDependencies(dir)
    expect(existsSync(nm)).toBe(false)
    // Unsandboxed gate replaces cache-only directory with symlink
    file('.gitignore', 'node_modules\nmain\n')
    mkdirSync(join(nm, '.vite'), { recursive: true })
    expect(await prepareVerifyDependencies(dir, main)).toBe(true)
    expect(lstatSync(nm).isSymbolicLink()).toBe(true)
    removeVerifyDependencies(dir)
    expect(existsSync(nm)).toBe(false)
  })

  it('temporarily localizes caches behind a whole-directory dependency link and restores that link', async () => {
    initRepo()
    file('package.json', '{}')
    file('.gitignore', 'node_modules\nmain\n')
    const source = join(dir, 'main/node_modules')
    mkdirSync(join(source, 'pkg'), { recursive: true })
    mkdirSync(join(source, '.vite-temp'))
    writeFileSync(join(source, 'pkg/index.js'), 'original')
    symlinkSync('main/node_modules', join(dir, 'node_modules'), 'dir')
    const restore = await localizeSandboxDependencies(dir)
    expect(restore).toBeTypeOf('function')
    try {
      expect(lstatSync(join(dir, 'node_modules')).isSymbolicLink()).toBe(false)
      expect(lstatSync(join(dir, 'node_modules/pkg')).isSymbolicLink()).toBe(true)
      mkdirSync(join(dir, 'node_modules/.vite-temp'))
      writeFileSync(join(dir, 'node_modules/.vite-temp/config.mjs'), 'compiled config')
      expect(existsSync(join(source, '.vite-temp/config.mjs'))).toBe(false)
      expect(readFileSync(join(dir, 'node_modules/pkg/index.js'), 'utf8')).toBe('original')
    } finally { restore?.() }
    expect(readlinkSync(join(dir, 'node_modules'))).toBe('main/node_modules')
    expect(readFileSync(join(source, 'pkg/index.js'), 'utf8')).toBe('original')
  })

  it('localizes inherited ancestor dependencies and removes only the temporary layout', async () => {
    initRepo()
    file('.gitignore', 'node_modules\n')
    mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true })
    writeFileSync(join(dir, 'node_modules/pkg/index.js'), 'original')
    const nested = join(dir, 'nested')
    mkdirSync(nested)
    writeFileSync(join(nested, 'package.json'), '{}')
    const restore = await localizeSandboxDependencies(nested)
    expect(restore).toBeTypeOf('function')
    try {
      expect(lstatSync(join(nested, 'node_modules')).isDirectory()).toBe(true)
      mkdirSync(join(nested, 'node_modules/.vite-temp'))
      writeFileSync(join(nested, 'node_modules/.vite-temp/config.mjs'), 'compiled config')
      expect(existsSync(join(dir, 'node_modules/.vite-temp'))).toBe(false)
      expect(readFileSync(join(nested, 'node_modules/pkg/index.js'), 'utf8')).toBe('original')
    } finally { restore?.() }
    expect(existsSync(join(nested, 'node_modules'))).toBe(false)
    expect(readFileSync(join(dir, 'node_modules/pkg/index.js'), 'utf8')).toBe('original')
  })

  it('preserves the original dependency link when a local layout would not be ignored', async () => {
    initRepo()
    file('package.json', '{}')
    mkdirSync(join(dir, 'main/node_modules'), { recursive: true })
    symlinkSync('main/node_modules', join(dir, 'node_modules'), 'dir')
    expect(await localizeSandboxDependencies(dir)).toBeUndefined()
    expect(readlinkSync(join(dir, 'node_modules'))).toBe('main/node_modules')
  })
})

describe('verify command dedupe', () => {
  const manifest = (scripts: Record<string, string> = { typecheck: 'tsc --noEmit', test: 'vitest run', build: 'vite build' }) =>
    file('package.json', JSON.stringify({ scripts }))
  const dedupe = (...commands: string[]) => dedupeVerifyCommands(dir, commands.map((command) => ({ command, source: 'plan' as const })))
  const kept = (...commands: string[]) => dedupe(...commands).commands.map((c) => c.command)

  it.each([
    ['pnpm -s run test', 'pnpm test'],
    ['pnpm -s run test', 'pnpm  run   test'],
    ['npm run -s test', 'npm test'],
    ['npm run -s test', 'npm t'],
    ['npm run -s test', 'npm run --silent test'],
    ['pnpm -s run test', 'pnpm vitest run'],
    ['pnpm -s run test', 'pnpm exec vitest run'],
    ['pnpm -s run test', 'npx vitest run'],
    ['pnpm -s run typecheck', 'yarn typecheck']
  ])('treats %s and %s as the same check', (first, second) => {
    manifest()
    expect(dedupe(first, second)).toMatchObject({ commands: [{ command: first }], dropped: [{ command: second, coveredBy: first }] })
  })
  it.each([
    'pnpm vitest run test/a.test.ts',
    'pnpm test -- test/a.test.ts test/b.test.ts',
    'pnpm test -t parses'
  ])('drops the targeted subset %s only when the full suite runs', (targeted) => {
    manifest()
    expect(kept(targeted, 'pnpm -s run test')).toEqual(['pnpm -s run test'])
    expect(kept(targeted)).toEqual([targeted])
  })
  it.each([
    'pnpm test -- --coverage',
    'pnpm vitest run -u',
    'pnpm vitest run --config vitest.e2e.config.ts',
    'pnpm test -t',
    'pnpm vitest run && pnpm lint',
    'pnpm test test/a.test.ts; pnpm lint',
    'pnpm -r test',
    'bun test',
    'pnpm build',
    'pnpm unknown'
  ])('keeps %s next to the full suite', (command) => {
    manifest()
    expect(kept('pnpm -s run test', command)).toEqual(['pnpm -s run test', command])
  })
  it('preserves order and never drops the full suite', () => {
    manifest()
    expect(kept('pnpm test test/a.test.ts', 'pnpm -s run typecheck', 'pnpm -s run test', 'pnpm typecheck', 'pnpm build', 'cargo test'))
      .toEqual(['pnpm -s run typecheck', 'pnpm -s run test', 'pnpm build', 'cargo test'])
  })
  it.each([undefined, '{ broken'])('only drops textual duplicates without a usable package.json (%s)', (content) => {
    if (content) file('package.json', content)
    expect(kept('pnpm  test', 'pnpm test', 'pnpm run test', 'pnpm test a.ts')).toEqual(['pnpm  test', 'pnpm run test', 'pnpm test a.ts'])
  })
})

describe('command runner', () => {
  it('runs every command, captures exit codes, and skips missing tools', async () => {
    const results = await run(['true', 'echo boom >&2; exit 3', 'exit 127', 'true'])
    expect(results.map((r) => [r.status, r.exitCode])).toEqual([['passed', 0], ['failed', 3], ['skipped', 127], ['passed', 0]])
    expect(results[0].output).toBe('')
    expect(results[1].output).toContain('boom')
    expect(results[1].summary).toContain('boom')
  })
  it('bounds failure excerpts across commands while retaining each tail', async () => {
    // Let Node drain stdout before exiting so the fixture always emits its tail.
    const command = `node -e 'for(let i=0;i<3000;i++) console.log("error "+i+" "+"x".repeat(80));console.log("FINAL_TAIL");process.exitCode=3'`
    const results = await run(Array(6).fill(command))
    expect(results.reduce((sum, r) => sum + r.output.length, 0)).toBeLessThanOrEqual(8000)
    for (const result of results) expect(result.output).toContain('FINAL_TAIL')
  })
  it('times out and kills the entire process group', async () => {
    const results = await run(['sleep 1; touch late'], { timeoutMs: 30 })
    expect(results[0].status).toBe('timeout')
    await new Promise((r) => setTimeout(r, 1100))
    expect(existsSync(join(dir, 'late'))).toBe(false)
  })
  it('cancels running processes and still cleans up', async () => {
    initRepo()
    const controller = new AbortController()
    const pending = run(['touch artifact; sleep 60'], { signal: controller.signal })
    const timer = setTimeout(() => controller.abort(), 100)
    await expect(pending).rejects.toThrow()
    clearTimeout(timer)
    expect(sh('status', '--porcelain')).toBe('')
  })
  it('restores tracked edits and removes generated and staged artifacts, preserving prior work', async () => {
    initRepo()
    file('existing.txt', 'keep')
    file('tracked.txt', 'staged\n')
    file('added.txt', 'staged addition\n')
    sh('add', 'tracked.txt', 'added.txt')
    file('tracked.txt', 'unstaged\n')
    const before = sh('status', '--porcelain')
    await run(['echo changed > tracked.txt; echo changed > added.txt; touch artifact; git add artifact; mkdir -p output; touch output/a'])
    expect(sh('status', '--porcelain')).toBe(before)
    expect(readFileSync(join(dir, 'tracked.txt'), 'utf8')).toBe('unstaged\n')
    expect(sh('show', ':tracked.txt')).toBe('staged')
    expect(readFileSync(join(dir, 'added.txt'), 'utf8')).toBe('staged addition\n')
    expect(existsSync(join(dir, 'existing.txt'))).toBe(true)
    expect(existsSync(join(dir, 'artifact'))).toBe(false)
    expect(existsSync(join(dir, 'output/a'))).toBe(false)
  })
  it('skips unavailable dependencies and supplies CI with ignored stdin', async () => {
    const skipped = await runVerifyCommands({ cwd: dir, commands: [{ command: 'exit 3', source: 'default', reason: 'dependencies not installed' }] })
    expect(skipped[0].status).toBe('skipped')
    expect(skipped[0].summary).toBe('dependencies not installed')
    expect((await run(['test "$CI" = 1 && ! read value']))[0].status).toBe('passed')
  })
})

describe('Ruby toolchain auto-selection in runVerifyCommands', () => {
  const savedEnv: Record<string, string | undefined> = {}
  const envKeys = [
    'HOME', 'PATH', 'rvm_path', 'GEM_HOME', 'GEM_PATH', 'MY_RUBY_HOME', 'RUBY_VERSION',
    'RBENV_ROOT', 'ASDF_DATA_DIR', 'MISE_DATA_DIR', 'XDG_DATA_HOME'
  ]
  let fakeHome: string

  beforeEach(() => {
    clearRubyCache()
    for (const k of envKeys) savedEnv[k] = process.env[k]
    fakeHome = mkdtempSync(join(tmpdir(), 'aide-verify-ruby-home-'))
    const setupFakeRvmRuby = (version: string) => {
      const rubyBinDir = join(fakeHome, '.rvm', 'rubies', `ruby-${version}`, 'bin')
      const gemBinDir = join(fakeHome, '.rvm', 'gems', `ruby-${version}`, 'bin')
      const globalGemBinDir = join(fakeHome, '.rvm', 'gems', `ruby-${version}@global`, 'bin')
      mkdirSync(rubyBinDir, { recursive: true })
      mkdirSync(gemBinDir, { recursive: true })
      mkdirSync(globalGemBinDir, { recursive: true })
      const rubyScript = join(rubyBinDir, 'ruby')
      writeFileSync(rubyScript, `#!/bin/sh\necho "ruby ${version} (fake)"\n`)
      chmodSync(rubyScript, 0o755)
      const bundleScript = join(gemBinDir, 'bundle')
      writeFileSync(bundleScript, `#!/bin/sh\necho "bundle:${version}:$GEM_HOME:$RUBY_VERSION"\n`)
      chmodSync(bundleScript, 0o755)
      return { rubyBinDir, gemBinDir, globalGemBinDir }
    }
    const r32 = setupFakeRvmRuby('3.2.8')
    setupFakeRvmRuby('3.4.10')

    process.env.HOME = fakeHome
    delete process.env.rvm_path
    delete process.env.RBENV_ROOT
    delete process.env.ASDF_DATA_DIR
    delete process.env.MISE_DATA_DIR
    delete process.env.XDG_DATA_HOME
    process.env.PATH = [r32.gemBinDir, r32.globalGemBinDir, r32.rubyBinDir, '/usr/bin', '/bin'].join(delimiter)
    process.env.GEM_HOME = join(fakeHome, '.rvm', 'gems', 'ruby-3.2.8')
    process.env.GEM_PATH = `${join(fakeHome, '.rvm', 'gems', 'ruby-3.2.8')}:${join(fakeHome, '.rvm', 'gems', 'ruby-3.2.8@global')}`
    process.env.MY_RUBY_HOME = join(fakeHome, '.rvm', 'rubies', 'ruby-3.2.8')
    process.env.RUBY_VERSION = 'ruby-3.2.8'
  })

  afterEach(() => {
    clearRubyCache()
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    rmSync(fakeHome, { recursive: true, force: true })
  })

  it('runs verification commands with the pinned Ruby instead of the default rvm Ruby', async () => {
    file('.ruby-version', '3.4.10\n')
    let reported: { ruby?: ResolvedRuby; note?: string } | undefined
    const results = await run(
      ['ruby -v | grep -q "ruby 3.4.10" && bundle exec rspec | grep -q "bundle:3.4.10:.*ruby-3.4.10:ruby-3.4.10"'],
      { onToolchain: (info) => { reported = info } }
    )
    expect(results[0].status).toBe('passed')
    expect(reported?.ruby).toMatchObject({ version: '3.4.10', source: '.ruby-version', manager: 'rvm' })
    expect(reported?.note).toBeUndefined()
  })

  const canSandbox = process.platform === 'darwin' && (() => {
    try {
      execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', 'true'], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  })()

  it.skipIf(!canSandbox)('resolves pinned Ruby inside macOS sandbox-exec (sandboxRoot)', async () => {
    file('.ruby-version', '3.4.10\n')
    const results = await run(
      ['ruby -v | grep -q "ruby 3.4.10"'],
      { sandboxRoot: dir }
    )
    expect(results[0].status).toBe('passed')
  })

  it.skipIf(!canSandbox)('gives sandboxed gates a private TMPDIR, local dependency caches and read-only linked packages', async () => {
    initRepo()
    file('.gitignore', 'node_modules/\n')
    const main = mkdtempSync(join(tmpdir(), 'aide-verify-main-'))
    try {
      mkdirSync(join(main, 'node_modules/pkg'), { recursive: true })
      writeFileSync(join(main, 'node_modules/pkg/index.js'), 'original')
      expect(await prepareVerifyDependencies(dir, main, { sandboxed: true })).toBe(true)
      const results = await run([
        'mkdir -p node_modules/.vite && echo cache > node_modules/.vite/x',
        'cat node_modules/pkg/index.js',
        'echo pwned > node_modules/pkg/index.js',
        'case "$TMPDIR" in *aide-verify-tmp-*) mkdir "$TMPDIR/aide-fixture-x" && echo ok > "$TMPDIR/aide-fixture-x/f" ;; *) exit 9 ;; esac'
      ], { sandboxRoot: dir })
      expect(results.map((r) => r.status)).toEqual(['passed', 'passed', 'failed', 'passed'])
      expect(readFileSync(join(main, 'node_modules/pkg/index.js'), 'utf8')).toBe('original')
      removeVerifyDependencies(dir)
      expect(existsSync(join(dir, 'node_modules'))).toBe(false)
    } finally {
      rmSync(main, { recursive: true, force: true })
    }
  })

  it('prepareVerifyDependencies refuses to delete pre-existing regular files or non-ignored directories, handles broken symlinks, and preserves directories on failure', async () => {
    initRepo()
    const main = mkdtempSync(join(tmpdir(), 'aide-verify-main-'))
    try {
      mkdirSync(join(main, 'node_modules/pkg'), { recursive: true })
      writeFileSync(join(main, 'node_modules/pkg/index.js'), 'original')

      // 1. Regular file at worktree/node_modules is refused and preserved
      writeFileSync(join(dir, 'node_modules'), 'not a dir')
      expect(await prepareVerifyDependencies(dir, main)).toBe(false)
      expect(readFileSync(join(dir, 'node_modules'), 'utf8')).toBe('not a dir')
      rmSync(join(dir, 'node_modules'))

      // 2. Non-ignored directory at worktree/node_modules is refused and preserved
      mkdirSync(join(dir, 'node_modules'))
      writeFileSync(join(dir, 'node_modules/custom.txt'), 'keep me')
      expect(await prepareVerifyDependencies(dir, main)).toBe(false)
      expect(readFileSync(join(dir, 'node_modules/custom.txt'), 'utf8')).toBe('keep me')
      rmSync(join(dir, 'node_modules'), { recursive: true, force: true })

      // 3. Ignored directory with broken symlink does not crash with EEXIST
      file('.gitignore', 'node_modules/\n')
      mkdirSync(join(dir, 'node_modules'))
      symlinkSync('/nonexistent/path/xyz', join(dir, 'node_modules/pkg'))
      expect(await prepareVerifyDependencies(dir, main, { sandboxed: true })).toBe(true)
      removeVerifyDependencies(dir)

      // 4. Sandboxed failure preserves pre-existing directory
      mkdirSync(join(dir, 'node_modules'))
      writeFileSync(join(dir, 'node_modules/pre-existing.txt'), 'keep me')
      rmSync(join(dir, '.gitignore'))
      expect(await prepareVerifyDependencies(dir, main, { sandboxed: true })).toBe(false)
      expect(existsSync(join(dir, 'node_modules'))).toBe(true)
      expect(readFileSync(join(dir, 'node_modules/pre-existing.txt'), 'utf8')).toBe('keep me')
    } finally {
      rmSync(main, { recursive: true, force: true })
    }
  })

  it.skipIf(!canSandbox)('allows device sinks inside macOS sandbox-exec', async () => {
    const results = await run(
      ['sh -c "echo sink > /dev/null"'],
      { sandboxRoot: dir }
    )
    expect(results[0].status).toBe('passed')
  })

  it.skipIf(!canSandbox)('allows loopback sockets for local test servers while keeping external network denied', async () => {
    const script = [
      'const http = require("node:http"), net = require("node:net");',
      '(async () => {',
      '  const s = http.createServer((_req, res) => res.end("pong"));',
      '  await new Promise((r, rej) => s.once("error", rej).listen(0, "127.0.0.1", r));',
      '  const body = await (await fetch("http://127.0.0.1:" + s.address().port + "/")).text();',
      '  s.close();',
      '  if (body !== "pong") process.exit(2);',
      '  const code = await new Promise((r) => {',
      '    const sock = net.connect({ host: "1.1.1.1", port: 80 });',
      '    sock.once("connect", () => { sock.destroy(); r("CONNECTED"); });',
      '    sock.once("error", (e) => r(e.code));',
      '  });',
      '  if (code !== "EPERM") { console.error("unexpected external result:", code); process.exit(3); }',
      '})().catch((e) => { console.error(e); process.exit(1); });'
    ].join(' ')
    const results = await run([`${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`], { sandboxRoot: dir })
    expect(results[0].status, results[0].output).toBe('passed')
  })

  it('reports a note when pinned Ruby is not installed and stays a no-op for non-Ruby dirs', async () => {
    file('.ruby-version', '3.9.9\n')
    let missingReported: { ruby?: ResolvedRuby; note?: string } | undefined
    const missing = await run(['ruby -v | grep -q "ruby 3.2.8"'], { onToolchain: (info) => { missingReported = info } })
    expect(missing[0].status).toBe('passed')
    expect(missingReported?.ruby).toBeUndefined()
    expect(missingReported?.note).toContain('3.9.9')

    rmSync(join(dir, '.ruby-version'))
    let plainReported: { ruby?: ResolvedRuby; note?: string } | undefined
    const plain = await run(['ruby -v | grep -q "ruby 3.2.8"'], { onToolchain: (info) => { plainReported = info } })
    expect(plain[0].status).toBe('passed')
    expect(plainReported).toBeUndefined()
  })
})

describe('failure excerpts and prompts', () => {
  const result: VerifyCommandResult = { command: 'npm test', source: 'settings', status: 'failed', exitCode: 3, durationMs: 12000, summary: 'test failed', output: 'boom trace' }
  const task = { title: 'Task', description: '' } as Task
  it('deduplicates error context and clips long traces', () => {
    const out = summarizeFailure(['context', 'error TS1234', 'after', ...Array.from({ length: 1000 }, (_, i) => `line ${i} ${'x'.repeat(80)}`)].join('\n'))
    expect(out).toContain('context\nerror TS1234\nafter')
    expect(out).toContain('line 999')
    expect(out.length).toBeLessThanOrEqual(3000)
    expect(summarizeFailure('boom\nboom\nboom')).toBe('boom')
  })
  it('renders trusted harness results for fresh and resumed reviewers', () => {
    const prompt = reviewerPrompt(task, 'diff', 'claims', undefined, undefined, undefined, undefined, undefined, undefined, { verificationCommands: [result] })
    expect(prompt).toContain('<verification_results>\nCommands executed by aIDE (harness-verified, trusted):')
    expect(prompt).toContain('npm test → exit 3 (failed, 12s) · test failed')
    expect(prompt).toContain('Harness checks still fail after worker retries; verdict must be "changes"')
    const fix = reviewerFixPrompt({ fixRange: { baseCommit: 'a', headCommit: 'b' }, cumulativeRange: { baseCommit: 'a', headCommit: 'b' }, workerSummary: '', outstandingFindings: [], delivery: '', verificationCommands: [{ ...result, status: 'passed', exitCode: 0 }] })
    expect(fix).toContain('<verification_results>')
    expect(fix).toContain('Harness results are ground truth; do not spend effort re-running these commands.')
    expect(verificationFailurePrompt([result])).toContain('boom trace')
    expect(verificationFailurePrompt([result])).toContain('do not weaken, skip or delete tests/checks')
  })
})
