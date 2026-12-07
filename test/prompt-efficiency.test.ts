import { expect, it } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import {
  orchestratorPrompt,
  workerPrompt,
  reviewerPrompt,
  dispatchPrompt,
  planPrompt,
  humanFeedbackPrompt,
  fixPrompt,
  escalationFixPrompt,
  ORCHESTRATOR_SCHEMA,
  REVIEW_SCHEMA,
  dispatchSchema,
  URL_GUIDANCE
} from '../src/main/orchestration/prompts'
import { toolsInstructions } from '../src/main/orchestration/context'
import { AGENT_RULES, AGENT_RULES_NO_TOOLS, buildChatPrompt, CHAT_RESPONSE_SCHEMA, validateChatResponse } from '../src/main/chat/prompt'
import { titlePrompt } from '../src/main/orchestration/titleText'
import { DEFAULT_SETTINGS, WORKSPACE_TARGET, type Task, type AgentConfig, type ChatApproval, type ChatMessage, type Project } from '../src/shared/types'

const task = { id: 'fixture-task', projectId: 'p', title: 'Implement audit records', description: 'Persist an audit record for every completed export. Preserve the complete request and shared API contract: {id:string, timestamp:number, result:"ok"|"failed"}. Verify failure handling and ordering.', attachments: [], mode: 'implement' } as unknown as Task
const workers: AgentConfig[] = [{ provider: 'codex', model: 'gpt-5.5', tier: 'standard' }, { provider: 'claude', model: 'claude-sonnet-4-6', tier: 'standard' }]
const plan = { tier: 'standard' as const, workerIndex: 0, review: true, executor: 'worker' as const, summary: 'Audit exports', instructions: 'Update src/export.ts and test/export.test.ts. Persist {id:string, timestamp:number, result:"ok"|"failed"} in order; test both success and failure.', images: [], question: '' }
const ctx = { repo: 'application', branch: 'aide/fixture', others: ['mobile-react'] }
const mode = { tools: true }
const project = { id: 'p', path: '/fixture', name: 'Fixture', settings: DEFAULT_SETTINGS } as Project
const diff = 'diff --git a/src/export.ts b/src/export.ts\n+audit(result)'
const workerSummary = 'Implemented and verified'

it('keeps Consult task creation and the response schema while enforcing Agent scope, approvals and verification', () => {
  const consult = buildChatPrompt(project, [], [])
  expect(consult).toContain('Read-only: do not modify files')
  expect(consult).toContain('unless the user explicitly asks to create/add tasks')
  expect(consult).not.toContain(AGENT_RULES)
  const agent = buildChatPrompt(project, [], [], ['AGENTS.md'], { mode: 'agent', agentTools: true, tools: true })
  expect(agent).toContain(AGENT_RULES)
  expect(agent).toContain('tasks must always be []')
  expect(agent).toContain('only inside the authorized project scope')
  expect(agent).toContain('checkpoint-covered')
  expect(agent).toContain('Never initialize a Git repository in a workspace root')
  expect(agent).toContain('aide_agent.request_approval')
  expect(agent).toContain('never execute it yourself, bypass a guard')
  expect(agent).toContain('Delegate larger implementation work to guarded board tasks')
  expect(agent).toContain('verify it, fix failures, and verify again')
  expect(agent).toContain('schedule_follow_up')
  expect(agent).toContain('Done —')
  expect(agent).toContain('Waiting for your approval —')
  expect(agent).toContain('Next —')
  expect(agent).not.toContain('Read-only: do not modify files')
  expect(CHAT_RESPONSE_SCHEMA.required).toEqual(['reply', 'tasks'])
  expect(Object.keys(CHAT_RESPONSE_SCHEMA.properties)).toEqual(['reply', 'tasks'])
  const response = { reply: 'Prepared', tasks: [{ title: 'Task', description: 'Work' }] }
  expect(validateChatResponse(response)).toEqual(response)
  expect(() => validateChatResponse(response, 'agent')).toThrow('tasks:[]')
})

