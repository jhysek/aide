import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRunOptions, AgentResult } from '../src/main/agents/types'
import type { Project, Task } from '../src/shared/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))

import { getDb, initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { emit } from '../src/main/events'
import { cancelTask, isRunning, startTask, steerTask } from '../src/main/orchestration/pipeline'
import { tasks } from '../src/main/services/tasks'

let root: string
let project: Project
let output: string
let calls: AgentRunOptions[]
const result = (): AgentResult => ({ finalText: output, isError: false, cancelled: false, structured: null, sessionId: 'planner', exitCode: 0 })

beforeEach(() => {
  vi.clearAllMocks()
  root = mkdtempSync(join(tmpdir(), 'aide-plan-'))
  initDb(join(root, 'data'))
  mkdirSync(join(root, 'project'))
  writeFileSync(join(root, 'project', 'AGENTS.md'), 'Study the existing settings first.')
  project = repo.createProject('Project', join(root, 'project'))
  project.settings.docsDir = 'design/plans'
  repo.updateProject(project.id, { settings: project.settings })
  output = '```markdown\n# Dark mode\n\n## Goal\nSupport dark mode.\n```'
  calls = []
  vi.mocked(getAdapter).mockImplementation(() => ({
    provider: 'claude',
    run(opts) {
      calls.push(opts)
      return { result: Promise.resolve(result()), cancel: vi.fn() }
    }
  }))
})
afterEach(() => { getDb().$client.close(); rmSync(root, { recursive: true, force: true }) })

async function wait(task: Task): Promise<Task> {
  await vi.waitFor(() => expect(isRunning(task.id)).toBe(false), { timeout: 5000, interval: 10 })
  return repo.getTask(task.id)
}
const create = () => repo.createTask({ projectId: project.id, title: 'Dark mode', description: 'Add dark mode', mode: 'plan' })

describe('plan mode pipeline', () => {
  it('creates preplanned tasks only for visible repos with a tier, including workspace files', async () => {
    for (const name of ['app', 'hidden']) {
      execFileSync('git', ['init', '-q', join(project.path, name)])
    }
    project.settings.hiddenRepos = ['hidden']
    repo.updateProject(project.id, { settings: project.settings })
    const requests = [
      { title: 'App', description: 'Edit app', repo: 'app', tier: 'light', review: false },
      { title: 'Workspace', description: 'Edit loose files', repo: '@workspace', tier: 'trivial' },
      { title: 'Unknown', description: '', repo: 'unknown', tier: 'light' },
      { title: 'Hidden', description: '', repo: 'hidden', tier: 'light' },
      { title: 'No tier', description: '', repo: 'app' },
      { title: 'No repo', description: '', tier: 'light' }
    ]
    output = `# Dark mode\n<create_tasks>${JSON.stringify(requests)}</create_tasks>`
    const task = create()
    startTask(task.id)
    expect((await wait(task)).column).toBe('done')
    const children = repo.listTasks(project.id).filter((t) => t.parentId === task.id)
    expect(children).toHaveLength(6)
    for (const child of children) {
      expect(child).toMatchObject({ repo: null, mode: 'implement', column: 'backlog' })
      const request = requests.find((r) => r.title === child.title)!
      if (['App', 'Workspace'].includes(child.title)) {
        expect(child.dispatchPlan).toEqual({ summary: child.title, question: '', assignments: [{ repo: request.repo, newRepo: false, title: child.title, tier: request.tier, workerIndex: -1, review: request.review !== false, executor: 'worker', summary: child.title, instructions: '', acceptanceCriteria: [], verificationCommands: [], targetFiles: [], referenceFiles: [], images: [] }] })
      } else expect(child.dispatchPlan).toBeNull()
    }
    const events = repo.listRuns(task.id).flatMap((r) => repo.listRunEvents(r.id))
    expect(events.some((e) => e.event.type === 'system' && e.event.text.includes('- App (app · light, preplanned)'))).toBe(true)
    expect(readFileSync(join(project.path, repo.getTask(task.id).documentPath!), 'utf8')).not.toContain('create_tasks')
  })

  it.each([undefined, 'unknown', '@workspace'])('resolves preplanned tasks to the project root repo regardless of requested repo (%s)', async (requestedRepo) => {
    execFileSync('git', ['init', '-q', project.path])
    output = `# Dark mode\n<create_tasks>${JSON.stringify([{ title: 'Edit', description: 'Do it', repo: requestedRepo, tier: 'standard' }])}</create_tasks>`
    const task = create()
    startTask(task.id)
    await wait(task)
    const child = repo.listTasks(project.id).find((t) => t.parentId === task.id)!
    expect(child.repo).toBeNull()
    expect(child.dispatchPlan?.assignments[0]).toMatchObject({ repo: '.', tier: 'standard', instructions: '', workerIndex: -1 })
  })

  it('runs one read-only orchestrator, saves Markdown, and never creates worktrees or implementation runs', async () => {
    const task = repo.updateTask(create().id, { skipReview: true })
    startTask(task.id)
    const saved = await wait(task)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ cwd: project.path, readOnly: true, model: project.settings.agents.orchestrator.model })
    expect(calls[0].jsonSchema).toBeUndefined()
    expect(calls[0].prompt).toContain('Do not implement anything')
    expect(saved).toMatchObject({ mode: 'plan', column: 'done', runState: 'idle', worktreePath: null, branch: null, repo: null, appliedCommit: null })
    expect(saved.documentPath).toMatch(/^design\/plans\/\d{4}-\d{2}-\d{2}-dark-mode.md$/)
    expect(readFileSync(join(project.path, saved.documentPath!), 'utf8')).toBe('# Dark mode\n\n## Goal\nSupport dark mode.\n')
    expect(repo.listRuns(task.id).map((r) => r.role)).toEqual(['orchestrator'])
    expect(repo.listTasks(project.id)).toHaveLength(1)
    expect(existsSync(join(project.path, '.git'))).toBe(false)
    const events = repo.listRunEvents(repo.listRuns(task.id)[0].id)
    expect(events.some((e) => e.event.type === 'system' && e.event.text === `Plan saved to ${saved.documentPath}`)).toBe(true)
    expect(await tasks.diffSummary(task.id)).toMatchObject({ hasChanges: false })
    expect(await tasks.conflicts(task.id)).toEqual({ withMain: [], inWorktree: [] })
    expect(await tasks.apply(task.id)).toMatchObject({ ok: false })
  })
  it('revises the same document using the current plan and feedback', async () => {
    const task = create()
    startTask(task.id)
    const first = await wait(task)
    output = '# Dark mode\n\n## Goal\nAlso support system theme.'
    await tasks.requestChanges(task.id, 'Include system theme')
    const revised = await wait(task)
    expect(revised.documentPath).toBe(first.documentPath)
    expect(calls[1].prompt).toContain('Support dark mode.')
    expect(calls[1].prompt).toContain('Include system theme')
    expect(readFileSync(join(project.path, revised.documentPath!), 'utf8')).toContain('Also support system theme.')
    expect(repo.listRuns(task.id).map((r) => r.role)).toEqual(['orchestrator', 'orchestrator'])
  })
  it('revises the original plan file after changing the documents folder', async () => {
    const task = create()
    startTask(task.id)
    const first = await wait(task)
    project.settings.docsDir = 'notes/roadmaps'
    repo.updateProject(project.id, { settings: project.settings })
    output = '# Dark mode\n\nAlso support system theme.'
    await tasks.requestChanges(task.id, 'Include system theme')
    const revised = await wait(task)
    expect(revised).toMatchObject({ documentPath: first.documentPath, column: 'done', runState: 'idle' })
    expect(calls[1].prompt).toContain('Support dark mode.')
    expect(calls[1].prompt).toContain('Include system theme')
    expect(readFileSync(join(project.path, first.documentPath!), 'utf8')).toContain('Also support system theme.')
    expect(existsSync(join(project.path, 'notes'))).toBe(false)
  })
  it('waits for an answer without saving a document when the planner is blocked', async () => {
    output = '<needs_input>Which themes should be supported?</needs_input>'
    const task = create()
    startTask(task.id)
    expect(await wait(task)).toMatchObject({ column: 'in_progress', runState: 'needs_input', documentPath: null, statusText: 'Which themes should be supported?' })
    expect(existsSync(join(project.path, 'design'))).toBe(false)
  })
  it('fails clearly on empty output', async () => {
    output = '  '
    const task = create()
    startTask(task.id)
    const failed = await wait(task)
    expect(failed.runState).toBe('failed')
    expect(failed.statusText).toContain('empty Markdown document')
    expect(failed.documentPath).toBeNull()
  })
  it('incorporates steering sent while the planner is running before saving', async () => {
    let complete!: (value: AgentResult) => void
    vi.mocked(getAdapter).mockImplementation(() => ({ provider: 'claude', run(opts) {
      calls.push(opts)
      return { result: calls.length === 1 ? new Promise((resolve) => { complete = resolve }) : Promise.resolve(result()), cancel: vi.fn() }
    } }))
    const task = create()
    startTask(task.id)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(steerTask(task.id, 'Also include system theme')).toBe(true)
    complete(result())
    expect((await wait(task)).column).toBe('done')
    expect(calls).toHaveLength(2)
    expect(calls[1].prompt).toContain('Also include system theme')
    expect(calls.every((c) => c.readOnly)).toBe(true)
    expect(repo.listRuns(task.id).every((r) => r.role === 'orchestrator')).toBe(true)
  })
  it.each(['', '```markdown\n\n```'])('retains the existing plan and feedback when a steered intermediate reply is empty (%j)', async (intermediate) => {
    const task = create()
    startTask(task.id)
    const first = await wait(task)
    calls.length = 0
    vi.mocked(emit.taskChanged).mockClear()
    let complete!: (value: AgentResult) => void
    vi.mocked(getAdapter).mockImplementation(() => ({ provider: 'claude', run(opts) {
      calls.push(opts)
      return { result: calls.length === 1 ? new Promise((resolve) => { complete = resolve }) : Promise.resolve(result()), cancel: vi.fn() }
    } }))
    output = '# Dark mode\n\nSupport manual and system themes.'
    await tasks.requestChanges(task.id, 'Include a manual toggle')
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(steerTask(task.id, 'Also include system theme')).toBe(true)
    complete({ ...result(), finalText: intermediate })
    expect(await wait(task)).toMatchObject({ documentPath: first.documentPath, column: 'done', runState: 'idle' })
    expect(calls).toHaveLength(2)
    expect(calls[1].prompt).toContain('Support dark mode.')
    expect(calls[1].prompt).toContain('Include a manual toggle')
    expect(calls[1].prompt).toContain('Also include system theme')
    expect(vi.mocked(emit.taskChanged).mock.calls.map(([t]) => t.runState)).not.toContain('failed')
    expect(readFileSync(join(project.path, first.documentPath!), 'utf8')).toContain('Support manual and system themes.')
  })
  it('does not save after cancellation', async () => {
    let complete!: (value: AgentResult) => void
    vi.mocked(getAdapter).mockImplementation(() => ({ provider: 'claude', run(opts) {
      calls.push(opts)
      return { result: new Promise((resolve) => { complete = resolve }), cancel: () => complete({ ...result(), cancelled: true }) }
    } }))
    const task = create()
    startTask(task.id)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    cancelTask(task.id)
    expect(await wait(task)).toMatchObject({ runState: 'idle', documentPath: null, statusText: 'Stopped' })
    expect(existsSync(join(project.path, 'design'))).toBe(false)
  })
  it('defaults task mode and validates new requests', () => {
    expect(repo.createTask({ projectId: project.id, title: 'Normal task', description: '' }).mode).toBe('implement')
    expect(() => tasks.create({ projectId: project.id, title: 'Bad', description: '', mode: 'other' as any })).toThrow('Invalid task mode')
  })

  it.each([19, 20])('validates deduplicated planner inheritance before creating children (%i parent attachments plus steering)', async (count) => {
    const attachmentsDir = join(root, 'attachments')
    initAttachments(attachmentsDir)
    const uploads = Array.from({ length: count }, (_, i) => ({
      name: `spec-${i}.${i % 2 ? 'png' : 'md'}`,
      mimeType: i % 2 ? 'image/png' : 'text/markdown',
      data: new TextEncoder().encode(`spec ${i}`)
    }))
    let task = tasks.create({ projectId: project.id, title: 'Plan', description: 'Create tasks', mode: 'plan', images: uploads.slice(0, 10) })
    task = await tasks.addAttachments(task.id, uploads.slice(10))
    output = `# Plan\n<create_tasks>${JSON.stringify([
      { title: 'One', description: 'First task' },
      { title: 'Two', description: 'Second task' }
    ])}</create_tasks>`
    let complete!: (value: AgentResult) => void
    vi.mocked(getAdapter).mockImplementation(() => ({ provider: 'claude', run(opts) {
      calls.push(opts)
      return { result: calls.length === 1 ? new Promise((resolve) => { complete = resolve }) : Promise.resolve(result()), cancel: vi.fn() }
    } }))
    // Parent paths repeated as feedback must count only once when inherited.
    startTask(task.id, { feedbackDocuments: task.attachments.filter((a) => a.mimeType === 'text/markdown').map((a) => a.path) })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    await tasks.steer(task.id, 'Also follow this PDF', [{ name: 'new-spec.pdf', mimeType: '', data: new TextEncoder().encode('%PDF-1.4 new') }])
    complete(result())
    const saved = await wait(task)
    const children = repo.listTasks(project.id).filter((t) => t.parentId === task.id)
    if (count === 20) {
      expect(saved.runState).toBe('failed')
      expect(saved.statusText).toContain('at most 20 attachments')
      expect(children).toEqual([])
      expect(readdirSync(attachmentsDir)).toEqual([task.id])
      expect(saved.documentPath).toBeNull()
      expect(existsSync(join(project.path, 'design'))).toBe(false)
    } else {
      expect(saved.column).toBe('done')
      expect(children).toHaveLength(2)
      for (const child of children) {
        expect(child.attachments).toHaveLength(20)
        expect(child.attachments.at(-1)).toMatchObject({ name: 'new-spec.pdf', mimeType: 'application/pdf' })
        expect(child.attachments.every((a) => existsSync(a.path))).toBe(true)
      }
    }
    expect(saved.attachments).toEqual(task.attachments)
    expect(readdirSync(join(attachmentsDir, task.id))).toHaveLength(count + 1)
  })

  it('copies parent attachments to tasks created by planner and preserves them after removing the parent', async () => {
    const attachmentsDir = join(root, 'attachments')
    initAttachments(attachmentsDir)
    for (const name of ['app', 'api']) {
      execFileSync('git', ['init', '-q', join(project.path, name)])
      writeFileSync(join(project.path, name, 'README.md'), `# ${name}\n`)
      execFileSync('git', ['add', '-A'], { cwd: join(project.path, name) })
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init'], { cwd: join(project.path, name) })
    }
    output = `# Plan\n<create_tasks>${JSON.stringify([
      { title: 'App work', description: 'Update app', repo: 'app', tier: 'light', review: false },
      { title: 'API work', description: 'Update api', repo: 'api', tier: 'light', review: false }
    ])}</create_tasks>`

    const planTask = tasks.create({
      projectId: project.id,
      title: 'Dark mode plan',
      description: 'Plan dark mode',
      mode: 'plan',
      images: [
        { name: 'spec.pdf', mimeType: 'application/pdf', data: new TextEncoder().encode('%PDF-1.4 plan') },
        { name: 'notes.md', mimeType: '', data: new TextEncoder().encode('# Notes') }
      ]
    })
    startTask(planTask.id)
    expect((await wait(planTask)).column).toBe('done')

    const children = repo.listTasks(project.id).filter((t) => t.parentId === planTask.id)
    expect(children).toHaveLength(2)
    for (const child of children) {
      expect(child.attachments).toHaveLength(2)
      expect(child.attachments.map((a) => ({ name: a.name, mimeType: a.mimeType }))).toEqual([
        { name: 'spec.pdf', mimeType: 'application/pdf' },
        { name: 'notes.md', mimeType: 'text/markdown' }
      ])
      expect(child.attachments.every((a) => a.path.includes(child.id) && existsSync(a.path))).toBe(true)
    }

    // Removing the parent deletes parent's folder while keeping child attachments intact and runnable.
    await tasks.remove(planTask.id)
    expect(existsSync(join(attachmentsDir, planTask.id))).toBe(false)
    for (const child of children) {
      expect(child.attachments.every((a) => existsSync(a.path))).toBe(true)
      expect(tasks.attachmentData(child.id, child.attachments[0].id)).toMatch(/^data:application\/pdf;base64,/)
    }

    calls.length = 0
    vi.mocked(getAdapter).mockImplementation(() => ({
      provider: 'claude',
      run(opts) {
        calls.push(opts)
        writeFileSync(join(opts.cwd, 'work.txt'), 'done\n')
        return { result: Promise.resolve(result()), cancel: vi.fn() }
      }
    }))
    startTask(children[0].id)
    await wait(children[0])
    expect(calls[0].images ?? []).toEqual([])
    expect(calls[0].readablePaths).toEqual(children[0].attachments.map((a) => a.path))
    expect(calls[0].prompt).toContain(children[0].attachments[0].path)
    expect(calls[0].prompt).toContain(children[0].attachments[1].path)
  })
})
