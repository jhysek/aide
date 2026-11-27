export type Provider = 'claude' | 'codex' | 'gemini' | 'cursor' | 'openrouter'

/** Loose files in a project folder that is not itself a repository. */
export const WORKSPACE_TARGET = '@workspace'

export type TaskMode = 'implement' | 'plan'

export type Column = 'backlog' | 'in_progress' | 'review' | 'done'
export const COLUMNS: { id: Column; title: string }[] = [
  { id: 'backlog', title: 'Backlog' },
  { id: 'in_progress', title: 'In Progress' },
  { id: 'review', title: 'Review' },
  { id: 'done', title: 'Done' }
]

/** What the agents are doing right now, independent of the column. */
/** needs_input: an agent asked the user a question; the task stays in In Progress until answered. */
export type RunState = 'idle' | 'running' | 'waiting' | 'needs_input' | 'failed'

export type NeedsInputKind = 'question' | 'permission'

/** Task complexity tiers, from cheapest to most capable. */
export type Tier = 'trivial' | 'light' | 'standard' | 'hard'
export const TIERS: { id: Tier; title: string; hint: string }[] = [
  { id: 'trivial', title: 'Trivial', hint: 'typos, renames, one-line config changes' },
  { id: 'light', title: 'Light', hint: 'small, well-scoped changes in one or two files' },
  { id: 'standard', title: 'Standard', hint: 'typical feature work or bug fix across several files' },
  { id: 'hard', title: 'Hard', hint: 'architecture, tricky bugs, large refactors, unclear requirements' }
]

export type AgentRole = 'orchestrator' | 'worker' | 'reviewer' | 'imageGenerator'

export interface AgentConfig {
  provider: Provider
  model: string
  /** Workers only: which complexity tier the orchestrator should route here. */
  tier?: Tier
  label?: string
}

export interface RoleDefaults {
  orchestrator: AgentConfig
  reviewer: AgentConfig
}

export interface ProjectSettings {
  /** Folder for plan documents, relative to the project folder. Undefined = DEFAULT_DOCS_DIR. */
  docsDir?: string
  /** false disables bundled subscription Codex apps; absent preserves existing behavior. */
  codexApps?: boolean
  /** Overrides the global MCP server defaults for this project. */
  mcpOverrides?: Record<string, boolean>
  chatMode?: ChatMode
  agentWatch?: boolean
  /** Chat model override; defaults to the orchestrator when unset. */
  chatAgent?: AgentConfig
  agents: {
    orchestrator: AgentConfig
    workers: AgentConfig[]
    reviewer: AgentConfig
    imageGenerator: AgentConfig
  }
  maxReviewRounds: number
  applyStrategy: 'squash' | 'merge'
  /** Start the pipeline automatically when a card is dropped into In Progress. */
  autoStart: boolean
  /** Prefer a reviewer from a different model family than the worker. Undefined = enabled. */
  crossFamilyReview?: boolean
  /** Escalate the worker one tier after a failed fix round. Undefined = enabled. */
  tierEscalation?: boolean
  /** Git repos inside the project folder (relative paths, '.' = root). Undefined = never scanned. */
  repos?: string[]
  /** Repos (relative paths) the user hid from the Repos tab. Still scanned, just not shown. */
  hiddenRepos?: string[]
  /** Deploy commands keyed by repository path relative to the project. */
  deployCommands?: Record<string, string>
  /** Newline-separated verification commands keyed by repository path; non-empty overrides stack defaults. */
  verifyCommands?: Record<string, string>
  /** Run deterministic checks before AI review. Undefined = enabled. */
  verifyGates?: boolean
  /** Free-text descriptions keyed by repository path relative to the project ('.' = root). Shown to agents. */
  repoDescriptions?: Record<string, string>
  /** How many folder levels below the project folder are searched for git repos (1 = direct subfolders). Undefined = DEFAULT_REPO_SCAN_DEPTH. */
  repoScanDepth?: number
  /**
   * Built-in `aide_project` MCP tools: agents get minimal prompts and load project instructions,
   * repository descriptions, docs and task history on demand. Undefined = on. When off, the
   * instructions and descriptions are inlined into the prompts as before.
   */
  projectTools?: boolean
}

export const DEFAULT_DOCS_DIR = 'docs'

