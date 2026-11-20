import type { ResolvedMcp } from '../mcp/inject'
import type { AgentEvent, Provider } from '@shared/types'

export interface AgentRunOptions {
  mcpServers?: ResolvedMcp[]
  cwd: string
  model: string
  prompt: string
  /** Extra instructions (role prompt, cross-loaded CLAUDE.md / AGENTS.md). */
  systemAppend?: string
  /** Continue an earlier CLI session (worker fix-up rounds). */
  resumeSessionId?: string | null
  /** Subscription account (Settings → Subscriptions) to run under; omitted = the provider's active account. */
  accountId?: string | null
  /** When set, the agent must answer with JSON matching this schema. */
  jsonSchema?: Record<string, unknown>
  /** Read-only roles (orchestrator, reviewer) cannot edit files. */
  readOnly?: boolean
  /** Enable web research (search + URL fetch) for this run. Used by project chat and by pipeline roles when the task links to URLs. */
  webSearch?: boolean
  /** Enable the provider's built-in bitmap generation tool for the image generator role. */
  imageGeneration?: boolean
  /** Don't let the CLI auto-load project instruction files (Codex: AGENTS.md) into the prompt. Used by project chat, which reads them on demand. */
  skipProjectDocs?: boolean
  /** Absolute paths of images the agent should look at. */
  images?: string[]
}

export interface AgentResult {
  exitCode: number | null
  sessionId: string | null
  finalText: string
  structured: unknown
  isError: boolean
  cancelled: boolean
  errorMessage?: string
  /** The provider reported that the usage / rate limit was hit. */
  rateLimited?: boolean
  /** Local budget admission refusal, never a subscription fallback trigger. */
  budgetRefused?: boolean
}

export interface AgentProcess {
  result: Promise<AgentResult>
  cancel(): void
}

export interface AgentAdapter {
  provider: Provider
  run(opts: AgentRunOptions, onEvent: (e: AgentEvent) => void): AgentProcess
}
