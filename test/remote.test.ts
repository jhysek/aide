import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import type { ChatApproval, ChatApprovalAction, Project, ProjectContextFiles } from '../src/shared/types'
import type { TaskStartResult } from '../src/shared/remote'

vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), cancelTask: vi.fn(), isRunning: vi.fn(() => false), hasTaskStarted: vi.fn(() => false) }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/orchestration/titles', () => ({ fallbackTitle: (s: string) => s.slice(0, 50), generateTitle: vi.fn() }))
vi.mock('../src/main/git/worktrees', async (original) => ({ ...await original<typeof import('../src/main/git/worktrees')>(), assertWorktree: vi.fn(), applyToMain: vi.fn(), removeWorktree: vi.fn() }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn(), listModels: vi.fn(() => [{ provider: 'claude', model: 'm1', label: 'M1' }]) }))
vi.mock('../src/main/orchestration/context', () => ({ loadProjectContext: vi.fn(() => new Promise(() => {})), projectInstructions: vi.fn(), PROJECT_CONTEXT_CONTRACT: '' }))
vi.mock('../src/main/usage', () => ({ getSubscriptionUsage: vi.fn() }))
vi.mock('electron', () => ({ powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() } }))

import { getDb, initDb, schema } from '../src/main/db'
import * as repo from '../src/main/repo'
import { initAttachments } from '../src/main/attachments'
import { subscribe } from '../src/main/events'
import { operationContext } from '../src/main/services/operationContext'
import { dispatch } from '../src/main/remote/dispatcher'
import { operations, remoteRepoAction } from '../src/main/remote/operations'
import { getSubscriptionUsage } from '../src/main/usage'
import { paramsHash, lookupCommand } from '../src/main/remote/commands'
import { registerDevice, revokeDevice } from '../src/main/remote/devices'
import { tasks } from '../src/main/services/tasks'
import * as grill from '../src/main/services/grill'
import { ServiceError } from '../src/main/services/errors'
import { projects } from '../src/main/services/projects'
import { repos } from '../src/main/services/repos'
import { withRepositoryLock, withTaskLock } from '../src/main/services/taskLock'
import { startTask, isRunning } from '../src/main/orchestration/pipeline'
import { applyToMain, removeWorktree } from '../src/main/git/worktrees'
import { cancelAllChats, chatHistory } from '../src/main/chat/service'
import { loadProjectContext } from '../src/main/orchestration/context'
import { MAX_IMAGE_BYTES } from '../src/shared/types'
import { MAX_DOCUMENT_BYTES } from '../src/main/documents'

