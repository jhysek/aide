import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { cliVersionProbe } from '../src/main/agentGuard/compatibility'

// When running under an outer sandbox that does not permit writes to the host temp directory,
// redirect TMPDIR to an ignored scratch directory in the project root so tests can create fixtures.
try {
  const probe = join(tmpdir(), `.aide-probe-${process.pid}`)
  writeFileSync(probe, '')
  rmSync(probe, { force: true })
} catch {
  const fallback = join(process.cwd(), 'node_modules', '.tmp')
  mkdirSync(fallback, { recursive: true })
  process.env.TMPDIR = fallback
  process.env.TMP = fallback
  process.env.TEMP = fallback
  // The fallback sits inside this checkout; stop Git from discovering it from non-repository fixtures.
  process.env.GIT_CEILING_DIRECTORIES = fallback
}

// Pipeline runs peek at cached subscription usage; never hit the network or CLIs in tests.
vi.mock('../src/main/agents/quota', () => ({ cachedQuotaExhausted: vi.fn(async () => []), cachedQuotaResetAt: vi.fn(async () => null) }))

// Guard admission probes `claude/codex --version`. The default suite never runs a real CLI, so the
// verified profile matrix is only admitted where a test passes an explicit probe; opt-in smoke tests
// probe the installed CLI themselves.
cliVersionProbe.current = () => { throw Error('Real CLI version probes are disabled in the default test suite') }
