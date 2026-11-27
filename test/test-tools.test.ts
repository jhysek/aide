import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Project } from '../src/shared/types'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'
import { TEST_TOOLS_CONTEXT_ENV, TEST_TOOLS_MAX_TIMEOUT_SEC, TEST_TOOLS_SERVER, type TestToolsContext } from '../src/shared/testTools'

vi.mock('../src/main/events', () => ({
  emit: {
    taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(),
    chatChanged: vi.fn(), chatCleared: vi.fn(), chatConversationChanged: vi.fn(), chatConversationRemoved: vi.fn()
  }
}))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/projectTools/script', () => ({ projectToolsScript: vi.fn(() => '/app/out/main/projectTools.js') }))
vi.mock('../src/main/browserTools/script', () => ({ browserToolsScript: vi.fn(() => null) }))
vi.mock('../src/main/testTools/script', () => ({ testToolsScript: vi.fn(() => '/app/out/main/testTools.js') }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { cancelTask, isRunning, startTask } from '../src/main/orchestration/pipeline'
import { sendChat } from '../src/main/chat/service'
import { generateTitle, awaitTitle } from '../src/main/orchestration/titles'
import { testToolsScript } from '../src/main/testTools/script'
import { clearRubyCache } from '../src/main/toolchain/ruby'
import {
  extractFailureDetails,
  extractPassSummary,
  formatTestRunResponse,
  resolveTestCwd,
  runTests
} from '../src/main/testTools/runner'
import { callTool, handleLine, parseCliRunArgs, TestToolsSession } from '../src/main/testTools/rpc'
import { createTestToolsRunDir } from '../src/main/testTools/runDir'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const initRepo = (path: string) => {
  mkdirSync(path, { recursive: true })
  sh(path, 'init', '-q', '-b', 'main')
  sh(path, 'config', 'user.email', 't@example.com')
  sh(path, 'config', 'user.name', 'T')
  writeFileSync(join(path, 'README.md'), '# r\n')
  sh(path, 'add', '-A')
  sh(path, 'commit', '-q', '-m', 'init')
}

describe('extractFailureDetails and extractPassSummary', () => {
  it('extracts vitest failures, drops passing noise and node_modules frames, and strips ANSI', () => {
    const fixture = [
      '\x1b[32m RUN \x1b[39m v5.1.0 /repo',
      ' \x1b[32m✓\x1b[39m test/passing-a.test.ts (12 tests) 14ms',
      ' \x1b[32m✓\x1b[39m test/passing-b.test.ts (8 tests) 9ms',
      ' \x1b[31m❯\x1b[39m test/math.test.ts (2 tests | 1 failed) 11ms',
      '   \x1b[32m✓\x1b[39m adds numbers 1ms',
      '   \x1b[31m×\x1b[39m divides numbers 4ms',
      '',
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
      '',
      '\x1b[31m FAIL \x1b[39m test/math.test.ts > math > divides numbers',
      '\x1b[31mAssertionError\x1b[39m: expected 3 to be 4 // Object.is equality',
      '',
      '- Expected',
      '+ Received',
      '',
      '- 4',
      '+ 3',
      '',
      ' ❯ src/math.ts:18:12',
      ' ❯ test/math.test.ts:24:19',
      ' ❯ node_modules/vitest/dist/chunks/runner.js:100:5',
      ' ❯ file:///repo/node_modules/@vitest/runner/dist/index.js:42:10',
      '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
      '',
      ' Test Files  1 failed | 2 passed (3)',
      '      Tests  1 failed | 21 passed (22)',
      '   Start at  10:00:00',
      '   Duration  1.23s'
    ].join('\n')

    const extracted = extractFailureDetails(fixture)
    expect(extracted).not.toMatch(/\x1b\[/)
    expect(extracted).toContain('FAIL  test/math.test.ts > math > divides numbers')
    expect(extracted).toContain('AssertionError: expected 3 to be 4')
    expect(extracted).toContain('- Expected')
    expect(extracted).toContain('+ Received')
    expect(extracted).toContain('src/math.ts:18:12')
    expect(extracted).toContain('test/math.test.ts:24:19')
    expect(extracted).not.toContain('passing-a.test.ts')
    expect(extracted).not.toContain('passing-b.test.ts')
    expect(extracted).not.toContain('node_modules')
    expect(extracted).not.toContain('node:internal')
  })

  it('extracts jest dot-prefixed failures and drops PASS lines and node_modules frames', () => {
    const fixture = [
      'PASS src/ok.test.ts',
      'FAIL src/calc.test.ts',
      '  ● Calculator › multiplies correctly',
      '',
      '    expect(received).toBe(expected)',
      '',
      '    Expected: 12',
      '    Received: 10',
      '',
      '      at Object.<anonymous> (src/calc.test.ts:14:21)',
      '      at Promise.then.completed (node_modules/jest-circus/build/utils.js:298:28)',
      '',
      'Test Suites: 1 failed, 1 passed, 2 total',
      'Tests:       1 failed, 5 passed, 6 total'
    ].join('\n')

    const extracted = extractFailureDetails(fixture)
    expect(extracted).toContain('FAIL src/calc.test.ts')
    expect(extracted).toContain('● Calculator › multiplies correctly')
    expect(extracted).toContain('Expected: 12')
    expect(extracted).toContain('Received: 10')
    expect(extracted).toContain('src/calc.test.ts:14:21')
    expect(extracted).not.toContain('PASS src/ok.test.ts')
    expect(extracted).not.toContain('node_modules')
  })

  it('preserves repeated assertion values and source lines in failure details', () => {
    const diff = [
      '- Expected',
      '+ Received',
      '  [',
      '    "repeated value",',
      '    "repeated value",',
      '-   "expected value",',
      '+   "actual value",',
      '  ]'
    ].join('\n')
    const source = '    expect(result).toEqual(expected)'
    const extracted = extractFailureDetails([
      '⎯⎯⎯ Failed Tests 2 ⎯⎯⎯',
      ' FAIL test/first.test.ts > first assertion',
      'AssertionError: values differ',
      diff,
      source,
      ' FAIL test/second.test.ts > second assertion',
      'AssertionError: values differ',
      diff,
      source
    ].join('\n'))

    expect(extracted.split(diff)).toHaveLength(3)
    expect(extracted.split(source)).toHaveLength(3)
  })

  it('omits passing commands from a failed run and keeps failure details within the response limit', () => {
    const passed = Array.from({ length: 30 }, (_, i) => ({
      command: `passing-command-${i}-${'x'.repeat(150)}`,
      status: 'passed' as const,
      exitCode: 0,
      durationMs: 10,
      logFile: `/logs/pass-${i}.log`
    }))
    const failed = {
      command: 'failing-command',
      status: 'failed' as const,
      exitCode: 1,
      durationMs: 20,
      logFile: '/logs/failure.log',
      failureDetails: `AssertionError: expected true to be false\n${'detail\n'.repeat(1000)}`
    }
    const result = formatTestRunResponse([...passed, failed, ...passed])

    expect(result.status).toBe('failed')
    expect(result.text).not.toContain('PASSED:')
    expect(result.text).not.toContain('passing-command')
    expect(result.text).toContain('FAILED: failing-command')
    expect(result.text).toContain('AssertionError: expected true to be false')
    expect(result.text).toContain('Full log: /logs/failure.log')
    expect(result.text.length).toBeLessThanOrEqual(6000)
  })

  it('extracts pytest FAILURES, ERRORS and short test summary info', () => {
    const fixture = [
      '============================= test session starts ==============================',
      'collected 15 items',
      '',
      'tests/test_ok.py ..........                                              [ 66%]',
      'tests/test_calc.py ..F.E                                                 [100%]',
      '',
      '==================================== ERRORS ====================================',
      '_____________________ ERROR at setup of test_db_fixture ________________________',
      'tests/conftest.py:12: in db',
      '    raise RuntimeError("db offline")',
      'E   RuntimeError: db offline',
      '=================================== FAILURES ===================================',
      '________________________________ test_discount _________________________________',
      '',
      '    def test_discount():',
      '>       assert discount(100, 10) == 90',
      'E       assert 95 == 90',
      'E        +  where 95 = discount(100, 10)',
      '',
      'tests/test_calc.py:18: AssertionError',
      '=========================== short test summary info ============================',
      'FAILED tests/test_calc.py::test_discount - assert 95 == 90',
      'ERROR tests/test_calc.py::test_db_fixture - RuntimeError: db offline',
      '=================== 1 failed, 13 passed, 1 error in 1.42s ======================'
    ].join('\n')

    const extracted = extractFailureDetails(fixture)
    expect(extracted).toContain('ERRORS')
    expect(extracted).toContain('RuntimeError: db offline')
    expect(extracted).toContain('FAILURES')
    expect(extracted).toContain('test_discount')
    expect(extracted).toContain('assert 95 == 90')
    expect(extracted).toContain('short test summary info')
    expect(extracted).toContain('FAILED tests/test_calc.py::test_discount')
    expect(extracted).not.toContain('tests/test_ok.py ..........')
  })

  it('extracts go test --- FAIL blocks and panics while dropping passing packages and tests', () => {
    const fixture = [
      'ok  \tgithub.com/acme/app/pkg/good\t0.012s',
      '=== RUN   TestPass',
      '--- PASS: TestPass (0.00s)',
      '=== RUN   TestParse',
      '    parse_test.go:27: got 404, want 200',
      '--- FAIL: TestParse (0.01s)',
      '=== RUN   TestBoom',
      'panic: nil pointer dereference',
      '',
      'goroutine 19 [running]:',
      'runtime/panic.go:100 +0x12',
      'github.com/acme/app/pkg/parser.Run()',
      '\t/repo/pkg/parser/run.go:44 +0x38',
      'FAIL\tgithub.com/acme/app/pkg/parser\t0.025s'
    ].join('\n')

    const extracted = extractFailureDetails(fixture)
    expect(extracted).toContain('--- FAIL: TestParse')
    expect(extracted).toContain('parse_test.go:27: got 404, want 200')
    expect(extracted).toContain('panic: nil pointer dereference')
    expect(extracted).toContain('/repo/pkg/parser/run.go:44')
    expect(extracted).toContain('FAIL\tgithub.com/acme/app/pkg/parser')
    expect(extracted).not.toContain('--- PASS: TestPass')
    expect(extracted).not.toContain('pkg/good')
    expect(extracted).not.toContain('runtime/panic.go')
  })

  it('extracts cargo test, rspec, minitest, tsc and eslint failures cleanly', () => {
    const cargo = [
      '   Compiling demo v0.1.0',
      'running 2 tests',
      'test ok_case ... ok',
      'test bad_case ... FAILED',
      '',
      'failures:',
      '',
      '---- bad_case stdout ----',
      "thread 'bad_case' panicked at src/lib.rs:12:9:",
      'assertion `left == right` failed',
      '  left: 1',
      ' right: 2',
      '',
      'failures:',
      '    bad_case',
      '',
      'test result: FAILED. 1 passed; 1 failed; 0 ignored'
    ].join('\n')
    const cargoOut = extractFailureDetails(cargo)
    expect(cargoOut).toContain("thread 'bad_case' panicked at src/lib.rs:12:9:")
    expect(cargoOut).toContain('test result: FAILED')
    expect(cargoOut).not.toContain('test ok_case ... ok')

    const tsc = [
      '> app@1.0.0 typecheck',
      '> tsc --noEmit',
      "src/app.ts(14,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "  The expected type comes from property 'count' which is declared here.",
      'src/util.ts:22:3 - error TS2304: Cannot find name \'missingVar\'.'
    ].join('\n')
    const tscOut = extractFailureDetails(tsc)
    expect(tscOut).toContain('error TS2322')
    expect(tscOut).toContain("property 'count'")
    expect(tscOut).toContain('error TS2304')
    expect(tscOut).not.toContain('> tsc --noEmit')

    const eslint = [
      '/repo/src/warn-only.ts',
      '  3:1  warning  Unexpected console statement  no-console',
      '',
      '/repo/src/broken.ts',
      '  9:5  error  Unsafe assignment  @typescript-eslint/no-unsafe-assignment',
      '',
      '✖ 2 problems (1 error, 1 warning)'
    ].join('\n')
    const eslintOut = extractFailureDetails(eslint)
    expect(eslintOut).toContain('/repo/src/broken.ts')
    expect(eslintOut).toContain('Unsafe assignment')
    expect(eslintOut).not.toContain('warn-only.ts')

    const rspec = [
      '....F..',
      '',
      'Failures:',
      '',
      '  1) Order calculates total',
      '     Failure/Error: expect(order.total).to eq(10)',
      '       expected: 10',
      '            got: 9',
      '     # ./spec/order_spec.rb:11:in `block (2 levels) in <top (required)>`',
      '     # /Users/u/.rvm/gems/ruby-3.4.0/gems/rspec-core-3.13/lib/runner.rb:42:in `run`',
      '',
      'Failed examples:',
      'rspec ./spec/order_spec.rb:10 # Order calculates total',
      '7 examples, 1 failure'
    ].join('\n')
    const rspecOut = extractFailureDetails(rspec)
    expect(rspecOut).toContain('expect(order.total).to eq(10)')
    expect(rspecOut).toContain('./spec/order_spec.rb:11')
    expect(rspecOut).toContain('Failed examples:')
    expect(rspecOut).not.toContain('.rvm/gems')
  })

  it('falls back to summarizeFailure, deduplicates and caps long outputs at ~6000 chars', () => {
    const huge = Array.from({ length: 400 }, (_, i) => `ERROR line ${i}: ${'x'.repeat(60)}`).join('\n')
    const out = extractFailureDetails(huge)
    expect(out.length).toBeLessThanOrEqual(6000)
    expect(out).toContain('ERROR line 0')
    expect(out).toContain('ERROR line 399')
    expect(extractFailureDetails('boom\nboom\nboom')).toBe('boom')
  })

  it('extracts concise pass summaries across common runners', () => {
    expect(extractPassSummary(' Test Files  5 passed (5)\n      Tests  42 passed (42)\n')).toBe('Tests 42 passed (42)')
    expect(extractPassSummary('===== 42 passed in 3.10s =====')).toBe('42 passed in 3.10s')
    expect(extractPassSummary('ok  \tpkg/a\t0.1s\nok  \tpkg/b\t0.2s\n')).toBe('2 packages ok')
    expect(extractPassSummary('test result: ok. 12 passed; 0 failed; 1 ignored; 0 measured')).toBe('12 passed, 1 ignored')
    expect(extractPassSummary('10 examples, 0 failures')).toBe('10 examples, 0 failures')
    expect(extractPassSummary('8 runs, 15 assertions, 0 failures, 0 errors, 0 skips')).toBe('8 runs, 15 assertions, 0 failures, 0 errors, 0 skips')
    expect(extractPassSummary('plain output with no test counts')).toBe('')
  })
})

describe('runTests, cwd validation and RPC', () => {
  let workDir: string
  let logDir: string
  let outsideDir: string

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'aide-tests-work-'))
    logDir = join(workDir, '.logs')
    outsideDir = mkdtempSync(join(tmpdir(), 'aide-tests-outside-'))
  })

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  it('returns only a single short PASSED line on pass while writing the full log', async () => {
    const script = join(workDir, 'noisy-pass.mjs')
    writeFileSync(script, 'for (let i = 0; i < 60; i++) console.log("NOISY_LINE_" + i);\nconsole.log("      Tests  12 passed (12)");\n')
    const outcome = await runTests({ cwd: workDir, commands: [{ command: 'node noisy-pass.mjs' }], logDir })
    expect(outcome.status).toBe('passed')
    expect(outcome.text.split('\n')).toHaveLength(1)
    expect(outcome.text).toMatch(/^PASSED: node noisy-pass\.mjs \(.+s\) - Tests 12 passed \(12\)$/)
    expect(outcome.text).not.toContain('NOISY_LINE_')
    const logFile = outcome.results[0].logFile!
    expect(existsSync(logFile)).toBe(true)
    expect(statSync(logFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(logFile, 'utf8')).toContain('NOISY_LINE_59')
  })

  it('returns FAILED details + Full log path on failure, handles exit 127 / missing commands, and enforces clean env', async () => {
    const outcome = await runTests({
      cwd: workDir,
      commands: [
        { command: 'test "$CI" = 1 && test "$NO_COLOR" = 1 && test "$FORCE_COLOR" = 0 && test -z "$ELECTRON_RUN_AS_NODE"' },
        { command: 'echo "plain noise"; echo "src/a.ts(2,1): error TS2304: Cannot find name x."; exit 1' },
        { command: 'nonexistent_aide_binary_xyz_42' },
        { command: 'exit 127' }
      ],
      logDir
    })
    expect(outcome.status).toBe('failed')
    expect(outcome.results.map((r) => r.status)).toEqual(['passed', 'failed', 'not_found', 'not_found'])
    expect(outcome.text).not.toContain('PASSED:')
    expect(outcome.text).toContain('FAILED: echo "plain noise"')
    expect(outcome.text).toContain('error TS2304: Cannot find name x.')
    expect(outcome.text).not.toContain('plain noise\n')
    expect(outcome.text).toContain(`Full log: ${outcome.results[1].logFile}`)
    expect(outcome.text).toContain('NOT FOUND: nonexistent_aide_binary_xyz_42')
    expect(outcome.text).toContain('NOT FOUND: exit 127')
    expect(readFileSync(outcome.results[1].logFile!, 'utf8')).toContain('plain noise')
  })

  it('kills the entire process group on timeout', async () => {
    const outcome = await runTests({
      cwd: workDir,
      commands: [{ command: 'sleep 1; touch late-marker' }],
      timeoutMs: 40,
      logDir
    })
    expect(outcome.status).toBe('failed')
    expect(outcome.results[0].status).toBe('timeout')
    expect(outcome.text).toMatch(/^TIMEOUT: sleep 1; touch late-marker/)
    await new Promise((r) => setTimeout(r, 1100))
    expect(existsSync(join(workDir, 'late-marker'))).toBe(false)
  })

  it('shares one timeout budget across all default commands and never starts later commands after timeout', async () => {
    const started = Date.now()
    const outcome = await runTests({
      cwd: workDir,
      commands: [
        { command: 'sleep 0.2' },
        { command: 'sleep 0.4' },
        { command: 'touch should-not-start' }
      ],
      timeoutMs: 500,
      logDir
    })
    expect(outcome.status).toBe('failed')
    expect(outcome.results.map((r) => r.status)).toEqual(['passed', 'timeout'])
    expect(Date.now() - started).toBeLessThan(950)
    expect(existsSync(join(workDir, 'should-not-start'))).toBe(false)
  })

  it.each(['timeout', 'abort'] as const)('bounds pipe draining on %s when a detached grandchild holds stdout and stderr open', async (stop) => {
    writeFileSync(join(workDir, 'orphan.cjs'), [
      "const { spawn } = require('node:child_process')",
      "const { writeFileSync } = require('node:fs')",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })",
      "child.on('spawn', () => writeFileSync('orphan.pid', String(child.pid)))",
      'child.unref()'
    ].join('\n'))
    const controller = new AbortController()
    const started = Date.now()
    const pending = runTests({
      cwd: workDir,
      commands: [{ command: 'node orphan.cjs' }],
      timeoutMs: stop === 'timeout' ? 500 : 10_000,
      logDir,
      signal: controller.signal
    })
    // Attach rejection handling before aborting, and bound the regression test itself so it can clean up.
    let watchdog: NodeJS.Timeout | undefined
    const bounded = Promise.race([
      pending.then((outcome) => ({ outcome }), (error: unknown) => ({ error })),
      new Promise<never>((_, reject) => { watchdog = setTimeout(() => reject(new Error('Pipe drain did not finish')), 3000) })
    ])
    let pid: number | undefined
    try {
      await vi.waitFor(() => expect(existsSync(join(workDir, 'orphan.pid'))).toBe(true), { timeout: 2000, interval: 10 })
      pid = Number(readFileSync(join(workDir, 'orphan.pid'), 'utf8'))
      if (stop === 'abort') controller.abort()
      const result = await bounded
      if (stop === 'timeout') {
        expect(result).toMatchObject({ outcome: { status: 'failed', results: [{ status: 'timeout' }] } })
        if ('outcome' in result) expect(result.outcome.text).toMatch(/^TIMEOUT:/)
      } else {
        expect(result).toMatchObject({ error: { name: 'AbortError' } })
      }
      expect(Date.now() - started).toBeLessThan(2500)
      // The escaped session still holds the write ends; returning must not depend on it exiting.
      expect(() => process.kill(pid, 0)).not.toThrow()
    } finally {
      clearTimeout(watchdog)
      controller.abort()
      if (pid) {
        try { process.kill(-pid, 'SIGKILL') } catch { /* already exited */ }
      }
      await pending.catch(() => {})
    }
  }, 5000)

  it('rejects unsafe commands, defaults, hidden execution and writes outside the run directory before spawning', async () => {
    const ctx: TestToolsContext = { cwd: workDir, defaultCommands: [], logDir }
    symlinkSync(outsideDir, join(workDir, 'escape'))
    const commands = [
      'git push --force',
      'vercel deploy',
      'rm -rf ~/Documents',
      'rm -rf .',
      'npm run deploy',
      'pnpm exec git push --force',
      'node -e "process.exit(0)"',
      'sh -c true',
      'echo $(pwd)',
      `echo unsafe > '${outsideDir}/outside-marker'`,
      'echo unsafe > escape/outside-marker',
      'echo unsafe > escape/../outside-marker',
      'cd escape && pnpm test',
      'echo unsafe > .git/config'
    ]
    for (const command of commands) {
      const result = await callTool('run_tests', { command }, ctx)
      expect(result.isError, command).toBe(true)
      expect(result.content[0].text).toMatch(/^Command rejected:/)
      expect(result.content[0].text).toContain('normal shell approval flow')
    }
    // Validate the entire batch before executing even the first harmless command.
    const defaults = await callTool('run_tests', {}, {
      ...ctx,
      defaultCommands: [{ command: 'touch should-not-start' }, { command: 'git push --force' }]
    })
    expect(defaults.isError).toBe(true)
    expect(existsSync(join(workDir, 'should-not-start'))).toBe(false)
    expect(existsSync(join(outsideDir, 'outside-marker'))).toBe(false)
    expect(existsSync(logDir)).toBe(false)

    writeFileSync(join(workDir, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Tests 1 passed (1)"' } }))
    expect((await callTool('run_tests', { command: 'npm test' }, ctx)).structuredContent?.status).toBe('passed')
  })

  it('cancels a queued MCP call without running it and leaves the session usable', async () => {
    const session = new TestToolsSession({ cwd: workDir, defaultCommands: [], logDir })
    const request = (id: number, command: string) => ({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'run_tests', arguments: { command } }
    })
    try {
      const first = session.handleMessage(request(1, 'true'))
      const cancelled = session.handleMessage(request(2, 'touch should-not-start'))
      expect(await session.handleMessage({ method: 'notifications/cancelled', params: { requestId: 2 } })).toBeNull()
      expect(await cancelled).toMatchObject({ id: 2, error: { code: -32800 } })
      expect(await first).toMatchObject({ id: 1, result: { structuredContent: { status: 'passed' } } })
      expect(existsSync(join(workDir, 'should-not-start'))).toBe(false)
      expect(await session.handleMessage(request(3, 'true'))).toMatchObject({ result: { structuredContent: { status: 'passed' } } })
    } finally {
      await session.close()
    }
  })

  it('temporarily links gitignored worktree node_modules from repoPath and cleans up afterward', async () => {
    const mainRepo = join(outsideDir, 'main')
    initRepo(mainRepo)
    writeFileSync(join(mainRepo, '.gitignore'), 'node_modules/\n')
    writeFileSync(join(mainRepo, 'package.json'), JSON.stringify({ name: 'demo' }))
    sh(mainRepo, 'add', '.gitignore', 'package.json')
    sh(mainRepo, 'commit', '-q', '-m', 'add manifest')
    const binDir = join(mainRepo, 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    const fakeRunner = join(binDir, 'demo-runner')
    writeFileSync(fakeRunner, '#!/bin/sh\necho "Tests  3 passed (3)"\n')
    chmodSync(fakeRunner, 0o755)

    const wt = join(workDir, 'wt')
    sh(mainRepo, 'worktree', 'add', '-q', '-b', 'aide/test-wt', wt)
    expect(existsSync(join(wt, 'node_modules'))).toBe(false)

    const outcome = await runTests({
      cwd: wt,
      rootCwd: wt,
      repoPath: mainRepo,
      commands: [{ command: './node_modules/.bin/demo-runner' }],
      logDir
    })
    expect(outcome.status).toBe('passed')
    expect(outcome.text).toContain('Tests 3 passed (3)')
    expect(existsSync(join(wt, 'node_modules'))).toBe(false)
    expect(sh(wt, 'status', '--porcelain')).toBe('')
  })

  it('resolves project Ruby via withProjectRuby for Ruby/Rails test commands', async () => {
    clearRubyCache()
    const saved: Record<string, string | undefined> = {}
    for (const k of ['HOME', 'PATH', 'rvm_path', 'RBENV_ROOT', 'ASDF_DATA_DIR', 'MISE_DATA_DIR', 'XDG_DATA_HOME', 'GEM_HOME', 'GEM_PATH', 'MY_RUBY_HOME', 'RUBY_VERSION']) {
      saved[k] = process.env[k]
    }
    try {
      const fakeHome = join(outsideDir, 'ruby-home')
      const binDir = join(fakeHome, '.rvm', 'rubies', 'ruby-3.4.5', 'bin')
      mkdirSync(binDir, { recursive: true })
      const fakeRuby = join(binDir, 'ruby')
      writeFileSync(fakeRuby, '#!/bin/sh\necho "ruby 3.4.5"\n')
      chmodSync(fakeRuby, 0o755)
      writeFileSync(join(workDir, '.ruby-version'), '3.4.5\n')
      process.env.HOME = fakeHome
      delete process.env.rvm_path
      delete process.env.RBENV_ROOT
      delete process.env.ASDF_DATA_DIR
      delete process.env.MISE_DATA_DIR
      delete process.env.XDG_DATA_HOME
      process.env.PATH = ['/usr/bin', '/bin'].join(delimiter)

      const outcome = await runTests({
        cwd: workDir,
        commands: [{ command: 'ruby -v | grep -q "ruby 3.4.5"' }],
        logDir
      })
      expect(outcome.status).toBe('passed')
    } finally {
      clearRubyCache()
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('rejects absolute paths, .. traversal, symlink escapes and non-directories in cwd', () => {
    mkdirSync(join(workDir, 'sub'))
    writeFileSync(join(workDir, 'file.txt'), 'hi')
    symlinkSync(outsideDir, join(workDir, 'escape-link'))

    expect(resolveTestCwd(workDir)).toBe(resolveTestCwd(workDir, '.'))
    expect(resolveTestCwd(workDir, 'sub')).toContain('sub')
    expect(() => resolveTestCwd(workDir, '/tmp')).toThrow(/relative/)
    expect(() => resolveTestCwd(workDir, '../outside')).toThrow(/stay inside/)
    expect(() => resolveTestCwd(workDir, 'sub/../../outside')).toThrow(/stay inside/)
    expect(() => resolveTestCwd(workDir, 'escape-link')).toThrow(/escapes/)
    expect(() => resolveTestCwd(workDir, 'missing')).toThrow(/not found/)
    expect(() => resolveTestCwd(workDir, 'file.txt')).toThrow(/not a directory/)
  })

  it('handles JSON-RPC initialize, ping, tools/list, tools/call and CLI arg parsing', async () => {
    const ctx: TestToolsContext = { cwd: workDir, defaultCommands: [{ command: 'true' }], logDir }

    const init = JSON.parse((await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }), ctx))!)
    expect(init.result.serverInfo.name).toBe(TEST_TOOLS_SERVER)

    const ping = JSON.parse((await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }), ctx))!)
    expect(ping.result).toEqual({})

    const listed = JSON.parse((await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }), ctx))!)
    expect(listed.result.tools).toHaveLength(1)
    expect(listed.result.tools[0].name).toBe('run_tests')
    expect(listed.result.tools[0].description).toMatch(/instead of Bash/i)

    // Omitted command uses context.defaultCommands.
    const passCall = JSON.parse((await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'run_tests', arguments: {} } }), ctx))!)
    expect(passCall.result.isError).toBe(false)
    expect(passCall.result.structuredContent.status).toBe('passed')
    expect(passCall.result.content[0].text).toMatch(/^PASSED: true/)

    // Failing test still returns isError: false with structuredContent.status === 'failed'.
    const failCall = await callTool('run_tests', { command: 'echo "Error: bad" && false' }, ctx)
    expect(failCall.isError).toBe(false)
    expect(failCall.structuredContent?.status).toBe('failed')
    expect(failCall.structuredContent?.results[0].exitCode).toBe(1)
    expect(failCall.content[0].text).toContain('FAILED:')
    expect(failCall.content[0].text).toContain('Full log:')

    // Empty defaultCommands tells agent to pass a command.
    const emptyRes = await callTool('run_tests', {}, { ...ctx, defaultCommands: [] })
    expect(emptyRes.isError).toBe(false)
    expect(emptyRes.content[0].text).toMatch(/Pass a "command"/)

    // Escaping cwd or invalid timeout returns isError: true.
    expect((await callTool('run_tests', { command: 'true', cwd: '../escape' }, ctx)).isError).toBe(true)
    expect((await callTool('run_tests', { command: 'true', timeoutSec: TEST_TOOLS_MAX_TIMEOUT_SEC + 1 }, ctx)).isError).toBe(true)

    // CLI argument parsing.
    expect(parseCliRunArgs(['--cwd', 'sub', '--timeout', '30', '--', 'pnpm', 'test', 'my file.ts'])).toEqual({
      cwd: 'sub',
      timeoutSec: 30,
      command: "pnpm test 'my file.ts'"
    })
    expect(parseCliRunArgs(['--command=npm test', '--timeout=120'])).toEqual({ command: 'npm test', timeoutSec: 120 })
    expect(parseCliRunArgs(['--', 'echo a && echo b'])).toEqual({ command: 'echo a && echo b' })
    expect(() => parseCliRunArgs(['--command', 'a', '--', 'b'])).toThrow(/not both/)
  })

  it.skipIf(!existsSync(join(process.cwd(), 'out/main/testTools.js')))(
    'runs bundled out/main/testTools.js cleanly in both MCP stdio and CLI modes',
    async () => {
      const builtScript = join(process.cwd(), 'out/main/testTools.js')
      const runDir = createTestToolsRunDir({ cwd: workDir, defaultCommands: [{ command: 'true' }] })
      try {
        // 1. CLI mode: exit 0 on pass, exit 1 on fail.
        const cliPass = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const child = spawn(process.execPath, [builtScript, 'run', '--', 'true'], {
            env: { ...process.env, [TEST_TOOLS_CONTEXT_ENV]: runDir.contextFile },
            stdio: ['ignore', 'pipe', 'pipe']
          })
          let stdout = ''
          child.stdout.on('data', (c) => { stdout += String(c) })
          child.on('close', (code) => resolve({ code, stdout }))
        })
        expect(cliPass.code).toBe(0)
        expect(cliPass.stdout.trim()).toMatch(/^PASSED: true/)

        const cliFail = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const child = spawn(process.execPath, [builtScript, 'run', '--', 'echo "AssertionError: nope" && false'], {
            env: { ...process.env, [TEST_TOOLS_CONTEXT_ENV]: runDir.contextFile },
            stdio: ['ignore', 'pipe', 'pipe']
          })
          let stdout = ''
          child.stdout.on('data', (c) => { stdout += String(c) })
          child.on('close', (code) => resolve({ code, stdout }))
        })
        expect(cliFail.code).toBe(1)
        expect(cliFail.stdout).toContain('FAILED:')
        expect(cliFail.stdout).toContain('AssertionError: nope')
        expect(cliFail.stdout).toContain('Full log:')

        // 2. MCP stdio mode: stdout carries pure JSON-RPC only.
        const mcpOut = await new Promise<{ lines: string[]; code: number | null }>((resolve) => {
          const child = spawn(process.execPath, [builtScript], {
            env: { ...process.env, [TEST_TOOLS_CONTEXT_ENV]: runDir.contextFile },
            stdio: ['pipe', 'pipe', 'pipe']
          })
          let buf = ''
          child.stdout.on('data', (c) => {
            buf += String(c)
            if (buf.trim().split('\n').length === 3) child.stdin.end()
          })
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n')
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_tests', arguments: { command: 'true' } } }) + '\n')
          child.on('close', (code) => resolve({ lines: buf.trim().split('\n').filter(Boolean), code }))
        })
        expect(mcpOut.code).toBe(0)
        expect(mcpOut.lines).toHaveLength(3)
        const msgs = mcpOut.lines.map((l) => JSON.parse(l))
        expect(msgs.every((m) => m.jsonrpc === '2.0')).toBe(true)
        expect(msgs[0].result.serverInfo.name).toBe(TEST_TOOLS_SERVER)
        expect(msgs[1].result.tools[0].name).toBe('run_tests')
        expect(msgs[2].result.structuredContent.status).toBe('passed')
      } finally {
        runDir.cleanup()
      }
    },
    15_000
  )

  it.skipIf(!existsSync(join(process.cwd(), 'out/main/testTools.js'))).each([
    'SIGTERM', 'SIGINT', 'SIGHUP', 'stdin close', 'notifications/cancelled', 'CLI SIGTERM'
  ] as const)('stops child processes and removes worktree dependency links on %s', async (stop) => {
    const mainRepo = join(outsideDir, 'main')
    initRepo(mainRepo)
    writeFileSync(join(mainRepo, '.gitignore'), 'node_modules/\nready.json\n')
    writeFileSync(join(mainRepo, 'package.json'), JSON.stringify({ scripts: { test: 'node wait.cjs' } }))
    writeFileSync(join(mainRepo, 'wait.cjs'), [
      "const { spawn } = require('node:child_process')",
      "const { writeFileSync } = require('node:fs')",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
      "child.on('spawn', () => writeFileSync('ready.json', JSON.stringify([process.pid, child.pid])))",
      'setInterval(() => {}, 1000)'
    ].join('\n'))
    mkdirSync(join(mainRepo, 'node_modules', '.bin'), { recursive: true })
    sh(mainRepo, 'add', '.gitignore', 'package.json', 'wait.cjs')
    sh(mainRepo, 'commit', '-q', '-m', 'add waiting test')
    const wt = join(workDir, 'wt')
    sh(mainRepo, 'worktree', 'add', '-q', '-b', 'aide/cancel-test', wt)
    const runDir = createTestToolsRunDir({ cwd: wt, defaultCommands: [{ command: 'npm test' }], repoPath: mainRepo })
    const child = spawn(process.execPath, [join(process.cwd(), 'out/main/testTools.js'), ...(stop === 'CLI SIGTERM' ? ['run'] : [])], {
      env: { ...process.env, [TEST_TOOLS_CONTEXT_ENV]: runDir.contextFile },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const closed = new Promise<void>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', () => resolve())
    })
    let output = ''
    let stderr = ''
    child.stdout.on('data', (c) => { output += String(c) })
    child.stderr.on('data', (c) => { stderr += String(c) })
    const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
    let pids: number[] = []
    try {
      if (stop !== 'CLI SIGTERM') send({ id: 1, method: 'tools/call', params: { name: 'run_tests', arguments: {} } })
      await vi.waitFor(() => expect(existsSync(join(wt, 'ready.json')), stderr || output).toBe(true), { timeout: 5000, interval: 20 })
      pids = JSON.parse(readFileSync(join(wt, 'ready.json'), 'utf8'))
      expect(existsSync(join(wt, 'node_modules', '.aide-verify-dependencies'))).toBe(true)

      if (stop === 'notifications/cancelled') {
        // An unrelated cancellation must leave the active call alone.
        send({ method: 'notifications/cancelled', params: { requestId: 99 } })
        send({ method: 'notifications/cancelled', params: { requestId: 1 } })
        await vi.waitFor(() => expect(output).toContain('"code":-32800'), { timeout: 3000 })
        send({ id: 2, method: 'tools/call', params: { name: 'run_tests', arguments: { command: 'true' } } })
        await vi.waitFor(() => expect(output).toContain('"status":"passed"'), { timeout: 3000 })
        child.stdin.end()
      } else if (stop === 'stdin close') {
        child.stdin.end()
      } else {
        child.kill(stop === 'CLI SIGTERM' ? 'SIGTERM' : stop)
      }
      await closed
      await vi.waitFor(() => {
        for (const pid of pids) {
          let code: string | undefined
          try { process.kill(pid, 0) } catch (err) { code = (err as NodeJS.ErrnoException).code }
          expect(code, `process ${pid} is still alive`).toBe('ESRCH')
        }
      }, { timeout: 3000 })
      expect(existsSync(join(wt, 'node_modules'))).toBe(false)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
      for (const pid of pids) {
        try { process.kill(pid, 'SIGKILL') } catch { /* already stopped */ }
      }
      runDir.cleanup()
    }
  }, 15_000)
})