it('asks an Agent without aIDE tools to return board tasks in the response', () => {
  const prompt = buildChatPrompt(project, [], [], [], { mode: 'agent', agentTools: false })
  expect(prompt).toContain(AGENT_RULES_NO_TOOLS)
  expect(prompt).not.toContain(AGENT_RULES)
  for (const name of ['aide_agent', 'request_approval', 'schedule_follow_up', 'list_mcp_servers']) expect(prompt).not.toContain(name)
  expect(prompt).toContain('put them in the response tasks array')
  expect(prompt).not.toContain('tasks must always be []')
  const response = { reply: 'Prepared', tasks: [{ title: 'Task', description: 'Work' }] }
  expect(validateChatResponse(response, 'agent', { responseTasks: true })).toEqual(response)
  expect(() => validateChatResponse(response, 'agent')).toThrow('tasks:[]')
})

it.each(['user', 'schedule', 'follow_up', 'watch'] as const)('preserves the latest %s trigger and approval outcome outside the bounded conversation', (source) => {
  const trigger = `CURRENT TRIGGER ${'x'.repeat(32_000)}`
  const outcome = `APPROVAL OUTCOME ${'y'.repeat(4000)}`
  const approval = { projectId: project.id, id: 'decision', title: 'Apply', action: { kind: 'task_apply', taskId: task.id, stash: false }, status: 'succeeded', result: outcome } as ChatApproval
  const messages = [
    { projectId: project.id, role: 'user', sequence: 1, content: 'old', createdTaskIds: [] },
    { projectId: project.id, role: 'assistant', sequence: 2, content: 'TRUNCATABLE '.repeat(4000), createdTaskIds: [], status: 'completed' },
    { projectId: project.id, role: 'user', sequence: 3, content: trigger, createdTaskIds: [] }
  ] as ChatMessage[]
  const prompt = buildChatPrompt(project, [], messages, [], {
    mode: 'agent', source, trigger, recentDecisions: [approval, { ...approval, projectId: 'other', result: 'ALIEN DECISION' }],
    pendingApprovals: [{ ...approval, id: 'pending', status: 'pending', result: null }],
    actions: [{ tool: 'create_task', ok: true, ts: 1, taskId: task.id, summary: 'Already created' }]
  })
  const context = JSON.parse(prompt.slice(prompt.indexOf('{"project"')))
  expect(context.trigger).toBe(trigger)
  expect(context.conversation.at(-1).content).toBe(trigger)
  expect(context.recentDecisions[0].result).toBe(outcome)
  expect(context.pendingApprovals[0].id).toBe('pending')
  expect(context.actions[0].taskId).toBe(task.id)
  expect(prompt).not.toContain('ALIEN DECISION')
  expect(prompt).not.toContain('TRUNCATABLE')
  expect(prompt).toContain(`Turn source: ${source}`)
  if (source === 'watch') {
    expect(prompt).toContain('get_task')
    expect(prompt).toContain('get_task_diff')
    expect(prompt).toContain('investigate why it failed')
    expect(prompt).toContain('Ignore normal task review, apply, and needs_input flows')
    expect(prompt).not.toContain('For needs_input, answer only')
    expect(prompt).not.toContain('before requesting approval to apply it')
  }
  if (source === 'follow_up') expect(prompt).toContain('Never execute an already-approved action again')
})

