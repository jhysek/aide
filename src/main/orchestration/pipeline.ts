import { resolveMcpForRun, mcpRunMessage } from '../mcp/inject'
import { existsSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { getRepoDescription } from '@shared/repoDescriptions'
import { TIERS, WORKSPACE_TARGET, repoScanDepth, type AgentConfig, type AgentEvent, type AgentRole, type ImageRequest, type Project, type Provider, type Task, type Tier } from '@shared/types'
import { classifyFallbackFailure, exhaustionKey, fallbackChain, isExhausted, modelExhaustionKey } from '../agents/fallback'
import { cachedQuotaExhausted } from '../agents/quota'
import { resolveWorkers } from '../agents/workers'
import { canUseOpenRouterModel, openRouterFallbacks } from '../openrouter/catalog'
import { getAdapter } from '../agents/registry'
import type { AgentProcess, AgentResult, AgentRunOptions } from '../agents/types'
import { copyAttachments } from '../attachments'
import { planMarkdown, readDocument, savePlan } from '../documents'
import { describeRepos, repoRoot, scanRepos, taskTargets } from '../git/repos'
import { assertWorktree, commitAll, createWorktree, diffSummary, fullDiff, git, isRepositoryRoot, mergeMainIntoWorktree, validateWorktree } from '../git/worktrees'
import { canonicalPath, projectPath } from '../git/paths'
import * as repo from '../repo'
import { DEFAULT_ACCOUNT_ID } from '@shared/subscriptions'
import { accountExists, activeAccountId } from '../subscriptions/store'
import { setKeepAwake } from '../sleepGuard'
import { loadProjectContext, projectInstructions, toolsInstructions } from './context'
import { buildProjectToolsContext, projectToolsEnabled, writeProjectToolsContext } from '../projectTools/snapshot'
import { projectToolsScript } from '../projectTools/script'
import { pickWorker } from './routing'
import { prepareRepository, RepositoryPreparationError } from './repositories'
import { isBlankTitle } from './titleText'
import { ensureTitle, isTitlePending } from './titles'
import { watchWorkspaceGit } from './workspace'
import {
  planPrompt,
  conflictPrompt,
  dispatchPrompt,
  dispatchSchema,
  fixPrompt,
  generatedImagesBlock,
  imageGeneratorPrompt,
  parseImageRequests,
  parseDispatch,
  extractQuestion,
  extractTaskRequests,
  humanFeedbackPrompt,
  ORCHESTRATOR_SCHEMA,
  orchestratorPrompt,
  REVIEW_SCHEMA,
  reviewerPrompt,
  steeringPrompt,
  switchedProviderPrompt,
  repoTaskDescription,
  workerPrompt,
  type DispatchPlan,
  type RepoContext,
  type RepoDescription,
  type PromptMode,
  type OrchestratorPlan,
  type ReviewResult
} from './prompts'

class CancelledError extends Error {}

interface Control {
  cancelled: boolean
  current: AgentProcess | null
  /** Providers (`claude`, `codex`, `gemini`) or OpenRouter models (`openrouter:model`) that hit limits or were unavailable during this pipeline run. */
  exhausted: Set<string>
  /** Steering messages from the user, waiting to be delivered to the worker. */
  steering: SteeringMessage[]
  /** The running worker was killed on purpose to deliver steering; not a cancellation. */
  interrupted: boolean
  currentRole: AgentRole | null
}

interface SteeringMessage {
  text: string
  images: string[]
}

const active = new Map<string, Control>()
const syncKeepAwake = () => setKeepAwake(active.size > 0)

export function isRunning(taskId: string): boolean {
  return active.has(taskId)
}

export function cancelTask(taskId: string): void {
  const ctl = active.get(taskId)
  if (!ctl) return
  ctl.cancelled = true
  ctl.current?.cancel()
}

/**
 * Sends the user's guidance to a running task. A running worker is interrupted (its session
 * is resumed with the message); orchestrator and reviewer finish first and the worker gets the
 * message on its next turn. Returns false when the task is not running.
 */
export function steerTask(taskId: string, text: string, images: string[] = []): boolean {
  const ctl = active.get(taskId)
  if (!ctl || ctl.cancelled) return false
  ctl.steering.push({ text, images })
  const lastRun = repo.listRuns(taskId).at(-1)
  if (lastRun) {
    repo.addRunEvent(lastRun.id, taskId, {
      type: 'system',
      text: `You (steering): ${text}${images.length ? `\n📎 ${images.length} image(s) attached` : ''}`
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
/** Antigravity CLI (`agy`) does not support per-run MCP injection, so Gemini falls back to inline project context. */
const supportsProjectTools = (provider: Provider) => provider !== 'gemini'

function setStatus(taskId: string, statusText: string, extra: Partial<Task> = {}): Task {
  return repo.updateTask(taskId, { statusText, ...extra })
}

/** Pipeline-only run options; stripped before the adapter sees them. */
type RunOpts = Omit<AgentRunOptions, 'model'> & {
  note?: string
  /** Rebuilds the role prompt when fallback switches between project-tools and inline modes. */
  promptFor?: (mode: PromptMode) => string
  systemAppendFor?: (a: AgentConfig) => string
  /** Whether the project's built-in `aide_project` tools setting is enabled for this run. */
  projectTools?: boolean
  repoCtx?: RepoContext | null
  repoDesc?: RepoDescription | null
  /** The orchestrator plan the run follows; served by the project tools' task_details. */
  planInstructions?: string
  /** `tools`: attach the built-in aide_project MCP server (the prompt was built for it). */
  promptMode?: PromptMode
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
): Promise<{ res: AgentResult; agent: AgentConfig; interrupted?: boolean }> {
  const switchTo = (to: AgentConfig, note: string): AgentConfig => {
    const projectTools = opts.projectTools ?? !!opts.promptMode?.tools
    const toTools = projectTools && supportsProjectTools(to.provider)
    const toMode = opts.promptMode ? { ...opts.promptMode, tools: toTools } : opts.promptMode
    const basePrompt = opts.promptFor ? opts.promptFor(toMode ?? {}) : opts.prompt
    const prompt = opts.resumeSessionId ? switchedProviderPrompt(task, basePrompt, opts.repoCtx, opts.repoDesc, toMode) : basePrompt
    opts = {
      ...opts,
      prompt,
      promptMode: toMode,
      skipProjectDocs: toTools ? true : undefined,
      systemAppend: opts.systemAppendFor ? opts.systemAppendFor(to) : opts.systemAppend,
      resumeSessionId: null, accountId: undefined, note: [opts.note, note].filter(Boolean).join('\n') }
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
  const workers = resolveWorkers(repo.getProject(task.projectId).settings.agents.workers)
  const chain = fallbackChain(agent, role, (tier) => openRouterFallbacks(tier, orReq), {
    workers,
    canUseOpenRouter: (model) => canUseOpenRouterModel(model, orReq)
  })
  const describe = (a: AgentConfig) => a.provider === 'openrouter' ? `${label(a)} (OpenRouter${a.tier ? `, ${a.tier}` : ''})` : label(a)
  const original = agent
  let idx = 0
  const nextIndex = (from: number) => { let i = from; while (i < chain.length && isExhausted(ctl.exhausted, chain[i])) i++; return i }
  // Skip providers whose cached usage already shows a full window; if that leaves nothing, run the original anyway.
  const quotaFull = await cachedQuotaExhausted()
  const proactive = quotaFull.filter((p) => !ctl.exhausted.has(p))
  const blocked = (a: AgentConfig) => isExhausted(ctl.exhausted, a) || proactive.includes(exhaustionKey(a))
  let start = 0
  while (start < chain.length && blocked(chain[start])) start++
  if (start >= chain.length) start = 0
  else for (const p of proactive) ctl.exhausted.add(p)
  if (start > 0) {
    idx = start
    agent = switchTo(chain[idx], `${label(original)} is out of usage — using ${describe(chain[idx])} instead`)
  }
  for (;;) {
    const r = await runOnce(ctl, task, role, agent, opts)
    if (r.interrupted) return { res: r.res, agent, interrupted: true }
    const failure = r.res.isError ? classifyFallbackFailure(r.res) : null
    if (!failure) return finish(r, role, agent, agent === original ? undefined : original)
    ctl.exhausted.add(failure.scope === 'model' ? modelExhaustionKey(agent) : exhaustionKey(agent))
    const n = nextIndex(idx + 1)
    if (n >= chain.length) return finish(r, role, agent, agent === original ? undefined : original)
    const alt = chain[n]
    const reason = failure.reason
    const msg = `${label(agent)} ${reason} — switching to ${describe(alt)}`
    repo.addRunEvent(r.runId, task.id, { type: 'system', text: msg })
    setStatus(task.id, `${roleTitle(role)} · ${msg}`.slice(0, 160))
    const prev = agent
    agent = switchTo(alt, `Continuing on ${describe(alt)} after ${label(prev)} ${reason}`)
    idx = n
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

/** Runs one agent once, records its run and events, and throws when it is cancelled. */
async function runOnce(
  ctl: Control,
  task: Task,
  role: AgentRole,
  agent: AgentConfig,
  opts: RunOpts
): Promise<{ res: AgentResult; runId: string; interrupted?: boolean }> {
  if (ctl.cancelled) throw new CancelledError()
  const run = repo.createRun({ taskId: task.id, role, provider: agent.provider, model: agent.model })
  const { note, promptFor: _p, systemAppendFor: _unused, projectTools: _pt, repoCtx: _ctx, repoDesc: _desc, planInstructions, promptMode, ...agentOpts } = opts
  // New sessions use the active account; resumed ones keep the account runAgent resolved.
  const accountId = agent.provider === 'openrouter' ? null : (agentOpts.resumeSessionId && agentOpts.accountId) || activeAccountId(agent.provider)
  repo.setRunAccount(run.id, accountId)
  if (note) repo.addRunEvent(run.id, task.id, { type: 'system', text: note })
  if (role === 'imageGenerator' && agent.provider === 'claude') {
    repo.addRunEvent(run.id, task.id, { type: 'system', text: `${label(agent)} uses Claude Code, which has no native bitmap generation. If no image generation tool is available, images will be reported as missing.` })
  }
  if (role === 'imageGenerator' && agent.provider === 'openrouter') {
    repo.addRunEvent(run.id, task.id, { type: 'system', text: `${label(agent)} runs on OpenRouter through Codex, which does not support native image generation. Requested images will be reported as missing.` })
  }
  const planning = task.mode === 'plan' && role === 'orchestrator'
  const who = `${planning ? 'Planner' : roleTitle(role)} · ${label(agent)}`
  let lastStatusAt = 0
  let capturedSession: string | null = null
  const prefixes = [opts.cwd + '/', opts.cwd.replace(/^\/private\//, '/') + '/']
  const relative = (s: string) => prefixes.reduce((acc, p) => acc.split(p).join(''), s)
  const onEvent = (raw: AgentEvent) => {
    const ev: AgentEvent = raw.type === 'tool' ? { ...raw, input: relative(raw.input) } : raw
    repo.addRunEvent(run.id, task.id, ev)
    if (ev.type === 'session') capturedSession = ev.sessionId
    if (ev.type === 'session') repo.updateRun(run.id, { cliSessionId: ev.sessionId })
    const now = Date.now()
    if (ev.type === 'tool' && now - lastStatusAt > 800) {
      lastStatusAt = now
      setStatus(task.id, `${who} · ${ev.name} ${ev.input}`.slice(0, 160))
    }
  }
  setStatus(task.id, `${who} is ${planning ? 'writing the plan' : role === 'imageGenerator' ? 'generating images' : role === 'reviewer' ? 'reviewing' : role === 'orchestrator' ? 'planning' : 'working'}…`)
  const root = repo.getProject(task.projectId).path
  const checkWorkspaceGit = opts.cwd === root ? watchWorkspaceGit(root) : () => null
  let toolsContext: { file: string; cleanup: () => void } | null = null
  try {
    // Resumed sessions get the server too, always from a fresh snapshot.
    const script = promptMode?.tools && supportsProjectTools(agent.provider) ? projectToolsScript() : null
    if (script) {
      try {
        toolsContext = writeProjectToolsContext(await projectToolsSnapshot(task, opts.cwd, planInstructions))
      } catch (error) {
        onEvent({ type: 'system', text: `Built-in project tools unavailable for this run: ${error instanceof Error ? error.message : String(error)}` })
      }
    }
    const mcp = await resolveMcpForRun({ projectId: task.projectId, readOnly: !!opts.readOnly, provider: agent.provider, ...(toolsContext && script ? { projectTools: { file: toolsContext.file, script } } : {}) })
    if (ctl.cancelled) throw new CancelledError()
    const mcpMessage = mcpRunMessage(mcp)
    if (mcpMessage) onEvent({ type: 'system', text: mcpMessage })
    const proc = getAdapter(agent.provider).run({ ...agentOpts, ...(accountId ? { accountId } : {}), model: agent.model, ...(mcp.servers.length ? { mcpServers: mcp.servers } : {}) }, onEvent)
    ctl.current = proc
    ctl.currentRole = role
    const res = await proc.result
    ctl.current = null
    ctl.currentRole = null
    const interrupted = res.cancelled && ctl.interrupted && !ctl.cancelled
    ctl.interrupted = false
    repo.updateRun(run.id, {
      status: res.cancelled || ctl.cancelled ? 'cancelled' : res.isError ? 'failed' : 'succeeded',
      endedAt: Date.now(),
      exitCode: res.exitCode,
      cliSessionId: res.sessionId ?? capturedSession
    })
    if (interrupted) return { res: { ...res, sessionId: res.sessionId ?? capturedSession }, runId: run.id, interrupted: true }
    if (res.cancelled || ctl.cancelled) throw new CancelledError()
    return { res, runId: run.id }
  } catch (error) {
    // A rejected CLI process must not leave a running image phase behind as the worker continues.
    repo.updateRun(run.id, { status: ctl.cancelled || error instanceof CancelledError ? 'cancelled' : 'failed', endedAt: Date.now() })
    throw error
  } finally {
    toolsContext?.cleanup()
    ctl.current = null
    ctl.currentRole = null
    const warning = checkWorkspaceGit()
    if (warning) repo.addRunEvent(run.id, task.id, { type: 'system', text: warning })
  }
}

/** The project tools' view of one run. The task is re-read so a just-chosen repository is current. */
async function projectToolsSnapshot(task: Task, cwd: string, planInstructions?: string) {
  let fresh = task
  try { fresh = repo.getTask(task.id) } catch { /* keep the caller's copy */ }
  const project = repo.getProject(task.projectId)
  const target = fresh.repo || null
  // A run in the project folder (dispatch, planning) has no repository checkout of its own.
  const currentRepo = cwd === project.path && target !== '.' && target !== WORKSPACE_TARGET ? null : target
  return buildProjectToolsContext(project, { cwd, currentRepo, task: fresh, planInstructions })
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
  /** Human follow-up prompt: the orchestrator plans it first, then a worker runs it (resuming the last session if the same worker is picked). */
  feedback?: string
  /** Absolute paths of images attached to the human feedback. */
  feedbackImages?: string[]
  /** Merge main into the worktree and resolve conflicts with the last worker. */
  resolveConflicts?: boolean
}

export function startTask(taskId: string, opts: StartOptions = {}): void {
  if (active.has(taskId)) return
  const ctl: Control = { cancelled: false, current: null, exhausted: new Set(), steering: [], interrupted: false, currentRole: null }
  active.set(taskId, ctl)
  syncKeepAwake()
  void runPipeline(ctl, taskId, opts).finally(() => {
    active.delete(taskId)
    syncKeepAwake()
    // A steering message that arrived as the pipeline ended starts a follow-up instead of being lost.
    if (!ctl.cancelled && ctl.steering.length) {
      const left = ctl.steering
      startTask(taskId, {
        feedback: left.map((m) => m.text).join('\n\n'),
        feedbackImages: left.flatMap((m) => m.images)
      })
    }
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
      for (const child of children) if (child.column === 'in_progress' && child.runState !== 'needs_input') startTask(child.id)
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

    const images = [...task.attachments.map((a) => a.path), ...(opts.feedbackImages ?? [])].filter((p) => existsSync(p))

    if (task.mode === 'plan') {
      await runPlanPipeline(ctl, task, project, opts, images)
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
        visibleRepos = targets.kind === 'multi' ? targets.repos : []
        const result = await dispatchTask(ctl, task, project, visibleRepos, images, opts, previousFailure)
        if ('needsInput' in result) {
          finishNeedsInput(taskId, result.needsInput)
          return
        }
        if (result.split) return
        task = result.task
        dispatched = result.plan
        createdRepo = result.created
      }
    }

    const isWorkspace = task.repo === WORKSPACE_TARGET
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
    const repoCtx: RepoContext | null = isWorkspace
      ? { repo: WORKSPACE_TARGET, branch: null, others: [...new Set([...scanRepos(project.path, repoScanDepth(project.settings)), ...(project.settings.hiddenRepos ?? [])])] }
      : task.repo && task.repo !== '.'
      ? { repo: task.repo, branch: task.branch, others: visibleRepos.filter((r) => r !== task.repo), isNew: createdRepo || (await isFreshRepo(repoPath)) }
      : null
    const repoDesc = { repo: task.repo || '.', text: getRepoDescription(project.settings.repoDescriptions, task.repo || '.') }
    const ctx = await loadProjectContext(repoPath)
    const workspace = repoPath !== project.path ? await loadProjectContext(project.path) : null
    // With the built-in project tools, instruction files are read on demand, never inlined.
    const tools = projectToolsEnabled(project)
    const instructionsFor = (a: AgentConfig) =>
      tools && supportsProjectTools(a.provider)
        ? toolsInstructions((workspace ?? ctx).isGitRepo)
        : projectInstructions(a.provider, ctx, cwd, workspace)
    const toolOptsFor = (a: AgentConfig, promptOrFor: string | ((m: PromptMode) => string)) => {
      const t = tools && supportsProjectTools(a.provider)
      const m: PromptMode = { tools: t }
      return {
        prompt: typeof promptOrFor === 'function' ? promptOrFor(m) : promptOrFor,
        ...(typeof promptOrFor === 'function' ? { promptFor: promptOrFor } : {}),
        projectTools: tools,
        promptMode: m,
        webSearch: true,
        ...(t ? { skipProjectDocs: true } : {}),
        systemAppend: instructionsFor(a),
        systemAppendFor: instructionsFor
      }
    }

    let worker: AgentConfig
    let promptFor: ((m: PromptMode) => string) | undefined
    let prompt = ''
    let sessionId: string | null = null
    let imageRequests: ImageRequest[] = []
    let planInstructions: string | undefined

    const previous = lastWorker(taskId, workers)
    // A follow-up prompt is planned by the orchestrator first; only conflict resolution goes straight to a worker.
    const isFollowUp = !!(opts.feedback || opts.feedbackImages?.length) && !opts.resolveConflicts
    // Answering a worker's own question is not a new prompt: resume that worker directly.
    const answersWorker = isFollowUp && !!previous && wasNeedsInput && repo.listRuns(taskId).at(-1)?.role === 'worker'
    // The orchestrator frames a follow-up only when earlier work exists; an answer to its first-planning question is the whole task.
    const hasEarlierWork = !!previous || wasApplied
    const feedbackNote = opts.feedback ? `You: ${opts.feedback}${opts.feedbackImages?.length ? `\n📎 ${opts.feedbackImages.length} image(s) attached` : ''}` : undefined
    let noteShown = false
    if (opts.resolveConflicts && !isWorkspace) {
      setStatus(taskId, 'Merging main into the worktree…')
      const conflicts = await mergeMainIntoWorktree(repoPath, cwd)
      if (!conflicts.length) {
        await commitAll(cwd, `aide: merge main into ${task.branch}`)
        finishWaiting(taskId, 'Main merged cleanly. Ready to apply.')
        return
      }
      const pick = previous ?? { worker: pickWorker(workers, 'standard').worker, sessionId: null }
      worker = pick.worker
      sessionId = pick.sessionId
      prompt = conflictPrompt(conflicts)
    } else if (answersWorker && previous && !dispatched) {
      worker = previous.worker
      sessionId = previous.sessionId
      promptFor = (m) => humanFeedbackPrompt(task, opts.feedback ?? '', { applied: wasApplied, resumed: !!previous.sessionId }, opts.feedbackImages, repoCtx, repoDesc, null, m)
    } else if (dispatched) {
      worker = pickWorker(workers, dispatched.tier, dispatched.workerIndex).worker
      promptFor = (m) => workerPrompt(task, dispatched, opts.feedback, opts.feedbackImages, repoCtx, repoDesc, m)
      imageRequests = dispatched.images
      planInstructions = dispatched.instructions
    } else if (opts.workerIndex !== undefined && !isFollowUp && workers[opts.workerIndex]) {
      worker = workers[opts.workerIndex]
      promptFor = (m) => workerPrompt(task, null, opts.feedback, opts.feedbackImages, repoCtx, repoDesc, m)
      imageRequests = parseImageRequests(opts.imageRequests)
    } else {
      const orchPromptFor = (m: PromptMode) =>
        orchestratorPrompt(task, workers, opts.feedback, opts.feedbackImages, repoDesc, isFollowUp && hasEarlierWork ? { applied: wasApplied } : undefined, m)
      const { res } = await runAgent(ctl, task, 'orchestrator', agents.orchestrator, {
        cwd,
        ...toolOptsFor(agents.orchestrator, orchPromptFor),
        images,
        note: isFollowUp ? feedbackNote : undefined,
        jsonSchema: ORCHESTRATOR_SCHEMA as unknown as Record<string, unknown>,
        readOnly: true
      })
      const plan = parsePlan(res)
      if (plan.question) {
        repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, { type: 'system', text: `Question for you: ${plan.question}` })
        // Keep the pending follow-up visible: the answer is built from this text and would otherwise lose the request.
        const pending = isFollowUp && hasEarlierWork && opts.feedback ? `\n\nFollow-up request: ${opts.feedback.slice(0, Math.max(0, 900 - plan.question.length))}` : ''
        finishNeedsInput(taskId, `${plan.question}${pending}`)
        return
      }
      const pick = pickWorker(workers, plan.tier, plan.workerIndex)
      worker = pick.worker
      repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, {
        type: 'system',
        text: `Plan: ${plan.summary}\nTier: ${plan.tier} → ${label(worker)}`
      })
      if (isFollowUp) noteShown = true
      if (isFollowUp && previous) {
        if (previous.sessionId && agentKey(previous.worker) === agentKey(worker)) sessionId = previous.sessionId
        const resumed = !!sessionId
        promptFor = (m) => humanFeedbackPrompt(task, opts.feedback ?? '', { applied: wasApplied, resumed }, opts.feedbackImages, repoCtx, repoDesc, plan, m)
      } else {
        promptFor = (m) => workerPrompt(task, plan, opts.feedback, opts.feedbackImages, repoCtx, repoDesc, m)
      }
      imageRequests = plan.images
      planInstructions = plan.instructions
    }

    let generatedSuffix = ''
    if (imageRequests.length && !opts.resolveConflicts) {
      const imgTools = tools && supportsProjectTools(agents.imageGenerator.provider)
      generatedSuffix = await generateImages(ctl, task, agents.imageGenerator, cwd, imageRequests, repoCtx, instructionsFor, { tools: imgTools }, tools)
    }

    const takeSteering = (): string => {
      const msgs = ctl.steering.splice(0)
      images.push(...msgs.flatMap((m) => m.images).filter((p) => existsSync(p)))
      return steeringPrompt(msgs)
    }
    // Guidance sent during planning or image generation goes into the first worker prompt.
    const initialSteering = ctl.steering.length ? `\n\n${takeSteering()}` : ''
    const basePromptFor = promptFor
    let workerPromptFor = basePromptFor
      ? (m: PromptMode) => `${basePromptFor(m)}${generatedSuffix}${initialSteering}`
      : undefined
    if (!workerPromptFor) prompt = `${prompt}${generatedSuffix}${initialSteering}`

    let fixes = 0
    for (;;) {
      if (!isWorkspace) await assertWorktree(repoPath, cwd, task.branch)
      const ran = await runAgent(ctl, task, 'worker', worker, {
        cwd,
        ...toolOptsFor(worker, workerPromptFor ?? prompt),
        images,
        planInstructions,
        resumeSessionId: sessionId,
        repoCtx,
        repoDesc,
        note: fixes === 0 && !noteShown ? feedbackNote : undefined
      })
      const res = ran.res
      if (agentKey(ran.agent) !== agentKey(worker)) sessionId = null
      worker = ran.agent
      sessionId = res.sessionId ?? sessionId
      if (!isWorkspace) {
        await assertWorktree(repoPath, cwd, task.branch)
        await commitAll(cwd, `aide: ${task.title}${fixes ? ` (fix ${fixes})` : ''}`)
      }

      if (ran.interrupted || ctl.steering.length) {
        workerPromptFor = undefined
        prompt = takeSteering()
        continue
      }

      const question = extractQuestion(res.finalText)
      if (question) {
        finishNeedsInput(taskId, question)
        return
      }

      const summary = isWorkspace ? null : await diffSummary(repoPath, cwd)
      if (summary && !summary.hasChanges) {
        finishWaiting(taskId, 'Worker finished without changing any files.')
        return
      }

      setStatus(taskId, `Reviewer · ${label(agents.reviewer)} is reviewing…`)
      const diff = isWorkspace ? 'Workspace changes are already in place. Read the files directly; no git diff is available.' : await fullDiff(repoPath, cwd)
      const revPromptFor = (m: PromptMode) =>
        reviewerPrompt(task, diff, res.finalText, opts.feedback, wasApplied, opts.feedbackImages, repoCtx, repoDesc, m)
      const review = parseReview(
        (await runAgent(ctl, task, 'reviewer', agents.reviewer, {
          cwd,
          ...toolOptsFor(agents.reviewer, revPromptFor),
          images,
          planInstructions,
          jsonSchema: REVIEW_SCHEMA as unknown as Record<string, unknown>,
          readOnly: true
        })).res
      )
      if (ctl.steering.length) {
        const changes = review.verdict === 'changes' && fixes < maxReviewRounds
        if (changes) fixes++
        workerPromptFor = undefined
        prompt = `${changes ? `${fixPrompt(review)}\n\n` : ''}${takeSteering()}`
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
      workerPromptFor = undefined
      prompt = fixPrompt(review)
    }
  } catch (e) {
    if (e instanceof CancelledError || ctl.cancelled) {
      repo.updateTask(taskId, { runState: 'idle', statusText: 'Stopped' })
    } else {
      const message = e instanceof Error ? e.message : String(e)
      repo.updateTask(taskId, { runState: 'failed', statusText: message.slice(0, 1000) })
    }
  }
}

/** Planning stays in the project folder and never enters the implementation pipeline. */
async function runPlanPipeline(ctl: Control, task: Task, project: Project, opts: StartOptions, images: string[]): Promise<void> {
  const ctx = await loadProjectContext(project.path, { withRepos: true, scanDepth: repoScanDepth(project.settings) })
  const repos = (ctx.repos ?? []).filter((path) => !(project.settings.hiddenRepos ?? []).includes(path))
  const tools = projectToolsEnabled(project)
  const instructionsFor = (a: AgentConfig) =>
    tools && supportsProjectTools(a.provider) ? toolsInstructions(ctx.isGitRepo) : projectInstructions(a.provider, ctx, project.path)
  let existingPlan: string | undefined
  if (task.documentPath) {
    try { existingPlan = readDocument(project, task.documentPath, [task]) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const revising = existingPlan !== undefined
  let feedback = opts.feedback
  let feedbackImages = opts.feedbackImages ?? []
  let planner = project.settings.agents.orchestrator
  for (;;) {
    const steering = ctl.steering.splice(0)
    if (steering.length) {
      feedback = [feedback, ...steering.map((m) => m.text)].filter(Boolean).join('\n\n')
      feedbackImages = [...feedbackImages, ...steering.flatMap((m) => m.images)]
      images.push(...steering.flatMap((m) => m.images).filter((p) => existsSync(p)))
    }
    const planTools = tools && supportsProjectTools(planner.provider)
    const planPromptFor = (m: PromptMode) =>
      planPrompt(task, { repos, repoDescriptions: project.settings.repoDescriptions, existingPlan, documentPath: task.documentPath, revising, createdTasks: repo.listTasks(task.projectId).filter((t) => t.parentId === task.id).map((t) => t.title), feedback, feedbackImages, tools: !!m.tools })
    const ran = await runAgent(ctl, task, 'orchestrator', planner, {
      cwd: project.path,
      prompt: planPromptFor({ tools: planTools }),
      promptFor: planPromptFor,
      images,
      readOnly: true,
      webSearch: true,
      projectTools: tools,
      promptMode: { tools: planTools },
      ...(planTools ? { skipProjectDocs: true } : {}),
      systemAppend: instructionsFor(planner),
      systemAppendFor: instructionsFor,
      note: feedback ? `You: ${feedback}` : undefined
    })
    planner = ran.agent
    const question = extractQuestion(ran.res.finalText)
    if (question && !ctl.steering.length) {
      const pending = feedback ? `\n\nPlan revision request: ${feedback}` : ''
      finishNeedsInput(task.id, `${question}${pending}`)
      return
    }
    if (ctl.steering.length) {
      if (!question) {
        try { existingPlan = planMarkdown(extractTaskRequests(ran.res.finalText).markdown) } catch { /* Keep the previous plan when an intermediate reply is empty. */ }
      }
      continue
    }
    if (ctl.cancelled) throw new CancelledError()
    const requests = extractTaskRequests(ran.res.finalText)
    const documentPath = savePlan(project, task, requests.markdown)
    if (ctl.cancelled) throw new CancelledError()
    const created = requests.tasks?.length
      ? repo.createTasks(requests.tasks.map((t) => ({ ...t, projectId: task.projectId, mode: 'implement' as const, parentId: task.id })))
      : []
    const text = `Plan saved to ${documentPath}${created.length ? ` · Created ${created.length} task${created.length === 1 ? '' : 's'}` : ''}`
    repo.updateTask(task.id, { documentPath, column: 'done', runState: 'idle', statusText: text })
    const runId = repo.listRuns(task.id).at(-1)!.id
    repo.addRunEvent(runId, task.id, { type: 'system', text })
    if (created.length) repo.addRunEvent(runId, task.id, { type: 'system', text: `Created tasks:\n${created.map((t) => `- ${t.title}`).join('\n')}` })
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
  opts: StartOptions,
  previousFailure: string | null
): Promise<{ needsInput: string } | { split: true } | { split: false; task: Task; plan: OrchestratorPlan; created: boolean }> {
  const { agents } = project.settings
  const workers = resolveWorkers(agents.workers)
  let plan = task.dispatchPlan
  if (plan && (opts.feedback?.trim() || opts.feedbackImages?.length)) {
    repo.updateTask(task.id, { dispatchPlan: null })
    plan = null
  }
  if (!plan) {
    const rootCtx = await loadProjectContext(project.path)
    const tools = projectToolsEnabled(project)
    const dispatchTools = tools && supportsProjectTools(agents.orchestrator.provider)
    const instructionsFor = (a: AgentConfig) =>
      tools && supportsProjectTools(a.provider) ? toolsInstructions(rootCtx.isGitRepo) : projectInstructions(a.provider, rootCtx, project.path)
    const overviews = await describeRepos(project.path, repos)
    const dispatchPromptFor = (m: PromptMode) =>
      dispatchPrompt(task, overviews, workers, [previousFailure, opts.feedback].filter(Boolean).join('\n\n'), opts.feedbackImages, project.settings.repoDescriptions, m)
    setStatus(task.id, `Orchestrator · ${label(agents.orchestrator)} is choosing repositories…`)
    const { res } = await runAgent(ctl, task, 'orchestrator', agents.orchestrator, {
      cwd: project.path,
      prompt: dispatchPromptFor({ tools: dispatchTools }),
      promptFor: dispatchPromptFor,
      images,
      webSearch: true,
      projectTools: tools,
      promptMode: { tools: dispatchTools },
      ...(dispatchTools ? { skipProjectDocs: true } : {}),
      systemAppend: instructionsFor(agents.orchestrator),
      systemAppendFor: instructionsFor,
      jsonSchema: dispatchSchema(),
      readOnly: true
    })
    plan = parseDispatch(res, repos, { projectPath: project.path, hidden: project.settings.hiddenRepos ?? [] })
    if (!plan.question && plan.assignments.length) repo.updateTask(task.id, { dispatchPlan: plan })
  }
  const runId = repo.listRuns(task.id).at(-1)?.id
  const note = (text: string) => { if (runId) repo.addRunEvent(runId, task.id, { type: 'system', text }) }
  if (plan.question) {
    note(`Question for you: ${plan.question}`)
    return { needsInput: plan.question }
  }
  if (!plan.assignments.length) {
    throw new Error(`Dispatch repository failed in ${project.path}: orchestrator did not pick any repository for this task (and did not create a new one)${plan.summary ? `: ${plan.summary}` : ''}`)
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
    `${a.repo}${a.newRepo ? ' (new)' : ''}: ${a.summary || a.title} (tier: ${a.tier} → ${label(worker)})`

  if (plan.assignments.length === 1) {
    const a = plan.assignments[0]
    const worker = pickWorker(workers, a.tier, a.workerIndex).worker
    note(`Plan: ${plan.summary}\nRepository ${describe(a, worker)}`)
    return {
      split: false,
      task: repo.updateTask(task.id, { repo: a.repo, dispatchPlan: null }),
      plan: { tier: a.tier, workerIndex: a.workerIndex, summary: a.summary, instructions: a.instructions, images: parseImageRequests(a.images), question: '' },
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
      parentId: task.id
    }
  })
  const children = repo.splitTask(task.id, inputs, `Split into ${inputs.length} repository tasks: ${plan.assignments.map((a) => `${a.repo}${a.newRepo ? ' (new)' : ''}`).join(', ')}`.slice(0, 300))
  note(`Plan: ${plan.summary}\nSplit into ${children.length} tasks, one per repository:\n${lines.join('\n')}`)
  // The workers run side by side, each in its own repo worktree.
  for (const [i, c] of children.entries()) {
    if (task.attachments.length) repo.updateTask(c.id, { attachments: copyAttachments(c.id, task.attachments) })
    const a = plan.assignments[i]
    startTask(c.id, { workerIndex: pickWorker(workers, a.tier, a.workerIndex).index, imageRequests: parseImageRequests(a.images) })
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
  instructionsFor: (a: AgentConfig) => string,
  mode: PromptMode = {},
  projectTools = !!mode.tools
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
      await runAgent(ctl, task, 'imageGenerator', agent, {
        cwd,
        prompt: imageGeneratorPrompt(task, pending, ctx),
        systemAppend: instructionsFor(agent),
        systemAppendFor: instructionsFor,
        readOnly: false,
        imageGeneration: true,
        projectTools,
        promptMode: mode,
        ...(mode.tools ? { skipProjectDocs: true } : {})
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

function finishWaiting(taskId: string, statusText: string): void {
  repo.updateTask(taskId, { column: 'review', runState: 'waiting', statusText })
}

function finishNeedsInput(taskId: string, question: string): void {
  repo.updateTask(taskId, { column: 'in_progress', runState: 'needs_input', statusText: question.slice(0, 1000) })
}

export function parsePlan(res: Pick<AgentResult, 'structured' | 'finalText'>): OrchestratorPlan {
  const s = (res.structured ?? tryJson(res.finalText)) as Partial<OrchestratorPlan> | null
  const question = typeof s?.question === 'string' ? s.question.trim() : ''
  if (question) return { tier: 'standard', workerIndex: -1, summary: '', instructions: '', images: [], question }
  if (!s || typeof s.instructions !== 'string') {
    // Fall back to a standard worker with the raw orchestrator answer as the plan.
    return { tier: 'standard', workerIndex: -1, summary: 'Orchestrator returned no structured plan', instructions: res.finalText, images: [], question: '' }
  }
  const tier = TIERS.some((t) => t.id === s.tier) ? (s.tier as Tier) : 'standard'
  return { tier, workerIndex: Number(s.workerIndex ?? -1), summary: s.summary ?? '', instructions: s.instructions, images: parseImageRequests(s.images), question: '' }
}

function parseReview(res: AgentResult): ReviewResult {
  const s = (res.structured ?? tryJson(res.finalText)) as Partial<ReviewResult> | null
  if (!s || (s.verdict !== 'approve' && s.verdict !== 'changes')) {
    return { verdict: 'approve', summary: res.finalText.slice(0, 300) || 'No structured review', comments: [] }
  }
  return { verdict: s.verdict, summary: s.summary ?? '', comments: Array.isArray(s.comments) ? s.comments.map(String) : [] }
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