describe('pipeline aide_tests integration', () => {
  const ok = (structured: unknown, finalText = '', sessionId = 's'): AgentResult => ({
    exitCode: 0,
    sessionId,
    finalText,
    structured,
    isError: false,
    cancelled: false
  })

  let dir: string
  let root: string
  let project: Project
  let calls: { provider: string; opts: AgentRunOptions; testContextFile: string | null; testContext: TestToolsContext | null }[]

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(testToolsScript).mockReturnValue('/app/out/main/testTools.js')
    dir = mkdtempSync(join(tmpdir(), 'aide-tests-pipe-'))
    initDb(join(dir, 'data'))
    initAttachments(join(dir, 'attachments'))
    root = join(dir, 'repo')
    initRepo(root)
    project = repo.createProject('app', root)
    calls = []
  })

  afterEach(() => {
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function settle(taskIds: string[]): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (taskIds.every((id) => !isRunning(id))) return
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('pipeline did not finish')
  }

  function mockPipelineAdapters(
    handler?: (provider: string, opts: AgentRunOptions, event: (e: AgentEvent) => void) => AgentResult | Promise<AgentResult>
  ): void {
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run(opts: AgentRunOptions, event: (e: AgentEvent) => void) {
        const env = opts.mcpServers?.find((s) => s.name === TEST_TOOLS_SERVER)?.env
        const cliContext = opts.systemAppend?.match(/AIDE_TEST_TOOLS_CONTEXT=(\S+)/)?.[1].replace(/^'|'$/g, '')
        const testContextFile = env?.[TEST_TOOLS_CONTEXT_ENV] ?? cliContext ?? null
        const testContext = testContextFile && existsSync(testContextFile)
          ? (JSON.parse(readFileSync(testContextFile, 'utf8')) as TestToolsContext)
          : null
        calls.push({ provider, opts, testContextFile, testContext })
        const p = (async () => {
          if (handler) return handler(provider, opts, event)
          const props = (opts.jsonSchema as { properties?: Record<string, unknown> })?.properties ?? {}
          if (props.verdict) return ok({ verdict: 'approve', summary: 'fine', comments: [] })
          if (props.tier) return ok({ tier: 'standard', workerIndex: 0, review: true, executor: 'worker', summary: 'plan', instructions: 'Implement', acceptanceCriteria: [], verificationCommands: ['npm test'], targetFiles: [], referenceFiles: [], images: [], question: '' })
          writeFileSync(join(opts.cwd, 'work.txt'), 'ok\n')
          event({ type: 'result', text: 'done', isError: false })
          return ok(null, 'done', `sess-${provider}-${calls.length}`)
        })()
        return { result: p, cancel: vi.fn() }
      }
    }))
  }

  it.each(['claude', 'codex'] as const)('provides %s workers a quiet runner, cleans up context/logs, and excludes other roles', async (provider) => {
    repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        projectTools: false,
        verifyGates: false,
        verifyCommands: { '.': 'pnpm test\npnpm typecheck' },
        agents: {
          ...project.settings.agents,
          orchestrator: { provider: 'claude', model: 'claude-opus-5-5' },
          workers: [{ provider, model: provider === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5', tier: 'standard' }],
          reviewer: { provider: 'claude', model: 'claude-opus-5-5' },
          imageGenerator: { provider: 'codex', model: 'gpt-6.1-sol' }
        }
      }
    })
    mockPipelineAdapters((provider, opts, event) => {
      const props = (opts.jsonSchema as { properties?: Record<string, unknown> })?.properties ?? {}
      if (props.title) return ok({ title: 'Quiet Tests' })
      if (props.tier) {
        return ok({
          tier: 'standard', workerIndex: 0, review: true, executor: 'worker', summary: 'plan',
          instructions: 'Implement', acceptanceCriteria: [], verificationCommands: ['echo plan'],
          targetFiles: [], referenceFiles: [], images: [{ path: 'hero.png', prompt: 'Hero' }], question: ''
        })
      }
      if (props.verdict) return ok({ verdict: 'approve', summary: 'Looks good', comments: [] })
      if (opts.profile === 'image') {
        writeFileSync(join(opts.cwd, 'hero.png'), 'png')
        return ok(null, 'saved')
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
      event({ type: 'result', text: 'done', isError: false })
      return ok(null, 'done', `worker-sess-${provider}`)
    })

    const task = repo.createTask({ projectId: project.id, title: '', description: 'Build feature' })
    startTask(task.id)
    await settle([task.id])
    await awaitTitle(task.id)

    sendChat(project.id, 'Question?')
    await vi.waitFor(() => expect(calls.some((c) => c.opts.profile === 'chat')).toBe(true))
    const t2 = repo.createTask({ projectId: project.id, title: '', description: 'Another task' })
    generateTitle(t2.id)
    await awaitTitle(t2.id)

    const workerCalls = calls.filter((c) => c.opts.profile === 'worker')
    const nonWorkerCalls = calls.filter((c) => c.opts.profile !== 'worker')
    expect(workerCalls).toHaveLength(1)

    const w = workerCalls[0]
    if (provider === 'codex') {
      expect(w.opts.mcpServers?.some((s) => s.name === TEST_TOOLS_SERVER) ?? false).toBe(false)
      expect(w.opts.systemAppend).not.toContain('aide_tests.run_tests')
      expect(w.opts.systemAppend).toContain('Test runner (CLI fallback')
      expect(w.opts.systemAppend).toContain('/app/out/main/testTools.js run -- <command>')
    } else {
      expect(w.opts.mcpServers?.map((s) => s.name)).toContain(TEST_TOOLS_SERVER)
      expect(w.opts.systemAppend).toContain('aide_tests.run_tests')
    }
    expect(w.opts.readablePaths?.some((p) => p.includes('aide-tests-'))).toBe(true)
    expect(w.testContextFile).toBeTruthy()
    expect(w.testContext?.defaultCommands).toEqual([{ command: 'pnpm test' }, { command: 'pnpm typecheck' }])
    expect(existsSync(w.testContextFile!)).toBe(false)
    expect(existsSync(w.testContext!.logDir)).toBe(false)

    for (const nw of nonWorkerCalls) {
      expect(nw.opts.mcpServers?.some((s) => s.name === TEST_TOOLS_SERVER) ?? false).toBe(false)
      expect(nw.opts.systemAppend ?? '').not.toContain('aide_tests')
      expect(nw.opts.systemAppend ?? '').not.toContain('testTools.js')
    }
    expect(nonWorkerCalls.map((c) => c.opts.profile)).toEqual(expect.arrayContaining(['title', 'read-only', 'image', 'chat']))
  }, 15_000)

  it('gives agy and cursor workers CLI fallback instructions without mcpServers and cleans up on cancel', async () => {
    repo.updateProject(project.id, {
      settings: {
        ...project.settings,
        verifyGates: false,
        agents: {
          ...project.settings.agents,
          orchestrator: { provider: 'claude', model: 'claude-opus-5-5' },
          workers: [
            { provider: 'gemini', model: 'gemini-4-neon-medium', tier: 'standard' },
            { provider: 'cursor', model: 'cursor-fast', tier: 'standard' }
          ],
          reviewer: { provider: 'codex', model: 'gpt-6.1-sol' }
        }
      }
    })
    mockPipelineAdapters((provider, opts, event) => {
      const props = (opts.jsonSchema as { properties?: Record<string, unknown> })?.properties ?? {}
      if (props.verdict) return ok({ verdict: 'approve', summary: 'ok', comments: [] })
      if (props.tier) return ok({ tier: 'standard', workerIndex: 0, review: true, executor: 'worker', summary: 'plan', instructions: 'Build', acceptanceCriteria: [], verificationCommands: ['npm test'], targetFiles: [], referenceFiles: [], images: [], question: '' })
      if (provider === 'gemini') {
        return { exitCode: 1, sessionId: null, finalText: '', structured: null, isError: true, cancelled: false, rateLimited: true, errorMessage: 'usage limit reached' }
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'ok\n')
      event({ type: 'result', text: 'done', isError: false })
      return ok(null, 'done')
    })

    const task = repo.createTask({ projectId: project.id, title: 'CLI fallback', description: 'Run checks' })
    startTask(task.id)
    await settle([task.id])

    const workers = calls.filter((c) => c.opts.profile === 'worker')
    expect(workers.map((w) => w.provider)).toEqual(['gemini', 'cursor'])
    for (const w of workers) {
      expect(w.opts.mcpServers).toBeUndefined()
      expect(w.opts.systemAppend).toContain('ELECTRON_RUN_AS_NODE=1')
      expect(w.opts.systemAppend).toContain(`${TEST_TOOLS_CONTEXT_ENV}=`)
      expect(w.opts.systemAppend).toContain('/app/out/main/testTools.js run -- <command>')
      expect(w.opts.readablePaths?.some((p) => p.includes('aide-tests-'))).toBe(true)
    }

    // Cancellation cleans up context dir.
    let release!: () => void
    let capturedContextPath = ''
    vi.mocked(getAdapter).mockImplementation((provider) => ({
      provider,
      run(opts: AgentRunOptions) {
        const m = opts.systemAppend?.match(/AIDE_TEST_TOOLS_CONTEXT=(\S+)/)
        if (m) capturedContextPath = m[1].replace(/^'|'$/g, '')
        return {
          result: new Promise<AgentResult>((resolve) => {
            release = () => resolve({ exitCode: null, sessionId: null, finalText: '', structured: null, isError: true, cancelled: true })
          }),
          cancel: () => release()
        }
      }
    }))
    const tCancel = repo.createTask({ projectId: project.id, title: 'Cancel', description: 'Stop', repo: '.', direct: true, skipReview: true })
    startTask(tCancel.id, { workerIndex: 0 })
    await vi.waitFor(() => expect(capturedContextPath).toBeTruthy())
    expect(existsSync(capturedContextPath)).toBe(true)
    cancelTask(tCancel.id)
    await settle([tCancel.id])
    expect(existsSync(capturedContextPath)).toBe(false)
  }, 15_000)
})
