import { resolveMcpForRun, mcpRunMessage } from '../mcp/inject'
import { randomBytes } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { getVerifyCommands } from '@shared/deployCommands'
import { dedupeVerifyCommands, detectDefaultVerifyCommands, prepareVerifyDependencies, removeVerifyDependencies, runVerifyCommands, type VerifyCommandResult } from './verification'
import type { ResolvedRuby } from '../toolchain/ruby'
import { getRepoDescription } from '@shared/repoDescriptions'
import { isImageAttachment, MAX_ATTACHMENTS_PER_TASK, normalizeAttachmentMimeType, TIERS, WORKSPACE_TARGET, repoScanDepth, type AgentConfig, type AgentEvent, type AgentRole, type AttemptMetrics, type FileAnchor, type ImageRequest, type ModelOption, type NeedsInputKind, type Project, type Provider, type Task, type TaskAttachment, type Tier } from '@shared/types'
import { isPermissionQuestionText } from '@shared/needsInput'
import { classifyFallbackFailure, createExhaustionTracker, exhaustionKey, fallbackChain, isExhausted, nextFallbackIndex, recordFallbackFailure, type ExhaustionTracker } from '../agents/fallback'
import { cachedQuotaExhausted, cachedQuotaResetAt } from '../agents/quota'
import { resolveWorkers } from '../agents/workers'
import { canUseOpenRouterModel, openRouterFallbacks } from '../openrouter/catalog'
import { setting as openRouterSetting } from '../openrouter/settings'
import { getAdapter } from '../agents/registry'
import type { AgentProcess, AgentResult, AgentRunOptions, LaunchProfile } from '../agents/types'
import { copyAttachments } from '../attachments'
import { planMarkdown, readDocument, savePlan } from '../documents'
import { describeRepos, repoRoot, scanRepos, taskTargets } from '../git/repos'
import { assertWorktree, commitAll, ConflictMarkersError, createWorktree, git, isRepositoryRoot, mergeMainIntoWorktree, validateWorktree, withWorktreeLock } from '../git/worktrees'
import { canonicalPath, projectPath } from '../git/paths'
import * as repo from '../repo'
import { DEFAULT_ACCOUNT_ID } from '@shared/subscriptions'
import { accountExists, activeAccountId } from '../subscriptions/store'
import { setKeepAwake } from '../sleepGuard'
import { setTasksRunning } from '../power/keepAwake'
import { loadProjectContext, projectInstructions, toolsInstructions } from './context'
import { buildProjectToolsContext, projectToolsEnabled, writeProjectToolsContext } from '../projectTools/snapshot'
import { projectToolsScript } from '../projectTools/script'
import { listTools } from '../projectTools/handlers'
import { BROWSER_TOOLS_SERVER } from '@shared/browserTools'
import { browserCliInstructions, browserMcpInstructions } from '../browserTools/instructions'
import { createBrowserRunDir, type BrowserRunDir } from '../browserTools/runDir'
import { browserToolsScript } from '../browserTools/script'
import { TEST_TOOLS_SERVER } from '@shared/testTools'
import { testCliInstructions, testMcpInstructions } from '../testTools/instructions'
import { createTestToolsRunDir, type TestToolsRunDir } from '../testTools/runDir'
import { testToolsScript } from '../testTools/script'
import type { ReviewContext } from '@shared/projectTools'
import {
  canDeliverReview,
  captureReviewContext,
  INLINE_DIFF_THRESHOLD,
  NATIVE_REVIEW_VERIFIED,
  nativeReviewPacket,
  reviewInlinePatch,
  validateReviewContext,
  workspaceChangedFiles
} from './reviewContext'
import {
  adapterCapabilities,
  canReuseReviewer,
  compatibleDelivery,
  digest,
  imageFingerprints,
  newImages,
  prepareEffectiveContext,
  PROMPT_VERSION,
  resolveLaunchPolicy,
  REVIEWER_REUSE_BY_PROVIDER
} from './runContext'
import { pickWorker, reviewerFor } from './routing'
import { findingsLedger, pickEscalatedWorker, resolvedFindings, shouldEscalate } from './escalation'
import { followUpRoute } from './triage'
import { prepareRepository, RepositoryPreparationError } from './repositories'
import { isBlankTitle } from './titleText'
import { ensureTitle, isTitlePending } from './titles'
import { watchWorkspaceGit } from './workspace'
import { prepareTaskGuard } from './taskGuard'
import { withTaskLock } from '../services/taskLock'
import { createCheckpoints } from '../chat/checkpoint'
import { checkGuardPath } from '../agentGuard/paths'
import { checkRuntimeGuardCompatibility, GUARD_UNAVAILABLE_MESSAGE, isUnguardedProvider, memoByProvider } from '../agentGuard/compatibility'
import {
  planPrompt,
  conflictPrompt,
  dispatchPrompt,
  dispatchSchema,
  fixPrompt,
  generatedImagesBlock,
  imageGeneratorPrompt,
  parseImageRequests,
  parseDispatchOutcome,
  extractNeedsInput,
  extractTaskRequests,
  humanFeedbackPrompt,
  ORCHESTRATOR_SCHEMA,
  orchestratorPrompt,
  REVIEW_SCHEMA,
  reviewerFixPrompt,
  reviewerPrompt,
  steeringPrompt,
  escalationFixPrompt,
  parseAcceptanceCriteria,
  parseVerificationCommands,
  verificationFailurePrompt,
  parseFileAnchors,
  parseReferenceFiles,
  repoTaskDescription,
  workerPrompt,
  type DispatchOutcome,
  type DispatchPlan,
  type TaskRequest,
  type RepoContext,
  type RepoDescription,
  type PromptMode,
  type OrchestratorPlan,
  type ReviewResult
} from './prompts'

class CancelledError extends Error {}

/** The prepared run has no way to read the complete review; raised before the agent is launched. */
export class ReviewDeliveryUnsupportedError extends Error {
  /** The run record of the rejected attempt. */
  runId?: string

  constructor(readonly provider: Provider) {
    super(`Complete native review references are not runtime-verified for ${provider}. Enable built-in project tools or verify native read access for ${provider}; worker changes were kept.`)
  }
}

const NO_CAPABLE_REVIEWER_MESSAGE = 'No available reviewer can read the full review (patch too large to inline and no project tools / verified native read access); worker changes were kept.'

async function reviewersOutOfUsageError(chain: AgentConfig[]): Promise<Error> {
  const resetsAt = await cachedQuotaResetAt([...new Set(chain.map(exhaustionKey))])
  const reset = resetsAt === null ? '' : ` (resets ${new Date(resetsAt).toLocaleString()})`
  return new Error(`Reviewers are out of usage${reset}; worker changes were kept.`)
}

const MAX_VERIFY_RETRIES = 2
const MAX_WORKER_CREATED_TASKS = 20

interface Control {
  cancelled: boolean
  /** Protection admitted when this pipeline was registered; a later DB flag cannot protect a live process. */
  agentGuard: boolean
  current: AgentProcess | null
  verification?: AbortController
  /**
   * Providers (`claude`, `codex`, `gemini`, `cursor`), models (`provider:model`) or OpenRouter that hit limits or were
   * unavailable during this pipeline run, each until its limit resets (when known).
   */
  exhausted: ExhaustionTracker
  /** Steering messages from the user, waiting to be delivered to the worker. */
  steering: SteeringMessage[]
  /** The running worker was killed on purpose to deliver steering; not a cancellation. */
  interrupted: boolean
  currentRole: AgentRole | null
}

interface SteeringMessage {
  text: string
  images: string[]
  documents: string[]
  attachments: TaskAttachment[]
}

function splitAttachmentPaths(paths: string[]): { images: string[]; documents: string[] } {
  const images: string[] = []
  const documents: string[] = []
  for (const p of paths) {
    const mime = normalizeAttachmentMimeType(p, '')
    if (mime && !isImageAttachment({ name: p, mimeType: mime })) documents.push(p)
    else images.push(p)
  }
  return { images, documents }
}

function dedupExisting(paths: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of paths) {
    if (!seen.has(p) && existsSync(p)) {
      seen.add(p)
      out.push(p)
    }
  }
  return out
}

function attachmentFromPath(path: string, byPath: Map<string, TaskAttachment>): TaskAttachment | null {
  const existing = byPath.get(path)
  if (existing) return existing
  if (!existsSync(path)) return null
  const mimeType = normalizeAttachmentMimeType(path, '')
  if (!mimeType) return null
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return null
    return {
      id: randomBytes(6).toString('hex'),
      name: basename(path),
      path,
      mimeType,
      size: stat.size,
      createdAt: Date.now()
    }
  } catch {
    return null
  }
}

/** Resolve and validate the inherited set before creating any child records or files. */
function prepareChildAttachments(
  parentTask: Task,
  extraPaths: string[],
  knownAttachments: TaskAttachment[] = []
): TaskAttachment[] {
  const byPath = new Map<string, TaskAttachment>()
  for (const a of [...parentTask.attachments, ...knownAttachments]) byPath.set(a.path, a)

  const toCopy: TaskAttachment[] = []
  const seen = new Set<string>()
  for (const a of parentTask.attachments) {
    if (!seen.has(a.path)) {
      seen.add(a.path)
      toCopy.push(a)
    }
  }
  for (const p of extraPaths) {
    if (seen.has(p)) continue
    const att = attachmentFromPath(p, byPath)
    if (att) {
      seen.add(p)
      toCopy.push(att)
    }
  }

  if (toCopy.length > MAX_ATTACHMENTS_PER_TASK) {
    throw new Error(`A task can have at most ${MAX_ATTACHMENTS_PER_TASK} attachments.`)
  }
  return toCopy
}

/** Copy the validated set into an independent folder and forward uncopied external paths. */
function inheritChildAttachments(
  childId: string,
  toCopy: TaskAttachment[],
  extraPaths: string[]
): { copied: TaskAttachment[]; uncopiedImages: string[]; uncopiedDocuments: string[] } {
  const copied = toCopy.length ? copyAttachments(childId, toCopy) : []
  const copiedNames = new Set(copied.map((c) => basename(c.path)))
  const uncopiedPaths = [...new Set(extraPaths)].filter((p) => existsSync(p) && !copiedNames.has(basename(p)))
  const split = splitAttachmentPaths(uncopiedPaths)
  return { copied, uncopiedImages: split.images, uncopiedDocuments: split.documents }
}

function partitionTaskAttachments(
  task: Task,
  rawFeedbackImages: string[] = [],
  rawFeedbackDocuments: string[] = []
): { images: string[]; documents: string[]; feedbackImages: string[]; feedbackDocuments: string[] } {
  const taskImages = task.attachments.filter(isImageAttachment).map((a) => a.path)
  const taskDocs = task.attachments.filter((a) => !isImageAttachment(a)).map((a) => a.path)
  const splitFeedback = splitAttachmentPaths(rawFeedbackImages)
  const feedbackImages = dedupExisting(splitFeedback.images)
  const feedbackDocuments = dedupExisting([...splitFeedback.documents, ...rawFeedbackDocuments])
  return {
    images: dedupExisting([...taskImages, ...feedbackImages]),
    documents: dedupExisting([...taskDocs, ...feedbackDocuments]),
    feedbackImages,
    feedbackDocuments
  }
}

const active = new Map<string, Control>()
const syncKeepAwake = () => {
  setKeepAwake(active.size > 0)
  setTasksRunning(active.size > 0)
}

export function isRunning(taskId: string): boolean {
  return active.has(taskId)
}

export function isGuardedTaskRunning(taskId: string): boolean {
  return active.get(taskId)?.agentGuard === true
}

export function cancelTask(taskId: string): void {
  const ctl = active.get(taskId)
  if (!ctl) return
  ctl.cancelled = true
  ctl.current?.cancel()
  ctl.verification?.abort()
}

/**
 * Sends the user's guidance to a running task. A running worker is interrupted (its session
 * is resumed with the message); orchestrator and reviewer finish first and the worker gets the
 * message on its next turn. Returns false when the task is not running.
 */
export function steerTask(
  taskId: string,
  text: string,
  images: string[] = [],
  documents: string[] = [],
  attachments: TaskAttachment[] = []
): boolean {
  const ctl = active.get(taskId)
  if (!ctl || ctl.cancelled) return false
  const split = splitAttachmentPaths(images)
  const imgPaths = split.images
  const docPaths = [...new Set([...split.documents, ...documents])]
  ctl.steering.push({ text, images: imgPaths, documents: docPaths, attachments })
  const lastRun = repo.listRuns(taskId).at(-1)
  const totalAttached = imgPaths.length + docPaths.length
  if (lastRun) {
    repo.addRunEvent(lastRun.id, taskId, {
      type: 'system',
      text: `You (steering): ${text}${totalAttached ? `\n📎 ${totalAttached} attachment(s)` : ''}`
    })
  }
  if (ctl.currentRole === 'worker' && ctl.current) {
    ctl.interrupted = true
    ctl.current.cancel()
  }
  return true
}

export function cancelAll(): void {
  for (const id of active.keys()) cancelTask(id)
}

const agentKey = (a: AgentConfig) => `${a.provider}:${a.model}`
const label = (a: AgentConfig) => a.label ?? a.model

function setStatus(taskId: string, statusText: string, extra: Partial<Task> = {}): Task {
  return repo.updateTask(taskId, { statusText, ...extra })
}

