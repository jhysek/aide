import { existsSync } from 'node:fs'
import { TIERS, type AgentConfig, type AgentEvent, type AgentRole, type Task, type Tier } from '@shared/types'
import { fallbackAgent, isUsageLimitError } from '../agents/fallback'
import { getAdapter } from '../agents/registry'
import type { AgentProcess, AgentResult, AgentRunOptions } from '../agents/types'
import { commitAll, createWorktree, diffSummary, fullDiff, mergeMainIntoWorktree } from '../git/worktrees'
import * as repo from '../repo'
import { loadProjectContext, projectInstructions } from './context'
import { pickWorker } from './routing'
import { isBlankTitle } from './titleText'
import { ensureTitle, isTitlePending } from './titles'
import {
  conflictPrompt,
  fixPrompt,
  humanFeedbackPrompt,
  ORCHESTRATOR_SCHEMA,
  orchestratorPrompt,
  REVIEW_SCHEMA,
  reviewerPrompt,
  switchedProviderPrompt,
  workerPrompt,
  type OrchestratorPlan,
  type ReviewResult
} from './prompts'

class CancelledError extends Error {}

interface Control {
  cancelled: boolean
  current: AgentProcess | null
  /** Agents (`provider:model`) that hit their usage limit during this pipeline run. */
  exhausted: Set<string>
}

const active = new Map<string, Control>()

export function isRunning(taskId: string): boolean {
  return active.has(taskId)
}

export function cancelTask(taskId: string): void {
  const ctl = active.get(taskId)
  if (!ctl) return
  ctl.cancelled = true
  ctl.current?.cancel()
}

export function cancelAll(): void {
  for (const id of active.keys()) cancelTask(id)
}

const agentKey = (a: AgentConfig) => `${a.provider}:${a.model}`
const label = (a: AgentConfig) => a.label ?? a.model

function setStatus(taskId: string, statusText: string, extra: Partial<Task> = {}): Task {
  return repo.updateTask(taskId, { statusText, ...extra })
}

/**
 * Runs one agent, switching once to the analogous model on the other provider when the
 * usage limit is hit. Returns the agent that actually ran.
 */