/** Normalize a safe relative documents folder, or return null for invalid input. */
export function normalizeDocsDir(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const path = value.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '')
  if (!path || path === '.' || path.startsWith('/') || /^[a-z]:/i.test(path) || /[\x00-\x1f\x7f]/.test(path) ||
      path.split('/').includes('..') || path.toLowerCase().startsWith('.git') || path.toLowerCase().split('/').includes('.git')) return null
  return path.split('/').filter((part) => part && part !== '.').join('/') || null
}

/** Normalized project-relative folder, falling back to docs for unsafe settings. */
export function docsDir(settings: Pick<ProjectSettings, 'docsDir'>): string {
  return normalizeDocsDir(settings.docsDir) ?? DEFAULT_DOCS_DIR
}

export interface ProjectDocument {
  /** Path relative to the project folder, with POSIX separators. */
  path: string
  name: string
  title: string
  size: number
  modifiedAt: number
  taskId: string | null
}

export const DEFAULT_REPO_SCAN_DEPTH = 1
export const MAX_REPO_SCAN_DEPTH = 5

/** Effective repo scan depth: an integer in 1..MAX_REPO_SCAN_DEPTH, or the default when missing/invalid. */
export function repoScanDepth(settings: Pick<ProjectSettings, 'repoScanDepth'>): number {
  const d = settings.repoScanDepth
  if (typeof d !== 'number' || !Number.isFinite(d)) return DEFAULT_REPO_SCAN_DEPTH
  return Math.min(MAX_REPO_SCAN_DEPTH, Math.max(1, Math.trunc(d)))
}

export interface RepoFile {
  path: string
  /** Source path of a rename. */
  origPath?: string
  /** Porcelain status letters for the index / worktree side ('.' = unchanged). */
  index: string
  worktree: string
  staged: boolean
  unstaged: boolean
  untracked: boolean
  conflicted: boolean
}

export interface RepoStatus {
  /** Relative to the project folder; '.' is the project itself. */
  path: string
  absPath: string
  name: string
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  hasCommits: boolean
  hasOrigin: boolean
  files: RepoFile[]
  error?: string
}

export interface RepoActionResult {
  ok: boolean
  message?: string
}

