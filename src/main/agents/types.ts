import type { ResolvedMcp } from '../mcp/inject'
import type { AgentEvent, Provider } from '@shared/types'

/** Compact logical launch profile; unsupported native restrictions remain explicit capability limitations. */
export type LaunchProfile = 'worker' | 'read-only' | 'chat' | 'agent' | 'title' | 'image'

export interface AgentGuardSpec {
  contextFile: string
  script: string
  execPath: string
  codexRules: string
  /** Canonical git metadata directories that sandboxed shell commands must never write
   * (smoke-proven gap: project scripts could otherwise commit or move refs through .git). */
  sandboxDenyWrite: string[]
  /** System temp roots (/tmp, /var/folders, os.tmpdir(), lexical and canonical) that sandboxed shells may
   * also write for scratch files; aIDE-private `aide-*` temp data stays denied by the hook and sandbox. */
  sandboxAllowWrite: string[]
  /** Project roots covered by this guard; used to protect non-project temp fixtures. */
  roots?: string[]
}

export interface AdapterCapabilities {
  provider: Provider
  /** Supports injecting per-run MCP servers (including built-in aide_project). */
  perRunMcp: boolean
  /** Supports the built-in aide_project MCP server. */
  projectTools: boolean
  /** How read-only access is enforced by the adapter. */
  readOnlyEnforcement: 'tools-dontAsk' | 'sandbox-read-only' | 'settings-and-seatbelt' | 'mode-ask-and-seatbelt' | 'api-tools-only'
  /** Whether the adapter can explicitly enable/disable native web research. */
  webSearchControl: 'explicit' | 'forced-off' | 'unsupported'
  /** Whether the adapter can suppress automatic native project-document loading (e.g. AGENTS.md). */
  skipProjectDocs: boolean
  /** Whether bundled Codex apps can be toggled or are always disabled. */
  codexAppsControl: 'optional' | 'forced-off' | 'unsupported'
  /** How private native reference files/directories are exposed for reading. */
  referenceAccess: 'add-dir' | 'read-only-fs'
  /** Whether a zero-tools launch mode is natively enforced for titles. */
  noToolsMode: boolean
  /** Whether throwaway turns (e.g. titles) can suppress CLI session persistence. */
  ephemeralSession: boolean
}

export interface AgentRunOptions {
  /** Logical launch profile; unsupported native restrictions remain capability limitations. */
  profile?: LaunchProfile
  /** false suppresses bundled subscription Codex apps; true/undefined preserves CLI behavior. OpenRouter always disables apps. */
  codexApps?: boolean
  /** Read access to previously delivered image files or reference dirs; never resent as new native image inputs. */
  readablePaths?: string[]
  /** Private native review reference files readable without being submitted as native image inputs. */
  referenceFiles?: string[]
  mcpServers?: ResolvedMcp[]
  /** Grill me: verify isolation and disable MCP servers, apps, plugins and hooks for native read-only runs. */
  isolatedMcp?: boolean
  /** User MCP server names explicitly permitted in guarded/agent runs (resolved by resolveMcpForRun). */
  agentAllowedMcp?: string[]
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
  /** Enable web research (search + URL fetch) for this run. Explicit false disables it where supported. */
  webSearch?: boolean
  /** Enable the provider's built-in bitmap generation tool for the image generator role. */
  imageGeneration?: boolean
  /** Don't let the CLI auto-load project instruction files (Codex: AGENTS.md) into the prompt where supported. */
  skipProjectDocs?: boolean
  /** Absolute paths of images newly submitted to the agent for this attempt. */
  images?: string[]
  /** Per-run reasoning effort override; omitted uses the CLI's default. */
  effort?: 'low' | 'medium' | 'high' | 'max'
  /** Prepared guard artifacts for protected writing runs; adapters enforce compatibility before launch. */
  guard?: AgentGuardSpec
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
