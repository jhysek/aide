import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Project, Task } from '../src/shared/types'
import type { ProjectToolsContext } from '../src/shared/projectTools'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
// Pretend the server was built (out/main/projectTools.js); the agent CLIs are faked anyway.
vi.mock('../src/main/projectTools/script', () => ({ projectToolsScript: vi.fn(() => '/app/out/main/projectTools.js') }))
vi.mock('../src/main/projectTools/snapshot', async (orig) => {
  const actual = await orig<typeof import('../src/main/projectTools/snapshot')>()
  return { ...actual, writeProjectToolsContext: vi.fn(actual.writeProjectToolsContext) }
})

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { projectToolsScript } from '../src/main/projectTools/script'
import { writeProjectToolsContext } from '../src/main/projectTools/snapshot'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'
import { PROJECT_TOOLS_NOTE } from '../src/main/orchestration/prompts'
import { WORKSPACE_RULE } from '../src/main/orchestration/workspace'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const initRepo = (path: string) => {
  mkdirSync(path, { recursive: true })
  sh(path, 'init', '-q', '-b', 'main')
  sh(path, 'config', 'user.email', 't@example.com')
  sh(path, 'config', 'user.name', 'T')
  writeFileSync(join(path, 'README.md'), '# r\n')
  sh(path, 'add', '-A')
  sh(path, 'commit', '-q', '-m', 'init')
}
const ok = (structured: unknown, finalText = ''): AgentResult => ({ exitCode: 0, sessionId: 's', finalText, structured, isError: false, cancelled: false })

let dir: string
let root: string
let project: Project
let calls: { opts: AgentRunOptions; snapshot: ProjectToolsContext | null; file: string | null }[]

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-ptools-pipe-'))
  initDb(join(dir, 'data'))
  initAttachments(join(dir, 'attachments'))
  root = join(dir, 'workspace')
  mkdirSync(root)
  writeFileSync(join(root, 'AGENTS.md'), 'WORKSPACE AGENTS BODY\n')
  initRepo(join(root, 'api'))
  initRepo(join(root, 'web'))
  initRepo(join(root, 'hidden'))
  sh(join(root, 'api'), 'remote', 'add', 'origin', 'https://bob:SECRET_TOKEN@example.com/x/api.git')
  project = repo.createProject('ws', root)
  project = repo.updateProject(project.id, { settings: { ...project.settings, hiddenRepos: ['hidden'], repoDescriptions: { api: 'API DESCRIPTION', web: 'WEB DESCRIPTION' } } })
  calls = []
  vi.mocked(getAdapter).mockImplementation(() => ({
    provider: 'claude',
    run(opts: AgentRunOptions, event: (e: AgentEvent) => void) {
      const env = opts.mcpServers?.find((s) => s.name === 'aide_project')?.env
      const file = env?.AIDE_PROJECT_TOOLS_CONTEXT ?? null
      calls.push({ opts, file, snapshot: file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null })
      const props = (opts.jsonSchema as any)?.properties ?? {}
      let result: AgentResult
      if (props.assignments) result = ok({ summary: 'api', assignments: [{ repo: 'api', newRepo: false, title: 'Change api', tier: 'standard', workerIndex: 1, summary: 's', instructions: 'PLAN FOR API', images: [] }], question: '' })
      else if (props.verdict) result = ok({ verdict: 'approve', summary: 'fine', comments: [] })
      else if (props.tier) result = ok({ tier: 'light', workerIndex: 1, summary: 'plan', instructions: 'PLAN', images: [], question: '' })
      else {
        writeFileSync(join(opts.cwd, 'change.txt'), 'x\n')
        event({ type: 'result', text: 'done', isError: false })
        result = ok(null, 'done')
      }
      return { result: Promise.resolve(result), cancel: vi.fn() }
    }
  }))
})
afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