export const DEFAULT_SETTINGS: ProjectSettings = {
  agents: {
    orchestrator: { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5' },
    workers: [
      { provider: 'codex', model: 'gpt-6.1-sol', tier: 'hard', label: 'Sol 6.1' },
      { provider: 'claude', model: 'claude-sonnet-5-5', tier: 'standard', label: 'Sonnet 5.5' },
      { provider: 'codex', model: 'gpt-6.1-terra', tier: 'light', label: 'Terra 6.1' },
      { provider: 'claude', model: 'claude-haiku-5-5', tier: 'trivial', label: 'Haiku 5.5' },
      { provider: 'codex', model: 'gpt-6-luna', tier: 'trivial', label: 'Luna 6' }
    ],
    reviewer: { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5' },
    imageGenerator: { provider: 'codex', model: 'gpt-6.1-sol', label: 'Sol 6.1' }
  },
  maxReviewRounds: 2,
  applyStrategy: 'squash',
  autoStart: true
}

export interface ModelOption {
  provider: Provider
  model: string
  label: string
  description?: string
  openrouter?: import('./openrouter').OpenRouterModelMetadata
}

export interface Project {
  id: string
  name: string
  path: string
  settings: ProjectSettings
  createdAt: number
}

export interface TaskAttachment {
  id: string
  name: string
  /** Absolute path of the stored attachment. */
  path: string
  mimeType: string
  size: number
  createdAt: number
}

/** An attachment sent from the renderer or remote client to the main process. */
export interface AttachmentUpload {
  name: string
  mimeType: string
  data: Uint8Array
}

/** Compatible alias for callers using the previous name. */
export type ImageUpload = AttachmentUpload

export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export const DOCUMENT_MIME_TYPES = ['text/markdown', 'text/plain', 'application/pdf'] as const
export const ATTACHMENT_MIME_TYPES = [...IMAGE_MIME_TYPES, ...DOCUMENT_MIME_TYPES] as const
export const ATTACHMENT_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.md', '.markdown', '.txt', '.pdf'] as const
export const ATTACHMENT_ACCEPT = [...ATTACHMENT_MIME_TYPES, '.md', '.markdown', '.txt', '.pdf'].join(',')

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_PROMPT = 10
export const MAX_ATTACHMENTS_PER_TASK = 20

/** Compatible aliases for callers using the previous image-specific constant names. */
export const MAX_IMAGE_BYTES = MAX_ATTACHMENT_BYTES
export const MAX_IMAGES_PER_PROMPT = MAX_ATTACHMENTS_PER_PROMPT

const ATTACHMENT_EXT_TO_MIME: Record<string, (typeof ATTACHMENT_MIME_TYPES)[number]> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.pdf': 'application/pdf'
}

export function attachmentExtension(name: string): string {
  const m = String(name ?? '').trim().toLowerCase().match(/(\.[a-z0-9]+)$/)
  return m ? m[1] : ''
}

/** Resolves a supported attachment upload to its canonical MIME type, or null if unsupported. */
export function normalizeAttachmentMimeType(name: string, mimeType: string): (typeof ATTACHMENT_MIME_TYPES)[number] | null {
  const ext = attachmentExtension(name)
  const raw = String(mimeType ?? '').trim().toLowerCase().split(';')[0].trim()
  if (!raw || raw === 'application/octet-stream') {
    return ATTACHMENT_EXT_TO_MIME[ext] ?? null
  }
  if (raw === 'text/plain' && (ext === '.md' || ext === '.markdown')) {
    return 'text/markdown'
  }
  if (raw === 'text/x-markdown') {
    return 'text/markdown'
  }
  if ((ATTACHMENT_MIME_TYPES as readonly string[]).includes(raw)) {
    return raw as (typeof ATTACHMENT_MIME_TYPES)[number]
  }
  return null
}

export function isImageMimeType(mimeType: string): boolean {
  const raw = String(mimeType ?? '').trim().toLowerCase().split(';')[0].trim()
  return (IMAGE_MIME_TYPES as readonly string[]).includes(raw)
}

export function isImageAttachment(att: { name?: string; mimeType: string }): boolean {
  if (isImageMimeType(att.mimeType)) return true
  const normalized = normalizeAttachmentMimeType(att.name ?? '', att.mimeType)
  return normalized !== null && isImageMimeType(normalized)
}

export interface ImageRequest {
  /** Relative to the task's worktree (or project folder for workspace tasks). */
  path: string
  /** Full visual description, including style, size/aspect ratio and background transparency. */
  prompt: string
}

/** A file the plan expects to create/edit, with the intended change. */
export interface FileAnchor {
  path: string
  change: string
}

export interface RepoAssignment {
  repo: string
  newRepo: boolean
  title: string
  tier: Tier
  workerIndex: number
  review: boolean
  executor: 'worker' | 'orchestrator'
  summary: string
  instructions: string
  acceptanceCriteria: string[]
  verificationCommands: string[]
  /** Files to create/edit with the intended change. */
  targetFiles: FileAnchor[]
  /** Existing files whose patterns to copy. */
  referenceFiles: string[]
  images: ImageRequest[]
}

export interface DispatchPlan {
  summary: string
  assignments: RepoAssignment[]
  question: string
}

export interface Task {
  agentGuard: boolean
  mode: TaskMode
  /** Plan file relative to the project folder, with POSIX separators. */
  documentPath: string | null
  id: string
  projectId: string
  title: string
  description: string
  column: Column
  runState: RunState
  needsInputKind?: NeedsInputKind | null
  /** Short human-readable status line, e.g. "Worker: Sonnet 5.5 is editing files". */
  statusText: string | null
  order: number
  /**
   * Git repo relative to the project folder ('.' = root repo), or WORKSPACE_TARGET for loose files.
   * Null until the task first runs; in a folder of several repos the orchestrator picks it.
   */
  repo: string | null
  /** Saved before repository preparation, so retries keep the same repositories and plan. */
  dispatchPlan: DispatchPlan | null
  /** Set on tasks the orchestrator split off from a multi-repo task. */
  parentId: string | null
  /** Skip the AI reviewer; repository changes still wait for human review. */
  skipReview: boolean
  /** Run a light-tier worker without per-repository planning; workspace repository dispatch still runs. */
  direct: boolean
  branch: string | null
  worktreePath: string | null
  /** Set once the worktree changes were applied to the main branch. */
  appliedCommit: string | null
  /** Files (images, Markdown, text, PDF) attached to the task description. */
  attachments: TaskAttachment[]
  createdAt: number
  updatedAt: number
}

export type ChatMode = 'consult' | 'agent'
export type ChatSource = 'user' | 'schedule' | 'follow_up' | 'watch'

export interface ChatAction {
  ts: number
  tool: import('./agentTools').AgentToolName
  ok: boolean
  summary: string
  taskId?: string
  scheduleId?: string
  approvalId?: string
}

export interface ChatChange {
  repo: string
  path: string
  status: 'added' | 'modified' | 'deleted'
}

export interface ChatAgentMessageFields {
  source: ChatSource
  scheduleId: string | null
  approvalId: string | null
  mode: ChatMode
  actions: ChatAction[]
  changes: ChatChange[]
  changesTruncated: boolean
  undoable: boolean
  undoneAt: number | null
}

export type ChatScheduleSpec =
  | { kind: 'once'; at: number }
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'daily'; time: string; weekdays?: number[] }
  | { kind: 'onTaskSettled'; taskId: string; startedAt: number }

