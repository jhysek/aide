import { TIERS, type AgentConfig, type Task, type Tier } from '@shared/types'

export const ORCHESTRATOR_SCHEMA = {
  type: 'object',
  properties: {
    tier: { type: 'string', enum: TIERS.map((t) => t.id) },
    workerIndex: { type: 'integer', minimum: 0 },
    summary: { type: 'string', description: 'One sentence: what will be done.' },
    instructions: { type: 'string', description: 'Concrete step-by-step instructions for the worker.' },
    question: { type: 'string', description: 'Leave empty. Only if the task cannot be planned without an answer from the user (ambiguous requirements, missing details), put the question(s) for the user here.' }
  },
  required: ['tier', 'workerIndex', 'summary', 'instructions', 'question'],
  additionalProperties: false
} as const

export interface OrchestratorPlan {
  tier: Tier
  workerIndex: number
  summary: string
  instructions: string
  /** Non-empty when the orchestrator needs an answer from the user before it can plan. */
  question: string
}

export const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['approve', 'changes'] },
    summary: { type: 'string' },
    comments: { type: 'array', items: { type: 'string' } }
  },
  required: ['verdict', 'summary', 'comments'],
  additionalProperties: false
} as const

export interface ReviewResult {
  verdict: 'approve' | 'changes'
  summary: string
  comments: string[]
}

export const NEEDS_INPUT_TAG = 'needs_input'

const ORCHESTRATOR_ASK = `If the task is too unclear to plan and you cannot make a reasonable assumption, put your question(s) for the user in the "question" field (the other fields may be placeholders). Otherwise "question" must be an empty string. Prefer reasonable assumptions; ask only when you are really blocked.`

const WORKER_ASK = `If you cannot finish because you need a decision or details only the user can give, stop and reply with your question(s) wrapped in <${NEEDS_INPUT_TAG}>…</${NEEDS_INPUT_TAG}>. Otherwise never use that tag. Prefer reasonable assumptions; ask only when you are really blocked.`

/** The question of the last <needs_input> block in an agent's answer, or null. */
export function extractQuestion(text: string): string | null {
  const re = new RegExp(`<${NEEDS_INPUT_TAG}>([\\s\\S]*?)</${NEEDS_INPUT_TAG}>`, 'g')
  let last: string | null = null
  for (const m of text.matchAll(re)) last = m[1].trim()
  return last || null
}

export function imagesBlock(
  paths: string[],
  label = 'The user attached these images (e.g. screenshots). Open and look at each one before you start; they are part of the request:'
): string {
  if (!paths.length) return ''
  return `\n\n<attachments>\n${label}\n${paths.map((p) => `- ${p}`).join('\n')}\n</attachments>`
}

const FOLLOWUP_IMAGES_LABEL = 'The user attached these images to the follow-up (e.g. screenshots). Open and look at each one:'

function taskBlock(task: Task): string {
  return `<task>\nTitle: ${task.title}\n\n${task.description.trim() || '(no description)'}\n</task>${imagesBlock((task.attachments ?? []).map((a) => a.path))}`
}

function followup(feedback?: string, images?: string[]): string {
  const imgs = imagesBlock(images ?? [], FOLLOWUP_IMAGES_LABEL)
  if (!feedback && !imgs) return ''
  return `${feedback ? `\n\n<user_followup>\n${feedback}\n</user_followup>` : ''}${imgs}`
}

export function orchestratorPrompt(task: Task, workers: AgentConfig[], feedback?: string, feedbackImages?: string[]): string {
  const roster = workers
    .map((w, i) => `  ${i}. ${w.label ?? w.model} (${w.provider}/${w.model}), tier: ${w.tier ?? 'standard'}`)
    .join('\n')
  const tiers = TIERS.map((t) => `  - ${t.id}: ${t.hint}`).join('\n')
  return `You are the orchestrator of a team of coding agents. You do not write code yourself.
Look at the repository as much as you need (read-only), then plan the task below and pick
the cheapest worker that can do it well.

${taskBlock(task)}${followup(feedback, feedbackImages)}

Complexity tiers:
${tiers}

Available workers:
${roster}

Choose the tier that matches the task, then the worker from that tier (by index). Prefer a
cheaper tier when it is enough; do not over-provision. Write the instructions so that a
worker with no other context can do the task: the files involved, the approach, edge cases,
and how to verify the result (tests or commands to run).

${ORCHESTRATOR_ASK}`
}