async function runAgent(
  ctl: Control,
  task: Task,
  role: AgentRole,
  agent: AgentConfig,
  opts: Omit<AgentRunOptions, 'model'> & { note?: string; systemAppendFor?: (a: AgentConfig) => string }
): Promise<{ res: AgentResult; agent: AgentConfig }> {
  const switchTo = (to: AgentConfig, note: string): AgentConfig => {
    const prompt = opts.resumeSessionId ? switchedProviderPrompt(task, opts.prompt) : opts.prompt
    opts = {
      ...opts,
      prompt,
      systemAppend: opts.systemAppendFor ? opts.systemAppendFor(to) : opts.systemAppend,
      resumeSessionId: null, note: [opts.note, note].filter(Boolean).join('\n') }
    return to
  }
  const preFallback = ctl.exhausted.has(agentKey(agent)) ? fallbackAgent(agent) : null
  if (preFallback) {
    agent = switchTo(
      preFallback,
      `${label(agent)} is out of usage — using ${label(preFallback)} instead`
    )
  }
  const first = await runOnce(ctl, task, role, agent, opts)
  if (!first.res.isError || !isUsageLimitError(first.res)) return finish(first, role, agent)
  ctl.exhausted.add(agentKey(agent))
  const alt = fallbackAgent(agent)
  if (!alt || ctl.exhausted.has(agentKey(alt))) return finish(first, role, agent)
  const msg = `${label(agent)} hit its usage limit — switching to ${label(alt)}`
  repo.addRunEvent(first.runId, task.id, { type: 'system', text: msg })
  setStatus(task.id, `${roleTitle(role)} · ${msg}`.slice(0, 160))
  const next = switchTo(alt, `Continuing on ${label(alt)} after ${label(agent)} hit its usage limit`)
  const second = await runOnce(ctl, task, role, next, opts)
  if (second.res.isError && isUsageLimitError(second.res)) ctl.exhausted.add(agentKey(next))
  return finish(second, role, next, agent)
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
  opts: Omit<AgentRunOptions, 'model'> & { note?: string; systemAppendFor?: (a: AgentConfig) => string }
): Promise<{ res: AgentResult; runId: string }> {
  if (ctl.cancelled) throw new CancelledError()
  const run = repo.createRun({ taskId: task.id, role, provider: agent.provider, model: agent.model })
  const { note, systemAppendFor: _unused, ...agentOpts } = opts
  if (note) repo.addRunEvent(run.id, task.id, { type: 'system', text: note })
  const who = `${roleTitle(role)} · ${label(agent)}`
  let lastStatusAt = 0
  const prefixes = [opts.cwd + '/', opts.cwd.replace(/^\/private\//, '/') + '/']
  const relative = (s: string) => prefixes.reduce((acc, p) => acc.split(p).join(''), s)
  const onEvent = (raw: AgentEvent) => {
    const ev: AgentEvent = raw.type === 'tool' ? { ...raw, input: relative(raw.input) } : raw
    repo.addRunEvent(run.id, task.id, ev)
    if (ev.type === 'session') repo.updateRun(run.id, { cliSessionId: ev.sessionId })
    const now = Date.now()
    if (ev.type === 'tool' && now - lastStatusAt > 800) {
      lastStatusAt = now
      setStatus(task.id, `${who} · ${ev.name} ${ev.input}`.slice(0, 160))
    }
  }
  setStatus(task.id, `${who} is ${role === 'reviewer' ? 'reviewing' : role === 'orchestrator' ? 'planning' : 'working'}…`)
  const proc = getAdapter(agent.provider).run({ ...agentOpts, model: agent.model }, onEvent)
  ctl.current = proc
  const res = await proc.result
  ctl.current = null
  repo.updateRun(run.id, {
    status: res.cancelled ? 'cancelled' : res.isError ? 'failed' : 'succeeded',
    endedAt: Date.now(),
    exitCode: res.exitCode,
    cliSessionId: res.sessionId
  })
  if (res.cancelled || ctl.cancelled) throw new CancelledError()
  return { res, runId: run.id }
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
  /** Human feedback from the Review column: resume the last worker with it. */
  feedback?: string
  /** Absolute paths of images attached to the human feedback. */
  feedbackImages?: string[]
  /** Merge main into the worktree and resolve conflicts with the last worker. */
  resolveConflicts?: boolean
}

export function startTask(taskId: string, opts: StartOptions = {}): void {
  if (active.has(taskId)) return
  const ctl: Control = { cancelled: false, current: null, exhausted: new Set() }
  active.set(taskId, ctl)
  void runPipeline(ctl, taskId, opts).finally(() => active.delete(taskId))
}

async function runPipeline(ctl: Control, taskId: string, opts: StartOptions): Promise<void> {
  let task = repo.getTask(taskId)
  const project = repo.getProject(task.projectId)
  const { agents, maxReviewRounds } = project.settings

  const wasApplied = !!task.appliedCommit && !task.worktreePath

  try {
    task = repo.updateTask(taskId, {
      column: 'in_progress',
      runState: 'running',
      statusText: 'Preparing worktree…'
    })

    if (isTitlePending(taskId) || isBlankTitle(task.title)) {
      setStatus(taskId, 'Generating title…')
      await ensureTitle(taskId)
      task = repo.getTask(taskId)
    }

    if (!task.worktreePath || !existsSync(task.worktreePath)) {
      const wt = await createWorktree(project.path, task.id, task.title)
      task = repo.updateTask(taskId, { worktreePath: wt.path, branch: wt.branch })
    }
    const cwd = task.worktreePath!
    const images = [...task.attachments.map((a) => a.path), ...(opts.feedbackImages ?? [])].filter((p) => existsSync(p))
    const ctx = await loadProjectContext(project.path)
    const instructionsFor = (a: AgentConfig) => projectInstructions(a.provider, ctx, cwd)

    let worker: AgentConfig
    let prompt: string
    let sessionId: string | null = null

    const previous = lastWorker(taskId, agents.workers)
    if (opts.resolveConflicts) {
      setStatus(taskId, 'Merging main into the worktree…')
      const conflicts = await mergeMainIntoWorktree(project.path, cwd)
      if (!conflicts.length) {
        await commitAll(cwd, `aide: merge main into ${task.branch}`)
        finishWaiting(taskId, 'Main merged cleanly. Ready to apply.')
        return
      }
      const pick = previous ?? { worker: pickWorker(agents.workers, 'standard').worker, sessionId: null }
      worker = pick.worker
      sessionId = pick.sessionId
      prompt = conflictPrompt(conflicts)
    } else if (opts.feedback && previous) {
      worker = previous.worker
      sessionId = previous.sessionId
      prompt = humanFeedbackPrompt(task, opts.feedback, { applied: wasApplied, resumed: !!previous.sessionId }, opts.feedbackImages)
    } else if (opts.workerIndex !== undefined && agents.workers[opts.workerIndex]) {
      worker = agents.workers[opts.workerIndex]
      prompt = workerPrompt(task, null, opts.feedback, opts.feedbackImages)
    } else {
      const { res } = await runAgent(ctl, task, 'orchestrator', agents.orchestrator, {
        cwd,
        prompt: orchestratorPrompt(task, agents.workers, opts.feedback, opts.feedbackImages),
        images,
        systemAppend: instructionsFor(agents.orchestrator),
        systemAppendFor: instructionsFor,
        jsonSchema: ORCHESTRATOR_SCHEMA as unknown as Record<string, unknown>,
        readOnly: true
      })
      const plan = parsePlan(res)
      const pick = pickWorker(agents.workers, plan.tier, plan.workerIndex)
      worker = pick.worker
      repo.addRunEvent(repo.listRuns(taskId).at(-1)!.id, taskId, {
        type: 'system',
        text: `Plan: ${plan.summary}\nTier: ${plan.tier} → ${label(worker)}`
      })
      prompt = workerPrompt(task, plan, opts.feedback, opts.feedbackImages)
    }

    let fixes = 0
    for (;;) {
      const ran = await runAgent(ctl, task, 'worker', worker, {
        cwd,
        prompt,
        images,
        systemAppend: instructionsFor(worker),
        systemAppendFor: instructionsFor,
        resumeSessionId: sessionId,
        note: opts.feedback && fixes === 0 ? `You: ${opts.feedback}${opts.feedbackImages?.length ? `\n📎 ${opts.feedbackImages.length} image(s) attached` : ''}` : undefined
      })
      const res = ran.res
      if (agentKey(ran.agent) !== agentKey(worker)) sessionId = null
      worker = ran.agent
      sessionId = res.sessionId ?? sessionId
      await commitAll(cwd, `aide: ${task.title}${fixes ? ` (fix ${fixes})` : ''}`)

      const summary = await diffSummary(project.path, cwd)
      if (!summary.hasChanges) {
        finishWaiting(taskId, 'Worker finished without changing any files.')
        return
      }

      setStatus(taskId, `Reviewer · ${label(agents.reviewer)} is reviewing…`)
      const review = parseReview(
        (await runAgent(ctl, task, 'reviewer', agents.reviewer, {
          cwd,
          prompt: reviewerPrompt(task, await fullDiff(project.path, cwd), res.finalText, opts.feedback, wasApplied, opts.feedbackImages),
          images,
          systemAppend: instructionsFor(agents.reviewer),
        systemAppendFor: instructionsFor,
          jsonSchema: REVIEW_SCHEMA as unknown as Record<string, unknown>,
          readOnly: true
        })).res
      )
      if (review.verdict === 'approve') {
        finishWaiting(taskId, `Reviewer approved: ${review.summary}`.slice(0, 200))
        return
      }
      if (fixes >= maxReviewRounds) {
        finishWaiting(taskId, `Reviewer still requests changes after ${fixes} fix round(s). Your call.`)
        return
      }
      fixes++
      prompt = fixPrompt(review)
    }
  } catch (e) {
    if (e instanceof CancelledError || ctl.cancelled) {
      repo.updateTask(taskId, { runState: 'idle', statusText: 'Stopped' })
    } else {
      const message = e instanceof Error ? e.message : String(e)
      repo.updateTask(taskId, { runState: 'failed', statusText: message.slice(0, 300) })
    }
  }
}

function finishWaiting(taskId: string, statusText: string): void {
  repo.updateTask(taskId, { column: 'review', runState: 'waiting', statusText })
}

function parsePlan(res: AgentResult): OrchestratorPlan {
  const s = (res.structured ?? tryJson(res.finalText)) as Partial<OrchestratorPlan> | null
  if (!s || typeof s.instructions !== 'string') {
    // Fall back to a standard worker with the raw orchestrator answer as the plan.
    return { tier: 'standard', workerIndex: -1, summary: 'Orchestrator returned no structured plan', instructions: res.finalText }
  }
  const tier = TIERS.some((t) => t.id === s.tier) ? (s.tier as Tier) : 'standard'
  return { tier, workerIndex: Number(s.workerIndex ?? -1), summary: s.summary ?? '', instructions: s.instructions }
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