async function settle(): Promise<Task[]> {
  for (let i = 0; i < 200; i++) {
    const tasks = repo.listTasks(project.id)
    if (tasks.length && tasks.every((t) => !isRunning(t.id))) return tasks
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('pipeline did not finish')
}

describe('pipeline with built-in project tools', () => {
  it('gives every role a minimal prompt, the aide_project server, web search and a private snapshot that is cleaned up', async () => {
    const task = repo.createTask({ projectId: project.id, title: 'Add hello', description: 'Add a hello endpoint' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: 'api', runState: 'waiting' })
    expect(calls.map((c) => c.opts.readOnly ? ((c.opts.jsonSchema as any)?.properties?.verdict ? 'reviewer' : 'dispatch') : 'worker')).toEqual(['dispatch', 'worker', 'reviewer'])
    for (const { opts, snapshot, file } of calls) {
      expect(opts.mcpServers?.map((s) => s.name)).toContain('aide_project')
      expect(opts.webSearch).toBe(true)
      expect(opts.skipProjectDocs).toBe(true)
      expect(opts.prompt).toContain(PROJECT_TOOLS_NOTE)
      expect(opts.prompt).not.toMatch(/API DESCRIPTION|WEB DESCRIPTION|WORKSPACE AGENTS BODY/)
      expect(opts.systemAppend).toContain(WORKSPACE_RULE)
      expect(opts.systemAppend).not.toContain('WORKSPACE AGENTS BODY')
      // Snapshot: present during the run, never with secrets, removed afterwards.
      expect(snapshot).not.toBeNull()
      expect(JSON.stringify(snapshot)).not.toContain('SECRET_TOKEN')
      expect(snapshot!.repos.map((r) => r.path)).toEqual(['api', 'web'])
      expect(snapshot!.hiddenRepos).toEqual(['hidden'])
      expect(snapshot!.repos[0]).toMatchObject({ description: 'API DESCRIPTION', origin: 'https://example.com/x/api.git' })
      expect(existsSync(file!)).toBe(false)
    }
    const [dispatch, worker, reviewer] = calls
    expect(dispatch.opts.prompt).toContain('<repositories>\n- api\n- web\n</repositories>')
    expect(dispatch.snapshot).toMatchObject({ currentRepo: null, cwd: root })
    expect(worker.snapshot).toMatchObject({ currentRepo: 'api', cwd: worker.opts.cwd, task: { title: 'Add hello', planInstructions: 'PLAN FOR API' } })
    expect(worker.opts.prompt).toContain('PLAN FOR API')
    // The reviewer sees the worker run in its history.
    expect(reviewer.snapshot!.task!.history.map((h) => h.summary)).toContain('done')
  })

  it('removes the snapshot when the agent process fails', async () => {
    const base = vi.mocked(getAdapter).getMockImplementation()!
    vi.mocked(getAdapter).mockImplementation((provider) => {
      const adapter = base(provider)
      return { ...adapter, run(opts, event) {
        const proc = adapter.run(opts, event)
        return opts.readOnly ? proc : { result: Promise.reject(new Error('CLI crashed')), cancel: vi.fn() }
      } }
    })
    const task = repo.createTask({ projectId: project.id, title: 'Add hello', description: 'Add a hello endpoint' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id).runState).toBe('failed')
    expect(calls).toHaveLength(2)
    for (const c of calls) expect(existsSync(c.file!)).toBe(false)
  })

  it('falls back to inline instructions and descriptions when the setting is off', async () => {
    repo.updateProject(project.id, { settings: { ...repo.getProject(project.id).settings, projectTools: false } })
    const task = repo.createTask({ projectId: project.id, title: 'Add hello', description: 'Add a hello endpoint' })
    startTask(task.id)
    await settle()
    const [dispatch, worker] = calls
    for (const { opts } of calls) {
      expect(opts.mcpServers?.some((s) => s.name === 'aide_project') ?? false).toBe(false)
      expect(opts.prompt).not.toContain(PROJECT_TOOLS_NOTE)
      expect(opts.skipProjectDocs).toBeUndefined()
    }
    expect(dispatch.opts.prompt).toContain('API DESCRIPTION')
    expect(dispatch.opts.systemAppend).toContain('WORKSPACE AGENTS BODY')
    expect(worker.opts.prompt).toContain('API DESCRIPTION')
    expect(worker.opts.systemAppend).toContain('WORKSPACE AGENTS BODY')
  })

  it('gives Gemini inline instructions and descriptions without aide_project even when the setting is on', async () => {
    const gemini = { provider: 'gemini' as const, model: 'gemini-4-neon-high' }
    repo.updateProject(project.id, {
      settings: {
        ...repo.getProject(project.id).settings,
        agents: { ...repo.getProject(project.id).settings.agents, orchestrator: gemini, reviewer: gemini, workers: [{ ...gemini, tier: 'standard' }] }
      }
    })
    const task = repo.createTask({ projectId: project.id, title: 'Add hello', description: 'Add a hello endpoint' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: 'api', runState: 'waiting' })
    const [dispatch, worker, reviewer] = calls
    for (const { opts } of calls) {
      expect(opts.mcpServers?.some((s) => s.name === 'aide_project') ?? false).toBe(false)
      expect(opts.prompt).not.toContain(PROJECT_TOOLS_NOTE)
      expect(opts.skipProjectDocs).toBeUndefined()
    }
    expect(dispatch.opts.prompt).toContain('API DESCRIPTION')
    expect(dispatch.opts.systemAppend).toContain('WORKSPACE AGENTS BODY')
    expect(worker.opts.prompt).toContain('API DESCRIPTION')
    expect(worker.opts.systemAppend).toContain('WORKSPACE AGENTS BODY')
    expect(reviewer.opts.prompt).toContain('API DESCRIPTION')
    expect(reviewer.opts.systemAppend).toContain('WORKSPACE AGENTS BODY')
  })

  it('rebuilds inline prompts with descriptions on Claude → Gemini fallback and restores aide_project on Gemini → Codex', async () => {
    const geminiHard = { provider: 'gemini' as const, model: 'gemini-4-neon-high', tier: 'hard' as const }
    const geminiStd = { provider: 'gemini' as const, model: 'gemini-4-neon-medium', tier: 'standard' as const }
    const codexStd = { provider: 'codex' as const, model: 'gpt-6.1-terra', tier: 'standard' as const }
    const orig = repo.getProject(project.id).settings.agents
    repo.updateProject(project.id, {
      settings: {
        ...repo.getProject(project.id).settings,
        agents: {
          ...orig,
          reviewer: { provider: 'codex', model: 'gpt-6.1-sol' },
          workers: [geminiHard, geminiStd, codexStd]
        }
      }
    })
    const base = vi.mocked(getAdapter).getMockImplementation()!
    vi.mocked(getAdapter).mockImplementation((provider) => {
      const adapter = base(provider)
      return {
        provider,
        run(opts, event) {
          const isDispatch = !!(opts.jsonSchema as any)?.properties?.assignments
          if (provider === 'claude') {
            const env = opts.mcpServers?.find((s) => s.name === 'aide_project')?.env
            const file = env?.AIDE_PROJECT_TOOLS_CONTEXT ?? null
            calls.push({ opts, file, snapshot: file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null })
            return {
              result: Promise.resolve({ exitCode: 1, sessionId: null, finalText: '', structured: null, isError: true, cancelled: false, errorMessage: 'Claude AI usage limit reached' }),
              cancel: vi.fn()
            }
          }
          // Let Gemini succeed on dispatch, and hit quota on worker so worker falls back Gemini → Codex.
          if (provider === 'gemini' && !isDispatch && !(opts.jsonSchema as any)?.properties?.verdict) {
            calls.push({ opts, file: null, snapshot: null })
            return {
              result: Promise.resolve({ exitCode: 1, sessionId: null, finalText: '', structured: null, isError: true, cancelled: false, errorMessage: 'RESOURCE_EXHAUSTED: Quota exceeded' }),
              cancel: vi.fn()
            }
          }
          return adapter.run(opts, event)
        }
      }
    })
    const task = repo.createTask({ projectId: project.id, title: 'Add hello', description: 'Add a hello endpoint' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: 'api', runState: 'waiting' })

    const geminiDispatch = calls.find((c) => c.opts.model.startsWith('gemini') && (c.opts.jsonSchema as any)?.properties?.assignments)!
    expect(geminiDispatch.opts.mcpServers?.some((s) => s.name === 'aide_project') ?? false).toBe(false)
    expect(geminiDispatch.opts.skipProjectDocs).toBeUndefined()
    expect(geminiDispatch.opts.prompt).not.toContain(PROJECT_TOOLS_NOTE)
    expect(geminiDispatch.opts.prompt).not.toContain('Call project_overview first')
    expect(geminiDispatch.opts.prompt).toContain('API DESCRIPTION')
    expect(geminiDispatch.opts.prompt).toContain('WEB DESCRIPTION')
    expect(geminiDispatch.opts.systemAppend).toContain('WORKSPACE AGENTS BODY')

    const geminiWorker = calls.find((c) => c.opts.model === 'gemini-4-neon-medium' && !c.opts.jsonSchema)!
    expect(geminiWorker.opts.mcpServers?.some((s) => s.name === 'aide_project') ?? false).toBe(false)
    expect(geminiWorker.opts.prompt).not.toContain(PROJECT_TOOLS_NOTE)
    expect(geminiWorker.opts.prompt).toContain('API DESCRIPTION')
    expect(geminiWorker.opts.systemAppend).toContain('WORKSPACE AGENTS BODY')

    const codexWorker = calls.find((c) => c.opts.model === 'gpt-6.1-terra')!
    expect(codexWorker.opts.mcpServers?.map((s) => s.name)).toContain('aide_project')
    expect(codexWorker.opts.skipProjectDocs).toBe(true)
    expect(codexWorker.opts.prompt).toContain(PROJECT_TOOLS_NOTE)
    expect(codexWorker.opts.prompt).not.toContain('API DESCRIPTION')
    expect(codexWorker.opts.systemAppend).not.toContain('WORKSPACE AGENTS BODY')
  })

  it('falls back to inline context and restores document loading when snapshot creation throws or script is unavailable', async () => {
    vi.mocked(writeProjectToolsContext).mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    vi.mocked(projectToolsScript).mockImplementation((() => {
      let n = 0
      return () => (++n === 2 ? null : '/app/out/main/projectTools.js')
    })())

    const task = repo.createTask({ projectId: project.id, title: 'Snapshot fails', description: 'Check fallback' })
    startTask(task.id)
    await settle()
    expect(repo.getTask(task.id)).toMatchObject({ repo: 'api', runState: 'waiting' })
    expect(calls).toHaveLength(3)
    const [dispatch, worker, reviewer] = calls

    // Dispatch: snapshot threw -> inline descriptions, WORKSPACE AGENTS BODY, skipProjectDocs unset, no aide_project.
    expect(dispatch.opts.mcpServers?.some((s) => s.name === 'aide_project') ?? false).toBe(false)
    expect(dispatch.opts.skipProjectDocs).toBeUndefined()
    expect(dispatch.opts.prompt).not.toContain(PROJECT_TOOLS_NOTE)
    expect(dispatch.opts.prompt).toContain('API DESCRIPTION')
    expect(dispatch.opts.systemAppend).toContain('WORKSPACE AGENTS BODY')

    // Worker: script returned null -> inline descriptions, WORKSPACE AGENTS BODY, skipProjectDocs unset.
    expect(worker.opts.mcpServers?.some((s) => s.name === 'aide_project') ?? false).toBe(false)
    expect(worker.opts.skipProjectDocs).toBeUndefined()
    expect(worker.opts.prompt).not.toContain(PROJECT_TOOLS_NOTE)
    expect(worker.opts.prompt).toContain('API DESCRIPTION')
    expect(worker.opts.systemAppend).toContain('WORKSPACE AGENTS BODY')

    // Reviewer: script available again -> aide_project restored and cleaned up.
    expect(reviewer.opts.mcpServers?.map((s) => s.name)).toContain('aide_project')
    expect(reviewer.opts.skipProjectDocs).toBe(true)
    expect(existsSync(reviewer.file!)).toBe(false)
  })
})