export function workerPrompt(task: Task, plan: OrchestratorPlan | null, feedback?: string, feedbackImages?: string[]): string {
  return `You are a coding agent working in a dedicated git worktree for this task.
Make the changes directly in the files. Do not commit, do not switch branches, and do not
push. Your changes are committed automatically and then reviewed.

${taskBlock(task)}${followup(feedback, feedbackImages)}
${plan ? `\n<plan from="orchestrator">\n${plan.instructions}\n</plan>\n` : ''}
${WORKER_ASK}

When you are done, reply with a short summary of what you changed and how you verified it.`
}

/** Prefixes a prompt with task context for a worker that switched provider and has no session to resume. */
export function switchedProviderPrompt(task: Task, prompt: string): string {
  return `${workerPrompt(task, null)}

Note: a different agent already started on this task. Its work is committed in this worktree; check \`git log\` and \`git diff\` to see what exists before continuing.

${prompt}`
}

export function fixPrompt(review: ReviewResult): string {
  const comments = review.comments.map((c, i) => `${i + 1}. ${c}`).join('\n')
  return `The reviewer requested changes to your work:

${review.summary}

${comments}

Address every point, then reply with a short summary of what you changed.

${WORKER_ASK}`
}

export function humanFeedbackPrompt(
  task: Task,
  comment: string,
  ctx: { applied: boolean; resumed: boolean },
  images?: string[]
): string {
  const notes = [
    ctx.applied
      ? 'Your earlier changes for this task were already applied to the main branch. This worktree is a fresh branch from main that already contains them. Make only the follow-up changes.'
      : '',
    ctx.resumed ? '' : 'You are starting without the earlier conversation; inspect the code to see what was done.'
  ].filter(Boolean)
  return `The user followed up on the task below and asks for the following:

${taskBlock(task)}
${notes.length ? `\n${notes.join('\n')}\n` : ''}
${comment}${imagesBlock(images ?? [], FOLLOWUP_IMAGES_LABEL)}

${WORKER_ASK}

Make the changes, then reply with a short summary.`
}

/** Guidance the user sent while the task was running; the worker keeps going with it. */
export function steeringPrompt(messages: { text: string; images: string[] }[]): string {
  const list = messages.map((m, i) => `${i + 1}. ${m.text.trim() || '(see the attached image(s))'}`).join('\n')
  const images = imagesBlock(messages.flatMap((m) => m.images), FOLLOWUP_IMAGES_LABEL)
  return `The user is steering your work while the task is in progress. Their messages, in order:

<user_steering>
${list || '(none)'}
</user_steering>${images}

Keep going on the task, taking this guidance into account. Your earlier work is kept; continue from where you are.

${WORKER_ASK}`
}

export function conflictPrompt(files: string[]): string {
  return `The main branch was merged into this worktree and git reported conflicts in:
${files.map((f) => `- ${f}`).join('\n')}

Resolve every conflict so that both the task's changes and the main branch's changes are kept
where they make sense. Remove all conflict markers (<<<<<<<, =======, >>>>>>>). Do not run
git commands; the merge commit is created automatically. Reply with a short summary.`
}

const MAX_DIFF = 150_000

export function reviewerPrompt(
  task: Task,
  diff: string,
  workerSummary: string,
  feedback?: string,
  applied?: boolean,
  feedbackImages?: string[]
): string {
  const clipped = diff.length > MAX_DIFF ? `${diff.slice(0, MAX_DIFF)}\n… (diff truncated; read the files for the rest)` : diff
  return `You are a senior code reviewer. Review the changes a worker made for the task below.
You can read files in the repository (this is the task's worktree) for context.

${taskBlock(task)}${followup(feedback, feedbackImages)}
${applied ? '\nThe original task is already on main; this diff only contains the follow-up changes. Review it against the follow-up request.\n' : ''}
<worker_summary>
${workerSummary.trim() || '(none)'}
</worker_summary>

<diff>
${clipped}
</diff>

Approve when the change does what the task asks, is correct, and is in reasonable shape.
Request changes only for real problems: bugs, missing parts of the task, broken behavior,
or clear violations of the project instructions. Do not request changes for style
preferences. Each comment must be specific and actionable (file, problem, fix).`
}

// ---------- multi-repo dispatch ----------