export type ChatScheduleStatus =
  | 'active'
  | 'pending_approval'
  | 'paused'
  | 'finished'

export interface ChatConversation {
  id: string
  projectId: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
  revision: number
}

export interface ChatSchedule {
  id: string
  projectId: string
  conversationId: string | null
  purpose: 'recurring' | 'follow_up'
  title: string
  prompt: string
  spec: ChatScheduleSpec
  mode: ChatMode
  status: ChatScheduleStatus
  createdBy: 'user' | 'agent' | 'system'
  depth: number
  approvalId: string | null
  nextRunAt: number | null
  lastRunAt: number | null
  lastMessageId: string | null
  lastStatus: ChatStatus | null
  createdAt: number
  updatedAt: number
  revision: number
}

export type ChatApprovalAction =
  | {
      kind: 'command'
      command: string
      cwd: string
      timeoutSec: number
    }
  | {
      kind: 'repo_commit'
      repo: string
      message: string
      files: string[]
    }
  | { kind: 'repo_push'; repo: string }
  | { kind: 'repo_deploy'; repo: string }
  | { kind: 'task_apply'; taskId: string; stash: boolean }
  | { kind: 'task_copy_to_main'; taskId: string; stash: boolean }
  | { kind: 'task_discard'; taskId: string }
  | { kind: 'task_remove'; taskId: string }
  | { kind: 'schedule_activate'; scheduleId: string }
  | {
      kind: 'mcp_add'
      name: string
      transport: 'http' | 'sse' | 'stdio'
      url?: string
      command?: string
      args?: string[]
      env?: Record<string, string>
      auth:
        | { kind: 'none' }
        | { kind: 'oauth'; clientId?: string; scopes?: string }
        | { kind: 'bearer' }
        | { kind: 'header'; headerName: string }
      enableForProject: boolean
      allowAgent: boolean
    }
  | { kind: 'mcp_enable'; serverId: string; allowAgent: boolean }
  | { kind: 'mcp_disable'; serverId: string }

export type ChatApprovalStatus =
  | 'pending'
  | 'approved'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'stale'
  | 'expired'

export interface ChatApproval {
  id: string
  projectId: string
  conversationId: string | null
  messageId: string
  title: string
  reason: string
  action: ChatApprovalAction
  preview: string
  status: ChatApprovalStatus
  result: string | null
  continueAfter: boolean
  createdAt: number
  decidedAt: number | null
  finishedAt: number | null
  expiresAt: number
  revision: number
}

export type ChatStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

export interface ChatActivity {
  ts: number
  kind: 'progress' | 'tool' | 'error'
  text: string
}

/** Saved chat message within a project conversation; assistant messages also identify a turn. */
export interface ChatMessage extends ChatAgentMessageFields {
  id: string
  /** Files attached to a user message; always empty for assistant messages. */
  attachments: TaskAttachment[]
  projectId: string
  conversationId: string
  sequence: number
  role: 'user' | 'assistant'
  content: string
  status: ChatStatus
  provider: Provider
  model: string
  createdAt: number
  updatedAt: number
  activity: ChatActivity[]
  createdTaskIds: string[]
  error: string | null
  /** Increases on every update so snapshots cannot overwrite newer events. */
  revision: number
}

