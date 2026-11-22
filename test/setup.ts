import { vi } from 'vitest'
import { cliVersionProbe } from '../src/main/agentGuard/compatibility'

// Pipeline runs peek at cached subscription usage; never hit the network or CLIs in tests.
vi.mock('../src/main/agents/quota', () => ({ cachedQuotaExhausted: vi.fn(async () => []) }))

// Guard admission probes `claude/codex --version`. The default suite never runs a real CLI, so the
// verified profile matrix is only admitted where a test passes an explicit probe; opt-in smoke tests
// probe the installed CLI themselves.
cliVersionProbe.current = () => { throw Error('Real CLI version probes are disabled in the default test suite') }
