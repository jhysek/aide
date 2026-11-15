import { getAdapter } from '../agents/registry'
import * as repo from '../repo'
import { pickWorker } from './routing'
import { fallbackTitle, sanitizeTitle, TITLE_SCHEMA, titlePrompt } from './titleText'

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
    const { workers, orchestrator } = project.settings.agents
    let agent = orchestrator
    try {
      agent = pickWorker(workers, 'trivial').worker ?? orchestrator
    } catch {
      /* use orchestrator */
    }
    const proc = getAdapter(agent.provider).run(
      { cwd: project.path, model: agent.model, prompt: titlePrompt(task.description), jsonSchema: TITLE_SCHEMA, readOnly: true },
      () => {}
    )
    const timer = setTimeout(() => proc.cancel(), 60_000)
    const res = await proc.result.finally(() => clearTimeout(timer))
    if (res.isError || res.cancelled) return
    const title = extractTitle(res.structured, res.finalText)
    if (!title) return
    const current = repo.getTask(taskId)
    if (current.title === fallbackTitle(task.description)) repo.updateTask(taskId, { title })
  } catch (err) {
    console.warn('[aide] title generation failed:', err)
  }
}

/** Fire-and-forget: replaces the provisional title with an AI-written one. */
export function generateTitle(taskId: string): void {
  const p = run(taskId).finally(() => pending.delete(taskId))
  pending.set(taskId, p)
}

export async function awaitTitle(taskId: string): Promise<void> {
  await pending.get(taskId)
}