type PromptKind = 'orchestrator' | 'dispatcher' | 'planner' | 'worker' | 'reviewer' | 'imageGenerator'

/** Pipeline-only run options; stripped before the adapter sees them. */
type RunOpts = Omit<AgentRunOptions, 'model' | 'prompt'> & {
  prompt?: string
  note?: string
  promptKind: PromptKind
  launchProfile: LaunchProfile
  /** Whether the project setting wants built-in `aide_project` tools (re-evaluated per attempt/fallback). */
  wantProjectTools: boolean
  /** Renders the role prompt after capabilities, snapshot and MCP servers are resolved. */
  promptFor: (mode: PromptMode) => string
  /** Role-correct fresh-session builder used on cold starts, incompatibility, or fallback. */
  freshPromptFor?: (mode: PromptMode) => string
  /** Renders systemAppend using the effective provider and context mode. */
  systemAppendFor: (a: AgentConfig, mode: PromptMode) => string
  reviewContext?: ReviewContext
  reviewInline?: { inline: true; patch: string } | { inline: false; totalChars: number }
  reviewFixInline?: { inline: true; patch: string } | { inline: false; totalChars: number }
  reviewRange?: 'cumulative' | 'fix'
  repoCtx?: RepoContext | null
  repoDesc?: RepoDescription | null
  /** The orchestrator plan the run follows; served by the project tools' task_details. */
  planInstructions?: string
  acceptanceCriteria?: string[]
  /** Verification commands planned for this task; used as `aide_tests` defaults when no project settings are configured. */
  verificationCommands?: string[]
  /** Main checkout root when running in a task worktree (used by `aide_tests` to link missing gitignored node_modules). */
  repoPath?: string
  /** Absolute paths of attached documents (Markdown, text, PDF) readable via native file tools. */
  documents?: string[]
  /** The user explicitly chose this exact agent; it is not replaced by a subscription candidate. */
  pinnedAgent?: boolean
}

/**
 * Runs one agent, moving down the fallback chain (remaining subscription providers,
 * then OpenRouter models) when the usage limit is hit. Returns the agent that actually ran.
 */
async function runAgent(
  ctl: Control,
  task: Task,
  role: AgentRole,
  agent: AgentConfig,
  opts: RunOpts
): Promise<{ res: AgentResult; agent: AgentConfig; interrupted?: boolean; resumed?: boolean }> {
  if (ctl.agentGuard && !task.agentGuard) throw new Error('Task protection changed before execution')
  const switchTo = (to: AgentConfig, note: string): AgentConfig => {
    opts = { ...opts, resumeSessionId: null, accountId: undefined, note: [opts.note, note].filter(Boolean).join('\n') }
    return to
  }
  // CLI sessions live in the subscription account's config dir: resume with the account that created it.
  if (opts.resumeSessionId && agent.provider !== 'openrouter') {
    const recorded = repo.sessionAccount(task.id, agent.provider, opts.resumeSessionId)
    const accountId = recorded === null ? DEFAULT_ACCOUNT_ID[agent.provider] : recorded
    if (accountId && !accountExists(accountId, agent.provider)) {
      agent = switchTo(agent, `The subscription account of the earlier ${label(agent)} session was removed — starting a fresh session on the active account`)
    } else if (accountId) {
      opts = { ...opts, accountId }
    }
  }
  const orReq = { structuredOutput: !!opts.jsonSchema, imageInput: !!opts.images?.length }
  const admitted = memoByProvider((provider) => !!checkRuntimeGuardCompatibility(provider, opts.launchProfile))
  const workers = resolveWorkers(repo.getProject(task.projectId).settings.agents.workers)
  const guardedChain = fallbackChain(agent, role, (tier) => openRouterFallbacks(tier, orReq), {
    workers,
    canUseOpenRouter: (model) => canUseOpenRouterModel(model, orReq),
    pinned: !!opts.pinnedAgent
  }).filter((candidate) => !task.agentGuard || admitted(candidate.provider))
  // A review too large to inline only goes to candidates that can retrieve it.
  const largeReview = role === 'reviewer' && !!opts.reviewContext && !!opts.reviewInline && !opts.reviewInline.inline
  const deliverable = memoByProvider((provider) => !largeReview || canDeliverReview(provider, { wantProjectTools: opts.wantProjectTools, inlineFits: false }))
  const chain = guardedChain.filter((candidate) => deliverable(candidate.provider))
  const describe = (a: AgentConfig) => a.provider === 'openrouter' ? `${label(a)} (OpenRouter${a.tier ? `, ${a.tier}` : ''})` : label(a)
  const original = agent
  if (!guardedChain.length) throw new Error(GUARD_UNAVAILABLE_MESSAGE)
  if (!chain.length) throw new Error(NO_CAPABLE_REVIEWER_MESSAGE)
  let idx = 0
  /** Providers whose prepared run turned out unable to receive the review. */
  const undeliverable = new Set<Provider>()
  let hitUsageLimit = false
  const nextIndex = (from: number) => { let i = from; while (i < chain.length && (isExhausted(ctl.exhausted, chain[i]) || undeliverable.has(chain[i].provider))) i++; return i }
  // Skip providers whose cached usage already shows a full window; if that leaves nothing, run the original anyway.
  const quotaFull = await cachedQuotaExhausted()
  const startedAt = Date.now()
  const proactive = quotaFull.filter((q) => !ctl.exhausted.has(q.key, startedAt))
  const proactiveKeys = new Set(proactive.map((q) => q.key))
  const blocked = (a: AgentConfig) => ctl.exhausted.isExhausted(a, startedAt) || proactiveKeys.has(exhaustionKey(a))
  let start = 0
  while (start < chain.length && blocked(chain[start])) start++
  if (start >= chain.length) start = 0
  else for (const q of proactive) ctl.exhausted.mark(q.key, q.resetsAt, startedAt)
  idx = start
  if (chain[idx] !== original) {
    const guardExcluded = !!task.agentGuard && !admitted(original.provider)
    const note = guardExcluded
      ? isUnguardedProvider(chain[idx].provider)
        ? `${describe(original)} is unavailable — using ${describe(chain[idx])} without a task guard`
        : `Using ${describe(chain[idx])} with a task guard`
      : !deliverable(original.provider)
        ? `${label(original)} can't read the full review — using ${describe(chain[idx])}`
        : chain[0] !== original && chain[idx].provider !== 'openrouter'
          ? `Subscription available: using ${describe(chain[idx])} instead of ${describe(original)}`
          : `${label(original)} is out of usage — using ${describe(chain[idx])} instead`
    agent = switchTo(chain[idx], note)
  }
  // Hard bound on fallback switches; each wrap-around also needs a fresh, not yet used limit reset.
  let switches = 0
  const maxSwitches = chain.length * 3
  for (;;) {
    let r: Awaited<ReturnType<typeof runOnce>>
    try {
      r = await runOnce(ctl, task, role, agent, opts)
    } catch (error) {
      if (!(error instanceof ReviewDeliveryUnsupportedError)) throw error
      // Not a usage failure: skip the provider for this review only.
      undeliverable.add(agent.provider)
      const n = nextIndex(idx + 1)
      if (n >= chain.length) {
        if (hitUsageLimit || chain.some((c) => isExhausted(ctl.exhausted, c))) throw await reviewersOutOfUsageError(chain.filter((c) => !undeliverable.has(c.provider)))
        throw new Error(NO_CAPABLE_REVIEWER_MESSAGE)
      }
      const msg = `${label(agent)} can't read the full review — skipping to ${describe(chain[n])}`
      if (error.runId) repo.addRunEvent(error.runId, task.id, { type: 'system', text: msg })
      setStatus(task.id, `${roleTitle(role)} · ${msg}`.slice(0, 160))
      agent = switchTo(chain[n], msg)
      idx = n
      continue
    }
    if (r.interrupted) return { res: r.res, agent, interrupted: true, resumed: r.resumed }
    const failure = r.res.isError ? classifyFallbackFailure(r.res) : null
    if (!failure) {
      const done = finish(r, role, agent, agent === original ? undefined : original)
      return { ...done, resumed: r.resumed }
    }
    const usageFailure = failure.scope === 'openrouter' || failure.reason === 'hit its usage limit'
    hitUsageLimit ||= usageFailure
    // Refresh cached usage: it dates the failed pool's reset and shows which windows reset meanwhile.
    const quota = await cachedQuotaExhausted()
    const now = Date.now()
    recordFallbackFailure(ctl.exhausted, failure, agent, r.res, quota, now)
    const pick = ++switches > maxSwitches ? null : nextFallbackIndex(chain, ctl.exhausted, idx, now, (c) => undeliverable.has(c.provider))
    if (!pick) {
      if (largeReview && usageFailure) throw await reviewersOutOfUsageError(chain.filter((c) => !undeliverable.has(c.provider)))
      const done = finish(r, role, agent, agent === original ? undefined : original)
      return { ...done, resumed: r.resumed }
    }
    const alt = chain[pick.index]
    const reason = failure.reason
    const prev = agent
    const msg = pick.wrapped
      ? `${label(prev)} ${reason} — ${label(alt)} usage limit has reset, switching back to ${describe(alt)}`
      : `${label(prev)} ${reason} — switching to ${describe(alt)}`
    repo.addRunEvent(r.runId, task.id, { type: 'system', text: msg })
    setStatus(task.id, `${roleTitle(role)} · ${msg}`.slice(0, 160))
    agent = switchTo(alt, pick.wrapped
      ? `${label(alt)} usage limit has reset — switching back from ${label(prev)}`
      : `Continuing on ${describe(alt)} after ${label(prev)} ${reason}`)
    idx = pick.index
  }
}

function finish(
  r: { res: AgentResult; runId: string },
  role: AgentRole,
  agent: AgentConfig,
  original?: AgentConfig
): { res: AgentResult; agent: AgentConfig } {
  if (r.res.isError) {
    const who = original
      ? `${roleTitle(role)} · ${label(original)} → ${label(agent)}`
      : `${roleTitle(role)} · ${label(agent)}`
    throw new Error(`${who} failed: ${(r.res.errorMessage ?? 'unknown error').slice(0, 500)}`)
  }
  return { res: r.res, agent }
}

/**
 * Runs one agent once using the strict preparation order:
 * provider/model/account/session -> capabilities -> project-tools snapshot -> injectable MCP ->
 * effective context strategy -> prompt/instructions/schema/attachments -> launch and measure.
 */