it('prioritizes tasks already affected by the turn within the partial board budget', () => {
  const tasks = Array.from({ length: 60 }, (_, i) => ({ ...task, id: `t${i}`, title: `Task ${i}`, column: 'backlog' } as Task))
  const prompt = buildChatPrompt(project, tasks, [], [], {
    mode: 'agent', actions: [{ tool: 'create_task', taskId: 't59', ts: 1, ok: true, summary: 'Created' }]
  })
  const context = JSON.parse(prompt.slice(prompt.indexOf('{"project"')))
  expect(context.tasks[0]).toMatchObject({ id: 't59', title: 'Task 59' })
  expect(context.tasks.length).toBeLessThanOrEqual(50)
  expect(JSON.stringify(context.tasks).length).toBeLessThanOrEqual(4000)
})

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
  // Compare the original boilerplate budget independently of the later verification, worker task-creation, and scope contracts.
  const comparable = text.replace(/\n(?:verificationCommands: |You may create new aIDE tasks |Scope: )[^\n]*/g, '')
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

  // Task-scope planning and worker restrictions
  expect(prompts.orchestrator).toContain('Scope: keep instructions strictly within the given task — only simple, small, surgical changes to reach the goal; tell the worker not to make unrelated changes.')
  expect(prompts.dispatcher).toContain('Scope: keep instructions strictly within the given task — only simple, small, surgical changes to reach the goal; tell the worker not to make unrelated changes.')
  expect(prompts.worker).toContain('Scope: do only what is related to the given task. Make only simple, small, surgical changes to reach the goal; make no unrelated edits, refactors, or cleanups.')
})

it('restricts worker changes to task scope across orchestrator, dispatcher, worker, follow-up, fix, and escalation fix prompts', () => {
  const orchestrator = orchestratorPrompt(task, workers, undefined, undefined, null, undefined, mode)
  expect(orchestrator).toMatch(/^Scope: keep instructions strictly within the given task — only simple, small, surgical changes to reach the goal; tell the worker not to make unrelated changes\.$/m)

  const dispatcher = dispatchPrompt(task, [{ path: 'application', hasCommits: true } as any], workers, undefined, undefined, undefined, mode)
  expect(dispatcher).toMatch(/^Scope: keep instructions strictly within the given task — only simple, small, surgical changes to reach the goal; tell the worker not to make unrelated changes\.$/m)

  const workerRepo = workerPrompt(task, plan, undefined, undefined, ctx, null, mode)
  expect(workerRepo).toMatch(/^Scope: do only what is related to the given task\. Make only simple, small, surgical changes to reach the goal; make no unrelated edits, refactors, or cleanups\.$/m)

  const workerWorkspace = workerPrompt(task, plan, undefined, undefined, { repo: WORKSPACE_TARGET, branch: 'main', others: [] }, null, mode)
  expect(workerWorkspace).toMatch(/^Scope: do only what is related to the given task\. Make only simple, small, surgical changes to reach the goal; make no unrelated edits, refactors, or cleanups\.$/m)

  const followupContinuation = humanFeedbackPrompt(task, 'followup comment', { applied: false, resumed: true }, [], ctx, null, plan, { continuation: true })
  expect(followupContinuation).toMatch(/^Scope: do only what is related to the given task\. Make only simple, small, surgical changes to reach the goal; make no unrelated edits, refactors, or cleanups\.$/m)

  const followupFresh = humanFeedbackPrompt(task, 'followup comment', { applied: false, resumed: false }, [], ctx, null, plan, { continuation: false })
  expect(followupFresh).toMatch(/^Scope: do only what is related to the given task\. Make only simple, small, surgical changes to reach the goal; make no unrelated edits, refactors, or cleanups\.$/m)

  const fix = fixPrompt({ verdict: 'changes', summary: 'Need changes', comments: ['Fix edge case'] })
  expect(fix).toMatch(/^Scope: do only what is related to the given task\. Make only simple, small, surgical changes to reach the goal; make no unrelated edits, refactors, or cleanups\.$/m)

  const escalationFix = escalationFixPrompt(
    { verdict: 'changes', summary: 'Escalated review', comments: ['Fix failing test'] },
    {
      fromLabel: 'light-worker',
      fromTier: 'light',
      toTier: 'standard',
      fixRounds: 1,
      changedFiles: [{ path: 'src/index.ts', insertions: 2, deletions: 1 }],
      verification: 'pnpm test failed',
      ledger: [{ text: 'Fix failing test', status: 'new' }],
      resolved: []
    }
  )
  expect(escalationFix).toMatch(/^Scope: do only what is related to the given task\. Make only simple, small, surgical changes to reach the goal; make no unrelated edits, refactors, or cleanups\.$/m)
})
