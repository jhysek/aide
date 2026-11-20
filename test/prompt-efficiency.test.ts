import { expect, it } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { orchestratorPrompt, workerPrompt, reviewerPrompt, dispatchPrompt, planPrompt, ORCHESTRATOR_SCHEMA, REVIEW_SCHEMA, dispatchSchema, URL_GUIDANCE } from '../src/main/orchestration/prompts'
import { toolsInstructions } from '../src/main/orchestration/context'
import { buildChatPrompt } from '../src/main/chat/prompt'
import { titlePrompt } from '../src/main/orchestration/titleText'
import { DEFAULT_SETTINGS, type Task, type AgentConfig, type Project } from '../src/shared/types'

const task = { id: 'fixture-task', projectId: 'p', title: 'Implement audit records', description: 'Persist an audit record for every completed export. Preserve the complete request and shared API contract: {id:string, timestamp:number, result:"ok"|"failed"}. Verify failure handling and ordering.', attachments: [], mode: 'implement' } as unknown as Task
const workers: AgentConfig[] = [{ provider: 'codex', model: 'gpt-5.5', tier: 'standard' }, { provider: 'claude', model: 'claude-sonnet-4-6', tier: 'standard' }]
const plan = { tier: 'standard' as const, workerIndex: 0, review: true, executor: 'worker' as const, summary: 'Audit exports', instructions: 'Update src/export.ts and test/export.test.ts. Persist {id:string, timestamp:number, result:"ok"|"failed"} in order; test both success and failure.', images: [], question: '' }
const ctx = { repo: 'application', branch: 'aide/fixture', others: ['mobile-react'] }
const mode = { tools: true }
const project = { id: 'p', path: '/fixture', name: 'Fixture', settings: DEFAULT_SETTINGS } as Project
const diff = 'diff --git a/src/export.ts b/src/export.ts\n+audit(result)'
const workerSummary = 'Implemented and verified'

export function representativePrompts() {
  return {
    orchestrator: orchestratorPrompt(task, workers, undefined, undefined, null, undefined, mode),
    worker: workerPrompt(task, plan, undefined, undefined, ctx, null, mode),
    reviewer: reviewerPrompt(task, diff, workerSummary, undefined, false, undefined, ctx, null, mode),
    dispatcher: dispatchPrompt(task, [{ path: 'application', hasCommits: true } as any], workers, undefined, undefined, undefined, mode),
    planner: planPrompt(task, { repos: ['application', 'mobile-react'], tools: true }),
    chat: buildChatPrompt(project, [], [], [], mode),
    title: titlePrompt(task.description)
  }
}

function boilerplateChars(kind: 'orchestrator' | 'worker' | 'reviewer' | 'dispatcher' | 'planner', text: string): number {
  // Compare the original boilerplate budget independently of the new required verification contract.
  const comparable = text.replace(/\nverificationCommands: [^\n]*/g, '')
  const normalized = kind === 'planner'
    ? comparable.replace(/\nCreating tasks:[\s\S]*?(?=\nIf blocked on a user decision)/, '')
    : comparable
  const variable = [
    task.title,
    task.description,
    kind === 'worker' ? plan.instructions : '',
    kind === 'reviewer' ? diff + workerSummary : ''
  ].reduce((sum, s) => sum + s.length, 0)
  return normalized.length - variable
}

// The historical fixture has no verification field; compare the shared schema contract.
function schemaChars(schema: unknown): number {
  return JSON.stringify(schema, (key, value) => key === 'verificationCommands' ? undefined
    : key === 'required' && Array.isArray(value) ? value.filter((field) => field !== 'verificationCommands') : value).length
}

const baselinePath = `${__dirname}/fixtures/prompt-baseline.json`

it('reduces aIDE-controlled role boilerplate by at least 25% while retaining complete inputs and contracts', () => {
  const prompts = representativePrompts()
  if (process.env.CAPTURE_PROMPT_BASELINE === '1' && !existsSync(baselinePath)) {
    writeFileSync(baselinePath, JSON.stringify({ version: 'baseline-1', prompts, systemAppend: toolsInstructions(false), schemas: { orchestrator: ORCHESTRATOR_SCHEMA, reviewer: REVIEW_SCHEMA, dispatcher: dispatchSchema() } }, null, 2) + '\n')
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))

  let totalBase = 0
  let totalNow = 0
  for (const kind of ['orchestrator', 'worker', 'reviewer', 'dispatcher', 'planner'] as const) {
    const base = boilerplateChars(kind, baseline.prompts[kind])
    const now = boilerplateChars(kind, prompts[kind])
    totalBase += base
    totalNow += now
    const reduction = (base - now) / base
    expect(reduction, `${kind} reduction ${(reduction * 100).toFixed(1)}%`).toBeGreaterThanOrEqual(0.25)

    expect(prompts[kind]).toContain(task.description)
    expect(prompts[kind]).toContain('project_instructions')
    expect(prompts[kind]).toMatch(/targeted.*bound(ed)? reads/i)
    expect(baseline.prompts[kind]).toContain(task.description)
  }
  expect((totalBase - totalNow) / totalBase).toBeGreaterThanOrEqual(0.25)

  // Schema & systemAppend boilerplate reductions.
  expect(toolsInstructions(false, { includeContract: false }).length).toBeLessThan(baseline.systemAppend.length * 0.75)
  expect(toolsInstructions(true, { includeContract: false })).toBe('')
  expect(schemaChars(ORCHESTRATOR_SCHEMA)).toBeLessThan(schemaChars(baseline.schemas.orchestrator))
  expect(schemaChars(dispatchSchema())).toBeLessThan(schemaChars(baseline.schemas.dispatcher))

  // Semantic contract checks across roles.
  expect(prompts.worker).toContain('<needs_input>')
  expect(prompts.worker).toContain(plan.instructions)
  expect(prompts.planner).toContain('<needs_input>')
  expect(prompts.planner).toContain('read-only')
  expect(prompts.planner).toContain('detailed')
  expect(prompts.planner).toContain('shared contracts')

  expect(prompts.orchestrator).toContain('"question"')
  expect(prompts.orchestrator).toContain('read-only')
  expect(prompts.orchestrator).toContain('verificationCommands: 0-4 fast shell commands')
  expect(prompts.orchestrator).toContain('0: codex/gpt-5.5 [standard]')
  expect(prompts.orchestrator).toContain('1: claude/claude-sonnet-4-6 [standard]')
  expect(prompts.orchestrator).toContain('image generator')

  expect(prompts.dispatcher).toContain('"question"')
  expect(prompts.dispatcher).toContain('read-only')
  expect(prompts.dispatcher).toContain('verificationCommands: 0-4 fast shell commands')
  expect(prompts.dispatcher).toContain('shared contracts')
  expect(prompts.dispatcher).toContain('0: codex/gpt-5.5 [standard]')
  expect(prompts.dispatcher).toContain('1: claude/claude-sonnet-4-6 [standard]')
  expect(prompts.dispatcher).toContain('image generator')

  expect(prompts.reviewer).toContain('read-only')
  expect(prompts.reviewer).toContain('Return JSON {verdict, summary, comments}')

  // URL guidance appears only when URLs are present and focuses on relevant reference material.
  expect(prompts.worker).not.toContain(URL_GUIDANCE)
  const urlTask = { ...task, description: 'Read https://example.com/spec and fix the bug' }
  const withUrl = workerPrompt(urlTask, plan, undefined, undefined, ctx, null, mode)
  expect(withUrl).toContain(URL_GUIDANCE)
  expect(withUrl).toContain('incidental example/log URLs need not be fetched')
})
