import type { AgentConfig, Project } from '@shared/types'
import { fallbackChain } from '../agents/fallback'
import { resolveWorkers } from '../agents/workers'
import { canUseOpenRouterModel, openRouterFallbacks } from '../openrouter/catalog'
import { onOpenRouterChanged } from '../openrouter/settings'
import { onWorkersChanged } from '../agents/workers'
import { checkRuntimeGuardCompatibility, detectCliVersion, guardUnavailableMessage } from '../agentGuard/compatibility'

export interface ChatRequirements { structuredOutput: boolean; imageInput: boolean }
export type AgentAvailability = { available: true } | { available: false; reason: string }

/** Candidate chain of a chat turn. Shared by execute() and the availability check so they cannot drift. */
export function chatAgentChain(project: Project, orReq: ChatRequirements): AgentConfig[] {
  const primary = project.settings.chatAgent ?? project.settings.agents.orchestrator
  return fallbackChain(primary, 'orchestrator', (tier) => openRouterFallbacks(tier, orReq), {
    workers: resolveWorkers(project.settings.agents.workers),
    canUseOpenRouter: (model) => canUseOpenRouterModel(model, orReq),
    pinned: true
  })
}

/** Names each refused provider with its CLI version and why. Never implies a fallback to an unguarded adapter. */
export function guardRefusalMessage(candidates: AgentConfig[]): string {
  return guardUnavailableMessage(candidates.map((agent) => ({
    provider: agent.provider, cliVersion: agent.provider === 'gemini' || agent.provider === 'cursor' ? null : detectCliVersion(agent.provider)
  })))
}

export const AGENT_AVAILABILITY_TTL_MS = 5 * 60_000
const cache = new Map<string, { at: number; value: AgentAvailability }>()
export function resetAgentAvailabilityCache(): void { cache.clear() }
// Global OpenRouter state and workers feed the candidate chain, so any change must drop cached results.
onOpenRouterChanged(resetAgentAvailabilityCache)
onWorkersChanged(resetAgentAvailabilityCache)

/** Whether any candidate provider of the chat agent is admitted by the Agent guard. Cached; probe errors count as unavailable. */
export function agentModeAvailability(project: Project, now = Date.now()): AgentAvailability {
  const orReq = { structuredOutput: true, imageInput: false }
  const key = `${project.id}:${JSON.stringify([project.settings.chatAgent ?? null, project.settings.agents])}`
  const hit = cache.get(key)
  if (hit && now - hit.at < AGENT_AVAILABILITY_TTL_MS) return hit.value
  let value: AgentAvailability
  try {
    const candidates = chatAgentChain(project, orReq)
    value = candidates.some((agent) => agent.provider !== 'gemini' && agent.provider !== 'cursor' && checkRuntimeGuardCompatibility(agent.provider, 'agent'))
      ? { available: true } : { available: false, reason: guardRefusalMessage(candidates) }
  } catch (error) {
    value = { available: false, reason: `Agent mode availability could not be determined: ${error instanceof Error ? error.message : String(error)}` }
  }
  cache.set(key, { at: now, value })
  return value
}