async function runOnce(
  ctl: Control,
  task: Task,
  role: AgentRole,
  agent: AgentConfig,
  opts: RunOpts
): Promise<{ res: AgentResult; runId: string; interrupted?: boolean; resumed: boolean }> {
  if (ctl.cancelled) throw new CancelledError()
  const run = repo.createRun({ taskId: task.id, role, provider: agent.provider, model: agent.model })
  const {
    note,
    prompt: _rawPrompt,
    promptKind,
    launchProfile,
    wantProjectTools,
    promptFor,
    freshPromptFor,
    systemAppendFor,
    reviewContext,
    reviewInline,
    reviewFixInline,
    reviewRange,
    pinnedAgent: _pinnedAgent,
    repoCtx,
    repoDesc,
    planInstructions,
    acceptanceCriteria,
    verificationCommands,
    repoPath: runRepoPath,
    documents,
    ...baseAgentOpts
  } = opts
  const agentOpts: Omit<AgentRunOptions, 'model' | 'prompt'> & { prompt?: string } = { ...baseAgentOpts }

  // New sessions use the active account; resumed ones keep the account runAgent resolved.
  const accountId = agent.provider === 'openrouter'
    ? null
    : (agentOpts.resumeSessionId && agentOpts.accountId) || activeAccountId(agent.provider)
  repo.setRunAccount(run.id, accountId)
  if (agentOpts.resumeSessionId) {
    // Record attempted session immediately so an abrupt crash/cancellation invalidates prior confirmation.
    repo.updateRun(run.id, { cliSessionId: agentOpts.resumeSessionId })
  }
  if (note) repo.addRunEvent(run.id, task.id, { type: 'system', text: note })
  if (role === 'imageGenerator' && agent.provider === 'claude') {
    repo.addRunEvent(run.id, task.id, { type: 'system', text: `${label(agent)} uses Claude Code, which has no native bitmap generation. If no image generation tool is available, images will be reported as missing.` })
  }
  if (role === 'imageGenerator' && agent.provider === 'openrouter') {
    repo.addRunEvent(run.id, task.id, { type: 'system', text: `${label(agent)} runs on the OpenRouter API, which does not support native image generation. Requested images will be reported as missing.` })
  }
  const planning = promptKind === 'planner'
  const who = `${planning ? 'Planner' : roleTitle(role)} · ${label(agent)}`
  let lastStatusAt = 0
  let launched = false
  const metrics: AttemptMetrics = {
    type: 'attempt_metrics',
    version: 1,
    promptVersion: PROMPT_VERSION,
    promptKind,
    contextMode: 'inline',
    toolProfile: launchProfile,
    resumed: !!agentOpts.resumeSessionId,
    promptChars: 0,
    systemAppendChars: 0,
    outputSchemaChars: 0,
    imageCount: 0,
    toolEventCount: 0,
    outcome: 'preparation_failed'
  }
  let capturedSession: string | null = null
  const prefixes = [opts.cwd + '/', opts.cwd.replace(/^\/private\//, '/') + '/']
  const relativePath = (s: string) => prefixes.reduce((acc, p) => acc.split(p).join(''), s)
  const onEvent = (raw: AgentEvent) => {
    if (raw.type === 'tool') metrics.toolEventCount++
    const ev: AgentEvent = raw.type === 'tool' ? { ...raw, input: relativePath(raw.input) } : raw
    repo.addRunEvent(run.id, task.id, ev)
    if (ev.type === 'session') {
      capturedSession = ev.sessionId
      repo.updateRun(run.id, { cliSessionId: ev.sessionId })
    }
    const now = Date.now()
    if (ev.type === 'tool' && now - lastStatusAt > 800) {
      lastStatusAt = now
      setStatus(task.id, `${who} · ${ev.name} ${ev.input}`.slice(0, 160))
    }
  }
  setStatus(task.id, `${who} is ${planning ? 'writing the plan' : role === 'imageGenerator' ? 'generating images' : role === 'reviewer' ? 'reviewing' : role === 'orchestrator' ? 'planning' : 'working'}…`)

  const project = repo.getProject(task.projectId)
  const checkWorkspaceGit = opts.cwd === project.path ? watchWorkspaceGit(project.path) : () => null
  let cleanupTools: (() => void) | null = null
  let browserRun: BrowserRunDir | null = null
  let testRun: TestToolsRunDir | null = null
  let reference: Awaited<ReturnType<typeof nativeReviewPacket>> | null = null
  let taskGuard: Awaited<ReturnType<typeof prepareTaskGuard>> | undefined
  try {
    if (task.agentGuard) {
      taskGuard = await prepareTaskGuard(task, opts.cwd, agent.provider, launchProfile, !!opts.readOnly)
      if (taskGuard) agentOpts.guard = taskGuard
    }
    // Browser and test runner MCP/CLI can run commands or mutate external services outside the task guard's enforcement.
    const browserScript = !task.agentGuard && launchProfile === 'worker' ? browserToolsScript() : null
    if (browserScript) browserRun = createBrowserRunDir()
    const testScript = !task.agentGuard && launchProfile === 'worker' && !opts.readOnly ? testToolsScript() : null
    if (testScript) {
      const configured =
        task.repo && task.repo !== WORKSPACE_TARGET
          ? getVerifyCommands(project.settings.verifyCommands, task.repo)
          : []
      const planned = verificationCommands ?? []
      const defaultCommands = configured.length
        ? configured.map((command) => ({ command }))
        : planned.length
          ? planned.map((command) => ({ command }))
          : detectDefaultVerifyCommands(opts.cwd, []).map((spec) =>
              spec.reason === 'dependencies not installed' &&
              runRepoPath &&
              runRepoPath !== opts.cwd &&
              existsSync(join(runRepoPath, 'node_modules'))
                ? { command: spec.command }
                : spec
            )
      testRun = createTestToolsRunDir({
        cwd: opts.cwd,
        defaultCommands,
        ...(runRepoPath && runRepoPath !== opts.cwd ? { repoPath: runRepoPath } : {})
      })
    }
    const supportsPerRunMcp = adapterCapabilities(agent.provider).perRunMcp
    // Codex MCP servers run outside workspace-write; the test CLI must inherit its shell sandbox.
    const supportsTestMcp = supportsPerRunMcp && agent.provider !== 'codex'
    const browserImageResponses: 'allow' | 'omit' = (() => {
      if (agent.provider !== 'openrouter') return 'allow'
      try {
        const models = openRouterSetting<{ models?: ModelOption[] }>('openrouter.catalog', { models: [] }).models ?? []
        return models.find((m) => m.model === agent.model)?.openrouter?.inputModalities.includes('image') === true ? 'allow' : 'omit'
      } catch {
        return 'omit'
      }
    })()
    // 1-5: capabilities -> project-tools snapshot -> injectable MCP -> effective context strategy.
    const prepared = await prepareEffectiveContext({
      provider: agent.provider,
      wantProjectTools,
      getScript: () => projectToolsScript(),
      createSnapshot: async () => {
        const snapshot = await projectToolsSnapshot(task, opts.cwd, planInstructions, role, reviewContext, acceptanceCriteria)
        const written = writeProjectToolsContext(snapshot)
        return { snapshot, file: written.file, cleanup: written.cleanup }
      },
      resolveMcp: (projectTools) =>
        resolveMcpForRun({
          projectId: task.projectId,
          readOnly: !!opts.readOnly,
          provider: agent.provider,
          agent: task.agentGuard,
          ...(projectTools ? { projectTools } : {}),
          ...(browserRun && browserScript && supportsPerRunMcp
            ? { browserTools: { outputDir: browserRun.outputDir, script: browserScript, imageResponses: browserImageResponses } }
            : {}),
          ...(testRun && testScript && supportsTestMcp
            ? { testTools: { file: testRun.contextFile, script: testScript } }
            : {})
        })
    })
    cleanupTools = prepared.cleanup
    if (prepared.snapshotFailed && prepared.snapshotError) {
      onEvent({ type: 'system', text: `Built-in project tools unavailable for this run: ${prepared.snapshotError}` })
    }
    if (ctl.cancelled) throw new CancelledError()
    const mcpMessage = mcpRunMessage({ servers: prepared.mcpServers, skipped: prepared.mcpSkipped, agentAllowed: prepared.mcpAgentAllowed })
    if (mcpMessage) onEvent({ type: 'system', text: mcpMessage })

    const useTools = prepared.useTools
    const policy = resolveLaunchPolicy(agent.provider, launchProfile, {
      useTools,
      codexApps: task.agentGuard ? false : project.settings.codexApps,
      webSearch: opts.webSearch,
      tier: agent.tier,
      effort: opts.effort
    })
    agentOpts.profile = policy.profile
    agentOpts.codexApps = policy.codexApps
    if (policy.effort) agentOpts.effort = policy.effort
    else delete agentOpts.effort
    if (policy.skipProjectDocs) agentOpts.skipProjectDocs = true
    else delete agentOpts.skipProjectDocs

    // Stable context digest includes source instructions so disk edits invalidate continuation safely.
    const rootContext = await loadProjectContext(project.path)
    const localContext = opts.cwd === project.path ? rootContext : await loadProjectContext(opts.cwd)
    metrics.contextMode = prepared.contextMode
    metrics.contextDigest = digest({
      task: task.id,
      title: task.title,
      original: task.description,
      cwd: canonicalPath(opts.cwd),
      repo: task.repo,
      branch: task.branch,
      others: repoCtx?.others ?? [],
      role,
      promptKind,
      provider: agent.provider,
      model: agent.model,
      accountId: accountId ?? null,
      version: PROMPT_VERSION,
      mode: metrics.contextMode,
      rootContext,
      localContext,
      repoDesc: repoDesc ?? null,
      codexApps: policy.codexApps ?? null,
      agentGuard: task.agentGuard
    })

    const prevAttempt = agentOpts.resumeSessionId
      ? repo.latestSessionAttempt(task.id, role, agent.provider, agent.model, agentOpts.resumeSessionId, run.id)
      : null
    const accountMatches = !prevAttempt || (prevAttempt.accountId ?? null) === (accountId ?? null)
    const compatible = !!agentOpts.resumeSessionId && accountMatches && compatibleDelivery(prevAttempt?.metrics, metrics.contextDigest)

    const mode: PromptMode = { tools: useTools }
    // Review delivery: resolve compatibility first so fresh/fallback reviewers always get cumulative access.
    if (reviewContext) {
      const effectiveRange: 'cumulative' | 'fix' =
        role === 'reviewer' && compatible && reviewRange === 'fix' && reviewContext.fix ? 'fix' : 'cumulative'
      const effectiveInline = effectiveRange === 'fix' && reviewFixInline ? reviewFixInline : reviewInline
      if (effectiveRange === 'fix' && effectiveInline?.inline) {
        if (!useTools && reviewInline && !reviewInline.inline) {
          if (!NATIVE_REVIEW_VERIFIED[agent.provider]) throw new ReviewDeliveryUnsupportedError(agent.provider)
          reference = await nativeReviewPacket(reviewContext, 'cumulative')
          agentOpts.referenceFiles = [reference.file]
          mode.review = `${effectiveInline.patch}\n\nCumulative patch exceeds inline threshold; full cumulative review packet is at ${reference.file} (read via native file tools if needed).`
        }
      } else if (effectiveInline && !effectiveInline.inline) {
        const commits = effectiveRange === 'fix' && reviewContext.fix ? reviewContext.fix : reviewContext.cumulative
        const fileCount = effectiveRange === 'fix' && reviewContext.fixFiles ? reviewContext.fixFiles.length : reviewContext.files.length
        if (useTools) {
          mode.review = `Captured review ${reviewContext.id}: ${fileCount} files in ${effectiveRange} range (${commits.baseCommit}..${commits.headCommit}; cumulative ${reviewContext.cumulative.baseCommit}..${reviewContext.cumulative.headCommit} always available). Call review_changes with kind="manifest" (range="${effectiveRange}") and page until complete, then retrieve every semantic change via kind="patch" using captured fileId values until complete. Generated/lockfiles and binary/mode/rename entries remain discoverable and accessible. Any retrieval failure must fail review visibly, never approve.`
        } else {
          if (!NATIVE_REVIEW_VERIFIED[agent.provider]) throw new ReviewDeliveryUnsupportedError(agent.provider)
          reference = await nativeReviewPacket(reviewContext, effectiveRange)
          agentOpts.referenceFiles = [reference.file]
          mode.review = `Read the complete private review packet at ${reference.file} using native file tools, paging through to EOF. It contains the captured immutable ranges, full manifest, all textual patches, and nontextual metadata. Fail visibly if unreadable or incomplete.`
        }
      }
    }

    const allImages = agentOpts.images ?? []
    const allDocuments = documents ?? []
    const fingerprints = imageFingerprints(allImages, task.attachments)
    const mergePaths = (...lists: (string[] | undefined)[]): string[] | undefined => {
      const merged = [...new Set(lists.flatMap((l) => l ?? []))]
      return merged.length ? merged : undefined
    }
    const prevStartedAt = prevAttempt?.run?.startedAt ?? 0
    const newlyAttachedTaskDocs = prevAttempt
      ? task.attachments
          .filter((a) => !isImageAttachment(a) && existsSync(a.path) && a.createdAt > prevStartedAt && allDocuments.includes(a.path))
          .map((a) => a.path)
      : []
    if (newlyAttachedTaskDocs.length) mode.documents = newlyAttachedTaskDocs

    if (role === 'worker') {
      if (compatible) {
        const deltaImages = newImages(allImages, fingerprints, prevAttempt?.metrics?.confirmedImages, task.attachments)
        agentOpts.readablePaths = mergePaths(agentOpts.readablePaths, allImages, allDocuments)
        agentOpts.images = deltaImages
        agentOpts.prompt = promptFor({ ...mode, continuation: true, images: deltaImages })
      } else {
        agentOpts.readablePaths = mergePaths(agentOpts.readablePaths, allDocuments)
        agentOpts.images = allImages
        agentOpts.prompt = (freshPromptFor ?? promptFor)({ ...mode, fresh: true, images: allImages })
      }
    } else if (role === 'reviewer') {
      agentOpts.readablePaths = mergePaths(agentOpts.readablePaths, allDocuments)
      if (compatible) {
        agentOpts.prompt = promptFor({ ...mode, continuation: true })
      } else {
        // Never resume an incompatible reviewer session; drop resumeSessionId and render full fresh review.
        agentOpts.resumeSessionId = null
        agentOpts.prompt = (freshPromptFor ?? promptFor)({ ...mode, fresh: true })
      }
    } else {
      agentOpts.readablePaths = mergePaths(agentOpts.readablePaths, allDocuments)
      agentOpts.prompt = promptFor(mode)
    }

    const baseSystemAppend = systemAppendFor(agent, mode)
    let browserAppend = ''
    if (browserRun && browserScript) {
      agentOpts.readablePaths = [...(agentOpts.readablePaths ?? []), browserRun.readableAnchor]
      if (prepared.capabilities.perRunMcp && prepared.mcpServers.some((s) => s.name === BROWSER_TOOLS_SERVER)) {
        browserAppend = browserMcpInstructions(browserRun.outputDir, { omitImages: browserImageResponses === 'omit' })
      } else if (!prepared.capabilities.perRunMcp) {
        browserAppend = browserCliInstructions({ execPath: process.execPath, script: browserScript, outputDir: browserRun.outputDir })
      }
    }
    let testAppend = ''
    if (testRun && testScript) {
      agentOpts.readablePaths = [...(agentOpts.readablePaths ?? []), testRun.readableLogAnchor]
      if (prepared.capabilities.perRunMcp && prepared.mcpServers.some((s) => s.name === TEST_TOOLS_SERVER)) {
        testAppend = testMcpInstructions()
      } else if (agent.provider === 'codex' || !prepared.capabilities.perRunMcp) {
        testAppend = testCliInstructions({ execPath: process.execPath, script: testScript, contextFile: testRun.contextFile })
      }
    }
    agentOpts.systemAppend = [baseSystemAppend, browserAppend, testAppend].filter((s) => s.trim()).join('\n\n') || undefined
    metrics.resumed = !!agentOpts.resumeSessionId
    metrics.stateDigest = digest({ prompt: agentOpts.prompt, fingerprints })
    metrics.promptChars = agentOpts.prompt.length
    metrics.systemAppendChars = agentOpts.systemAppend?.length ?? 0
    metrics.outputSchemaChars = agentOpts.jsonSchema ? JSON.stringify(agentOpts.jsonSchema).length : 0
    metrics.projectToolSchemaChars = useTools ? JSON.stringify(listTools(prepared.snapshot)).length : undefined
    metrics.imageCount = agentOpts.images?.length ?? 0

    launched = true
    const proc = getAdapter(agent.provider).run(
      {
        ...agentOpts,
        prompt: agentOpts.prompt,
        ...(accountId ? { accountId } : {}),
        model: agent.model,
        ...(prepared.mcpServers.length ? { mcpServers: prepared.mcpServers } : {}),
        ...(prepared.mcpAgentAllowed.length ? { agentAllowedMcp: prepared.mcpAgentAllowed } : {})
      },
      onEvent
    )
    ctl.current = proc
    ctl.currentRole = role
    const res = await proc.result
    const interrupted = res.cancelled && ctl.interrupted && !ctl.cancelled
    metrics.outcome = res.cancelled || ctl.cancelled ? 'cancelled' : res.isError ? 'failed' : 'succeeded'
    metrics.deliveryConfirmed = metrics.outcome === 'succeeded'
    if (metrics.deliveryConfirmed && fingerprints.length) metrics.confirmedImages = fingerprints
    ctl.current = null
    ctl.currentRole = null
    ctl.interrupted = false
    const finalSession = res.sessionId ?? capturedSession ?? agentOpts.resumeSessionId ?? null
    repo.updateRun(run.id, {
      status: res.cancelled || ctl.cancelled ? 'cancelled' : res.isError ? 'failed' : 'succeeded',
      endedAt: Date.now(),
      exitCode: res.exitCode,
      cliSessionId: finalSession
    })
    if (interrupted) {
      return { res: { ...res, sessionId: finalSession }, runId: run.id, interrupted: true, resumed: metrics.resumed }
    }
    if (res.cancelled || ctl.cancelled) throw new CancelledError()
    return { res, runId: run.id, resumed: metrics.resumed }
  } catch (error) {
    metrics.outcome = ctl.cancelled || error instanceof CancelledError ? 'cancelled' : launched ? 'process_failed' : 'preparation_failed'
    metrics.deliveryConfirmed = false
    // A rejected CLI process must not leave a running phase behind.
    repo.updateRun(run.id, { status: ctl.cancelled || error instanceof CancelledError ? 'cancelled' : 'failed', endedAt: Date.now() })
    if (error instanceof ReviewDeliveryUnsupportedError) error.runId = run.id
    throw error
  } finally {
    repo.addRunEvent(run.id, task.id, metrics)
    cleanupTools?.()
    browserRun?.cleanup()
    testRun?.cleanup()
    reference?.cleanup()
    taskGuard?.cleanup()
    ctl.current = null
    ctl.currentRole = null
    const warning = checkWorkspaceGit()
    if (warning) repo.addRunEvent(run.id, task.id, { type: 'system', text: warning })
  }
}

/** The project tools' view of one run. The task is re-read so a just-chosen repository is current. */
async function projectToolsSnapshot(
  task: Task,
  cwd: string,
  planInstructions?: string,
  role?: AgentRole,
  review?: ReviewContext,
  acceptanceCriteria?: string[]
) {
  let fresh = task
  try { fresh = repo.getTask(task.id) } catch { /* keep the caller's copy */ }
  const project = repo.getProject(task.projectId)
  const target = fresh.repo || null
  // A run in the project folder (dispatch, planning) has no repository checkout of its own.
  const currentRepo = cwd === project.path && target !== '.' && target !== WORKSPACE_TARGET ? null : target
  return buildProjectToolsContext(project, { cwd, currentRepo, task: fresh, planInstructions, acceptanceCriteria, role, review })
}

function roleTitle(role: AgentRole): string {
  return { orchestrator: 'Orchestrator', worker: 'Worker', reviewer: 'Reviewer', imageGenerator: 'Image' }[role]
}

/** The worker that last worked on this task, so follow-ups resume the same session. */
function lastWorker(taskId: string, workers: AgentConfig[]): { worker: AgentConfig; sessionId: string | null } | null {
  const last = repo
    .listRuns(taskId)
    .filter((r) => r.role === 'worker')
    .at(-1)
  if (!last) return null
  const configured = workers.find((w) => w.provider === last.provider && w.model === last.model)
  return {
    worker: configured ?? { provider: last.provider, model: last.model },
    sessionId: last.cliSessionId
  }
}

export interface StartOptions {
  /** Skip the orchestrator and use this worker directly. */
  workerIndex?: number
  /** Bitmap requests passed to split children that skip the orchestrator. */
  imageRequests?: ImageRequest[]
  /** Targeted human follow-ups resume a warm worker; larger changes and architectural pivots go through the orchestrator. */
  feedback?: string
  /** Absolute paths of images attached to the human feedback. */
  feedbackImages?: string[]
  /** Absolute paths of documents (Markdown, text, PDF) attached to the human feedback. */
  feedbackDocuments?: string[]
  /** Saved attachment metadata for human follow-up files so task splits preserve original names. */
  feedbackAttachments?: TaskAttachment[]
  /** Merge main into the worktree and resolve conflicts with the last worker. */
  resolveConflicts?: boolean
  /** Evaluation/test override for T12 bounded reviewer reuse (production defaults to REVIEWER_REUSE_BY_PROVIDER, all false). */
  reviewerReuse?: boolean
}

const startedTasks = new Set<string>()
/** Includes starts cancelled before any agent run was recorded. */
export function hasTaskStarted(taskId: string): boolean {
  return startedTasks.has(taskId)
}

export function startTask(taskId: string, opts: StartOptions = {}): void {
  if (active.has(taskId)) return
  startedTasks.add(taskId)
  const ctl: Control = { cancelled: false, agentGuard: repo.getTask(taskId).agentGuard, current: null, exhausted: createExhaustionTracker(), steering: [], interrupted: false, currentRole: null }
  active.set(taskId, ctl)
  syncKeepAwake()
  void runPipeline(ctl, taskId, opts).finally(() => {
    active.delete(taskId)
    syncKeepAwake()
    // A steering message that arrived as the pipeline ended starts a follow-up instead of being lost.
    if (!ctl.cancelled && ctl.steering.length) {
      const left = ctl.steering
      const leftAtts = left.flatMap((m) => m.attachments)
      startTask(taskId, {
        feedback: left.map((m) => m.text).join('\n\n'),
        feedbackImages: left.flatMap((m) => m.images),
        feedbackDocuments: left.flatMap((m) => m.documents),
        ...(leftAtts.length ? { feedbackAttachments: leftAtts } : {})
      })
    }
  })
}

async function startChildTask(ctl: Control, parent: Task, childId: string, opts?: StartOptions): Promise<void> {
  await withTaskLock(childId, () => {
    if (ctl.cancelled) throw new CancelledError()
    const child = repo.getTask(childId)
    if (child.projectId !== parent.projectId || child.parentId !== parent.id) throw new Error('Child task belongs to another parent or project')
    if (parent.agentGuard && isRunning(childId) && (!child.agentGuard || !isGuardedTaskRunning(childId))) throw new Error('Stop the active unguarded child task before restarting it')
    if (parent.agentGuard && !child.agentGuard) {
      repo.updateTask(child.id, { agentGuard: true })
    }
    const current = repo.getTask(childId)
    if (parent.agentGuard && !current.agentGuard) throw new Error('Child task protection changed before execution')
    startTask(childId, opts)
  })
}

async function runPipeline(ctl: Control, taskId: string, opts: StartOptions): Promise<void> {
  let task = repo.getTask(taskId)
  const project = repo.getProject(task.projectId)
  const { agents, maxReviewRounds } = project.settings
  const workers = resolveWorkers(agents.workers)

  const wasApplied = !!task.appliedCommit && !task.worktreePath
  const wasNeedsInput = task.runState === 'needs_input'
  const previousFailure = task.runState === 'failed' || task.runState === 'needs_input' ? task.statusText : null

  try {
    // A retry after the atomic split resumes the children rather than dispatching a second set.
    const children = task.mode !== 'plan' && !task.repo && !task.dispatchPlan ? repo.listTasks(project.id).filter((t) => t.parentId === task.id) : []
    if (children.length) {
      repo.updateTask(taskId, { column: 'done', runState: 'idle' })
      for (const child of children) if (child.column === 'in_progress' && child.runState !== 'needs_input') {
        await startChildTask(ctl, task, child.id)
      }
      return
    }
    task = repo.updateTask(taskId, {
      column: 'in_progress',
      runState: 'running',
      statusText: 'Preparing…'
    })

    if (isTitlePending(taskId) || isBlankTitle(task.title)) {
      setStatus(taskId, 'Generating title…')
      await ensureTitle(taskId)
      task = repo.getTask(taskId)
    }

    const { images, documents, feedbackImages, feedbackDocuments } = partitionTaskAttachments(
      task,
      opts.feedbackImages,
      opts.feedbackDocuments
    )

    if (task.mode === 'plan') {
      await runPlanPipeline(ctl, task, project, opts, images, documents, feedbackImages, feedbackDocuments)
      return
    }

    // A new task first needs a repo. In a folder of several repos the orchestrator picks them,
    // and splits the task into one task per repo when it needs more than one.
    let dispatched: OrchestratorPlan | null = null
    let visibleRepos: string[] | null = null
    let createdRepo = false
    if ((!task.repo || task.repo === '.') && (task.worktreePath || task.branch || task.appliedCommit)) {
      if (await isRepositoryRoot(project.path)) {
        task = repo.updateTask(taskId, { repo: '.' })
      } else {
        // Old root bindings can be recovered only when Git proves one visible repository owns
        // the saved worktree AND branch. A matching directory or branch name alone is not enough.
        const targets = await taskTargets(project.path, { hidden: project.settings.hiddenRepos ?? [], depth: repoScanDepth(project.settings) })
        const matches: string[] = []
        if (task.worktreePath && task.branch && targets.kind === 'multi') {
          projectPath(project.path, relative(project.path, task.worktreePath))
          for (const path of targets.repos) {
            if ((await validateWorktree(repoRoot(project.path, path), task.worktreePath, task.branch)).ok) matches.push(path)
          }
        }
        if (matches.length === 1) {
          task = repo.updateTask(taskId, { repo: matches[0] })
        } else {
          throw new Error(`Resolve task repository failed in ${project.path} for worktree ${task.worktreePath || '(missing)'}: this older task has no valid repository binding. Restore the original repository and registered worktree at their saved paths, then retry. Files and history were kept.`)
        }
      }
    }
    if (!task.repo || task.dispatchPlan) {
      const targets = await taskTargets(project.path, { hidden: project.settings.hiddenRepos ?? [], depth: repoScanDepth(project.settings) })
      if (targets.kind === 'single' && !task.dispatchPlan) {
        task = repo.updateTask(taskId, { repo: targets.repo })
      } else {
        visibleRepos = targets.kind === 'multi' ? targets.repos : [targets.repo]
        const result = await dispatchTask(ctl, task, project, visibleRepos, images, documents, opts, previousFailure, feedbackImages, feedbackDocuments)
        if ('needsInput' in result) {
          finishNeedsInput(taskId, result.needsInput, isPermissionQuestionText(result.needsInput) ? 'permission' : 'question')
          return
        }
        if ('answered' in result) {
          finishWaiting(taskId, clipStatusAnswer(result.answered), { dispatchPlan: null })
          return
        }
        if (result.split) return
        task = result.task
        dispatched = result.plan
        createdRepo = result.created
      }
    }

    const isWorkspace = task.repo === WORKSPACE_TARGET
    if (task.agentGuard) {
      const targets = await taskTargets(project.path, { hidden: project.settings.hiddenRepos ?? [], depth: repoScanDepth(project.settings) })
      const visible = targets.kind === 'single' ? [targets.repo] : targets.repos
      if (isWorkspace || !visible.includes(task.repo!) || !(await isRepositoryRoot(repoRoot(project.path, task.repo)))) {
        throw new Error('Guarded workers require an existing project repository and their own task worktree')
      }
      // Conflict resolution can merge/commit before the first agent attempt prepares its guard.
      if (task.branch && !task.branch.startsWith('aide/')) throw new Error('Guarded workers require an aide/ task branch')
    }
    if (isWorkspace && await isRepositoryRoot(project.path)) throw new Error('Workspace tasks require a project folder that is not a git repository. Files were kept.')
    const repoPath = isWorkspace ? project.path : repoRoot(project.path, task.repo)
    if (!isWorkspace) {
      if (task.worktreePath) projectPath(project.path, relative(project.path, task.worktreePath))
      setStatus(taskId, 'Preparing worktree…')
      const wt = await createWorktree(repoPath, task.id, task.title, { path: task.worktreePath, branch: task.branch })
      task = repo.updateTask(taskId, { repo: task.repo, worktreePath: wt.path, branch: wt.branch })
    }
    const cwd = isWorkspace ? project.path : task.worktreePath!
    if (!visibleRepos) {
      const t = await taskTargets(project.path, { hidden: project.settings.hiddenRepos ?? [], depth: repoScanDepth(project.settings) }).catch(() => null)
      visibleRepos = t?.kind === 'multi' ? t.repos : []
    }
    // '.' may still be hidden from when the project root was a repository; it must not forbid the whole workspace.
    const repoCtx: RepoContext | null = isWorkspace
      ? { repo: WORKSPACE_TARGET, branch: null, others: [...new Set([...scanRepos(project.path, repoScanDepth(project.settings)), ...(project.settings.hiddenRepos ?? [])])].filter((r) => r !== '.') }
      : task.repo && task.repo !== '.'
        ? { repo: task.repo, branch: task.branch, others: visibleRepos.filter((r) => r !== task.repo), isNew: createdRepo || (await isFreshRepo(repoPath)) }
        : null
    const repoDesc = { repo: task.repo || '.', text: getRepoDescription(project.settings.repoDescriptions, task.repo || '.') }
    const ctx = await loadProjectContext(repoPath)
    const workspace = repoPath !== project.path ? await loadProjectContext(project.path) : null
    // Effective strategy is resolved per attempt inside runOnce; systemAppend agrees with it.
    const wantTools = projectToolsEnabled(project)
    const instructionsFor = (a: AgentConfig, mode: PromptMode, includeContract = false) =>
      mode.tools
        ? toolsInstructions((workspace ?? ctx).isGitRepo, { includeContract })
        : projectInstructions(a.provider, ctx, cwd, workspace)

    let worker: AgentConfig
    let workerTurnPromptFor: (m: PromptMode) => string
    let workerIsBootstrap = true
    let manualWorker = false
    let orchestratorExecutor = false
    let sessionId: string | null = null
    let imageRequests: ImageRequest[] = []
    let planInstructions: string | undefined
    let planCriteria: string[] = []
    let planVerification: string[] = []
    let planTargets: FileAnchor[] = []
    let planRefs: string[] = []
    let reviewEnabled = !task.skipReview
    const gateEnabled = !isWorkspace && project.settings.verifyGates !== false

    const previous = lastWorker(taskId, workers)
    // Targeted follow-ups can resume a warm worker; applied work and architectural pivots need planning.
    const isFollowUp = !!(opts.feedback || feedbackImages.length || feedbackDocuments.length) && !opts.resolveConflicts
    const questionRole = wasNeedsInput ? repo.listRuns(taskId).at(-1)?.role : undefined
    // Answering a worker's own question is not a new prompt: resume that worker directly.
    const answersWorker = isFollowUp && !!previous && questionRole === 'worker'
    // The orchestrator frames a follow-up only when earlier work exists; an answer to its first-planning question is the whole task.
    const hasEarlierWork = !!previous || wasApplied
    const totalFeedbackFiles = feedbackImages.length + feedbackDocuments.length
    const feedbackNote = opts.feedback
      ? `You: ${opts.feedback}${totalFeedbackFiles ? `\n📎 ${totalFeedbackFiles} attachment(s)` : ''}`
      : undefined
    let noteShown = false
    let workerRouteNote: string | undefined
    if (opts.resolveConflicts && !isWorkspace) {
      setStatus(taskId, 'Merging main into the worktree…')
      // Merge and its commit form one critical section; the agent below runs outside the lock.
      const conflicts = await withWorktreeLock(cwd, async () => {
        const found = await mergeMainIntoWorktree(repoPath, cwd)
        if (found.length) return found
        try {
          await commitAll(cwd, `aide: merge main into ${task.branch}`)
          return []
        } catch (e) {
          if (e instanceof ConflictMarkersError) return e.files
          throw e
        }
      })
      if (!conflicts.length) {
        finishWaiting(taskId, 'Main merged cleanly. Ready to apply.')
        return
      }
      const pick = previous ?? { worker: pickWorker(workers, 'standard').worker, sessionId: null }
      worker = pick.worker
      sessionId = pick.sessionId
      workerIsBootstrap = false
      workerTurnPromptFor = () => conflictPrompt(conflicts)
    } else if (answersWorker && previous && !dispatched) {
      worker = previous.worker
      sessionId = previous.sessionId
      workerTurnPromptFor = (m) => humanFeedbackPrompt(task, opts.feedback ?? '', { applied: wasApplied, resumed: !!previous.sessionId && !m.fresh }, feedbackImages, repoCtx, repoDesc, null, m, feedbackDocuments)
    } else if (dispatched) {
      orchestratorExecutor = dispatched.executor === 'orchestrator'
      worker = dispatched.executor === 'orchestrator' ? agents.orchestrator : pickWorker(workers, dispatched.tier, dispatched.workerIndex).worker
      reviewEnabled = !task.skipReview && dispatched.review !== false
      workerTurnPromptFor = (m) => workerPrompt(task, dispatched, opts.feedback, feedbackImages, repoCtx, repoDesc, m, feedbackDocuments, gateEnabled)
      imageRequests = dispatched.images
      planInstructions = dispatched.instructions
      planCriteria = dispatched.acceptanceCriteria ?? []
      planVerification = parseVerificationCommands(dispatched.verificationCommands)
      planTargets = dispatched.targetFiles ?? []
      planRefs = dispatched.referenceFiles ?? []
    } else if (opts.workerIndex !== undefined && !isFollowUp && workers[opts.workerIndex]) {
      manualWorker = true
      worker = workers[opts.workerIndex]
      workerTurnPromptFor = (m) => workerPrompt(task, null, opts.feedback, feedbackImages, repoCtx, repoDesc, m, feedbackDocuments, gateEnabled)
      imageRequests = parseImageRequests(opts.imageRequests)
    } else if (task.direct && !isFollowUp && !dispatched) {
      worker = pickWorker(workers, 'light').worker
      workerTurnPromptFor = (m) => workerPrompt(task, null, opts.feedback, feedbackImages, repoCtx, repoDesc, m, feedbackDocuments, gateEnabled)
      workerRouteNote = `Direct: orchestrator skipped · light → ${label(worker)}`
    } else if (isFollowUp && previous?.sessionId && !wasApplied && questionRole !== 'orchestrator' && followUpRoute(opts.feedback ?? '', feedbackImages.length + feedbackDocuments.length) === 'resume') {
      worker = previous.worker
      sessionId = previous.sessionId
      workerTurnPromptFor = (m) => humanFeedbackPrompt(task, opts.feedback ?? '', { applied: false, resumed: !m.fresh }, feedbackImages, repoCtx, repoDesc, null, m, feedbackDocuments)
      workerRouteNote = `Follow-up sent to warm session · ${label(worker)} (orchestrator skipped)`
    } else {
      const orchPromptFor = (m: PromptMode) =>
        orchestratorPrompt(task, workers, opts.feedback, feedbackImages, repoDesc, isFollowUp && hasEarlierWork ? { applied: wasApplied } : undefined, m, feedbackDocuments)
      const { res } = await runAgent(ctl, task, 'orchestrator', agents.orchestrator, {
        pinnedAgent: true,
        cwd,
        promptKind: 'orchestrator',
        launchProfile: 'read-only',
        wantProjectTools: wantTools,
        promptFor: orchPromptFor,
        freshPromptFor: orchPromptFor,
        systemAppendFor: (a, m) => instructionsFor(a, m, false),
        webSearch: true,
        images,
        documents,
        repoCtx,
        repoDesc,
        note: isFollowUp ? feedbackNote : undefined,
        jsonSchema: ORCHESTRATOR_SCHEMA as unknown as Record<string, unknown>,
        readOnly: true
      })
      const plan = parsePlan(res)
      if (plan.question) {
        repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, { type: 'system', text: `Question for you: ${plan.question}` })
        // Keep the pending follow-up visible: the answer is built from this text and would otherwise lose the request.
        const pendingFeedback = isFollowUp && hasEarlierWork && opts.feedback?.trim() ? opts.feedback.trim().slice(0, 880) : ''
        const pending = pendingFeedback ? `\n\nFollow-up request: ${pendingFeedback}` : ''
        finishNeedsInput(taskId, `${plan.question}${pending}`, isPermissionQuestionText(plan.question) ? 'permission' : 'question')
        return
      }
      // Start direct execution fresh: provider resumes are not verified to drop read-only planning restrictions.
      orchestratorExecutor = plan.executor === 'orchestrator'
      worker = plan.executor === 'orchestrator' ? agents.orchestrator : pickWorker(workers, plan.tier, plan.workerIndex).worker
      reviewEnabled = !task.skipReview && plan.review !== false
      repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, {
        type: 'system',
        text: `Plan: ${plan.summary}${reviewEnabled ? '' : ' · no AI review'}\n${plan.executor === 'orchestrator' ? `Executor: orchestrator (${label(agents.orchestrator)})` : `Tier: ${plan.tier} → ${label(worker)}`}`
      })
      if (isFollowUp) noteShown = true
      if (isFollowUp && previous) {
        // Reuse only a writable worker session; planning sessions retain read-only context.
        if (previous.sessionId && agentKey(previous.worker) === agentKey(worker)) sessionId = previous.sessionId
        const resumed = !!sessionId
        workerTurnPromptFor = (m) => humanFeedbackPrompt(task, opts.feedback ?? '', { applied: wasApplied, resumed: resumed && !m.fresh }, feedbackImages, repoCtx, repoDesc, plan, m, feedbackDocuments)
      } else {
        workerTurnPromptFor = (m) => workerPrompt(task, plan, opts.feedback, feedbackImages, repoCtx, repoDesc, m, feedbackDocuments, gateEnabled)
      }
      imageRequests = plan.images
      planInstructions = plan.instructions
      planCriteria = plan.acceptanceCriteria ?? []
      planVerification = plan.verificationCommands
      planTargets = plan.targetFiles ?? []
      planRefs = plan.referenceFiles ?? []
    }

    let generatedSuffix = ''
    if (imageRequests.length && !opts.resolveConflicts) {
      generatedSuffix = await generateImages(ctl, task, agents.imageGenerator, cwd, imageRequests, repoCtx, (a, m) => instructionsFor(a, m, true), wantTools)
    }

    const steeredImages: string[] = []
    const steeredDocuments: string[] = []
    const laterSteeredImages: string[] = []
    const laterSteeredDocuments: string[] = []
    const pushUnique = (target: string[], paths: string[]) => {
      for (const p of paths) if (existsSync(p) && !target.includes(p)) target.push(p)
    }
    const takeSteering = (isInitial = false): SteeringMessage[] => {
      const msgs = ctl.steering.splice(0)
      const imgs = msgs.flatMap((m) => m.images)
      const docs = msgs.flatMap((m) => m.documents)
      pushUnique(images, imgs)
      pushUnique(documents, docs)
      pushUnique(steeredImages, imgs)
      pushUnique(steeredDocuments, docs)
      if (!isInitial) {
        pushUnique(laterSteeredImages, imgs)
        pushUnique(laterSteeredDocuments, docs)
      }
      return msgs
    }
    // Guidance sent during planning or image generation goes into the first worker prompt.
    const initialSteeringMsgs = ctl.steering.length ? takeSteering(true) : []
    const initialSteering = initialSteeringMsgs.length ? `\n\n${steeringPrompt(initialSteeringMsgs)}` : ''
    const firstTurnFor = workerTurnPromptFor
    workerTurnPromptFor = (m) => `${firstTurnFor(m)}${generatedSuffix}${initialSteering}`

    const existingWorkNote = isWorkspace
      ? 'Note: earlier changes may already exist in the workspace; inspect the files before continuing.'
      : wasApplied
        ? 'Note: earlier changes were already applied to main; this worktree is a fresh branch from main containing them.'
        : 'Note: earlier work is committed in this worktree; inspect `git log` and `git diff` before continuing.'

    const bootstrapFor = (m: PromptMode) =>
      `${workerPrompt(
        task,
        planInstructions ? { tier: 'standard', workerIndex: 0, review: true, executor: 'worker', summary: '', instructions: planInstructions, acceptanceCriteria: planCriteria, verificationCommands: planVerification, targetFiles: planTargets, referenceFiles: planRefs, images: [], question: '' } : null,
        opts.feedback,
        [...feedbackImages, ...laterSteeredImages],
        repoCtx,
        repoDesc,
        m,
        [...feedbackDocuments, ...laterSteeredDocuments],
        gateEnabled
      )}${generatedSuffix}${initialSteering}`

    let previousReview: ReviewContext | undefined
    let lastReviewer: { agent: AgentConfig; sessionId: string; reusedCount: number } | null = null
    let findings: string[] = []
    let fixes = 0
    let verifyRetries = 0
    let lastGate: { head: string; commands: string; results: VerifyCommandResult[] } | undefined
    let workerIsVerificationRetry = false
    let workerReport = ''
    let noChecksReported = false
    // Later fix, verification and steering turns may repeat a block; each title is created once per run.
    const createdTitles = new Set<string>()
    const findingsHistory: string[][] = []
    for (;;) {
      if (!isWorkspace) await assertWorktree(repoPath, cwd, task.branch)
      const isVerificationRetry = workerIsVerificationRetry
      workerIsVerificationRetry = false
      const currentTurnFor = workerTurnPromptFor
      const isBootstrapTurn = workerIsBootstrap
      const ran = await runAgent(ctl, task, 'worker', worker, {
        pinnedAgent: manualWorker || orchestratorExecutor,
        cwd,
        promptKind: 'worker',
        launchProfile: 'worker',
        wantProjectTools: wantTools,
        promptFor: currentTurnFor,
        freshPromptFor: (m) => isBootstrapTurn
          ? currentTurnFor({ ...m, fresh: true, continuation: false })
          : `${bootstrapFor({ ...m, fresh: true, continuation: false })}\n\n${existingWorkNote}\n\n${currentTurnFor({ ...m, fresh: true, continuation: false })}`,
        systemAppendFor: (a, m) => instructionsFor(a, m, false),
        webSearch: true,
        images,
        documents,
        planInstructions,
        verificationCommands: planVerification,
        ...(isWorkspace ? {} : { repoPath }),
        resumeSessionId: sessionId,
        repoCtx,
        repoDesc,
        note: [fixes === 0 && !noteShown ? feedbackNote : undefined, workerRouteNote].filter(Boolean).join('\n') || undefined
      })
      noteShown = true
      workerRouteNote = undefined
      const res = ran.res
      if (agentKey(ran.agent) !== agentKey(worker)) sessionId = null
      worker = ran.agent
      sessionId = res.sessionId ?? sessionId
      if (!isWorkspace) {
        await assertWorktree(repoPath, cwd, task.branch)
        await commitAll(cwd, `aide: ${task.title}${verifyRetries ? ` (verify fix ${verifyRetries})` : fixes ? ` (fix ${fixes})` : ''}`)
      }

      if (ran.interrupted || ctl.steering.length) {
        const msgs = takeSteering()
        workerIsBootstrap = false
        workerTurnPromptFor = (m) => steeringPrompt(msgs, m.continuation ? m.images : undefined)
        continue
      }

      const input = extractNeedsInput(res.finalText)
      if (input) {
        finishNeedsInput(taskId, input.question, input.kind)
        return
      }

      const requests = extractTaskRequests(res.finalText)
      await createWorkerTasks(ctl, task, project, requests, createdTitles)
      const report = requests.markdown

      workerReport = isVerificationRetry
        ? [workerReport, `Verification retry ${verifyRetries}:\n${report}`].filter(Boolean).join('\n\n')
        : report

      const captured = isWorkspace ? undefined : await captureReviewContext(repoPath, cwd, previousReview, findings)
      if (captured && !captured.files.length) {
        const count = createdTitles.size
        finishWaiting(taskId, count ? `Worker finished without changing any files · Created ${count} task${count === 1 ? '' : 's'}` : 'Worker finished without changing any files.')
        return
      }
      let verificationResults: VerifyCommandResult[] = []
      if (gateEnabled) {
        if (ctl.cancelled) throw new CancelledError()
        const configured = getVerifyCommands(project.settings.verifyCommands, task.repo!)
        let linkedDependencies = false
        try {
          // Guarded gates run sandboxed to the worktree, so they get per-entry links with local caches.
          linkedDependencies = existsSync(join(cwd, 'package.json')) && await prepareVerifyDependencies(cwd, repoPath, { sandboxed: !!task.agentGuard })
          const base = configured.length
            ? configured.map((command) => ({ command, source: 'settings' as const }))
            : detectDefaultVerifyCommands(cwd, captured!.files.map((f) => f.path)).map((spec) => ({ ...spec, source: 'default' as const }))
          const deduped = dedupeVerifyCommands(cwd, [...base, ...planVerification.map((command) => ({ command, source: 'plan' as const }))])
          const commands = deduped.commands.slice(0, 6)
          const head = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
          const commandList = JSON.stringify(commands)
          if (commands.length && lastGate?.head === head && lastGate.commands === commandList) {
            verificationResults = lastGate.results
            repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, { type: 'system', text: 'Verification: unchanged since last check, reusing results' })
          } else if (commands.length) {
            if (deduped.dropped.length) {
              repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, {
                type: 'system',
                text: `Verification: skipped duplicate plan check(s): ${deduped.dropped.map((d) => `${d.command} (covered by ${d.coveredBy})`).join(', ')}`
              })
            }
            const controller = new AbortController()
            ctl.verification = controller
            if (ctl.cancelled) controller.abort()
            let rubyToolchain: { ruby?: ResolvedRuby; note?: string } | undefined
            try {
              verificationResults = await runVerifyCommands({
                cwd, commands, signal: controller.signal,
                ...(task.agentGuard ? { sandboxRoot: cwd } : {}),
                onProgress: (command) => setStatus(taskId, `Verifying · ${command}…`),
                onToolchain: (info) => { rubyToolchain = info }
              })
            } finally { ctl.verification = undefined }
            lastGate = { head, commands: commandList, results: verificationResults }
            const rubyTag = rubyToolchain?.ruby
              ? ` · Ruby ${rubyToolchain.ruby.version}${rubyToolchain.ruby.gemset ? `@${rubyToolchain.ruby.gemset}` : ''} (${rubyToolchain.ruby.manager})`
              : rubyToolchain?.note ? ` · ${rubyToolchain.note}` : ''
            repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, {
              type: 'system',
              text: `Verification: ${verificationResults.map((r) => `${r.status === 'passed' ? '✓' : r.status === 'skipped' ? '–' : '✗'} ${r.command} (${r.status === 'passed' ? `${Math.round(r.durationMs / 1000)}s` : r.status === 'skipped' ? `skipped: ${r.summary}` : r.status === 'timeout' ? 'timeout' : `exit ${r.exitCode}`})`).join(' · ')}${rubyTag}`
            })
          } else if (!noChecksReported) {
            noChecksReported = true
            repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, { type: 'system', text: 'Verification: no checks configured or detected' })
          }
        } finally {
          if (linkedDependencies) removeVerifyDependencies(cwd)
        }
        if (ctl.cancelled) throw new CancelledError()
        // Guidance that arrived during checks belongs to the worker before review.
        if (ctl.steering.length) {
          const msgs = takeSteering()
          workerIsBootstrap = false
          workerTurnPromptFor = (m) => steeringPrompt(msgs, m.continuation ? m.images : undefined)
          continue
        }
        const failed = verificationResults.filter((r) => r.status === 'failed' || r.status === 'timeout')
        if (failed.length && verifyRetries < MAX_VERIFY_RETRIES) {
          verifyRetries++
          workerIsVerificationRetry = true
          workerIsBootstrap = false
          workerTurnPromptFor = (m) => verificationFailurePrompt(failed, m.continuation ? m.images : undefined, m.continuation ? m.documents : undefined)
          continue
        }
      }
      if (!reviewEnabled) {
        if (isWorkspace) {
          repo.updateTask(taskId, { column: 'done', runState: 'idle', statusText: 'Workspace changes are in place (no AI review).' })
        } else {
          const summary = workerReport.trim().split('\n')[0]
          const failed = verificationResults.filter((r) => r.status === 'failed' || r.status === 'timeout')
          const verification = failed.length ? `verification failed: ${failed.map((r) => r.command).join(', ')}`
            : verificationResults.length ? verificationResults.every((r) => r.status === 'passed') ? 'verification passed' : 'verification checks skipped' : ''
          finishWaiting(taskId, (`Finished without AI review${verification ? ` · ${verification}` : ''}${summary ? `: ${summary}` : '.'}`).slice(0, 200))
        }
        return
      }
      const changedFiles = isWorkspace ? workspaceChangedFiles(report, project.path, repoCtx?.others ?? []) : undefined
      const reviewerAgent = reviewerFor(agents.reviewer, worker, workers, project.settings.crossFamilyReview !== false)
      if (reviewerAgent !== agents.reviewer) {
        repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, {
          type: 'system',
          text: `Reviewer: ${label(reviewerAgent)} (cross-family; worker is ${label(worker)})`
        })
      }
      setStatus(taskId, `Reviewer · ${label(reviewerAgent)} is reviewing…`)

      // T12: Reviewer reuse stays disabled by default (REVIEWER_REUSE_BY_PROVIDER is all false).
      const reuseEnabled = opts.reviewerReuse ?? REVIEWER_REUSE_BY_PROVIDER[reviewerAgent.provider]
      const tryReuseReviewer = !!captured && canReuseReviewer({
        enabled: reuseEnabled,
        reused: lastReviewer?.reusedCount ?? 0,
        previous: lastReviewer?.agent,
        current: reviewerAgent,
        sessionId: lastReviewer?.sessionId,
        workerSessionId: sessionId,
        compatible: true,
        validFixRange: !!captured.fix
      })

      const selectedRange: 'cumulative' | 'fix' = tryReuseReviewer ? 'fix' : 'cumulative'
      const cumulativeInline = captured ? await reviewInlinePatch(captured, 'cumulative', INLINE_DIFF_THRESHOLD) : undefined
      const fixInline = captured?.fix && tryReuseReviewer
        ? await reviewInlinePatch(captured, 'fix', INLINE_DIFF_THRESHOLD)
        : undefined

      const workspaceDiffNote = `Workspace files reported by worker (validated paths; not proof of complete change discovery): ${JSON.stringify(changedFiles)}. Read them directly against request and worker report; no Git baseline exists.`
      const freshReviewFor = (m: PromptMode) => {
        if (!isWorkspace && !cumulativeInline?.inline && !m.review) {
          throw new Error('Review context could not be delivered: neither inline patch nor review retrieval was prepared.')
        }
        return reviewerPrompt(
          task,
          isWorkspace ? workspaceDiffNote : (cumulativeInline?.inline ? cumulativeInline.patch : ''),
          workerReport,
          opts.feedback,
          wasApplied,
          [...feedbackImages, ...steeredImages],
          repoCtx,
          repoDesc,
          m,
          {
            planInstructions,
            acceptanceCriteria: planCriteria,
            verificationCommands: verificationResults,
            targetFiles: planTargets,
            referenceFiles: planRefs,
            changedFiles: isWorkspace
              ? changedFiles?.map((path) => ({ path }))
              : captured?.files.map((f) => ({ path: f.path, insertions: f.insertions, deletions: f.deletions, binary: f.binary }))
          },
          [...feedbackDocuments, ...steeredDocuments]
        )
      }
      const fixReviewFor = (m: PromptMode) =>
        m.continuation && captured?.fix
          ? reviewerFixPrompt({
              fixRange: captured.fix,
              cumulativeRange: captured.cumulative,
              workerSummary: workerReport,
              acceptanceCriteria: planCriteria,
              verificationCommands: verificationResults,
              outstandingFindings: findings,
              documents,
              delivery: m.review ?? (fixInline?.inline ? fixInline.patch : '')
            })
          : freshReviewFor(m)

      const reviewed = await runAgent(ctl, task, 'reviewer', reviewerAgent, {
        pinnedAgent: reviewerAgent === agents.reviewer,
        cwd,
        promptKind: 'reviewer',
        launchProfile: 'read-only',
        wantProjectTools: wantTools,
        promptFor: tryReuseReviewer ? fixReviewFor : freshReviewFor,
        freshPromptFor: freshReviewFor,
        systemAppendFor: (a, m) => instructionsFor(a, m, false),
        webSearch: true,
        reviewContext: captured,
        reviewInline: cumulativeInline,
        reviewFixInline: fixInline,
        reviewRange: selectedRange,
        resumeSessionId: tryReuseReviewer ? lastReviewer!.sessionId : null,
        images,
        documents,
        planInstructions,
        acceptanceCriteria: planCriteria,
        repoCtx,
        repoDesc,
        jsonSchema: REVIEW_SCHEMA as unknown as Record<string, unknown>,
        readOnly: true
      })
      verifyRetries = 0
      const review = parseReview(reviewed.res)
      if (captured) await validateReviewContext(captured)
      previousReview = captured
      if (reviewed.res.sessionId && reviewed.res.sessionId !== sessionId) {
        if (reviewed.resumed && lastReviewer && lastReviewer.sessionId === reviewed.res.sessionId) {
          lastReviewer = { agent: reviewed.agent, sessionId: reviewed.res.sessionId, reusedCount: lastReviewer.reusedCount + 1 }
        } else {
          lastReviewer = { agent: reviewed.agent, sessionId: reviewed.res.sessionId, reusedCount: 0 }
        }
      } else {
        lastReviewer = null
      }
      findings = review.comments
      if (ctl.steering.length) {
        const changes = review.verdict === 'changes' && fixes < maxReviewRounds
        if (changes) fixes++
        const msgs = takeSteering()
        workerIsBootstrap = false
        workerTurnPromptFor = (m) =>
          `${changes ? `${fixPrompt(review)}\n\n` : ''}${steeringPrompt(msgs, m.continuation ? m.images : undefined)}`
        continue
      }
      if (review.verdict === 'approve') {
        if (isWorkspace) {
          repo.updateTask(taskId, { column: 'done', runState: 'idle', statusText: `Workspace changes are already in place. Reviewer approved: ${review.summary}`.slice(0, 300) })
        } else finishWaiting(taskId, `Reviewer approved: ${review.summary}`.slice(0, 200))
        return
      }
      if (fixes >= maxReviewRounds) {
        finishWaiting(taskId, `Reviewer still requests changes after ${fixes} fix round(s). Your call.`)
        return
      }
      fixes++
      workerIsBootstrap = false
      const fixesCompleted = fixes - 1
      const escalated = shouldEscalate({ enabled: project.settings.tierEscalation !== false, fixesCompleted, manualWorker, orchestratorExecutor: orchestratorExecutor || agentKey(worker) === agentKey(agents.orchestrator) })
        ? pickEscalatedWorker(workers, worker)
        : null
      if (escalated) {
        const ledger = findingsLedger(findingsHistory, review.comments)
        const repeated = ledger.filter((e) => e.status === 'repeated').length
        const fromLabel = label(worker)
        const packet = {
          fromLabel,
          fromTier: escalated.from,
          toTier: escalated.to,
          fixRounds: fixesCompleted,
          changedFiles: captured?.files ?? changedFiles?.map((path) => ({ path })) ?? [],
          verification: workerReport,
          ledger,
          resolved: resolvedFindings(findingsHistory, review.comments)
        }
        worker = escalated.worker
        sessionId = null
        repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, {
          type: 'system',
          text: `Escalating worker: ${escalated.from} → ${escalated.to} · ${label(worker)} (after ${fixesCompleted} failed fix round(s)${repeated ? `, ${repeated} repeated finding(s)` : ''})`
        })
        workerTurnPromptFor = (m) => escalationFixPrompt(review, packet, m.continuation ? (m.images ?? []) : [], m.continuation ? (m.documents ?? []) : [])
      } else {
        workerTurnPromptFor = (m) => fixPrompt(review, m.continuation ? (m.images ?? []) : [], m.continuation ? (m.documents ?? []) : [])
      }
      findingsHistory.push(review.comments)
    }
  } catch (e) {
    // The task may have been deleted while the pipeline was running; there is nothing left to update then.
    const settle = (patch: Parameters<typeof repo.updateTask>[1]) => {
      try { repo.updateTask(taskId, patch) } catch (error) {
        if (!(error instanceof Error && error.message === `Task ${taskId} not found`)) throw error
      }
    }
    if (e instanceof CancelledError || ctl.cancelled) {
      settle({ runState: 'idle', statusText: 'Stopped' })
    } else {
      const message = e instanceof Error ? e.message : String(e)
      settle({ runState: 'failed', statusText: message.slice(0, 1000) })
    }
  }
}

