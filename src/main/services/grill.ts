/** "Grill me": a stateless, read-only interview that sharpens a task before work starts. Never writes to a task. */
import { existsSync } from 'node:fs'
import type { WebContents } from 'electron'
import type { GrillRequest, GrillStep } from '@shared/grill'
import { openRouterIssues } from '@shared/openrouter'
import { roleFallbackOpenRouterTier } from '@shared/fallback'
import { isImageAttachment, type AgentConfig, type Project, type TaskAttachment } from '@shared/types'
import { classifyFallbackFailure, createExhaustionTracker, fallbackChain, nextFallbackIndex, nextUsableIndex, recordFallbackFailure } from '../agents/fallback'
import { GrillIsolationError } from '../agents/grillIsolation'
import { cachedQuotaExhausted } from '../agents/quota'
import { getAdapter } from '../agents/registry'
import type { AgentProcess, AgentResult } from '../agents/types'
import { resolveWorkers } from '../agents/workers'
import { removeTaskAttachments, saveAttachments } from '../attachments'
import { canUseOpenRouterModel, modelMetadata, openRouterFallbacks } from '../openrouter/catalog'
import { loadProjectContext, projectInstructions } from '../orchestration/context'
import { GRILL_SCHEMA, grillPrompt, parseGrillStep } from '../orchestration/grillPrompt'
import { resolveLaunchPolicy } from '../orchestration/runContext'
import { WORKSPACE_RULE } from '../orchestration/workspace'
import * as repo from '../repo'
import { ServiceError } from './errors'
import { assertTaskInProject, isGrillTaskEligible } from './tasks'

const TURN_TIMEOUT_MS = 10 * 60_000
type Owner = Pick<WebContents, 'isDestroyed' | 'isCrashed' | 'once' | 'removeListener'>

interface ActiveGrill {
  owner?: Owner
  stopped?: 'cancelled' | 'timeout'
  process?: AgentProcess
  settled: Promise<unknown>
}
const active = new Map<string, ActiveGrill>()

export function eligible(projectId: string, taskId: string): boolean {
  return isGrillTaskEligible(assertTaskInProject(taskId, projectId))
}

export async function next(input: GrillRequest, owner?: Owner): Promise<GrillStep> {
  if (typeof input?.sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(input.sessionId)) throw new ServiceError('invalid_request', 'Invalid interview id.')
  if (typeof input.title !== 'string' || typeof input.description !== 'string' || (!input.title.trim() && !input.description.trim())) {
    throw new ServiceError('invalid_request', 'Enter a title or a description first.')
  }
  if (!Array.isArray(input.rounds) || (input.images !== undefined && !Array.isArray(input.images))) throw new ServiceError('invalid_request', 'Invalid interview data.')
  let project: Project
  try { project = repo.getProject(input.projectId) } catch {
    throw new ServiceError('invalid_request', 'The interview project does not exist.')
  }
  if (input.taskId && !eligible(input.projectId, input.taskId)) {
    throw new ServiceError('conflict', 'Grill me is only available before work on the task begins.')
  }
  if (active.has(input.sessionId)) throw new ServiceError('busy', 'The interview is already waiting for a reply.')
  if (owner && (owner.isDestroyed() || owner.isCrashed())) throw new ServiceError('conflict', 'The interview was cancelled.')

  const turn: ActiveGrill = { owner, settled: Promise.resolve() }
  const ownerClosed = () => stop(turn, 'cancelled')
  active.set(input.sessionId, turn)
  owner?.once('destroyed', ownerClosed)
  owner?.once('render-process-gone', ownerClosed)
  const timer = setTimeout(() => stop(turn, 'timeout'), TURN_TIMEOUT_MS)
  timer.unref?.()
  const run = execute(input, project, turn).finally(() => {
    clearTimeout(timer)
    owner?.removeListener('destroyed', ownerClosed)
    owner?.removeListener('render-process-gone', ownerClosed)
    active.delete(input.sessionId)
  })
  turn.settled = run.catch(() => {})
  return run
}

/** Resolves once the cancelled turn has cleaned up, so the same session can be used again. */
export async function cancel(sessionId: string, owner?: Owner): Promise<void> {
  const turn = active.get(sessionId)
  if (!turn || (owner && turn.owner !== owner)) return
  stop(turn, 'cancelled')
  await turn.settled
}

/** Resolves once every agent process has exited and draft attachments are removed. */
export async function cancelAllGrills(): Promise<void> {
  await Promise.all([...active.keys()].map((sessionId) => cancel(sessionId)))
}

function stop(turn: ActiveGrill, reason: NonNullable<ActiveGrill['stopped']>): void {
  if (turn.stopped) return
  turn.stopped = reason
  turn.process?.cancel()
}

function assertRunning(turn: ActiveGrill): void {
  if (turn.stopped === 'timeout') throw new ServiceError('conflict', 'The interview timed out after 10 minutes. Try again.')
  if (turn.stopped) throw new ServiceError('conflict', 'The interview was cancelled.')
}

function limitation(agent: AgentConfig, needsWeb: boolean): string | undefined {
  if (agent.provider === 'gemini' || agent.provider === 'cursor') {
    return `Grill me cannot isolate inherited MCP servers for ${agent.model} (${agent.provider}).`
  }
  if (agent.provider === 'openrouter' && needsWeb) {
    return 'This interview includes links. OpenRouter cannot open them in read-only mode.'
  }
}

