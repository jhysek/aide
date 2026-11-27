import { classifyFallbackFailure, createExhaustionTracker, fallbackChain, nextFallbackIndex, nextUsableIndex, recordFallbackFailure } from '../agents/fallback'
import { resolveWorkers } from '../agents/workers'
import { canUseOpenRouterModel, openRouterFallbacks } from '../openrouter/catalog'
import { getAdapter } from '../agents/registry'
import * as repo from '../repo'
import { pickWorker } from './routing'
import { resolveLaunchPolicy } from './runContext'
import { fallbackTitle, isBlankTitle, sanitizeTitle, TITLE_SCHEMA, titlePrompt } from './titleText'

export { fallbackTitle }

const pending = new Map<string, Promise<void>>()

export function isTitlePending(taskId: string): boolean {
  return pending.has(taskId)
}

function extractTitle(structured: unknown, finalText: string): string {
  const s = (structured as { title?: unknown } | null)?.title
  if (typeof s === 'string' && s.trim()) return sanitizeTitle(s)
  const m = finalText.match(/\{[\s\S]*?\}/)
  if (m) {
    try {
      const t = (JSON.parse(m[0]) as { title?: unknown }).title
      if (typeof t === 'string' && t.trim()) return sanitizeTitle(t)
    } catch {
      /* fall through */
    }
  }
  return sanitizeTitle(finalText.split('\n').find((l) => l.trim()) ?? '')
}

async function run(taskId: string): Promise<void> {
  try {
    const task = repo.getTask(taskId)
    const project = repo.getProject(task.projectId)
    const { orchestrator } = project.settings.agents
    const workers = resolveWorkers(project.settings.agents.workers)
    let agent = orchestrator
    try {
      agent = pickWorker(workers, 'trivial').worker ?? orchestrator
    } catch {
      /* use orchestrator */
    }
    const attempt = async (a: typeof agent) => {
      const policy = resolveLaunchPolicy(a.provider, 'title')
      const proc = getAdapter(a.provider).run(
        {
          cwd: project.path,
          model: a.model,
          prompt: titlePrompt(task.description),
          jsonSchema: TITLE_SCHEMA,
          readOnly: policy.readOnly,
          profile: policy.profile,
          webSearch: policy.webSearch,
          skipProjectDocs: policy.skipProjectDocs,
          codexApps: policy.codexApps,
          effort: policy.effort
        },
        () => {}
      )
      const timer = setTimeout(() => proc.cancel(), 60_000)
      return proc.result.finally(() => clearTimeout(timer))
    }
    const orReq = { structuredOutput: true }
    const chain = fallbackChain(agent, 'worker', () => openRouterFallbacks('trivial', orReq).slice(0, 1), {
      workers,
      canUseOpenRouter: (model) => canUseOpenRouterModel(model, orReq)
    })
    const exhausted = createExhaustionTracker()
    let i = nextUsableIndex(chain, exhausted, 0)
    if (i >= chain.length) i = 0
    let res = await attempt(chain[i])
    let wrapped = false
    for (;;) {
      const failure = res.isError ? classifyFallbackFailure(res) : null
      if (!failure) break
      const now = Date.now()
      recordFallbackFailure(exhausted, failure, chain[i], res, [], now)
      const pick = nextFallbackIndex(chain, exhausted, i, now)
      // A title is cheap: wrap back to a provider whose limit has reset at most once.
      if (!pick || (pick.wrapped && wrapped)) break
      wrapped ||= pick.wrapped
      i = pick.index
      res = await attempt(chain[i])
    }
    if (res.isError || res.cancelled) return
    const title = extractTitle(res.structured, res.finalText)
    if (!title) return
    const current = repo.getTask(taskId)
    if (isBlankTitle(current.title) || current.title === fallbackTitle(task.description)) repo.updateTask(taskId, { title })
  } catch (err) {
    console.warn('[aide] title generation failed:', err)
  }
}

/** Fire-and-forget: replaces the provisional title with an AI-written one. */
export function generateTitle(taskId: string): void {
  if (pending.has(taskId)) return
  const p = run(taskId).finally(() => pending.delete(taskId))
  pending.set(taskId, p)
}

export async function awaitTitle(taskId: string): Promise<void> {
  await pending.get(taskId)
}

export async function ensureTitle(taskId: string): Promise<void> {
  try {
    if (isTitlePending(taskId)) {
      await awaitTitle(taskId)
      return
    }
    const task = repo.getTask(taskId)
    if (!isBlankTitle(task.title)) return
    repo.updateTask(taskId, { title: fallbackTitle(task.description) })
    if (task.description.trim()) {
      generateTitle(taskId)
      await awaitTitle(taskId)
    }
  } catch (err) {
    console.warn('[aide] ensuring title failed:', err)
  }
}