/**
 * Creates Backlog implementation tasks requested by an agent's <create_tasks> block; they are never started.
 * A request with a tier and a known repo is preplanned. `defaultRepo` applies when the requested repo is
 * missing or invalid. `bindRepo` also stores the resolved repo on the task, so it survives without a
 * dispatch plan; planner tasks leave it unset.
 */
export async function createChildTasks(
  task: Task,
  project: Project,
  requests: TaskRequest[],
  opts: { repos: string[]; isGitRepo: boolean; defaultRepo: string | null; bindRepo?: boolean; ensureActive?: () => void }
): Promise<Task[]> {
  const targets = await taskTargets(project.path, { hidden: project.settings.hiddenRepos ?? [], depth: repoScanDepth(project.settings) })
  opts.ensureActive?.()
  return repo.createTasks(requests.map((t) => {
    const target = targets.kind === 'single' ? targets.repo
      : t.repo && (opts.repos.includes(t.repo) || (t.repo === WORKSPACE_TARGET && !opts.isGitRepo)) ? t.repo : opts.defaultRepo
    const dispatchPlan: DispatchPlan | null = t.tier && target ? {
      summary: t.title,
      question: '',
      assignments: [{ repo: target, newRepo: false, title: t.title, tier: t.tier, workerIndex: -1, review: t.review !== false, executor: 'worker', summary: t.title, instructions: '', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [] }]
    } : null
    return { title: t.title, description: t.description, projectId: task.projectId, mode: 'implement' as const, parentId: task.id, dispatchPlan, ...(opts.bindRepo ? { repo: target } : {}) }
  }))
}