let dir: string
let project: Project
let other: Project
let chatContext: ReturnType<typeof deferred<ProjectContextFiles>>
const emptyContext: ProjectContextFiles = { agentsMd: null, claudeMd: null, isGitRepo: false }
const image = { name: 'a.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) }
const input = () => ({ projectId: project.id, title: 'Task', description: '' })
const call = (op: string, params: unknown = {}, commandId?: string, deviceId = 'phone') => dispatch({ deviceId, op, params, ...(commandId ? { commandId } : {}) })
const taskParams = (taskId: string) => ({ projectId: project.id, taskId })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const tick = () => new Promise<void>((r) => setImmediate(r))

/** Apply is mocked in these receipt/locking tests; keep its binding inside the project. */
function bindApplyTask(id: string, branch = 'task', repoPath = '.') {
  mkdirSync(join(project.path, repoPath, '.git'), { recursive: true })
  return repo.updateTask(id, { repo: repoPath, worktreePath: join(project.path, 'worktree'), branch })
}

beforeEach(() => {
  vi.clearAllMocks()
  chatContext = deferred<ProjectContextFiles>()
  vi.mocked(loadProjectContext).mockReturnValue(chatContext.promise)
  vi.mocked(isRunning).mockReturnValue(false)
  dir = mkdtempSync(join(tmpdir(), 'aide-remote-'))
  initDb(dir)
  initAttachments(join(dir, 'attachments'))
  project = repo.createProject('Alpha', join(dir, 'alpha'))
  other = repo.createProject('Other', join(dir, 'other'))
  mkdirSync(project.path)
  repo.updateProject(project.id, { settings: { ...project.settings, repos: ['.'] } })
  registerDevice({ id: 'phone', name: 'Phone', canRead: true, canControl: true, projectIds: [project.id] })
  registerDevice({ id: 'reader', name: 'Reader', canRead: true, canControl: false })
})
afterEach(async () => {
  cancelAllChats()
  chatContext.resolve(emptyContext)
  await tick()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('remote allowlist and authorization', () => {
  it('registers grill operations and validates rounds and task attachments', async () => {
    expect(operations['grill.eligible']).toMatchObject({ kind: 'query', permission: 'read' })
    for (const op of ['grill.next', 'grill.cancel', 'grill.save']) expect(operations[op]).toMatchObject({ kind: 'mutation', permission: 'control' })
    const task = repo.createTask(input())
    expect(await call('grill.eligible', taskParams(task.id))).toEqual({ ok: true, result: true })
    const request = { ...input(), sessionId: 'session', rounds: [{ questions: [{ question: 'Why?', recommendation: '' }], answers: [] }] }
    expect(await call('grill.next', request, 'invalid-round')).toMatchObject({ error: { code: 'invalid_request' } })
    expect(await call('grill.next', { ...request, rounds: [], taskId: task.id, images: [image] }, 'invalid-images')).toMatchObject({ error: { code: 'invalid_request' } })
    expect(await call('grill.save', { ...taskParams(task.id), description: 'Specification' }, 'save')).toMatchObject({ ok: true, result: { description: 'Specification' } })
    repo.updateTask(task.id, { column: 'done' })
    expect(await call('grill.save', { ...taskParams(task.id), description: 'Late' }, 'late-save')).toMatchObject({ error: { code: 'conflict' } })
  })
  it('isolates grill cancellation by device', async () => {
    registerDevice({ id: 'phone2', name: 'Phone 2', canRead: true, canControl: true, projectIds: [project.id] })
    const nextSpy = vi.spyOn(grill, 'next')
    const pending = call('grill.next', { ...input(), sessionId: 'session', rounds: [] }, 'next')
    await tick()
    expect(nextSpy).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'remote-phone-session' }))
    expect(await call('grill.cancel', { projectId: project.id, sessionId: 'session' }, 'other-cancel', 'phone2')).toEqual({ ok: true, result: null })
    const cancel = call('grill.cancel', { projectId: project.id, sessionId: 'session' }, 'cancel')
    chatContext.resolve(emptyContext)
    expect(await pending).toMatchObject({ error: { code: 'conflict', message: 'The interview was cancelled.' } })
    expect(await cancel).toEqual({ ok: true, result: null })
    nextSpy.mockRestore()
  })
  it('preserves safe grill errors and hides other failures', async () => {
    const spy = vi.spyOn(grill, 'next')
    try {
      const request = { ...input(), sessionId: 'session', rounds: [] }
      spy.mockRejectedValueOnce(new Error('/private/agent output'))
      expect(await call('grill.next', request, 'failure')).toMatchObject({ error: { code: 'internal', message: 'The interview agent failed. Check the CLI login and project model settings on the desktop.' } })
      spy.mockRejectedValueOnce(new ServiceError('conflict', 'The interview was cancelled.'))
      expect(await call('grill.next', request, 'cancelled')).toMatchObject({ error: { code: 'conflict', message: 'The interview was cancelled.' } })
    } finally { spy.mockRestore() }
  })
  it('exposes usage as a global read query and validates refresh requests', async () => {
    const usage = {
      claude: { provider: 'claude', status: 'ok', fiveHour: { usedPercent: 25, resetsAt: 1234 }, weekly: null, fetchedAt: 1000 },
      codex: { provider: 'codex', status: 'unavailable', fiveHour: null, weekly: null, message: 'Unavailable', fetchedAt: 1000 }
    } as const
    vi.mocked(getSubscriptionUsage).mockResolvedValue(usage)
    expect(operations['usage.get']).toMatchObject({ kind: 'query', permission: 'read' })
    expect(await call('usage.get', {}, undefined, 'reader')).toEqual({ ok: true, result: usage })
    expect(getSubscriptionUsage).toHaveBeenLastCalledWith(undefined)
    expect(await call('usage.get', { force: true }, undefined, 'reader')).toEqual({ ok: true, result: usage })
    expect(getSubscriptionUsage).toHaveBeenLastCalledWith({ force: true, minAge: 30_000 })
    expect(await call('usage.get', { force: 'x' }, undefined, 'reader')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(getSubscriptionUsage).toHaveBeenCalledTimes(2)
  })
  it.each([null, [], {}, { deviceId: 123, op: 'projects.list', params: {} }, { deviceId: 'phone', op: 'projects.list', params: {}, extra: 1 }])('rejects a malformed envelope: %j', async (request) => {
    expect(await dispatch(request)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  })
  it.each(['missing', 'terminal.ensure', 'projects.create', 'tasks.copyToMain', 'tasks.remove', 'toString', '__proto__'])('does not expose %s', async (op) => {
    expect(await call(op)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  })
  it.each([
    ['tasks.list', { projectId: 3 }],
    ['tasks.list', { projectId: 'p', extra: true }],
    ['tasks.create', { projectId: 'p', title: 'Simple', description: '', skipReview: 'true' }],
    ['tasks.create', { projectId: 'p', title: 'Simple', description: '', direct: 'true' }],
    ['projects.list', { anything: 1 }],
    ['tasks.update', { projectId: 'p', taskId: 't', patch: { column: 'done' } }],
    ['tasks.start', { projectId: 'p', taskId: 't', opts: { workerIndex: -1 } }],
    ['tasks.move', { projectId: 'p', taskId: 't', column: 'backlog', orderedIds: new Array(1) }],
    ['sync.resume', { epoch: 'e', sinceSeq: 0.5 }]
  ])('rejects invalid or extra params for %s', async (op, params) => {
    expect(await call(op, params, 'bad')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(lookupCommand('phone', 'bad')).toBeUndefined()
  })
  it('requires a command id and a registered, unrevoked device', async () => {
    expect(await call('tasks.create', input())).toMatchObject({ error: { code: 'invalid_request' } })
    expect(await call('projects.list', {}, undefined, 'unknown')).toMatchObject({ error: { code: 'unauthorized' } })
    revokeDevice('phone')
    expect(await call('projects.list')).toMatchObject({ error: { code: 'unauthorized' } })
  })
  it('rechecks access before delivering an asynchronous response', async () => {
    const response = call('repos.status', { projectId: project.id, repoPath: '.' })
    revokeDevice('phone')
    expect(await response).toMatchObject({ error: { code: 'unauthorized' } })
  })
  it.each(['projects.list', 'sync.snapshot', 'sync.resume'])('does not deliver stale global scope from %s', async (op) => {
    const response = call(op, op === 'sync.resume' ? { epoch: 'previous', sinceSeq: 0 } : {})
    getDb().update(schema.remoteDevices).set({ projectIds: [] }).where(eq(schema.remoteDevices.id, 'phone')).run()
    expect(await response).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })
  it('checks permissions, project, task, run, attachment and message ownership', async () => {
    expect(await call('tasks.create', input(), 'create', 'reader')).toMatchObject({ error: { code: 'forbidden' } })
    expect(await call('tasks.list', { projectId: other.id })).toMatchObject({ error: { code: 'forbidden' } })
    const alien = repo.createTask({ projectId: other.id, title: 'secret', description: '' })
    const own = repo.createTask(input())
    const run = repo.createRun({ taskId: alien.id, role: 'worker', provider: 'codex', model: 'm' })
    expect(await call('tasks.get', taskParams(alien.id))).toMatchObject({ error: { code: 'forbidden' } })
    expect(await call('tasks.events', { ...taskParams(own.id), runId: run.id })).toMatchObject({ error: { code: 'not_found' } })
    expect(await call('tasks.attachmentData', { ...taskParams(own.id), attachmentId: 'alien' })).toMatchObject({ error: { code: 'not_found' } })
    const messages = repo.recordChatTurn(other.id, 'secret', other.settings.agents.orchestrator)
    expect(await call('chat.cancel', { projectId: project.id, messageId: messages[1].id }, 'stop')).toMatchObject({ error: { code: 'not_found' } })
    expect(await call('projects.list')).toMatchObject({ ok: true, result: [{ id: project.id }] })
  })
  it('rejects unknown repos, file traversal and symlinks for desktop and remote', async () => {
    expect(await call('repos.status', { projectId: project.id, repoPath: 'missing' })).toMatchObject({ error: { code: 'not_found' } })
    expect(await call('repos.status', { projectId: project.id, repoPath: '../other' })).toMatchObject({ error: { code: 'forbidden' } })
    writeFileSync(join(dir, 'secret'), 'secret')
    symlinkSync(join(dir, 'secret'), join(project.path, 'link'))
    for (const file of ['../secret', join(dir, 'secret'), 'link', ':(top)*']) {
      expect(await call('repos.diff', { projectId: project.id, repoPath: '.', opts: { file, untracked: true } })).toMatchObject({ error: { code: 'forbidden' } })
      expect(() => repos.diff(project.id, '.', { file, untracked: true })).toThrow('outside')
    }
    symlinkSync(dir, join(project.path, 'outside'))
    repo.updateProject(project.id, { settings: { ...project.settings, repos: ['.', 'outside'] } })
    expect(await call('repos.status', { projectId: project.id, repoPath: 'outside' })).toMatchObject({ error: { code: 'forbidden' } })
    expect(await call('repos.list', { projectId: project.id })).toMatchObject({ error: { code: 'forbidden' } })
    expect(() => repos.status(project.id, 'outside')).toThrow('outside')
  })
})

describe('remote chat approvals', () => {
  const approval = (projectId = project.id, action: ChatApprovalAction = { kind: 'command', command: 'echo ok', cwd: '', timeoutSec: 10 }) =>
    repo.createChatApproval({
      projectId, messageId: repo.recordChatTurn(projectId, 'Do it', project.settings.agents.orchestrator)[1].id,
      title: 'Action', reason: 'Needed', action, preview: 'preview', fingerprint: 'private-fingerprint'
    })
  const mcpAdd = (auth: Extract<ChatApprovalAction, { kind: 'mcp_add' }>['auth']): ChatApprovalAction =>
    ({ kind: 'mcp_add', name: 'srv', transport: 'http', url: 'https://example.com/mcp', auth, enableForProject: true, allowAgent: false })
  const params = (approvalId: string) => ({ projectId: project.id, approvalId })
  const status = (id: string) => repo.getChatApproval(id)!.status

  it('lists the project approvals, expiring stale ones first', async () => {
    expect(operations['chat.approvals']).toMatchObject({ kind: 'query', permission: 'read' })
    const own = approval()
    const stale = approval(project.id, { kind: 'command', command: 'echo old', cwd: '', timeoutSec: 10 })
    repo.updateChatApproval(stale.id, { expiresAt: Date.now() - 1 })
    approval(other.id)

    const response = await call('chat.approvals', { projectId: project.id }, undefined, 'reader')
    const listed = (response as { result: ChatApproval[] }).result
    expect(Object.fromEntries(listed.map((a) => [a.id, a.status]))).toEqual({ [own.id]: 'pending', [stale.id]: 'expired' })
    expect(JSON.stringify(response)).not.toContain('private-fingerprint')
    expect(await call('chat.approvals', { projectId: other.id })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })

  it('rejects missing and cross-project approvals as not_found, even for a device allowed in both projects', async () => {
    const alien = approval(other.id)
    registerDevice({ id: 'both', name: 'Both', canRead: true, canControl: true, projectIds: [project.id, other.id] })
    for (const device of ['phone', 'both']) {
      for (const op of ['chat.approve', 'chat.reject']) {
        for (const id of [alien.id, 'missing']) {
          expect(await call(op, params(id), `${op.slice(5)}-${id}`, device)).toMatchObject({ ok: false, error: { code: 'not_found' } })
        }
      }
    }
    expect(status(alien.id)).toBe('pending')
  })

  it('requires control permission and accepts no secret', async () => {
    const item = approval()
    for (const op of ['chat.approve', 'chat.reject']) {
      expect(operations[op]).toMatchObject({ kind: 'mutation', permission: 'control' })
      expect(await call(op, params(item.id), `ro-${op.slice(5)}`, 'reader')).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    }
    expect(await call('chat.approve', { ...params(item.id), secret: 'token' }, 'with-secret')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(await call('chat.reject', { ...params(item.id), note: 'x'.repeat(4001) }, 'long-note')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(status(item.id)).toBe('pending')
  })

  it.each([
    ['bearer', { kind: 'bearer' } as const],
    ['header', { kind: 'header', headerName: 'X-Key' } as const]
  ])('refuses to approve a %s token MCP server remotely but allows rejecting it', async (_kind, auth) => {
    const item = approval(project.id, mcpAdd(auth))
    expect(await call('chat.approve', params(item.id), 'approve-secret')).toEqual({
      ok: false, error: { code: 'forbidden', message: 'This approval requires a token. Approve it on the desktop.' }
    })
    expect(status(item.id)).toBe('pending')
    expect(await call('chat.reject', params(item.id), 'reject-secret')).toMatchObject({ ok: true, result: { id: item.id, status: 'rejected' } })
  })

  it('rejects with a note and returns the current approval once it is no longer pending', async () => {
    const item = approval()
    expect(await call('chat.reject', { ...params(item.id), note: 'Not now' }, 'reject')).toMatchObject({ ok: true, result: { id: item.id, status: 'rejected', result: 'Not now' } })
    expect(await call('chat.approve', params(item.id), 'late-approve')).toMatchObject({ ok: true, result: { status: 'rejected', result: 'Not now' } })
  })

  it('keeps the approve receipt intact and executes outside the remote request context', async () => {
    const item = approval(project.id, { kind: 'task_remove', taskId: repo.createTask(input()).id })
    let executionContext: unknown = 'not executed'
    const off = subscribe((event) => {
      if (event.type === 'chatApprovalChanged' && !['pending', 'approved'].includes(event.payload.status)) executionContext = operationContext.getStore()
    })
    try {
      // The recorded chat turn is still active, so execution waits until it is cleared below.
      const response = await call('chat.approve', params(item.id), 'approve')
      expect(response).toMatchObject({ ok: true, result: { id: item.id, status: 'approved' } })
      repo.endChatTurn(item.messageId, 'cancelled', null)
      // The fake fingerprint never matches, so the executor ends the approval without side effects.
      await vi.waitFor(() => expect(status(item.id)).toBe('stale'))
      expect(executionContext).toBeUndefined()
      expect(await call('chat.approve', params(item.id), 'approve')).toEqual(response)
    } finally { off() }
  })
})

describe('remote documents', () => {
  const params = (path: string) => ({ projectId: project.id, path })
  it('lists documents newest first and reads their Markdown with read permission', async () => {
    mkdirSync(join(project.path, 'docs', 'nested'), { recursive: true })
    writeFileSync(join(project.path, 'docs', 'first.md'), 'First document')
    writeFileSync(join(project.path, 'docs', 'nested', 'second.md'), '# Heading\n\nContent\n')
    utimesSync(join(project.path, 'docs', 'first.md'), 1000, 1000)
    utimesSync(join(project.path, 'docs', 'nested', 'second.md'), 2000, 2000)
    for (const op of ['documents.list', 'documents.read']) expect(operations[op]).toMatchObject({ kind: 'query', permission: 'read' })
    expect(await call('documents.list', { projectId: project.id }, undefined, 'reader')).toEqual({ ok: true, result: [
      { path: 'docs/nested/second.md', name: 'second.md', title: 'Heading', size: 19, modifiedAt: 2000000, taskId: null },
      { path: 'docs/first.md', name: 'first.md', title: 'first', size: 14, modifiedAt: 1000000, taskId: null }
    ] })
    expect(await call('documents.read', params('docs/nested/second.md'), undefined, 'reader')).toEqual({ ok: true, result: '# Heading\n\nContent\n' })
  })
  it('returns an empty list without a documents folder and checks project access', async () => {
    expect(await call('documents.list', { projectId: project.id })).toEqual({ ok: true, result: [] })
    expect(await call('documents.list', { projectId: other.id })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(await call('documents.read', { projectId: other.id, path: 'docs/test.md' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })
  it('maps invalid paths, missing and oversized files, and validates path parameters', async () => {
    mkdirSync(join(project.path, 'docs'))
    writeFileSync(join(project.path, 'outside.md'), 'Outside')
    writeFileSync(join(project.path, 'docs', 'large.md'), Buffer.alloc(MAX_DOCUMENT_BYTES + 1))
    symlinkSync(join(project.path, 'outside.md'), join(project.path, 'docs', 'link.md'))
    for (const path of ['../outside.md', 'outside.md', 'docs/file.txt', 'docs/link.md']) {
      expect(await call('documents.read', params(path))).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    }
    expect(await call('documents.read', params('docs/missing.md'))).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(await call('documents.read', params('docs/large.md'))).toEqual({ ok: false, error: { code: 'invalid_request', message: 'Document is larger than 2 MB.' } })
    for (const path of ['', 'x'.repeat(4097)]) expect(await call('documents.read', params(path))).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  })
  it('allows saved plan links outside the documents folder', async () => {
    writeFileSync(join(project.path, 'plan.md'), '# Saved plan')
    const task = repo.createTask({ ...input(), mode: 'plan' })
    repo.updateTask(task.id, { documentPath: 'plan.md' })
    expect(await call('documents.read', params('plan.md'))).toEqual({ ok: true, result: '# Saved plan' })
    expect(await call('documents.list', { projectId: project.id })).toMatchObject({ ok: true, result: [{ path: 'plan.md', title: 'Saved plan', taskId: task.id }] })
  })
})

describe('remote repo push and deploy', () => {
  const params = () => ({ projectId: project.id, repoPath: '.' })
  it.each(['repos.push', 'repos.deploy'])('%s is a control mutation needing a commandId, known repo and control permission', async (op) => {
    expect(operations[op]).toMatchObject({ kind: 'mutation', permission: 'control' })
    expect(await call(op, params(), 'c1', 'reader')).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(await call(op, params())).toMatchObject({ ok: false })
    expect(await call(op, { ...params(), repoPath: 'missing' }, 'c2')).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(await call(op, { ...params(), repoPath: '../other' }, 'c3')).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })
  it('reports a missing deploy command as a successful response with ok false', async () => {
    expect(await call('repos.deploy', params(), 'd1')).toEqual({ ok: true, result: { ok: false, message: 'No deploy command configured.' } })
  })
  it('runs a configured deploy command and exposes it through commands.status', async () => {
    execFileSync('git', ['init', '-q'], { cwd: project.path })
    repo.updateProject(project.id, { settings: { ...repo.getProject(project.id).settings, deployCommands: { '.': 'echo hi' } } })
    const response = await call('repos.deploy', params(), 'd2')
    expect(response).toMatchObject({ ok: true, result: { ok: true, message: expect.stringContaining('hi') } })
    expect(await call('commands.status', { commandId: 'd2' })).toMatchObject({ ok: true, result: { status: 'succeeded' } })
  })
  it('adds hasDeploy to repos.list without leaking the command', async () => {
    const list = async () => (await call('repos.list', { projectId: project.id }) as { result: Array<{ hasDeploy: boolean }> }).result
    expect(await list()).toMatchObject([{ hasDeploy: false }])
    repo.updateProject(project.id, { settings: { ...repo.getProject(project.id).settings, deployCommands: { '.': 'echo secret' } } })
    const after = await list()
    expect(after).toMatchObject([{ hasDeploy: true }])
    expect(JSON.stringify(after)).not.toContain('secret')
  })
  it('truncates long messages keeping the tail', async () => {
    const long = 'a'.repeat(100_000) + 'END'
    const out = await remoteRepoAction({ ok: true, message: long })
    expect(out.message.startsWith('Earlier output truncated.\n')).toBe(true)
    expect(out.message.endsWith('aaaEND')).toBe(true)
    expect(out.message.length).toBe(64 * 1024 + 'Earlier output truncated.\n'.length)
    expect(await remoteRepoAction({ ok: false, message: 'short' })).toEqual({ ok: false, message: 'short' })
  })
})

describe('remote repo stage, unstage, commit and discard', () => {
  const base = () => ({ projectId: project.id, repoPath: '.' })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project.path, encoding: 'utf8' })
  const path = (file: string) => join(project.path, file)
  const write = (file: string, text: string) => writeFileSync(path(file), text)
  const read = (file: string) => readFileSync(path(file), 'utf8')
  const status = () => git('status', '--porcelain', '-uall')
  let command = 0
  const run = (op: string, params: Record<string, unknown>) => call(`repos.${op}`, { ...base(), ...params }, `git-${++command}`)
  const done = (message: string) => ({ ok: true, result: { ok: true, message } })
  const init = () => {
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'test@example.com')
    git('config', 'commit.gpgsign', 'false')
  }
  const seed = (...files: string[]) => {
    for (const file of files) write(file, `${file} original\n`)
    git('add', '-A')
    git('commit', '-q', '-m', 'seed')
  }

  it.each([
    ['repos.stage', { files: 'all' }], ['repos.unstage', { files: 'all' }],
    ['repos.commit', { message: 'm' }], ['repos.discard', { files: ['a'] }]
  ])('%s is a control mutation needing a commandId and a known repo', async (op, extra) => {
    const params = { ...base(), ...extra }
    expect(operations[op]).toMatchObject({ kind: 'mutation', permission: 'control' })
    expect(await call(op, params, 'c1', 'reader')).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(await call(op, params)).toMatchObject({ ok: false })
    expect(await call(op, { ...params, repoPath: 'missing' }, 'c2')).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(await call(op, { ...params, repoPath: '../other' }, 'c3')).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })
  it('validates files and messages', async () => {
    init()
    for (const op of ['stage', 'unstage', 'discard']) {
      for (const files of [[], [''], ['a\0b'], ['x'.repeat(4097)], Array(1001).fill('a'), 'a', undefined]) {
        expect(await run(op, { files })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
      }
    }
    expect(await run('discard', { files: 'all' })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    for (const message of ['', '  ', 'x'.repeat(10_001)]) {
      expect(await run('commit', { message })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    }
  })
  it('forbids paths outside the repo, under .aide and in or around nested repos', async () => {
    init()
    mkdirSync(path('libs/nested'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: path('libs/nested') })
    write('libs/nested/f', 'keep')
    write('ok', 'ok')
    repo.updateProject(project.id, { settings: { ...repo.getProject(project.id).settings, repos: ['.', 'libs/nested'] } })
    for (const op of ['stage', 'unstage', 'discard']) {
      for (const file of ['../x', path('ok'), ':(glob)*', '.', '.aide', '.aide/x', './.aide/x', 'libs', 'libs/nested', 'libs/nested/f', 'ok/../libs/nested/f']) {
        expect(await run(op, { files: ['ok', file] }), `${op} ${file}`).toMatchObject({ ok: false, error: { code: 'forbidden' } })
      }
    }
    expect(status()).toContain('?? ok')
    expect(read('libs/nested/f')).toBe('keep')
  })
  it('stages and commits', async () => {
    init()
    expect(await run('commit', { message: 'empty' })).toEqual({ ok: true, result: { ok: false, message: 'Nothing is staged.' } })
    write('a', 'a')
    write('b', 'b')
    expect(await run('stage', { files: ['a'] })).toEqual(done('Staged.'))
    expect(status()).toBe('A  a\n?? b\n')
    expect(await run('commit', { message: 'first commit' })).toMatchObject({ ok: true, result: { ok: true } })
    expect(git('log', '--format=%s')).toBe('first commit\n')
    expect(await run('stage', { files: 'all' })).toEqual(done('Staged.'))
    expect(status()).toBe('A  b\n')
  })
  it.each([false, true])('unstages (with commits: %s)', async (commits) => {
    init()
    if (commits) seed('seed')
    write('a', 'a')
    write('b', 'b')
    git('add', '-A')
    write('a', 'edited after staging')
    expect(await run('unstage', { files: ['a'] })).toEqual(done('Unstaged.'))
    expect(status()).toBe('A  b\n?? a\n')
    expect(await run('unstage', { files: 'all' })).toEqual(done('Unstaged.'))
    expect(status()).toBe('?? a\n?? b\n')
    expect(read('a')).toBe('edited after staging')
  })
  it('discards every kind of change', async () => {
    init()
    seed('modified', 'both', 'deleted', 'removed', 'old', 'kept')
    write('modified', 'x')
    write('both', 'staged')
    git('add', 'both')
    write('both', 'unstaged')
    rmSync(path('deleted'))
    git('rm', '-q', 'removed')
    git('mv', 'old', 'new')
    write('added', 'added')
    git('add', 'added')
    write('untracked', 'u')
    write('kept', 'still changed')
    const files = ['modified', 'both', 'deleted', 'removed', 'new', 'added', 'untracked']
    expect(await run('discard', { files })).toEqual(done('Discarded changes in 7 file(s).'))
    expect(status()).toBe(' M kept\n')
    for (const file of ['modified', 'both', 'deleted', 'removed', 'old']) expect(read(file)).toBe(`${file} original\n`)
    for (const file of ['new', 'added', 'untracked']) expect(existsSync(path(file))).toBe(false)
  })
  it('discards staged files in a repo with no commits', async () => {
    init()
    write('a', 'a')
    git('add', 'a')
    write('a', 'edited')
    expect(await run('discard', { files: ['a'] })).toEqual(done('Discarded changes in 1 file(s).'))
    expect(status()).toBe('')
    expect(existsSync(path('a'))).toBe(false)
  })
  it('discards conflicted files back to HEAD', async () => {
    init()
    seed('edit', 'theirsDeleted', 'oursDeleted')
    git('checkout', '-q', '-b', 'side')
    write('edit', 'side')
    git('rm', '-q', 'theirsDeleted')
    write('oursDeleted', 'side')
    write('both', 'side')
    git('add', '-A')
    git('commit', '-q', '-m', 'side')
    git('checkout', '-q', 'main')
    write('edit', 'main')
    write('theirsDeleted', 'main')
    git('rm', '-q', 'oursDeleted')
    write('both', 'main')
    git('add', '-A')
    git('commit', '-q', '-m', 'main')
    expect(() => git('merge', 'side')).toThrow()
    const files = ['edit', 'theirsDeleted', 'oursDeleted', 'both']
    expect(await run('discard', { files })).toEqual(done('Discarded changes in 4 file(s).'))
    expect(status()).toBe('')
    for (const file of ['edit', 'theirsDeleted', 'both']) expect(read(file)).toBe('main')
    expect(existsSync(path('oursDeleted'))).toBe(false)
  })
  it('touches nothing when any path has no changes', async () => {
    init()
    seed('a', 'clean')
    write('a', 'changed')
    for (const file of ['clean', 'missing', './a']) {
      expect(await run('discard', { files: ['a', file] })).toEqual({ ok: true, result: { ok: false, message: `No changes to discard in ${file}.` } })
    }
    expect(read('a')).toBe('changed')
  })
  it('treats pathspec characters literally', async () => {
    init()
    seed('a', 'b')
    write('a', 'changed')
    write('b', 'changed')
    for (const op of ['stage', 'discard']) {
      expect(await run(op, { files: [':(glob)**'] })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    }
    expect(await run('discard', { files: ['*'] })).toMatchObject({ result: { ok: false } })
    expect(status()).toBe(' M a\n M b\n')
    write('*', 'star')
    expect(await run('stage', { files: ['*'] })).toEqual(done('Staged.'))
    expect(status()).toBe('A  *\n M a\n M b\n')
    expect(await run('unstage', { files: ['*'] })).toEqual(done('Unstaged.'))
    expect(await run('discard', { files: ['*'] })).toEqual(done('Discarded changes in 1 file(s).'))
    expect(status()).toBe(' M a\n M b\n')
    expect(existsSync(path('*'))).toBe(false)
    seed('*')
    write('*', 'changed')
    write('a', 'again')
    expect(await run('discard', { files: ['*'] })).toEqual(done('Discarded changes in 1 file(s).'))
    expect(read('*')).toBe('* original\n')
    expect(read('a')).toBe('again')
  })
  it('refuses to overwrite a new file at a renamed path unless it is discarded too', async () => {
    init()
    seed('old')
    git('mv', 'old', 'new')
    write('old', 'unrelated work')
    expect(await run('discard', { files: ['new'] })).toMatchObject({ result: { ok: false, message: expect.stringContaining('old') } })
    expect(read('old')).toBe('unrelated work')
    expect(existsSync(path('new'))).toBe(true)
    expect(await run('discard', { files: ['new', 'old'] })).toMatchObject({ result: { ok: true } })
    expect(status()).toBe('')
  })
  it('reverts a case-only rename', async () => {
    init()
    seed('name')
    git('mv', 'name', 'Name')
    expect(await run('discard', { files: ['Name'] })).toMatchObject({ result: { ok: true } })
    expect(status()).toBe('')
    expect(readdirSync(project.path)).toContain('name')
  })
  it('does not restore over unrequested files when a file and folder swapped places', async () => {
    init()
    seed('x')
    rmSync(path('x'))
    mkdirSync(path('x'))
    write('x/work', 'work')
    expect(await run('discard', { files: ['x'] })).toMatchObject({ result: { ok: false } })
    expect(read('x/work')).toBe('work')
    expect(await run('discard', { files: ['x/work'] })).toMatchObject({ result: { ok: true } })
    expect(await run('discard', { files: ['x'] })).toMatchObject({ result: { ok: true } })
    expect(status()).toBe('')
  })
  it('discards a tracked file whose folder was replaced by a file', async () => {
    init()
    mkdirSync(path('d'))
    seed('d/f')
    rmSync(path('d'), { recursive: true })
    write('d', 'replacement')
    expect(await run('discard', { files: ['d/f'] })).toMatchObject({ ok: true, result: { ok: false } })
    expect(read('d')).toBe('replacement')
    expect(await run('stage', { files: ['d/f'] })).toEqual(done('Staged.'))
    expect(await run('unstage', { files: ['d/f'] })).toEqual(done('Unstaged.'))
    expect(read('d')).toBe('replacement')
    expect(await run('discard', { files: ['d', 'd/f'] })).toEqual(done('Discarded changes in 2 file(s).'))
    expect(read('d/f')).toBe('d/f original\n')
    expect(status()).toBe('')
  })
  it('forbids missing paths behind a symlink that leaves the repo', async () => {
    init()
    mkdirSync(join(dir, 'external'))
    writeFileSync(join(dir, 'external', 'file'), 'keep')
    symlinkSync(join(dir, 'external'), path('link'))
    for (const op of ['stage', 'unstage', 'discard']) {
      for (const file of ['link', 'link/missing', 'link/missing/deeper', 'link/file/below']) {
        expect(await run(op, { files: [file] }), `${op} ${file}`).toMatchObject({ ok: false, error: { code: 'forbidden' } })
      }
    }
    expect(readFileSync(join(dir, 'external', 'file'), 'utf8')).toBe('keep')
  })
  it('never deletes through a symlinked folder', async () => {
    init()
    seed('seed')
    mkdirSync(path('d'))
    write('d/f', 'inside')
    git('add', 'd/f')
    renameSync(path('d'), join(dir, 'outside'))
    mkdirSync(path('real'))
    writeFileSync(path('real/f'), 'target')
    symlinkSync(path('real'), path('d'))
    await run('discard', { files: ['d/f'] })
    expect(read('real/f')).toBe('target')
  })
})

describe('remote global and project settings', () => {
  const agent = { provider: 'codex', model: 'gpt-x' }
  const claude = { provider: 'claude', model: 'opus' }
  const patch = (p: unknown, id = 'u', device = 'phone') => call('projects.updateSettings', { projectId: project.id, patch: p }, id, device)
  const settingsOf = async () => (await call('projects.settings', { projectId: project.id }) as { result: any }).result
  it('settings.get returns workers, role defaults, models and budget', async () => {
    const r = await call('settings.get', {}, undefined, 'reader') as { result: any }
    expect(r.result.workers.length).toBeGreaterThan(0)
    expect(r.result.roleDefaults).toHaveProperty('orchestrator')
    expect(r.result.roleDefaults).toHaveProperty('reviewer')
    expect(r.result.models).toEqual([{ provider: 'claude', model: 'm1', label: 'M1' }])
    expect(r.result.openrouterBudget).toMatchObject({ limitUsd: null, remainingUsd: null })
  })
  it('sets workers, role defaults and budget', async () => {
    expect(await call('settings.setWorkers', { workers: [{ ...agent, tier: 'hard' }] }, 'w1')).toMatchObject({ ok: true, result: [{ model: 'gpt-x', tier: 'hard' }] })
    expect(await call('settings.setRoleDefaults', { orchestrator: claude, reviewer: agent }, 'r1')).toMatchObject({ ok: true, result: { orchestrator: claude, reviewer: agent } })
    expect(await call('settings.setBudget', { limitUsd: 5 }, 'b1')).toMatchObject({ ok: true, result: { limitUsd: 5 } })
    expect(await call('settings.setBudget', { limitUsd: null }, 'b2')).toMatchObject({ ok: true, result: { limitUsd: null } })
  })
  it('maps invalid input to invalid_request', async () => {
    expect(await call('settings.setWorkers', { workers: [] }, 'w2')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(await call('settings.setWorkers', { workers: [{ provider: 'x', model: 'm' }] }, 'w3')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(await call('settings.setBudget', { limitUsd: -1 }, 'b3')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(await call('settings.setBudget', { limitUsd: 'x' }, 'b4')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  })
  it.each([
    ['settings.setWorkers', { workers: [agent] }], ['settings.setRoleDefaults', { orchestrator: agent, reviewer: agent }], ['settings.setBudget', { limitUsd: 1 }],
    ['projects.updateSettings', { projectId: 'x', patch: {} }], ['projects.setRepoHidden', { projectId: 'x', repoPath: '.', hidden: true }]
  ])('%s is forbidden for read-only devices', async (op, params) => {
    expect(await call(op, params, 'ro', 'reader')).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })
  it('projects.settings has the contract shape without deploy text', async () => {
    mkdirSync(join(project.path, 'sub'))
    repo.updateProject(project.id, { settings: { ...repo.getProject(project.id).settings, repos: ['.', 'b'], hiddenRepos: ['a'], deployCommands: { b: 'echo secret' }, repoDescriptions: { a: 'Alpha repo' } } })
    const r = await settingsOf()
    expect(r).toMatchObject({ projectId: project.id, name: 'Alpha', docsDir: null, chatAgent: null, projectTools: true, models: [{ model: 'm1' }] })
    expect(Object.keys(r.agents).sort()).toEqual(['imageGenerator', 'orchestrator', 'reviewer'])
    expect(r.repos).toEqual([
      { path: '.', hidden: false, description: '', hasDeploy: false },
      { path: 'a', hidden: true, description: 'Alpha repo', hasDeploy: false },
      { path: 'b', hidden: false, description: '', hasDeploy: true }])
    expect(JSON.stringify(r)).not.toContain('secret')
    expect(JSON.stringify(r)).not.toContain('mcpOverrides')
  })
  it('merges patches and clears with null', async () => {
    const before = repo.getProject(project.id).settings
    expect(await patch({ name: '  Renamed ', docsDir: 'plans/x', chatAgent: agent, agents: { reviewer: claude }, maxReviewRounds: 3, applyStrategy: 'merge', autoStart: true, projectTools: false, repoDescriptions: { '.': ' root ' } }))
      .toMatchObject({ ok: true, result: { name: 'Renamed', docsDir: 'plans/x', chatAgent: agent, maxReviewRounds: 3, applyStrategy: 'merge', autoStart: true, projectTools: false, agents: { reviewer: claude, orchestrator: before.agents.orchestrator }, repos: [{ path: '.', description: 'root' }] } })
    const after = repo.getProject(project.id).settings
    expect(after.agents.workers).toEqual(before.agents.workers)
    expect(after.repos).toEqual(['.'])
    expect(await patch({ repoDescriptions: { '.': '' } }, 'u2')).toMatchObject({ result: { repos: [{ description: '' }] } })
    expect(await patch({ chatAgent: null, docsDir: null }, 'u3')).toMatchObject({ result: { chatAgent: null, docsDir: null } })
    expect(await patch({ docsDir: 'x' }, 'u4')).toMatchObject({ result: { docsDir: 'x' } })
    expect(await patch({ docsDir: '' }, 'u5')).toMatchObject({ result: { docsDir: null } })
  })
  it('rejects invalid patches', async () => {
    expect(await patch({ docsDir: '../x' }, 'i1')).toMatchObject({ ok: false, error: { code: 'invalid_request', message: 'Use a relative folder without .. or .git paths.' } })
    expect(await patch({ maxReviewRounds: 11 }, 'i2')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(await patch({ maxReviewRounds: -1 }, 'i3')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(await patch({ name: '  ' }, 'i4')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    for (const key of ['deployCommands', 'mcpOverrides', 'repos', 'hiddenRepos', 'repoScanDepth', 'path']) {
      expect(await patch({ [key]: key === 'path' ? '/x' : {} }, `k-${key}`)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    }
    expect(await patch({ repoDescriptions: { nope: 'x' } }, 'i5')).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(repo.getProject(project.id).settings.deployCommands).toBeUndefined()
  })
  it('hides and unhides repos', async () => {
    const hide = (hidden: boolean, repoPath = '.', id = 'h') => call('projects.setRepoHidden', { projectId: project.id, repoPath, hidden }, id)
    expect(await hide(true, '.', 'h1')).toMatchObject({ ok: true, result: { repos: [{ path: '.', hidden: true }] } })
    expect(await hide(false, '.', 'h2')).toMatchObject({ ok: true, result: { repos: [{ path: '.', hidden: false }] } })
    expect(await hide(true, 'missing', 'h3')).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })
  it('authorizes the project id', async () => {
    expect(await call('projects.settings', { projectId: other.id })).toMatchObject({ error: { code: 'forbidden' } })
    expect(await patch({ autoStart: true }, 'a1', 'phone')).toMatchObject({ ok: true })
    expect(await call('projects.updateSettings', { projectId: other.id, patch: {} }, 'a2')).toMatchObject({ error: { code: 'forbidden' } })
    expect(await call('projects.setRepoHidden', { projectId: other.id, repoPath: '.', hidden: true }, 'a3')).toMatchObject({ error: { code: 'forbidden' } })
  })
})

describe('persistent commands and shared services', () => {
  it('migrates legacy task metadata while preserving interrupted command recovery', () => {
    const task = repo.createTask(input())
    getDb().insert(schema.remoteCommands).values({ deviceId: 'phone', commandId: 'migration', op: 'tasks.start', paramsHash: paramsHash('tasks.start', taskParams(task.id)), projectId: project.id, taskId: task.id, status: 'pending', result: { taskId: task.id }, createdAt: Date.now() }).run()
    getDb().$client.exec('ALTER TABLE tasks DROP COLUMN repo')
    getDb().$client.exec('ALTER TABLE tasks DROP COLUMN parent_id')
    getDb().$client.exec('ALTER TABLE tasks DROP COLUMN dispatch_plan')
    getDb().$client.close()
    initDb(dir)
    expect(repo.getTask(task.id)).toMatchObject({ repo: null, parentId: null, dispatchPlan: null })
    expect(lookupCommand('phone', 'migration')).toMatchObject({ status: 'interrupted', result: { taskId: task.id } })
  })
  it('discovers changed repositories on desktop refresh while remote listing stays read-only', async () => {
    repo.updateProject(project.id, { settings: { ...project.settings, repos: [] } })
    mkdirSync(join(project.path, 'api', '.git'), { recursive: true })
    expect(await call('repos.list', { projectId: project.id })).toEqual({ ok: true, result: [] })
    expect(repo.getProject(project.id).settings.repos).toEqual([])
    expect(await repos.list(project.id)).toMatchObject([{ path: 'api' }])
    expect(repo.getProject(project.id).settings.repos).toEqual(['api'])
    rmSync(join(project.path, 'api'), { recursive: true })
    expect(await repos.list(project.id)).toEqual([])
    expect(repo.getProject(project.id).settings.repos).toEqual([])
  })
  it('rescans at the configured depth and preserves repository settings when saving other settings', async () => {
    mkdirSync(join(project.path, 'apps', 'web', '.git'), { recursive: true })
    repo.updateProject(project.id, { settings: { ...project.settings, repos: [], hiddenRepos: ['apps/web'] } })

    expect(await repos.rescan(project.id)).toEqual([])
    expect(repo.getProject(project.id).settings.repos).toEqual([])
    const updated = await repos.setScanDepth(project.id, 2)
    expect(updated.settings).toMatchObject({ repoScanDepth: 2, repos: ['apps/web'], hiddenRepos: ['apps/web'] })

    const saved = await projects.update(project.id, { settings: { ...project.settings, autoStart: !project.settings.autoStart } })
    expect(saved.settings).toMatchObject({ autoStart: !project.settings.autoStart, repoScanDepth: 2, repos: ['apps/web'], hiddenRepos: ['apps/web'] })
    rmSync(join(project.path, 'apps', 'web'), { recursive: true })
    await repos.rescan(project.id)
    expect(repo.getProject(project.id).settings).toMatchObject({ repoScanDepth: 2, repos: [], hiddenRepos: ['apps/web'] })
  })
  it('creates once, stores its result across restart and rejects command id reuse', async () => {
    const request = { ...input(), images: [image], skipReview: true, direct: true }
    const first = await call('tasks.create', request, 'create')
    expect(first).toMatchObject({ ok: true, result: { projectId: project.id, skipReview: true, direct: true, attachments: [{ mimeType: 'image/png' }] } })
    expect(await call('tasks.create', request, 'create')).toEqual(first)
    expect(repo.listTasks(project.id)).toHaveLength(1)
    expect(repo.listTasks(project.id)[0].skipReview).toBe(true)
    expect(repo.listTasks(project.id)[0].direct).toBe(true)
    expect(await call('tasks.create', { ...request, title: 'Different' }, 'create')).toMatchObject({ error: { code: 'conflict' } })
    expect(await call('tasks.create', { ...request, images: [{ ...image, data: new Uint8Array([3]) }] }, 'create')).toMatchObject({ error: { code: 'conflict' } })
    getDb().update(schema.remoteCommands).set({ completedAt: Date.now() - 30 * 24 * 60 * 60 * 1000 }).run()
    getDb().$client.close()
    initDb(dir)
    expect(await call('tasks.create', request, 'create')).toEqual(first)
    expect(repo.listTasks(project.id)).toHaveLength(1)
  })
  it('hashes canonical parameters and image contents independently of key order', () => {
    expect(paramsHash('op', { z: { b: 2, a: 1 }, images: [image], omitted: undefined }))
      .toBe(paramsHash('op', { images: [{ data: Buffer.from(image.data), mimeType: image.mimeType, name: image.name }], z: { a: 1, b: 2 } }))
  })
  it('recovers pending receipts as interrupted, preserves evidence and never re-executes them', async () => {
    getDb().insert(schema.remoteCommands).values({ deviceId: 'phone', commandId: 'lost', op: 'tasks.create', paramsHash: paramsHash('tasks.create', input()), projectId: project.id, status: 'pending', result: { taskId: 'known-task' }, createdAt: Date.now() }).run()
    getDb().$client.close()
    initDb(dir)
    const state = { commandId: 'lost', op: 'tasks.create', status: 'interrupted', result: { taskId: 'known-task' } }
    const redelivery = await call('tasks.create', input(), 'lost')
    expect(redelivery).toMatchObject({ ok: false, error: { code: 'interrupted' }, state })
    expect(redelivery).not.toHaveProperty('result')
    expect(await call('commands.status', { commandId: 'lost' })).toMatchObject({ ok: true, result: state })
    expect(repo.listTasks(project.id)).toEqual([])
    expect(await call('commands.status', { commandId: 'lost' }, undefined, 'reader')).toMatchObject({ error: { code: 'not_found' } })
    getDb().update(schema.remoteDevices).set({ projectIds: [] }).where(eq(schema.remoteDevices.id, 'phone')).run()
    expect(await call('commands.status', { commandId: 'lost' })).toMatchObject({ error: { code: 'forbidden' } })
  })
  it('deduplicates live pending delivery and stores failures', async () => {
    const task = repo.createTask(input())
    const gate = deferred<void>()
    const blocker = withTaskLock(task.id, () => gate.promise)
    const start = call('tasks.start', taskParams(task.id), 'start')
    const redelivery = await call('tasks.start', taskParams(task.id), 'start')
    expect(redelivery).toMatchObject({ ok: false, error: { code: 'pending' }, state: { commandId: 'start', op: 'tasks.start', status: 'pending' } })
    expect(redelivery).not.toHaveProperty('result')
    expect(startTask).not.toHaveBeenCalled()
    gate.resolve()
    await blocker
    const first = await start
    expect(await call('tasks.start', taskParams(task.id), 'start')).toEqual(first)
    expect(startTask).toHaveBeenCalledOnce()
    const invalid = { ...input(), title: '', description: '' }
    const failure = await call('tasks.create', invalid, 'bad')
    expect(failure).toMatchObject({ error: { code: 'invalid_request' } })
    expect(await call('tasks.create', invalid, 'bad')).toEqual(failure)
    expect(lookupCommand('phone', 'bad')?.status).toBe('failed')
  })
  it.each(['tasks.start', 'tasks.requestChanges'])('%s records a synchronous registration receipt independently of agent runs', async (op) => {
    const task = repo.createTask(input())
    const previousRun = repo.createRun({ taskId: task.id, role: 'worker', provider: 'codex', model: 'old' })
    vi.mocked(startTask).mockImplementationOnce((id) => {
      repo.updateTask(id, { runState: 'running', column: 'in_progress' })
    })
    const params = { ...taskParams(task.id), ...(op === 'tasks.requestChanges' ? { comment: 'Follow up' } : {}) }
    const before = Date.now()
    const first = await call(op, params, 'registration')
    expect(first).toEqual({ ok: true, result: { taskId: task.id, startedAt: expect.any(Number), runState: 'running' } })
    expect(lookupCommand('phone', 'registration')?.result).toEqual(first.ok ? first.result : null)
    const receipt = lookupCommand('phone', 'registration')?.result as TaskStartResult
    expect(receipt.startedAt).toBeGreaterThanOrEqual(before)
    expect(receipt.startedAt).toBeLessThanOrEqual(Date.now())
    expect(repo.listRuns(task.id)).toEqual([previousRun])
    // The first agent run is only created after registration has returned.
    repo.createRun({ taskId: task.id, role: 'worker', provider: 'codex', model: 'new' })
    repo.updateTask(task.id, { runState: 'waiting' })
    expect(await call(op, params, 'registration')).toEqual(first)
    expect(startTask).toHaveBeenCalledOnce()
  })
  it('starts a follow-up with images once and refuses busy starts from both entry points', async () => {
    const task = repo.createTask(input())
    const request = { ...taskParams(task.id), comment: 'Fix this', images: [image] }
    const first = await call('tasks.requestChanges', request, 'followup')
    expect(await call('tasks.requestChanges', request, 'followup')).toEqual(first)
    expect(startTask).toHaveBeenCalledOnce()
    expect(startTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ feedback: 'Fix this', feedbackImages: [expect.stringContaining('followup-')] }))
    expect(readdirSync(join(dir, 'attachments', task.id))).toHaveLength(1)
    vi.mocked(isRunning).mockReturnValue(true)
    expect(await call('tasks.start', taskParams(task.id), 'busy')).toMatchObject({ error: { code: 'busy' } })
    await expect(tasks.start(task.id)).rejects.toThrow('already working')
    await expect(tasks.requestChanges(task.id, 'again', [image])).rejects.toThrow('already working')
    expect(readdirSync(join(dir, 'attachments', task.id))).toHaveLength(1)
  })
  it.each([
    { ...image, mimeType: 'image/svg+xml' },
    { ...image, data: new Uint8Array(MAX_IMAGE_BYTES + 1) },
    { ...image, data: new Uint8Array() },
    { ...image, extra: true }
  ])('rejects bad images before creating anything', async (badImage) => {
    expect(await call('tasks.create', { ...input(), images: [badImage] }, 'image')).toMatchObject({ error: { code: 'invalid_request' } })
    expect(repo.listTasks(project.id)).toEqual([])
    const task = repo.createTask(input())
    expect(await call('tasks.requestChanges', { ...taskParams(task.id), comment: 'fix', images: [badImage] }, 'followup')).toMatchObject({ error: { code: 'invalid_request' } })
    expect(startTask).not.toHaveBeenCalled()
    expect(readdirSync(join(dir, 'attachments'))).toEqual([])
    expect(lookupCommand('phone', 'image')).toBeUndefined()
  })
  it('serializes desktop and remote apply, deduplicates retries and retains busy/no-worktree results', async () => {
    const task = repo.createTask(input())
    bindApplyTask(task.id)
    const gate = deferred<Awaited<ReturnType<typeof applyToMain>>>()
    vi.mocked(applyToMain).mockReturnValueOnce(gate.promise).mockResolvedValue({ ok: false, reason: 'dirty', files: ['changed'] })
    const desktop = tasks.apply(task.id)
    await tick()
    const remote = call('tasks.apply', taskParams(task.id), 'apply')
    await tick()
    expect(applyToMain).toHaveBeenCalledOnce()
    gate.resolve({ ok: false, reason: 'conflict', files: ['conflict'] })
    await desktop
    const first = await remote
    expect(applyToMain).toHaveBeenCalledTimes(2)
    expect(await call('tasks.apply', taskParams(task.id), 'apply')).toEqual(first)
    expect(applyToMain).toHaveBeenCalledTimes(2)
    vi.mocked(isRunning).mockReturnValue(true)
    expect(await call('tasks.apply', taskParams(task.id), 'busy-apply')).toMatchObject({ ok: true, result: { ok: false, reason: 'error' } })
    vi.mocked(isRunning).mockReturnValue(false)
    repo.updateTask(task.id, { worktreePath: null, branch: null })
    expect(await call('tasks.apply', taskParams(task.id), 'no-worktree')).toMatchObject({ ok: true, result: { ok: false, message: 'This task has no worktree.' } })
  })
  it('stores the applied commit and never applies a successful command twice', async () => {
    const task = repo.createTask(input())
    const taskRepo = join(project.path, 'api')
    bindApplyTask(task.id, 'task', 'api')
    vi.mocked(applyToMain).mockResolvedValue({ ok: true, commit: 'abc123' })
    const first = await call('tasks.apply', taskParams(task.id), 'apply')
    expect(first).toEqual({ ok: true, result: { ok: true, commit: 'abc123' } })
    expect(await call('tasks.apply', taskParams(task.id), 'apply')).toEqual(first)
    expect(applyToMain).toHaveBeenCalledOnce()
    expect(applyToMain).toHaveBeenCalledWith(expect.objectContaining({ repo: taskRepo }))
    expect(removeWorktree).toHaveBeenCalledWith(taskRepo, join(project.path, 'worktree'), 'task', true)
    expect(repo.getTask(task.id)).toMatchObject({ column: 'done', appliedCommit: 'abc123', worktreePath: null })
  })
  it('retains partial results and old failed receipts across restart', async () => {
    const task = repo.createTask(input())
    bindApplyTask(task.id)
    vi.mocked(applyToMain).mockResolvedValue({ ok: true, commit: 'applied-before-cleanup' })
    vi.mocked(removeWorktree).mockRejectedValueOnce(new Error('Cleanup failed'))
    const failure = await call('tasks.apply', taskParams(task.id), 'partial-apply')
    expect(failure).toMatchObject({ ok: false, error: { code: 'internal' } })
    getDb().update(schema.remoteCommands).set({ completedAt: Date.now() - 30 * 24 * 60 * 60 * 1000 }).run()
    getDb().$client.close()
    initDb(dir)
    expect(await call('commands.status', { commandId: 'partial-apply' })).toMatchObject({ ok: true, result: { status: 'failed', result: { ok: true, commit: 'applied-before-cleanup' } } })
    expect(await call('tasks.apply', taskParams(task.id), 'partial-apply')).toEqual(failure)
    expect(applyToMain).toHaveBeenCalledOnce()
  })
  it('serializes apply from different tasks sharing the main checkout', async () => {
    const a = repo.createTask(input())
    const b = repo.createTask(input())
    for (const task of [a, b]) bindApplyTask(task.id, task.id)
    const gate = deferred<Awaited<ReturnType<typeof applyToMain>>>()
    vi.mocked(applyToMain).mockReturnValueOnce(gate.promise).mockResolvedValue({ ok: true, commit: 'second' })
    const desktop = tasks.apply(a.id)
    await tick()
    const remote = call('tasks.apply', taskParams(b.id), 'second-apply')
    await tick()
    expect(applyToMain).toHaveBeenCalledOnce()
    gate.resolve({ ok: true, commit: 'first' })
    await desktop
    expect(await remote).toMatchObject({ ok: true, result: { ok: true, commit: 'second' } })
    expect(applyToMain).toHaveBeenCalledTimes(2)
  })
  it('rechecks revocation after waiting for another task to release the repository', async () => {
    const task = repo.createTask(input())
    bindApplyTask(task.id, task.id)
    const gate = deferred<void>()
    const blocker = withRepositoryLock(project.path, () => gate.promise)
    const apply = call('tasks.apply', taskParams(task.id), 'queued-apply')
    await tick()
    revokeDevice('phone')
    gate.resolve()
    await blocker
    expect(await apply).toMatchObject({ error: { code: 'unauthorized' } })
    expect(applyToMain).not.toHaveBeenCalled()
  })
  it.each(['revoke', 'scope', 'delete'] as const)('rechecks %s after waiting for a task lock', async (action) => {
    const task = repo.createTask(input())
    const gate = deferred<void>()
    const blocker = withTaskLock(task.id, () => gate.promise)
    const start = call('tasks.start', taskParams(task.id), 'queued')
    if (action === 'revoke') revokeDevice('phone')
    else if (action === 'scope') getDb().update(schema.remoteDevices).set({ projectIds: [] }).where(eq(schema.remoteDevices.id, 'phone')).run()
    else await projects.remove(project.id)
    gate.resolve()
    await blocker
    expect(await start).toMatchObject({ error: { code: action === 'revoke' ? 'unauthorized' : action === 'scope' ? 'forbidden' : 'not_found' } })
    expect(startTask).not.toHaveBeenCalled()
  })
  it('rejects stale/cross-project/cross-column task orders without changing any card', async () => {
    const task = repo.createTask(input())
    const own = repo.createTask(input())
    const alien = repo.createTask({ ...input(), projectId: other.id })
    expect(await call('tasks.move', { ...taskParams(task.id), column: 'review', orderedIds: [task.id, alien.id] }, 'alien')).toMatchObject({ error: { code: 'forbidden' } })
    expect(await call('tasks.move', { ...taskParams(task.id), column: 'review', orderedIds: [task.id, own.id] }, 'column')).toMatchObject({ error: { code: 'conflict' } })
    expect(await call('tasks.move', { ...taskParams(task.id), column: 'backlog', orderedIds: [task.id] }, 'stale')).toMatchObject({ error: { code: 'conflict' } })
    expect(repo.getTask(task.id).column).toBe('backlog')
    expect(repo.getTask(alien.id).column).toBe('backlog')
  })
  it('chat shares its synchronous busy rule and repeated send never creates another turn', async () => {
    const params = { projectId: project.id, content: 'Hello' }
    const first = await call('chat.send', params, 'chat')
    expect(await call('chat.send', params, 'chat')).toEqual(first)
    expect(await call('chat.send', params, 'another-chat')).toMatchObject({ error: { code: 'busy' } })
    expect(chatHistory(project.id).messages).toHaveLength(2)
    const messageId = chatHistory(project.id).activeMessageId!
    await call('chat.cancel', { projectId: project.id, messageId }, 'cancel-chat')
    chatContext.resolve(emptyContext)
    await tick()
    expect(chatHistory(project.id).activeMessageId).toBeNull()
  })

  it('clears chat history idempotently, enforces busy/scope/permission, and keeps created tasks', async () => {
    expect(operations['chat.clear']).toMatchObject({ kind: 'mutation', permission: 'control' })
    expect(await call('chat.clear', { projectId: project.id })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(await call('chat.clear', { projectId: project.id }, 'ro-clear', 'reader')).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(await call('chat.clear', { projectId: other.id }, 'other-clear')).toMatchObject({ ok: false, error: { code: 'forbidden' } })

    const keptTask = repo.createTask({ projectId: project.id, title: 'Created from chat', description: '' })
    const running = await call('chat.send', { projectId: project.id, content: 'Running turn' }, 'running-send')
    expect(running).toMatchObject({ ok: true })
    expect(await call('chat.clear', { projectId: project.id }, 'busy-clear')).toMatchObject({ ok: false, error: { code: 'busy' } })
    expect(chatHistory(project.id).messages).toHaveLength(2)

    const messageId = chatHistory(project.id).activeMessageId!
    await call('chat.cancel', { projectId: project.id, messageId }, 'cancel-before-clear')
    chatContext.resolve(emptyContext)
    await tick()

    const convId = chatHistory(project.id).conversationId!
    const cleared = await call('chat.clear', { projectId: project.id }, 'clear-1')
    expect(cleared).toMatchObject({
      ok: true,
      result: { conversationId: convId, messages: [], activeMessageId: null, activeConversationId: null }
    })
    expect(chatHistory(project.id)).toMatchObject({
      conversationId: convId,
      messages: [],
      activeMessageId: null,
      activeConversationId: null
    })
    expect(repo.listTasks(project.id).map((t) => t.id)).toEqual([keptTask.id])

    await call('chat.send', { projectId: project.id, content: 'New turn after clear' }, 'send-after-clear')
    expect(chatHistory(project.id).messages).toHaveLength(2)
    expect(await call('chat.clear', { projectId: project.id }, 'clear-1')).toEqual(cleared)
    expect(chatHistory(project.id).messages).toHaveLength(2)
  })

  it('supports multi-conversation remote operations with permission, scope, ownership, and busy guards', async () => {
    expect(operations['chat.conversations']).toMatchObject({ kind: 'query', permission: 'read' })
    expect(operations['chat.createConversation']).toMatchObject({ kind: 'mutation', permission: 'control' })
    expect(operations['chat.deleteConversation']).toMatchObject({ kind: 'mutation', permission: 'control' })

    // Read-only device cannot create or delete conversations; project scope enforced.
    expect(await call('chat.createConversation', { projectId: project.id }, 'ro-create', 'reader')).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(await call('chat.conversations', { projectId: other.id })).toMatchObject({ ok: false, error: { code: 'forbidden' } })

    const created1 = await call('chat.createConversation', { projectId: project.id, title: 'First topic' }, 'conv-1')
    expect(created1).toMatchObject({ ok: true, result: { projectId: project.id, title: 'First topic', messageCount: 0 } })
    const c1 = (created1 as { ok: true; result: { id: string } }).result.id

    const created2 = await call('chat.createConversation', { projectId: project.id }, 'conv-2')
    expect(created2).toMatchObject({ ok: true, result: { projectId: project.id, title: '', messageCount: 0 } })
    const c2 = (created2 as { ok: true; result: { id: string } }).result.id

    const listRes = await call('chat.conversations', { projectId: project.id }, undefined, 'reader')
    expect(listRes).toMatchObject({ ok: true })
    expect(((listRes as { ok: true; result: { id: string }[] }).result).map((c) => c.id).sort()).toEqual([c1, c2].sort())

    // Send to c1 while c2 stays empty; fetch history for each conversation explicitly.
    const send1 = await call('chat.send', { projectId: project.id, content: 'Hello c1', conversationId: c1 }, 'send-c1')
    expect(send1).toMatchObject({
      ok: true,
      result: { conversationId: c1, activeConversationId: c1, messages: [{ content: 'Hello c1', conversationId: c1 }, { conversationId: c1 }] }
    })

    const hist2 = await call('chat.history', { projectId: project.id, conversationId: c2 })
    expect(hist2).toMatchObject({ ok: true, result: { conversationId: c2, messages: [], activeConversationId: c1 } })

    // Deleting the running conversation c1 is refused ('busy'), while deleting idle c2 succeeds.
    expect(await call('chat.deleteConversation', { projectId: project.id, conversationId: c1 }, 'del-busy')).toMatchObject({ ok: false, error: { code: 'busy' } })
    expect(await call('chat.deleteConversation', { projectId: project.id, conversationId: c2 }, 'del-c2')).toMatchObject({
      ok: true,
      result: { conversationId: c1, activeConversationId: c1 }
    })
    expect(await call('chat.history', { projectId: project.id, conversationId: c2 })).toMatchObject({ ok: false, error: { code: 'not_found' } })

    // Stop c1, then clear c1 explicitly and delete c1.
    const activeMsgId = chatHistory(project.id).activeMessageId!
    await call('chat.cancel', { projectId: project.id, messageId: activeMsgId }, 'cancel-c1')
    chatContext.resolve(emptyContext)
    await tick()

    expect(await call('chat.clear', { projectId: project.id, conversationId: c1 }, 'clear-c1')).toMatchObject({
      ok: true,
      result: { conversationId: c1, messages: [] }
    })
    expect(await call('chat.deleteConversation', { projectId: project.id, conversationId: c1 }, 'del-c1')).toMatchObject({
      ok: true,
      result: { conversationId: null, conversations: [], messages: [] }
    })
  })

  it('keeps autonomous chat controls out of the remote allowlist and rejects remote chatMode/agentWatch changes', async () => {
    expect(Object.keys(operations).filter((name) => /approv|reject|undo|schedule|viewState/i.test(name)).sort())
      .toEqual(['chat.approvals', 'chat.approve', 'chat.reject'])
    for (const op of [
      'chat.schedules', 'chat.createSchedule', 'chat.scheduleCreate', 'chat.updateSchedule', 'chat.scheduleUpdate',
      'chat.removeSchedule', 'chat.scheduleRemove', 'chat.runScheduleNow', 'chat.scheduleRun',
      'chat.undoTurn', 'chat.setViewState'
    ]) {
      expect(await call(op, { projectId: project.id }, `deny-${op}`)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    }

    const settingsResult = await call('projects.settings', { projectId: project.id })
    expect(settingsResult).toMatchObject({ ok: true })
    if (!settingsResult.ok) throw new Error('settings failed')
    expect(settingsResult.result).not.toHaveProperty('chatMode')
    expect(settingsResult.result).not.toHaveProperty('agentWatch')

    expect(await call('projects.updateSettings', { projectId: project.id, patch: { chatMode: 'agent' } }, 'mode-1')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(await call('projects.updateSettings', { projectId: project.id, patch: { agentWatch: true } }, 'watch-1')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(repo.getProject(project.id).settings.chatMode).toBeUndefined()
    expect(repo.getProject(project.id).settings.agentWatch).toBeUndefined()
  })

  it('inherits the project chatMode on authorized remote chat.send without exposing a mode override', async () => {
    expect(await call('chat.send', { projectId: project.id, content: 'Override attempt', mode: 'agent' }, 'mode-override')).toMatchObject({ ok: false, error: { code: 'invalid_request' } })

    const consultSend = await call('chat.send', { projectId: project.id, content: 'In consult' }, 'send-consult')
    expect(consultSend).toMatchObject({ ok: true, result: { messages: [{ mode: 'consult' }, { mode: 'consult' }] } })
    const consultId = chatHistory(project.id).activeMessageId!
    await call('chat.cancel', { projectId: project.id, messageId: consultId }, 'cancel-consult')
    chatContext.resolve(emptyContext)
    await tick()

    repo.updateProject(project.id, { settings: { ...repo.getProject(project.id).settings, chatMode: 'agent' } })
    const agentSend = await call('chat.send', { projectId: project.id, content: 'In agent' }, 'send-agent')
    expect(agentSend).toMatchObject({ ok: true, result: { messages: [{ mode: 'agent' }, { mode: 'agent' }] } })
    const agentId = chatHistory(project.id).activeMessageId!
    await call('chat.cancel', { projectId: project.id, messageId: agentId }, 'cancel-agent')
    await tick()
  })
})

it('keeps OpenRouter chat providers/exact model IDs on the existing remote contract without local secrets or budgets', async () => {
  const agent = { provider: 'openrouter' as const, model: 'vendor/exact-model:version' }
  repo.updateProject(project.id, { settings: { ...project.settings, chatAgent: agent } })
  const accepted = await call('chat.send', { projectId: project.id, content: 'Use this model' }, 'openrouter-chat')
  expect(accepted).toMatchObject({ ok: true, result: { messages: [expect.objectContaining(agent), expect.objectContaining(agent)] } })
  const history = await call('chat.history', { projectId: project.id })
  expect(history).toMatchObject({ ok: true, result: { messages: [expect.objectContaining(agent), expect.objectContaining(agent)] } })
  expect(Object.keys(operations).some((name) => /openrouter/i.test(name))).toBe(false)
  const { snapshot } = await import('../src/main/remote/sync')
  const { requireDevice } = await import('../src/main/remote/devices')
  const view = snapshot(requireDevice('phone', 'read'))
  expect(view.chat[project.id].messages.every((m) => m.provider === 'openrouter' && m.model === agent.model)).toBe(true)
  expect(JSON.stringify(view)).not.toMatch(/openrouter\.credentials|limitUsd|reservedUsd/)
})

describe('mixed image and document attachments', () => {
  const mdEmpty = { name: 'README.MD', mimeType: '', data: new TextEncoder().encode('# Hello') }
  const mdPlain = { name: 'guide.markdown', mimeType: 'text/plain', data: new TextEncoder().encode('Guide') }
  const txtOctet = { name: 'notes.TXT', mimeType: 'application/octet-stream', data: new TextEncoder().encode('Notes') }
  const pdfDoc = { name: 'spec.PDF', mimeType: 'application/pdf', data: new Uint8Array([0x25, 0x50, 0x44, 0x46]) }

  it('creates tasks with mixed attachments, normalizes MIME types, reloads metadata, and returns document data URLs', async () => {
    const created = await call('tasks.create', { ...input(), images: [image, mdEmpty, mdPlain, txtOctet, pdfDoc] }, 'mixed-create')
    expect(created).toMatchObject({
      ok: true,
      result: {
        attachments: [
          { name: 'a.png', mimeType: 'image/png' },
          { name: 'README.MD', mimeType: 'text/markdown' },
          { name: 'guide.markdown', mimeType: 'text/markdown' },
          { name: 'notes.TXT', mimeType: 'text/plain' },
          { name: 'spec.PDF', mimeType: 'application/pdf' }
        ]
      }
    })
    const task = (created as { ok: true; result: import('../src/shared/types').Task }).result
    expect(task.attachments[1].path.endsWith('.md')).toBe(true)
    expect(task.attachments[2].path.endsWith('.markdown')).toBe(true)
    expect(task.attachments[3].path.endsWith('.txt')).toBe(true)
    expect(task.attachments[4].path.endsWith('.pdf')).toBe(true)

    const fetched = await call('tasks.get', taskParams(task.id))
    expect(fetched).toMatchObject({ ok: true, result: { attachments: task.attachments } })

    const pdfData = await call('tasks.attachmentData', { ...taskParams(task.id), attachmentId: task.attachments[4].id })
    expect(pdfData).toMatchObject({ ok: true, result: expect.stringMatching(/^data:application\/pdf;base64,/) })
  })

  it('delivers document follow-ups via requestChanges and enforces mixed 20-attachment task limits', async () => {
    const task = repo.createTask(input())
    const res = await call('tasks.requestChanges', { ...taskParams(task.id), comment: '', images: [pdfDoc, mdEmpty] }, 'doc-followup')
    expect(res).toMatchObject({ ok: true })
    expect(startTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
      feedback: 'See the attached file(s).',
      feedbackImages: [],
      feedbackDocuments: [expect.stringMatching(/followup-.*\.pdf$/), expect.stringMatching(/followup-.*\.md$/)]
    }))

    const batch1 = Array.from({ length: 10 }, (_, i) => ({ name: `d${i}.txt`, mimeType: 'text/plain', data: new Uint8Array([1]) }))
    const batch2 = Array.from({ length: 10 }, (_, i) => ({ name: `p${i}.png`, mimeType: 'image/png', data: new Uint8Array([1]) }))
    await tasks.addAttachments(task.id, batch1)
    await tasks.addAttachments(task.id, batch2)
    expect(repo.getTask(task.id).attachments).toHaveLength(20)
    await expect(tasks.addAttachments(task.id, [pdfDoc])).rejects.toThrow(/at most 20/)
  })

  it.each([
    { name: 'bad.exe', mimeType: '', data: new Uint8Array([1]) },
    { name: 'bad.bin', mimeType: 'application/octet-stream', data: new Uint8Array([1]) },
    { name: 'page.html', mimeType: 'text/html', data: new Uint8Array([1]) },
    { name: 'empty.pdf', mimeType: 'application/pdf', data: new Uint8Array() }
  ])('rejects unsupported or empty remote uploads before creating task: %j', async (badDoc) => {
    expect(await call('tasks.create', { ...input(), images: [badDoc] }, 'bad-doc')).toMatchObject({ error: { code: 'invalid_request' } })
    expect(repo.listTasks(project.id)).toEqual([])
    expect(readdirSync(join(dir, 'attachments'))).toEqual([])
  })
})