function offerFallback(message: string, agent: AgentConfig): GrillStep {
  const provider = agent.provider === 'openrouter' ? 'OpenRouter, billed per use' : agent.provider
  return { kind: 'fallback', message: `${message} The first fallback is ${agent.label ?? agent.model} (${provider}).` }
}

async function execute(input: GrillRequest, project: Project, turn: ActiveGrill): Promise<GrillStep> {
  const draftFolder = input.taskId ? null : `grill-${input.sessionId}`
  try {
    let attachments: TaskAttachment[] = []
    if (input.taskId) {
      attachments = repo.getTask(input.taskId).attachments.filter((a) => existsSync(a.path))
    } else if (input.images?.length) {
      try {
        attachments = saveAttachments(draftFolder!, input.images, 'task')
      } catch (error) {
        throw new ServiceError('invalid_request', error instanceof Error ? error.message : 'Invalid attachments.')
      }
    }
    const images = attachments.filter((a) => isImageAttachment(a)).map((a) => a.path)
    const readable = attachments.map((a) => a.path)

    const context = await loadProjectContext(project.path)
    assertRunning(turn)
    const prompt = grillPrompt({ title: input.title, description: input.description, rounds: input.rounds, finish: input.finish, attachments: readable })

    const orReq = { structuredOutput: true, imageInput: images.length > 0 }
    const needsWeb = /https?:\/\/\S/i.test(prompt)
    const candidates = fallbackChain(project.settings.agents.orchestrator, 'orchestrator', (tier) => openRouterFallbacks(tier, orReq), {
      workers: resolveWorkers(project.settings.agents.workers),
      canUseOpenRouter: (model) => canUseOpenRouterModel(model, orReq),
      pinned: true
    })
    const primary = candidates[0]
    const primaryLimitation = limitation(primary, needsWeb)
    const chain = candidates.filter((agent) => !limitation(agent, needsWeb))
    if (!chain.length) throw new ServiceError('invalid_request', primaryLimitation ?? 'No compatible interview model is configured.')
    if (primaryLimitation && !input.allowFallback) return offerFallback(primaryLimitation, chain[0])
    if (primary.provider === 'openrouter' && !primaryLimitation) {
      const meta = await modelMetadata(primary.model)
      assertRunning(turn)
      const issues = openRouterIssues(meta, orReq)
      if (issues.length) {
        chain.shift()
        for (const candidate of openRouterFallbacks(roleFallbackOpenRouterTier(primary, 'orchestrator'), orReq)) {
          if (!chain.some((agent) => agent.provider === 'openrouter' && agent.model === candidate.model)) chain.push(candidate)
        }
        if (!chain.length) throw new ServiceError('invalid_request', `The selected OpenRouter model is incompatible. ${issues.join(' ')}`)
      }
    }
    const exhausted = createExhaustionTracker()
    let idx = nextUsableIndex(chain, exhausted, 0)
    if (idx >= chain.length) idx = 0
    let switches = 0
    let result: AgentResult
    for (;;) {
      assertRunning(turn)
      const agent: AgentConfig = chain[idx]
      const policy = resolveLaunchPolicy(agent.provider, 'chat', { codexApps: false, webSearch: true })
      const projectAppend = projectInstructions(agent.provider, context, project.path)
      const systemAppend = [
        projectAppend,
        ...(!context.isGitRepo && !projectAppend.includes(WORKSPACE_RULE) ? [WORKSPACE_RULE] : [])
      ].filter(Boolean).join('\n')
      try {
        turn.process = getAdapter(agent.provider).run({
          cwd: project.path, model: agent.model, prompt, profile: policy.profile, codexApps: policy.codexApps,
          ...(policy.effort ? { effort: policy.effort } : {}),
          ...(systemAppend ? { systemAppend } : {}),
          ...(images.length ? { images } : {}), ...(readable.length ? { readablePaths: readable } : {}),
          readOnly: policy.readOnly, isolatedMcp: true, webSearch: policy.webSearch, jsonSchema: GRILL_SCHEMA
        }, () => {})
        result = await turn.process.result
      } catch (error) {
        assertRunning(turn)
        if (!(error instanceof GrillIsolationError)) throw error
        exhausted.mark(agent.provider, null)
        const next = nextUsableIndex(chain, exhausted, idx + 1)
        if (next >= chain.length) throw error
        if (agent === primary && !input.allowFallback) return offerFallback(error.message, chain[next])
        idx = next
        continue
      } finally {
        turn.process = undefined
      }
      assertRunning(turn)
      if (result.cancelled) throw new ServiceError('conflict', 'The interview was cancelled.')
      const failure = result.isError ? classifyFallbackFailure(result) : null
      if (!failure) break
      const quota = await cachedQuotaExhausted()
      assertRunning(turn)
      const now = Date.now()
      recordFallbackFailure(exhausted, failure, agent, result, quota, now)
      const pick = ++switches > chain.length * 3 ? null : nextFallbackIndex(chain, exhausted, idx, now)
      if (!pick) break
      idx = pick.index
    }
    if (result.isError || result.exitCode !== 0) {
      throw new Error(result.errorMessage || 'The interview agent failed. Check the CLI login and project model settings.')
    }
    return parseGrillStep(result, !!input.finish)
  } finally {
    if (draftFolder) removeTaskAttachments(draftFolder)
  }
}