function createdTaskList(created: Task[]): string {
  return created.map((t) => {
    const a = t.dispatchPlan?.assignments[0]
    return `- ${t.title}${a ? ` (${a.repo} · ${a.tier}, preplanned)` : ''}`
  }).join('\n')
}

/** Creates the follow-up tasks a worker turn asked for, skipping titles already created in this run. */
async function createWorkerTasks(
  ctl: Control,
  task: Task,
  project: Project,
  requests: ReturnType<typeof extractTaskRequests>,
  createdTitles: Set<string>
): Promise<void> {
  if (!requests.tasks && !requests.error) return
  const log = (text: string) => repo.addRunEvent(repo.listRuns(task.id).at(-1)!.id, task.id, { type: 'system', text })
  if (!requests.tasks) {
    log(`Task request ignored: ${requests.error}. No tasks were created.`)
    return
  }
  const fresh = [...new Map(requests.tasks.filter((t) => !createdTitles.has(t.title)).map((t) => [t.title, t])).values()]
  const accepted = fresh.slice(0, MAX_WORKER_CREATED_TASKS - createdTitles.size)
  const ignored = fresh.slice(accepted.length)
  if (accepted.length) {
    const ctx = await loadProjectContext(project.path, { withRepos: true, scanDepth: repoScanDepth(project.settings) })
    const repos = (ctx.repos ?? []).filter((path) => !(project.settings.hiddenRepos ?? []).includes(path))
    const created = await createChildTasks(task, project, accepted, { repos, isGitRepo: ctx.isGitRepo, defaultRepo: task.repo, bindRepo: true, ensureActive: () => { if (ctl.cancelled) throw new CancelledError() } })
    for (const t of accepted) createdTitles.add(t.title)
    log(`Worker created ${created.length} task${created.length === 1 ? '' : 's'}:\n${createdTaskList(created)}`)
  }
  if (ignored.length) {
    log(`Task request ignored: a run can create at most ${MAX_WORKER_CREATED_TASKS} tasks. Not created:\n${ignored.map((t) => `- ${t.title}`).join('\n')}`)
  }
}

