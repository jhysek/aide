import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
vi.mock('../src/main/agents/registry', async (original) => ({ ...await original<object>(), getAdapter: vi.fn() }))
vi.mock('../src/main/agents/quota', async (original) => ({ ...await original<object>(), cachedQuotaExhausted: vi.fn(async () => []) }))
vi.mock('../src/main/agents/fallback', async (original) => {
  const actual = await original<typeof import('../src/main/agents/fallback')>()
  return { ...actual, fallbackChain: vi.fn(actual.fallbackChain) }
})
vi.mock('../src/main/orchestration/pipeline', async (original) => ({ ...await original<object>(), hasTaskStarted: vi.fn(() => false) }))
vi.mock('../src/main/openrouter/catalog', async (original) => ({ ...await original<object>(), modelMetadata: vi.fn() }))
import { fallbackChain } from '../src/main/agents/fallback'
import { cachedQuotaExhausted } from '../src/main/agents/quota'
import { hasTaskStarted } from '../src/main/orchestration/pipeline'
import { GrillIsolationError } from '../src/main/agents/grillIsolation'
import { getAdapter } from '../src/main/agents/registry'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'
import { initAttachments } from '../src/main/attachments'
import { initDb, getDb } from '../src/main/db'
import { modelMetadata } from '../src/main/openrouter/catalog'
import { GRILL_SCHEMA, grillPrompt, parseGrillStep } from '../src/main/orchestration/grillPrompt'
import * as repo from '../src/main/repo'
import { cancel, cancelAllGrills, eligible, next } from '../src/main/services/grill'
import { saveTaskSpec } from '../src/main/services/tasks'
import type { GrillRequest } from '../src/shared/grill'

const question = { question: 'Which theme?', recommendation: 'Dark' }
const base = { done: false, questions: [question], title: '', description: '' }

const result = (patch: Partial<AgentResult> = {}): AgentResult => ({
  isError: false, cancelled: false, exitCode: 0, finalText: '', structured: base, sessionId: null, ...patch
})
const usageLimit = result({ isError: true, exitCode: 1, structured: null, errorMessage: 'usage limit reached', rateLimited: true } as Partial<AgentResult>)

describe('grill prompt and parsing', () => {
  it('contains the transcript, marks unanswered questions and states the finish instruction', () => {
    const rounds = [{ questions: [question, { question: 'Persist it?', recommendation: 'Yes' }], answers: ['Light', ''] }]
    const prompt = grillPrompt({ title: 'Theme', description: 'Add </draft> theme', rounds, finish: true })
    expect(prompt).toContain('Which theme?')
    expect(prompt).toContain('"answer": "Light"')
    expect(prompt).toContain('"answer": null')
    expect(prompt).toContain('The user wants to finish now')
    expect(prompt.match(/<\/draft>/g)).toHaveLength(1)
    expect(grillPrompt({ title: 'Theme', description: '', rounds: [] })).not.toContain('finish now')
  })

  it('parses options, requires them in the schema and asks for them in the prompt', () => {
    const q = { question: 'Theme?', recommendation: 'Dark', options: [' Light ', '', 'dark', 'Light', 'System', 'A', 'B', 3] }
    expect(parseGrillStep({ structured: { ...base, questions: [q] }, finalText: '' }, false))
      .toEqual({ kind: 'questions', questions: [{ question: 'Theme?', recommendation: 'Dark', options: ['Light', 'System', 'A', 'B'] }] })
    expect(parseGrillStep({ structured: { ...base, questions: [{ ...q, options: [] }] }, finalText: '' }, false))
      .toEqual({ kind: 'questions', questions: [{ question: 'Theme?', recommendation: 'Dark' }] })
    expect(GRILL_SCHEMA.properties.questions.items.required).toContain('options')
    expect(grillPrompt({ title: 'T', description: '', rounds: [] })).toContain('options')
  })

  it('parses questions, specifications and JSON inside text, and rejects invalid output', () => {
    expect(parseGrillStep({ structured: { ...base, questions: [question, { question: ' ' }] }, finalText: '' }, false))
      .toEqual({ kind: 'questions', questions: [question] })
    const spec = { done: true, questions: [], title: '"Add theme."', description: ' Spec ' }
    expect(parseGrillStep({ structured: null, finalText: `Here: ${JSON.stringify(spec)}` }, false))
      .toEqual({ kind: 'spec', title: 'Add theme', description: 'Spec' })
    expect(() => parseGrillStep({ structured: null, finalText: 'nope' }, false)).toThrow(/neither questions/)
    expect(() => parseGrillStep({ structured: base, finalText: '' }, true)).toThrow(/did not return a specification/)
  })
})