/** Structured output of the orchestrator when the project folder holds several repos. */
export function dispatchSchema(repos: string[]) {
  return {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'One sentence: what will be done across the repositories.' },
      assignments: {
        type: 'array',
        description: 'One entry per repository that needs changes.',
        items: {
          type: 'object',
          properties: {
            repo: { type: 'string', enum: repos },
            title: { type: 'string', description: 'Short task title for this repository (max ~8 words).' },
            tier: { type: 'string', enum: TIERS.map((t) => t.id) },
            workerIndex: { type: 'integer', minimum: 0 },
            summary: { type: 'string', description: 'One sentence: what changes in this repository.' },
            instructions: { type: 'string', description: 'Self-contained step-by-step instructions for the worker in this repository.' }
          },
          required: ['repo', 'title', 'tier', 'workerIndex', 'summary', 'instructions'],
          additionalProperties: false
        }
      },
      question: { type: 'string', description: 'Leave empty. Only if the task cannot be planned without an answer from the user (ambiguous requirements, missing details), put the question(s) for the user here.' }
    },
    required: ['summary', 'assignments', 'question'],
    additionalProperties: false
  }
}

export interface RepoAssignment {
  repo: string
  title: string
  tier: Tier
  workerIndex: number
  summary: string
  instructions: string
}

export interface DispatchPlan {
  summary: string
  assignments: RepoAssignment[]
  /** Non-empty when the orchestrator needs an answer from the user before it can dispatch. */
  question: string
}

export function dispatchPrompt(
  task: Task,
  repos: string[],
  workers: AgentConfig[],
  feedback?: string,
  feedbackImages?: string[]
): string {
  const roster = workers
    .map((w, i) => `  ${i}. ${w.label ?? w.model} (${w.provider}/${w.model}), tier: ${w.tier ?? 'standard'}`)
    .join('\n')
  const tiers = TIERS.map((t) => `  - ${t.id}: ${t.hint}`).join('\n')
  return `You are the orchestrator of a team of coding agents. You do not write code yourself.
The current directory is a project folder that is not itself a git repository. It contains
these git repositories (paths relative to the current directory):
${repos.map((r) => `  - ${r}`).join('\n')}

Find out which of them this task needs to change. Use the project instructions (AGENTS.md /
CLAUDE.md) when they describe the structure; otherwise look at each repository's README,
manifest files (package.json, go.mod, pyproject.toml, Cargo.toml, …) and code, read-only, as
much as you need. Include only repositories that really need changes.

${taskBlock(task)}${followup(feedback, feedbackImages)}

Each repository you pick becomes its own task, with its own worktree and its own worker, and
the workers run at the same time without seeing each other. For each repository, choose the
tier that matches its part of the work, then the worker from that tier (by index). Prefer a
cheaper tier when it is enough.

Complexity tiers:
${tiers}

Available workers:
${roster}

Write each assignment's instructions so that a worker who sees only that repository can do
its part: the files involved, the approach, edge cases, and how to verify (tests or commands).
When repositories depend on each other (API and its clients, shared types, events, env vars,
versions), spell out the shared contract (endpoints, payload shapes, field names) identically
in every assignment that depends on it.

${ORCHESTRATOR_ASK}`
}

/** The description of a task split off from a multi-repo task. */
export function repoTaskDescription(parent: Task, a: RepoAssignment, others: string[]): string {
  return `${a.instructions.trim()}

---
Part of "${parent.title}" (repository: ${a.repo}).${others.length ? ` Other repositories (${others.join(', ')}) are changed in separate tasks.` : ''}

Original request:
${parent.description.trim() || parent.title}`
}

/** Keeps assignments for known repos only, one per repo (the first wins). */
export function parseDispatch(res: { structured: unknown; finalText: string }, repos: string[]): DispatchPlan {
  const s = (res.structured ?? extractJson(res.finalText)) as Partial<DispatchPlan> | null
  const seen = new Set<string>()
  const assignments: DispatchPlan['assignments'] = []
  for (const raw of Array.isArray(s?.assignments) ? s.assignments : []) {
    const a = (raw ?? {}) as Partial<DispatchPlan['assignments'][number]>
    const repoPath = typeof a.repo === 'string' ? a.repo.trim().replace(/^\.\//, '').replace(/\/+$/, '') : ''
    if (!repos.includes(repoPath) || seen.has(repoPath) || typeof a.instructions !== 'string' || !a.instructions.trim()) continue
    seen.add(repoPath)
    assignments.push({
      repo: repoPath,
      title: typeof a.title === 'string' ? a.title : '',
      tier: TIERS.some((t) => t.id === a.tier) ? (a.tier as Tier) : 'standard',
      workerIndex: Number(a.workerIndex ?? -1),
      summary: typeof a.summary === 'string' ? a.summary : '',
      instructions: a.instructions
    })
  }
  return {
    summary: typeof s?.summary === 'string' ? s.summary : '',
    assignments,
    question: typeof s?.question === 'string' ? s.question.trim() : ''
  }
}

function extractJson(text: string): unknown {
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    return JSON.parse(m[0])
  } catch {
    return null
  }
}