/** Planning stays in the project folder and never enters the implementation pipeline. */
async function runPlanPipeline(
  ctl: Control,
  task: Task,
  project: Project,
  opts: StartOptions,
  images: string[],
  documents: string[],
  feedbackImages: string[],
  feedbackDocuments: string[]
): Promise<void> {
  const ctx = await loadProjectContext(project.path, { withRepos: true, scanDepth: repoScanDepth(project.settings) })
  const repos = (ctx.repos ?? []).filter((path) => !(project.settings.hiddenRepos ?? []).includes(path))
  const wantTools = projectToolsEnabled(project)
  const instructionsFor = (a: AgentConfig, mode: PromptMode) =>
    mode.tools ? toolsInstructions(ctx.isGitRepo, { includeContract: false }) : projectInstructions(a.provider, ctx, project.path)
  let existingPlan: string | undefined
  if (task.documentPath) {
    try { existingPlan = readDocument(project, task.documentPath, [task]) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const revising = existingPlan !== undefined
  let feedback = opts.feedback
  let planner = project.settings.agents.orchestrator
  const steeredAttachments: TaskAttachment[] = []
  for (;;) {
    const steering = ctl.steering.splice(0)
    if (steering.length) {
      feedback = [feedback, ...steering.map((m) => m.text)].filter(Boolean).join('\n\n')
      feedbackImages = [...feedbackImages, ...steering.flatMap((m) => m.images)]
      feedbackDocuments = [...feedbackDocuments, ...steering.flatMap((m) => m.documents)]
      images.push(...steering.flatMap((m) => m.images).filter((p) => existsSync(p) && !images.includes(p)))
      documents.push(...steering.flatMap((m) => m.documents).filter((p) => existsSync(p) && !documents.includes(p)))
      steeredAttachments.push(...steering.flatMap((m) => m.attachments))
    }
    const planPromptFor = (m: PromptMode) =>
      planPrompt(task, { repos, repoDescriptions: project.settings.repoDescriptions, existingPlan, documentPath: task.documentPath, revising, createdTasks: repo.listTasks(task.projectId).filter((t) => t.parentId === task.id).map((t) => t.title), feedback, feedbackImages, feedbackDocuments, tools: !!m.tools })
    const ran = await runAgent(ctl, task, 'orchestrator', planner, {
      pinnedAgent: true,
      cwd: project.path,
      promptKind: 'planner',
      launchProfile: 'read-only',
      wantProjectTools: wantTools,
      promptFor: planPromptFor,
      freshPromptFor: planPromptFor,
      systemAppendFor: instructionsFor,
      images,
      documents,
      readOnly: true,
      webSearch: true,
      note: feedback ? `You: ${feedback}` : undefined
    })
    planner = ran.agent
    const input = extractNeedsInput(ran.res.finalText)
    if (input && !ctl.steering.length) {
      const pendingFeedback = feedback?.trim() ? feedback.trim().slice(0, 2000) : ''
      const pending = pendingFeedback ? `\n\nPlan revision request: ${pendingFeedback}` : ''
      finishNeedsInput(task.id, `${input.question}${pending}`, input.kind)
      return
    }
    if (ctl.steering.length) {
      if (!input) {
        try { existingPlan = planMarkdown(extractTaskRequests(ran.res.finalText).markdown) } catch { /* Keep the previous plan when an intermediate reply is empty. */ }
      }
      continue
    }
    if (ctl.cancelled) throw new CancelledError()
    const requests = extractTaskRequests(ran.res.finalText)
    const parentExtraPaths = [...feedbackImages, ...feedbackDocuments]
    const inherited = requests.tasks?.length
      ? prepareChildAttachments(task, parentExtraPaths, [...(opts.feedbackAttachments ?? []), ...steeredAttachments])
      : []
    const checkpoint = task.agentGuard ? await createCheckpoints(project) : undefined
    if (ctl.cancelled) throw new CancelledError()
    const documentPath = savePlan(project, task, requests.markdown, new Date(), checkpoint ? (file) => {
      const verdict = checkGuardPath(file, { ...checkpoint.coverage, allowGitCommit: false }, project.path)
      if (!verdict.allow) throw new Error(verdict.reason)
    } : undefined)
    if (ctl.cancelled) throw new CancelledError()
    const created = requests.tasks?.length
      ? await createChildTasks(task, project, requests.tasks, { repos, isGitRepo: ctx.isGitRepo, defaultRepo: null, ensureActive: () => { if (ctl.cancelled) throw new CancelledError() } })
      : []
    if (created.length) {
      for (const c of created) {
        const { copied } = inheritChildAttachments(c.id, inherited, parentExtraPaths)
        if (copied.length) repo.updateTask(c.id, { attachments: copied })
      }
    }
    const text = `Plan saved to ${documentPath}${created.length ? ` · Created ${created.length} task${created.length === 1 ? '' : 's'}` : ''}`
    repo.updateTask(task.id, { documentPath, column: 'done', runState: 'idle', statusText: text })
    const runId = repo.listRuns(task.id).at(-1)!.id
    repo.addRunEvent(runId, task.id, { type: 'system', text })
    if (created.length) repo.addRunEvent(runId, task.id, { type: 'system', text: `Created tasks:\n${createdTaskList(created)}` })
    if (requests.error) repo.addRunEvent(runId, task.id, { type: 'system', text: `Task request ignored: ${requests.error}. No tasks were created.` })
    return
  }
}

/**
 * Lets the orchestrator decide which repos of a multi-repo project a new task changes. With one
 * repo the task simply continues there. With several, one task per repo is created and started,
 * each with its own worker, and this task is closed as their parent.
 */
async function dispatchTask(
  ctl: Control,
  task: Task,
  project: Project,
  repos: string[],
  images: string[],
  documents: string[],
  opts: StartOptions,
  previousFailure: string | null,
  feedbackImages: string[],
  feedbackDocuments: string[]
): Promise<{ needsInput: string } | { answered: string } | { split: true } | { split: false; task: Task; plan: OrchestratorPlan; created: boolean }> {
  const { agents } = project.settings
  const workers = resolveWorkers(agents.workers)
  let plan = task.dispatchPlan
  if (plan && (opts.feedback?.trim() || feedbackImages.length || feedbackDocuments.length)) {
    repo.updateTask(task.id, { dispatchPlan: null })
    plan = null
  }
  let outcome: DispatchOutcome | null = null
  if (!plan) {
    const rootCtx = await loadProjectContext(project.path)
    const wantTools = projectToolsEnabled(project)
    const instructionsFor = (a: AgentConfig, mode: PromptMode) =>
      mode.tools ? toolsInstructions(rootCtx.isGitRepo, { includeContract: false }) : projectInstructions(a.provider, rootCtx, project.path)
    const overviews = await describeRepos(project.path, repos)
    const dispatchPromptFor = (m: PromptMode) =>
      dispatchPrompt(task, overviews, workers, [previousFailure, opts.feedback].filter(Boolean).join('\n\n'), feedbackImages, project.settings.repoDescriptions, m, feedbackDocuments)
    setStatus(task.id, `Orchestrator · ${label(agents.orchestrator)} is choosing repositories…`)
    const { res } = await runAgent(ctl, task, 'orchestrator', agents.orchestrator, {
      pinnedAgent: true,
      cwd: project.path,
      promptKind: 'dispatcher',
      launchProfile: 'read-only',
      wantProjectTools: wantTools,
      promptFor: dispatchPromptFor,
      freshPromptFor: dispatchPromptFor,
      systemAppendFor: instructionsFor,
      images,
      documents,
      webSearch: true,
      jsonSchema: dispatchSchema(),
      readOnly: true
    })
    outcome = parseDispatchOutcome(res, repos, { projectPath: project.path, hidden: project.settings.hiddenRepos ?? [] })
    plan = outcome.plan
    if (!plan.question && plan.assignments.length) repo.updateTask(task.id, { dispatchPlan: plan })
  }
  const runId = repo.listRuns(task.id).at(-1)?.id
  const note = (text: string) => { if (runId) repo.addRunEvent(runId, task.id, { type: 'system', text }) }
  if (plan.question) {
    note(`Question for you: ${plan.question}`)
    return { needsInput: plan.question }
  }
  if (outcome?.kind === 'answered') {
    note(outcome.answer)
    return { answered: outcome.answer }
  }
  if (!plan.assignments.length) {
    const summary = plan.summary.trim()
    throw new Error(`Dispatch repository failed in ${project.path}: orchestrator did not pick any repository for this task (and did not create a new one)${summary ? `: ${summary}` : ''}`)
  }
  if (task.agentGuard && plan.assignments.some((a) => a.newRepo || a.repo === WORKSPACE_TARGET || !repos.includes(a.repo))) {
    throw new Error('Guarded tasks require an existing project repository; workspace and new repositories are not supported')
  }
  // Direct still needs repository selection before its first worker, including answers to dispatcher questions.
  const direct = task.direct && !lastWorker(task.id, workers)
  if (direct) {
    plan = { ...plan, assignments: plan.assignments.map((a) => ({ ...a, tier: 'light', workerIndex: -1, executor: 'worker' })) }
    note('Direct: repository selection still uses the dispatcher; execution uses light-tier workers')
  }
  for (const path of new Set(plan.assignments.filter((x) => x.newRepo).map((a) => a.repo))) {
    try {
      await createRepository(project, path)
    } catch (error) {
      if (!(error instanceof RepositoryPreparationError)) throw error
      repo.updateTask(task.id, { dispatchPlan: null })
      return { needsInput: `${error.message}\nWhich different folder name or existing repository from Repos should this task use? Send your choice in a follow-up. Files and history were kept.` }
    }
    note(`Prepared new repository ${path} (local only, no remote)`)
  }
  const describe = (a: DispatchPlan['assignments'][number], worker: AgentConfig) =>
    `${a.repo}${a.newRepo ? ' (new)' : ''}: ${a.summary || a.title} (${a.executor === 'orchestrator' ? `Executor: orchestrator (${label(agents.orchestrator)})` : `tier: ${a.tier} → ${label(worker)}`}${task.skipReview || a.review === false ? ' · no AI review' : ''})`

  if (plan.assignments.length === 1) {
    const a = plan.assignments[0]
    const worker = pickWorker(workers, a.tier, a.workerIndex).worker
    note(`Plan: ${plan.summary}\nRepository ${describe(a, worker)}`)
    return {
      split: false,
      task: repo.updateTask(task.id, { repo: a.repo, dispatchPlan: null }),
      plan: { tier: a.tier, workerIndex: a.workerIndex, review: a.review !== false, executor: a.executor === 'orchestrator' ? 'orchestrator' : 'worker', summary: a.summary, instructions: a.instructions, acceptanceCriteria: parseAcceptanceCriteria(a.acceptanceCriteria), verificationCommands: parseVerificationCommands(a.verificationCommands), targetFiles: parseFileAnchors(a.targetFiles), referenceFiles: parseReferenceFiles(a.referenceFiles, undefined, parseFileAnchors(a.targetFiles)), images: parseImageRequests(a.images), question: '' },
      created: a.newRepo
    }
  }

  const lines: string[] = []
  const inputs = plan.assignments.map((a) => {
    const pick = pickWorker(workers, a.tier, a.workerIndex)
    const others = plan.assignments.filter((o) => o.repo !== a.repo).map((o) => o.repo)
    lines.push(`- ${describe(a, pick.worker)}`)
    return {
      projectId: task.projectId,
      title: a.title.trim() || `${task.title} (${a.repo})`,
      description: repoTaskDescription(task, a, others),
      column: 'in_progress' as const,
      repo: a.repo,
      parentId: task.id,
      skipReview: task.skipReview,
      direct,
      // Instructions already live in the child description, including on fresh-session fallbacks.
      dispatchPlan: { summary: a.summary, assignments: [{ ...a, newRepo: false, instructions: '', targetFiles: [], referenceFiles: [] }], question: '' }
    }
  })
  const steered = ctl.steering.splice(0)
  const extraPaths = [
    ...feedbackImages,
    ...feedbackDocuments,
    ...steered.flatMap((m) => [...m.images, ...m.documents])
  ]
  const knownAtts = [...(opts.feedbackAttachments ?? []), ...steered.flatMap((m) => m.attachments)]
  const inherited = prepareChildAttachments(task, extraPaths, knownAtts)
  const children = repo.splitTask(task.id, inputs, `Split into ${inputs.length} repository tasks: ${plan.assignments.map((a) => `${a.repo}${a.newRepo ? ' (new)' : ''}`).join(', ')}`.slice(0, 300))
  note(`Plan: ${plan.summary}\nSplit into ${children.length} tasks, one per repository:\n${lines.join('\n')}`)
  const steeredText = steered.map((m) => m.text).filter(Boolean).join('\n\n')
  // The workers run side by side, each in its own repo worktree.
  for (const c of children) {
    const { copied, uncopiedImages, uncopiedDocuments } = inheritChildAttachments(c.id, inherited, extraPaths)
    if (copied.length) repo.updateTask(c.id, { attachments: copied })
    const childOpts: StartOptions = {
      ...(steeredText ? { feedback: steeredText } : {}),
      ...(uncopiedImages.length ? { feedbackImages: uncopiedImages } : {}),
      ...(uncopiedDocuments.length ? { feedbackDocuments: uncopiedDocuments } : {})
    }
    await startChildTask(ctl, task, c.id, Object.keys(childOpts).length ? childOpts : undefined)
  }
  return { split: true }
}

/** Resolve symlinks too; workspace assets must never land inside a repository. */
function imageTarget(cwd: string, path: string, ctx: RepoContext | null): string | null {
  try {
    const target = projectPath(cwd, path)
    const resolved = canonicalPath(target)
    const rel = relative(canonicalPath(cwd), resolved)
    if (rel.split(/[\\/]/).some((p) => p.toLowerCase() === '.git')) return null
    if (ctx?.repo === WORKSPACE_TARGET) {
      if (ctx.others.some((r) => path === r || path.startsWith(`${r}/`) || rel === r || rel.startsWith(`${r}/`))) return null
      for (let dir = dirname(resolved); dir !== dirname(dir); dir = dirname(dir)) {
        if (existsSync(join(dir, '.git'))) return null
        if (dir === canonicalPath(cwd)) break
      }
    }
    return target
  } catch { return null }
}

async function generateImages(
  ctl: Control,
  task: Task,
  agent: AgentConfig,
  cwd: string,
  requests: ImageRequest[],
  ctx: RepoContext | null,
  instructionsFor: (a: AgentConfig, mode: PromptMode) => string,
  wantProjectTools: boolean
): Promise<string> {
  const note = (text: string) => {
    const run = repo.listRuns(task.id).at(-1)
    if (run) repo.addRunEvent(run.id, task.id, { type: 'system', text })
  }
  const savedPaths = () => requests.filter((r) => {
    const target = imageTarget(cwd, r.path, ctx)
    if (!target) return false
    try {
      const stat = statSync(target)
      return stat.isFile() && stat.size > 0
    } catch { return false }
  }).map((r) => r.path)
  const saved = savedPaths()
  const pending = requests.filter((r) => !saved.includes(r.path) && imageTarget(cwd, r.path, ctx))
  if (pending.length) {
    try {
      if (ctx?.repo !== WORKSPACE_TARGET) {
        const project = repo.getProject(task.projectId)
        await assertWorktree(repoRoot(project.path, task.repo), cwd, task.branch)
      }
      const imgPromptFor = () => imageGeneratorPrompt(task, pending, ctx)
      await runAgent(ctl, task, 'imageGenerator', agent, {
        cwd,
        promptKind: 'imageGenerator',
        launchProfile: 'image',
        wantProjectTools,
        promptFor: imgPromptFor,
        freshPromptFor: imgPromptFor,
        systemAppendFor: instructionsFor,
        readOnly: false,
        imageGeneration: true,
        repoCtx: ctx
      })
    } catch (error) {
      if (error instanceof CancelledError || ctl.cancelled) throw error
      note(`Image generation failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (ctl.cancelled) throw new CancelledError()
    if (ctx?.repo !== WORKSPACE_TARGET) {
      try {
        const project = repo.getProject(task.projectId)
        await assertWorktree(repoRoot(project.path, task.repo), cwd, task.branch)
        await commitAll(cwd, `aide: generate images for ${task.title}`)
      } catch (error) {
        if (error instanceof CancelledError || ctl.cancelled) throw error
        note(`Image generation failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  const generated = savedPaths()
  const missing = requests.filter((r) => !generated.includes(r.path)).map((r) => r.path)
  note(`Generated images: ${generated.join(', ') || '(none)'}\nMissing images: ${missing.join(', ') || '(none)'}`)
  return generatedImagesBlock(requests, generated)
}

/** Creates a local repository (empty initial commit on main, no remote) and registers it on the project. */
async function createRepository(project: Project, path: string): Promise<void> {
  await prepareRepository(project.path, path)
  const fresh = repo.getProject(project.id)
  repo.updateProject(project.id, { settings: { ...fresh.settings, repos: scanRepos(project.path, repoScanDepth(fresh.settings)) } })
}

/** A repository that still holds only the empty initial commit made by aIDE. */
async function isFreshRepo(abs: string): Promise<boolean> {
  try {
    const count = (await git(abs, ['rev-list', '--count', 'HEAD'])).trim()
    if (count !== '1') return false
    const subject = (await git(abs, ['log', '-1', '--format=%s'])).trim()
    return subject === 'Initial commit' && !(await git(abs, ['ls-tree', '-r', '--name-only', 'HEAD'])).trim()
  } catch {
    return false
  }
}

function clipStatusAnswer(answer: string, maxChars = 300): string {
  const text = answer.replace(/\s+/g, ' ').trim()
  return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text
}

function finishWaiting(taskId: string, statusText: string, extra: Partial<Task> = {}): void {
  repo.updateTask(taskId, { column: 'review', runState: 'waiting', needsInputKind: null, statusText, ...extra })
}

const MAX_NEEDS_INPUT_CHARS = 20_000

function finishNeedsInput(taskId: string, question: string, kind: NeedsInputKind = 'question'): void {
  repo.updateTask(taskId, {
    column: 'in_progress',
    runState: 'needs_input',
    needsInputKind: kind,
    statusText: question.trim().slice(0, MAX_NEEDS_INPUT_CHARS)
  })
}

export function parsePlan(res: Pick<AgentResult, 'structured' | 'finalText'>): OrchestratorPlan {
  const s = (res.structured ?? tryJson(res.finalText)) as Partial<OrchestratorPlan> | null
  const question = typeof s?.question === 'string' ? s.question.trim() : ''
  if (question) return { tier: 'standard', workerIndex: -1, review: true, executor: 'worker', summary: '', instructions: '', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [], question }
  if (!s || typeof s.instructions !== 'string') {
    // Fall back to a standard worker with the raw orchestrator answer as the plan.
    return { tier: 'standard', workerIndex: -1, review: true, executor: 'worker', summary: 'Orchestrator returned no structured plan', instructions: res.finalText, acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [], question: '' }
  }
  const tier = TIERS.some((t) => t.id === s.tier) ? (s.tier as Tier) : 'standard'
  const targetFiles = parseFileAnchors(s.targetFiles)
  return { tier, workerIndex: Number(s.workerIndex ?? -1), review: s.review !== false, executor: s.executor === 'orchestrator' ? 'orchestrator' : 'worker', summary: s.summary ?? '', instructions: s.instructions, acceptanceCriteria: parseAcceptanceCriteria(s.acceptanceCriteria), verificationCommands: parseVerificationCommands(s.verificationCommands), targetFiles, referenceFiles: parseReferenceFiles(s.referenceFiles, undefined, targetFiles), images: parseImageRequests(s.images), question: '' }
}

export function parseReview(res: Pick<AgentResult, 'structured' | 'finalText'>): ReviewResult {
  let value = res.structured
  if (value == null) {
    try { value = JSON.parse(res.finalText) } catch { /* report contract below */ }
  }
  const s = value as Partial<ReviewResult> | null
  if (
    !s ||
    typeof s !== 'object' ||
    Array.isArray(s) ||
    (s.verdict !== 'approve' && s.verdict !== 'changes') ||
    typeof s.summary !== 'string' ||
    !Array.isArray(s.comments) ||
    s.comments.some((c) => typeof c !== 'string') ||
    (s.verdict === 'changes' && (!s.comments.length || s.comments.some((c) => !c.trim())))
  ) {
    throw new Error('Invalid review: expected verdict (approve|changes), string summary and string[] comments; changes requires actionable nonempty comments. Worker files and commits were kept. Retry review after correcting the reviewer output.')
  }
  return { verdict: s.verdict, summary: s.summary, comments: s.comments }
}

function tryJson(text: string): unknown {
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    return JSON.parse(m[0])
  } catch {
    return null
  }
}