export interface ChatSnapshot {
  conversationId: string | null
  conversations: ChatConversation[]
  messages: ChatMessage[]
  activeMessageId: string | null
  activeConversationId: string | null
}

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface Run {
  id: string
  taskId: string
  role: AgentRole
  provider: Provider
  model: string
  cliSessionId: string | null
  status: RunStatus
  startedAt: number
  endedAt: number | null
  exitCode: number | null
}

/** Normalized event emitted by any agent adapter. */
export type AgentEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool'; name: string; input: string }
  | { type: 'tool_result'; output: string; isError?: boolean }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; costUsd?: number; costKind?: 'billed' | 'estimate'; totalInputTokens?: number; uncachedInputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }
  | AttemptMetrics
  | { type: 'result'; text: string; isError: boolean }
  | { type: 'stderr'; text: string }
  | { type: 'system'; text: string }

export interface RunEvent {
  id: number
  runId: string
  ts: number
  event: AgentEvent
}

/** Counts at the adapter boundary, in JavaScript characters, never estimated tokens. */
export interface AttemptMetrics {
  type: 'attempt_metrics'
  version: 1
  promptVersion: string
  promptKind: string
  contextMode: string
  toolProfile: string
  resumed: boolean
  promptChars: number
  systemAppendChars: number
  outputSchemaChars: number
  projectToolSchemaChars?: number
  imageCount: number
  toolEventCount: number
  outcome: 'succeeded' | 'failed' | 'cancelled' | 'preparation_failed' | 'process_failed'
  contextDigest?: string
  stateDigest?: string
  deliveryConfirmed?: boolean
  confirmedImages?: { id: string; fingerprint: string }[]
}

export interface ProjectContextFiles {
  claudeMd: string | null
  agentsMd: string | null
  isGitRepo: boolean
  /** Git repos inside the project folder (relative paths, '.' = the folder itself). Only for the project context. */
  repos?: string[]
}

export interface DiffSummary {
  files: { path: string; insertions: number; deletions: number }[]
  insertions: number
  deletions: number
  hasChanges: boolean
}

export type ApplyResult =
  | { ok: true; commit: string }
  | { ok: false; reason: 'dirty'; files: string[] }
  | { ok: false; reason: 'conflict'; files: string[] }
  | { ok: false; reason: 'error'; message: string }

export type CopyResult =
  | { ok: true; conflicts: string[]; warning?: string }
  | { ok: false; reason: 'dirty'; files: string[] }
  | { ok: false; reason: 'error'; message: string }

export interface UsageWindow {
  usedPercent: number
  /** epoch ms */
  resetsAt: number | null
  windowMinutes?: number
}

export interface LimitResets {
  /** Number of banked limit resets currently held (always > 0 when this object is present). */
  available: number
  /** true = at least one can be redeemed right now; false = held but not usable yet; undefined = unknown. */
  usableNow?: boolean
  /** epoch ms of the earliest expiry among available resets; null when unknown. */
  expiresAt: number | null
}

export interface UsageQuotaGroup {
  /** Stable id, e.g. 'claude' for Claude models via agy */
  id: string
  label: string
  fiveHour: UsageWindow | null
  weekly: UsageWindow | null
}

export interface ProviderUsage {
  provider: 'claude' | 'codex' | 'gemini' | 'cursor'
  status: 'ok' | 'unavailable' | 'error'
  fiveHour: UsageWindow | null
  weekly: UsageWindow | null
  /** Separate quota pools within the same subscription (e.g. Claude models via agy) */
  quotaGroups?: UsageQuotaGroup[]
  plan?: string
  message?: string
  source?: 'api' | 'session-log' | 'stream'
  fetchedAt: number
  /** Label of the active added account (Settings → Subscriptions); absent for the default login. */
  accountLabel?: string
  /** Redeemable usage-limit resets the account holds (detection only); absent when none or unknown. */
  resets?: LimitResets
}

export interface SubscriptionUsage {
  claude: ProviderUsage
  codex: ProviderUsage
  gemini: ProviderUsage
  cursor: ProviderUsage
}
