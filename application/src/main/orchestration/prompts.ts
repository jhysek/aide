import { TIERS, type AgentConfig, type Task, type Tier } from '@shared/types'

export const ORCHESTRATOR_SCHEMA = {
  type: 'object',
  properties: {
    tier: { type: 'string', enum: TIERS.map((t) => t.id) },
    workerIndex: { type: 'integer', minimum: 0 },
    summary: { type: 'string', description: 'One sentence: what will be done.' },
    instructions: { type: 'string', description: 'Concrete step-by-step instructions for the worker.' }
  },
  required: ['tier', 'workerIndex', 'summary', 'instructions'],
  additionalProperties: false
} as const

export interface OrchestratorPlan {
  tier: Tier
  workerIndex: number
  summary: string
  instructions: string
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
and how to verify the result (tests or commands to run).`
}

export function workerPrompt(task: Task, plan: OrchestratorPlan | null, feedback?: string, feedbackImages?: string[]): string {
  return `You are a coding agent working in a dedicated git worktree for this task.
Make the changes directly in the files. Do not commit, do not switch branches, and do not
push. Your changes are committed automatically and then reviewed.

${taskBlock(task)}${followup(feedback, feedbackImages)}
${plan ? `\n<plan from="orchestrator">\n${plan.instructions}\n</plan>\n` : ''}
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

Address every point, then reply with a short summary of what you changed.`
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

Make the changes, then reply with a short summary.`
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
