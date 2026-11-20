import { vi } from 'vitest'

// Pipeline runs peek at cached subscription usage; never hit the network or CLIs in tests.
vi.mock('../src/main/agents/quota', () => ({ cachedQuotaExhausted: vi.fn(async () => []) }))
