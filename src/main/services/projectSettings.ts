import { z } from 'zod'
import type { ProjectSettings } from '@shared/types'

const agent = z.object({
  provider: z.enum(['claude', 'codex', 'gemini', 'cursor', 'openrouter']), model: z.string().min(1).max(256).regex(/^[A-Za-z0-9_~.\/:+-]+$/),
  tier: z.enum(['trivial', 'light', 'standard', 'hard']).optional(), label: z.string().max(256).optional()
}).strict()
const paths = z.array(z.string())
const strings = z.record(z.string(), z.string())
const settings = z.object({
  chatMode: z.enum(['consult', 'agent']).optional(), agentWatch: z.boolean().optional(),
  codexApps: z.boolean().optional(), docsDir: z.string().optional(), mcpOverrides: z.record(z.string(), z.boolean()).optional(), chatAgent: agent.optional(),
  agents: z.object({ orchestrator: agent, workers: z.array(agent), reviewer: agent, imageGenerator: agent }).strict(),
  maxReviewRounds: z.number().int().nonnegative(), applyStrategy: z.enum(['squash', 'merge']), autoStart: z.boolean(),
  repos: paths.optional(), hiddenRepos: paths.optional(), deployCommands: strings.optional(), verifyCommands: strings.optional(), verifyGates: z.boolean().optional(), repoDescriptions: strings.optional(), repoScanDepth: z.number().int().optional(), projectTools: z.boolean().optional(), crossFamilyReview: z.boolean().optional(), tierEscalation: z.boolean().optional()
}).strict()
/** Connections/credentials are desktop-local app settings, never project/remote data. */
export function validateProjectSettings(input: unknown): ProjectSettings {
  const result = settings.safeParse(input)
  if (!result.success) throw Error('Invalid project settings. Choose a supported provider and model; connection credentials belong in global OpenRouter settings.')
  return result.data
}
