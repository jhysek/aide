import { expect, it } from 'vitest'
import { dispatchPrompt, orchestratorPrompt, workerPrompt } from '../src/main/orchestration/prompts'
import { WORKSPACE_TARGET, type AgentConfig, type Task } from '../src/shared/types'

const task = { id: 'fixture-task', projectId: 'p', title: 'Implement audit records', description: 'Persist audit records.', attachments: [], mode: 'implement' } as unknown as Task
const workers: AgentConfig[] = [{ provider: 'codex', model: 'gpt-5.5', tier: 'standard' }]
const plan = { tier: 'standard' as const, workerIndex: 0, review: true, executor: 'worker' as const, summary: 'Audit exports', instructions: 'Update the export tests.', images: [], question: '' }
const ctx = { repo: 'application', branch: 'aide/fixture', others: [] }
const mode = { tools: true }

it('limits gated repository workers to targeted tests', () => {
  const prompt = workerPrompt(task, plan, undefined, undefined, ctx, null, mode, undefined, true)
  expect(prompt).toContain('Never run the whole test suite')
  for (const example of ['vitest', 'jest', 'rspec', 'rails test']) expect(prompt).toContain(example)
  expect(workerPrompt(task, plan, undefined, undefined, ctx, null, mode, undefined, false)).not.toContain('Never run the whole test suite')
  expect(workerPrompt(task, plan, undefined, undefined, { ...ctx, repo: WORKSPACE_TARGET }, null, mode, undefined, true)).not.toContain('Never run the whole test suite')
})

it('instructs orchestrators and dispatchers to pass the rule to workers', () => {
  for (const prompt of [orchestratorPrompt(task, workers), dispatchPrompt(task, [{ path: 'application', hasCommits: true, manifests: [] } as any], workers)]) {
    expect(prompt).toContain('JS/TS or Ruby')
    expect(prompt).toContain('never the whole suite')
    expect(prompt).toContain("each worker's instructions")
  }
})