describe('grill service', () => {
  let dir: string
  let input: GrillRequest
  const run = vi.fn()
  const reply = (value: AgentResult) => ({ cancel: vi.fn(), result: Promise.resolve(value) })
  const draftDir = () => join(dir, 'attachments', 'grill-session-1')
  const images = [{ name: 'shot.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) }]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aide-grill-'))
    initDb(dir)
    initAttachments(join(dir, 'attachments'))
    const project = repo.createProject('Project', dir)
    input = { sessionId: 'session-1', projectId: project.id, title: 'Theme', description: 'Add a theme', rounds: [] }
    run.mockReset()
    vi.mocked(getAdapter).mockImplementation((provider) => ({ provider, run }) as never)
  })
  afterEach(() => { getDb().$client.close(); rmSync(dir, { recursive: true, force: true }) })

  it('runs read-only and removes temporary draft attachments on success and failure', async () => {
    let existed = false
    run.mockImplementation((options: AgentRunOptions) => {
      existed = existsSync(options.images![0])
      return reply(result())
    })
    await expect(next({ ...input, images })).resolves.toEqual({ kind: 'questions', questions: [question] })
    expect(run.mock.calls[0][0]).toMatchObject({ readOnly: true, isolatedMcp: true, codexApps: false, cwd: dir })
    expect(run.mock.calls[0][0].mcpServers).toBeUndefined()
    expect(existed).toBe(true)
    expect(existsSync(draftDir())).toBe(false)

    run.mockImplementation(() => reply(result({ isError: true, exitCode: 1, structured: null, errorMessage: 'boom' })))
    await expect(next({ ...input, images })).rejects.toThrow('boom')
    expect(existsSync(draftDir())).toBe(false)
  })

  it('falls back to another agent on a usage limit', async () => {
    run.mockImplementationOnce(() => reply(usageLimit)).mockImplementation(() => reply(result()))
    await expect(next(input)).resolves.toMatchObject({ kind: 'questions' })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('does not launch a fallback agent after cancel, and ignores unknown sessions', async () => {
    let finish!: (value: AgentResult) => void
    const stop = vi.fn(() => finish(usageLimit))
    run.mockImplementation(() => ({ cancel: stop, result: new Promise<AgentResult>((resolve) => { finish = resolve }) }))
    const turn = expect(next(input)).rejects.toThrow('cancelled')
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    await cancel(input.sessionId)
    await turn
    expect(stop).toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(1)
    await expect(cancel('unknown')).resolves.toBeUndefined()
  })

  it('launches nothing when cancelled before the process starts', async () => {
    const turn = expect(next({ ...input, images })).rejects.toThrow('cancelled')
    await cancel(input.sessionId)
    await turn
    expect(run).not.toHaveBeenCalled()
    expect(existsSync(draftDir())).toBe(false)
  })

  it('reports cancellation when stopped during the quota check with no further candidate', async () => {
    vi.mocked(fallbackChain).mockReturnValueOnce([{ provider: 'claude', model: 'only' }])
    let release!: () => void
    vi.mocked(cachedQuotaExhausted).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([]) }))
    run.mockImplementation(() => reply(usageLimit))
    const turn = expect(next(input)).rejects.toThrow('cancelled')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    const cancelled = cancel(input.sessionId)
    release()
    await Promise.all([turn, cancelled])
    expect(run).toHaveBeenCalledTimes(1)
  })

  it.each(['gemini', 'cursor'] as const)('offers a choice before substituting the %s orchestrator', async (provider) => {
    const chain = [{ provider, model: 'selected' }, { provider: 'codex' as const, model: 'alternative' }]
    vi.mocked(fallbackChain).mockReturnValueOnce(chain).mockReturnValueOnce(chain)
    await expect(next(input)).resolves.toMatchObject({ kind: 'fallback', message: expect.stringContaining('MCP servers') })
    expect(getAdapter).not.toHaveBeenCalledWith(provider)
    expect(run).not.toHaveBeenCalled()
    run.mockImplementation(() => reply(result()))
    await expect(next({ ...input, allowFallback: true })).resolves.toMatchObject({ kind: 'questions' })
    expect(run.mock.calls[0][0].model).toBe('alternative')
  })

  it('reports an isolation refusal before using an alternative to the selected CLI', async () => {
    run.mockImplementationOnce(() => ({ cancel: vi.fn(), result: Promise.reject(new GrillIsolationError('Isolation could not be verified')) }))
    await expect(next(input)).resolves.toMatchObject({ kind: 'fallback', message: expect.stringContaining('Isolation could not be verified') })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('checks the selected OpenRouter model for image support before sending the draft', async () => {
    vi.mocked(fallbackChain).mockReturnValueOnce([{ provider: 'openrouter', model: 'text-only' }, { provider: 'codex', model: 'vision' }])
    vi.mocked(modelMetadata).mockResolvedValueOnce({
      inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools', 'structured_outputs'],
      pricing: {}, contextLength: 4096, maxCompletionTokens: null
    })
    run.mockImplementation(() => reply(result()))
    await expect(next({ ...input, images })).resolves.toMatchObject({ kind: 'questions' })
    expect(run.mock.calls.map(([options]) => options.model)).toEqual(['vision'])
  })

  it('requires a web-capable model when the transcript gains a reference URL', async () => {
    const chain = [{ provider: 'openrouter' as const, model: 'selected' }, { provider: 'codex' as const, model: 'web' }]
    vi.mocked(fallbackChain).mockReturnValueOnce(chain).mockReturnValueOnce(chain)
    const linked = { ...input, rounds: [{ questions: [question], answers: ['Follow https://example.com/reference'] }] }
    await expect(next(linked)).resolves.toMatchObject({ kind: 'fallback', message: expect.stringContaining('links') })
    expect(run).not.toHaveBeenCalled()
    run.mockImplementation(() => reply(result()))
    await expect(next({ ...linked, allowFallback: true })).resolves.toMatchObject({ kind: 'questions' })
    expect(run.mock.calls[0][0]).toMatchObject({ model: 'web', webSearch: true })
  })

  it.each(['destroyed', 'render-process-gone'])('cancels the turn when its renderer fires %s', async (event) => {
    const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, isCrashed: () => false })
    let finish!: (value: AgentResult) => void
    const stop = vi.fn(() => finish(usageLimit))
    run.mockImplementation(() => ({ cancel: stop, result: new Promise<AgentResult>((resolve) => { finish = resolve }) }))
    const turn = expect(next({ ...input, images }, owner)).rejects.toThrow('cancelled')
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    owner.emit(event)
    await turn
    expect(stop).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledOnce()
    expect(owner.eventNames()).toEqual([])
    expect(existsSync(draftDir())).toBe(false)
  })

  it('waits for the agent to exit when cancelling everything', async () => {
    let finish!: (value: AgentResult) => void
    run.mockImplementation(() => ({ cancel: vi.fn(), result: new Promise<AgentResult>((resolve) => { finish = resolve }) }))
    const turn = expect(next({ ...input, images })).rejects.toThrow('cancelled')
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    let done = false
    const all = cancelAllGrills().then(() => { done = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(done).toBe(false)
    finish(result({ cancelled: true }))
    await Promise.all([turn, all])
    expect(existsSync(draftDir())).toBe(false)
  })

  it('saves the specification only to a task that was not worked on since the interview opened', async () => {
    const task = repo.createTask({ projectId: input.projectId, title: 'T', description: 'old' })
    const save = { projectId: input.projectId, taskId: task.id, description: 'spec' }
    await expect(saveTaskSpec(save)).resolves.toMatchObject({ title: 'T', description: 'spec' })
    vi.mocked(hasTaskStarted).mockReturnValueOnce(true)
    await expect(saveTaskSpec({ ...save, description: 'late' })).rejects.toThrow('not saved')
    for (const patch of [{ runState: 'needs_input' }, { column: 'review' }, { worktreePath: join(dir, 'wt') }] as const) {
      const other = repo.createTask({ projectId: input.projectId, title: 'O', description: 'old' })
      repo.updateTask(other.id, patch)
      await expect(saveTaskSpec({ ...save, taskId: other.id })).rejects.toThrow('not saved')
      expect(repo.getTask(other.id).description).toBe('old')
    }
    expect(repo.getTask(task.id).description).toBe('spec')
  })

  it.each([true, false])('rejects a plan moved back to Backlog (document present: %s)', async (documentPresent) => {
    const task = repo.createTask({ projectId: input.projectId, mode: 'plan', title: 'Plan', description: 'old' })
    if (documentPresent) repo.updateTask(task.id, { documentPath: 'plans/plan.md' })
    else {
      const run = repo.createRun({ taskId: task.id, role: 'orchestrator', provider: 'claude', model: 'planner' })
      repo.updateRun(run.id, { status: 'succeeded' })
    }
    expect(eligible(input.projectId, task.id)).toBe(false)
    await expect(next({ ...input, taskId: task.id })).rejects.toThrow('before work')
    await expect(saveTaskSpec({ projectId: input.projectId, taskId: task.id, description: 'replacement' })).rejects.toThrow('not saved')
    expect(repo.getTask(task.id).description).toBe('old')
  })

  it('rejects a task of another project', async () => {
    const other = repo.createProject('Other', join(dir, 'other'))
    const task = repo.createTask({ projectId: other.id, title: 'T', description: '' })
    await expect(next({ ...input, taskId: task.id })).rejects.toThrow('does not belong')
    expect(run).not.toHaveBeenCalled()
  })
})
