import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/mcp/inject', () => ({ resolveMcpForRun: vi.fn(async () => ({ servers: [], skipped: [] })), mcpRunMessage: () => '' }))
vi.mock('../src/main/projectTools/script', () => ({ projectToolsScript: vi.fn(() => '/app/out/main/projectTools.js') }))
import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { resolveMcpForRun } from '../src/main/mcp/inject'
import { startTask, isRunning, cancelTask } from '../src/main/orchestration/pipeline'
import type { AgentRunOptions } from '../src/main/agents/types'
let dir: string
let project: ReturnType<typeof repo.createProject>
let seen: AgentRunOptions[]
beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-metrics-'))
  initDb(join(dir, 'data'))
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: dir })
  sh('init', '-q'); sh('config', 'user.name', 'Test'); sh('config', 'user.email', 'test@example.com')
  writeFileSync(join(dir, 'file'), 'initial'); sh('add', 'file'); sh('commit', '-qm', 'initial')
  project = repo.createProject('test', dir)
  project = repo.updateProject(project.id, { settings: { ...project.settings, projectTools: false } })
  seen = []
  vi.mocked(resolveMcpForRun).mockResolvedValue({ servers: [], skipped: [] } as any)
  vi.mocked(getAdapter).mockImplementation((provider) => ({ provider, run(opts, onEvent) {
    seen.push(opts)
    onEvent({ type: 'tool', name: 'read', input: 'PRIVATE_TOOL_BODY' })
    return { result: Promise.resolve({ exitCode: 0, sessionId: 's', finalText: 'done', structured: null, isError: false, cancelled: false }), cancel() {} }
  } }))
})
afterEach(() => { getDb().$client.close(); rmSync(dir, { force: true, recursive: true }) })
async function run() {
  const t = repo.createTask({ projectId: project.id, title: 'metrics', description: 'PRIVATE_TASK_BODY' })
  startTask(t.id, { workerIndex: 0 })
  for (let i = 0; isRunning(t.id) && i < 500; i++) await new Promise((r) => setTimeout(r, 10))
  expect(isRunning(t.id)).toBe(false)
  return t
}
function metrics(id: string) { return repo.listRuns(id).map((r) => repo.listRunEvents(r.id).filter((e) => e.event.type === 'attempt_metrics').map((e) => e.event)) }
it('persists exactly one private finalized event with adapter-bound character counts', async () => {
  const t = await run()
  const records = metrics(t.id)
  expect(records).toHaveLength(1)
  expect(records[0]).toHaveLength(1)
  expect(records[0][0]).toMatchObject({ promptChars: seen[0].prompt.length, systemAppendChars: seen[0].systemAppend?.length ?? 0, toolEventCount: 1, outcome: 'succeeded', imageCount: 0 })
  expect(JSON.stringify(records)).not.toMatch(/PRIVATE_TASK_BODY|PRIVATE_TOOL_BODY|prompt"|credential/)
})
it('finalizes preparation failures', async () => {
  vi.mocked(resolveMcpForRun).mockRejectedValue(new Error('prepare failed'))
  expect(metrics((await run()).id)[0]).toEqual([expect.objectContaining({ outcome: 'preparation_failed', promptChars: 0 })])
})
it('finalizes process failures', async () => {
  vi.mocked(getAdapter).mockReturnValue({ provider: 'codex', run() { throw new Error('spawn failed') } })
  expect(metrics((await run()).id)[0]).toEqual([expect.objectContaining({ outcome: 'process_failed' })])
})
it('does not confirm cancelled delivery', async () => {
  vi.mocked(getAdapter).mockReturnValue({ provider: 'codex', run() {
    const task = repo.listTasks(project.id)[0]
    cancelTask(task.id)
    return { result: Promise.resolve({ exitCode: null, sessionId: 's', finalText: '', structured: null, isError: false, cancelled: true }), cancel() {} }
  } })
  expect(metrics((await run()).id)[0]).toEqual([expect.objectContaining({ outcome: 'cancelled', deliveryConfirmed: false })])
})

it('measures fallback attempts separately and records projectToolSchemaChars when aide_project is active', async () => {
  vi.mocked(resolveMcpForRun).mockImplementation(async ({ projectTools }: any) => ({
    servers: projectTools ? [{ name: 'aide_project', transport: 'stdio', command: 'node', args: [projectTools.script] }] : [],
    skipped: []
  }))
  project = repo.updateProject(project.id, { settings: { ...project.settings, projectTools: true } })
  let calls = 0
  vi.mocked(getAdapter).mockImplementation((provider) => ({
    provider,
    run(opts) {
      seen.push(opts)
      calls++
      if (calls === 1) {
        return {
          result: Promise.resolve({ exitCode: 1, sessionId: null, finalText: '', structured: null, isError: true, cancelled: false, errorMessage: 'usage limit reached' }),
          cancel() {}
        }
      }
      writeFileSync(join(opts.cwd, 'work.txt'), 'changed\n')
      return {
        result: Promise.resolve({ exitCode: 0, sessionId: 'fb', finalText: 'ok', structured: { verdict: 'approve', summary: 'ok', comments: [] }, isError: false, cancelled: false }),
        cancel() {}
      }
    }
  }))
  const t = await run()
  const perRun = metrics(t.id)
  // Worker primary failed (limit) -> worker fallback succeeded -> reviewer succeeded => 3 runs, 1 metrics event each.
  expect(perRun).toHaveLength(3)
  expect(perRun.every((m) => m.length === 1)).toBe(true)
  expect(perRun[0][0]).toMatchObject({ outcome: 'failed', deliveryConfirmed: false, contextMode: 'project-tools' })
  expect(perRun[0][0].projectToolSchemaChars).toBeGreaterThan(100)
  expect(perRun[1][0]).toMatchObject({ outcome: 'succeeded', deliveryConfirmed: true })
  expect(perRun[1][0].projectToolSchemaChars).toBeGreaterThan(100)
})
