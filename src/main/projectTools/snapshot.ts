import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent, AgentRole, Project, Task } from '@shared/types'
import type { ProjectToolsContext, ProjectToolsHistoryEntry, ProjectToolsTask, ReviewContext } from '@shared/projectTools'
import { getRepoDescription } from '@shared/repoDescriptions'
import { repoScanDepth } from '@shared/types'
import { describeRepos, taskTargets } from '../git/repos'
import { isRepositoryRoot } from '../git/worktrees'
import * as repo from '../repo'
import { projectToolsScript } from './script'

const HISTORY_ENTRIES = 10
const HISTORY_CHARS = 2_000

/** Writes a run's snapshot to a private temp file (mode 0600); follows mcp/config.ts. */
export function writeProjectToolsContext(snapshot: ProjectToolsContext): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'aide-ptools-'))
  try {
    const file = join(dir, 'context.json')
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 })
    let done = false
    return { file, cleanup: () => { if (!done) { done = true; rmSync(dir, { recursive: true, force: true }) } } }
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}

/** Drops credentials embedded in remote URLs (https://user:token@host/…). */
export function safeOrigin(origin: string | null): string | null {
  return origin ? origin.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1') : null
}

const clip = (text: string, max = HISTORY_CHARS) => (text.length > max ? `${text.slice(0, max)}…` : text)

function parseJson(text: string): Record<string, unknown> | null {
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const v = JSON.parse(m[0])
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
  } catch { return null }
}

/** One short entry per earlier run: its final answer, or the reviewer's verdict and comments. */
export function runHistory(taskId: string): ProjectToolsHistoryEntry[] {
  return runHistorySummary(taskId).entries
}

export function runHistorySummary(taskId: string): { entries: ProjectToolsHistoryEntry[]; totalCompleted: number } {
  const completed = repo.listRuns(taskId).filter((r) => r.status !== 'running')
  const runs = completed.slice(-HISTORY_ENTRIES)
  const entries = runs.flatMap((run): ProjectToolsHistoryEntry[] => {
    const events = repo.listRunEvents(run.id).map((e) => e.event as AgentEvent)
    const find = (pick: (e: AgentEvent) => string | null) => {
      for (let i = events.length - 1; i >= 0; i--) { const v = pick(events[i]); if (v?.trim()) return v }
      return null
    }
    const final = find((e) => e.type === 'result' ? e.text : null)
      ?? find((e) => e.type === 'tool' && e.name === 'StructuredOutput' ? e.input : null)
      ?? find((e) => e.type === 'text' ? e.text : null)
    const system = find((e) => e.type === 'system' && /^(Plan:|Question for you:|Plan saved)/.test(e.text) ? e.text : null)
    const json = final ? parseJson(final) : null
    const entry: ProjectToolsHistoryEntry = { role: `${run.role} (${run.provider}/${run.model}, ${run.status})`, summary: '' }
    if (json && (json.verdict === 'approve' || json.verdict === 'changes')) {
      entry.verdict = json.verdict
      entry.summary = clip(String(json.summary ?? ''))
      const comments = Array.isArray(json.comments) ? json.comments.map(String) : []
      let budget = HISTORY_CHARS
      entry.comments = comments.flatMap((c) => { if (budget <= 0) return []; const v = clip(c, budget); budget -= v.length; return [v] })
    } else if (json && typeof json.summary === 'string') {
      entry.summary = clip([json.summary, typeof json.question === 'string' && json.question ? `Question: ${json.question}` : ''].filter(Boolean).join('\n'))
    } else {
      entry.summary = clip(system ?? final ?? '')
    }
    return entry.summary || entry.comments?.length ? [entry] : []
  })
  return { entries, totalCompleted: completed.length }
}

export interface SnapshotOptions {
  cwd: string
  /** task.repo, '@workspace', or null when the run works in the project folder without a target. */
  currentRepo: string | null
  task?: Task | null
  planInstructions?: string
  acceptanceCriteria?: string[]
  /** Trusted role assigned by the main process; required for conditional reviewer tools. */
  role?: AgentRole
  /** Trusted captured review context; only attached for reviewer runs. */
  review?: ReviewContext
}

/** Collects what the tools may serve for one run. No secrets: settings are copied field by field. */
export async function buildProjectToolsContext(project: Project, opts: SnapshotOptions): Promise<ProjectToolsContext> {
  const settings = project.settings
  const hidden = settings.hiddenRepos ?? []
  const isGitRepo = await isRepositoryRoot(project.path)
  const targets = isGitRepo ? null : await taskTargets(project.path, { hidden, depth: repoScanDepth(settings) }).catch(() => null)
  const paths = isGitRepo ? ['.'] : targets?.kind === 'multi' ? targets.repos : []
  const overviews = await describeRepos(project.path, paths).catch(() => [])
  let task: ProjectToolsTask | undefined
  if (opts.task) {
    const t = opts.task
    let parent: Task | null = null
    if (t.parentId) { try { parent = repo.getTask(t.parentId) } catch { parent = null } }
    let history: ProjectToolsHistoryEntry[] = []
    let totalHistoryCount = 0
    try {
      const summary = runHistorySummary(t.id)
      history = summary.entries
      totalHistoryCount = summary.totalCompleted
    } catch { history = []; totalHistoryCount = 0 }
    task = {
      id: t.id, title: t.title, description: t.description,
      attachments: (t.attachments ?? []).map((a) => a.path),
      ...(parent ? { parentTitle: parent.title, parentDescription: parent.description } : {}),
      ...(opts.planInstructions?.trim() ? { planInstructions: opts.planInstructions } : {}),
      ...(opts.acceptanceCriteria?.length ? { acceptanceCriteria: opts.acceptanceCriteria } : {}),
      history,
      ...(totalHistoryCount > 0 ? { totalHistoryCount } : {})
    }
  }
  return {
    ...(opts.role ? { role: opts.role } : {}),
    ...(opts.role === 'reviewer' && opts.review ? { review: opts.review } : {}),
    projectName: project.name,
    projectPath: project.path,
    isGitRepo,
    kind: isGitRepo ? 'single' : 'multi',
    repos: overviews.map((o) => ({
      path: o.path, branch: o.branch, origin: safeOrigin(o.origin), manifests: o.manifests,
      description: getRepoDescription(settings.repoDescriptions, o.path),
      ...(o.hasCommits ? {} : { isNew: true }), hidden: false as const
    })),
    hiddenRepos: [...hidden],
    currentRepo: opts.currentRepo,
    cwd: opts.cwd,
    ...(task ? { task } : {})
  }
}

/** Project setting `projectTools` (default on) and a built server script are both required. */
export function projectToolsEnabled(project: Pick<Project, 'settings'>): boolean {
  return project.settings.projectTools !== false && projectToolsScript() !== null
}
