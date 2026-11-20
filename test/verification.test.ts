import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getVerifyCommands } from '../src/shared/deployCommands'
import { ORCHESTRATOR_SCHEMA, dispatchSchema, parseDispatch, parseVerificationCommands, repoTaskDescription, reviewerFixPrompt, reviewerPrompt, verificationFailurePrompt } from '../src/main/orchestration/prompts'
import { parsePlan } from '../src/main/orchestration/pipeline'
import { detectDefaultVerifyCommands, prepareVerifyDependencies, runVerifyCommands, summarizeFailure, type VerifyCommandResult } from '../src/main/orchestration/verification'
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
    ['Cargo.toml', 'cargo check --all-targets --quiet'], ['go.mod', 'go build ./... && go vet ./...'],
    ['Package.swift', 'swift build'], ['gradlew', './gradlew -q assemble'], ['pom.xml', 'mvn -q -DskipTests compile'],
    ['project.csproj', 'dotnet build --nologo -v q'], ['mix.exs', 'mix compile'], ['pubspec.yaml', 'dart analyze']
  ])('detects %s', (manifest, command) => {
    file(manifest)
    expect(detect()).toEqual([{ command }])
  })
  it('uses dependency-free syntax checks only for changed existing Python/Ruby files', () => {
    file('pyproject.toml')
    file("a'b.py")
    file('untouched.py')
    file('Gemfile')
    file('changed.rb')
    expect(detect()).toEqual([])
    const commands = detect(["a'b.py", 'deleted.py', '../outside.py', 'changed.rb']).map((c) => c.command)
    expect(commands).toEqual(["python3 -m py_compile './a'\\''b.py'", "ruby -c './changed.rb'"])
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
