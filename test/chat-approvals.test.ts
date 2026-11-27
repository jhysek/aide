import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import * as childProcess from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as os from 'node:os'
import { join } from 'node:path'
import type { ChatApprovalAction, Project } from '../src/shared/types'
import { getDb, initDb, schema } from '../src/main/db'
import * as repo from '../src/main/repo'
import { configureMcpStorage, getSecret, listServers, saveServer } from '../src/main/mcp/registry'
import { getMcpOAuth } from '../src/main/mcp/oauth'
import * as gitRepos from '../src/main/git/repos'
import * as worktrees from '../src/main/git/worktrees'
import { subscribe } from '../src/main/events'
import { initAttachments } from '../src/main/attachments'
import { withRepositoryLock, withTaskLock } from '../src/main/services/taskLock'
import {
  approve, expireApprovals, listApprovals, recoverApprovals, reject, requestApproval,
  requestScheduleApproval, startApprovalMaintenance, withChatProjectLock
} from '../src/main/chat/approvals'
import { cancelAllShells, outputTail, runShell } from '../src/main/chat/shell'
import * as shell from '../src/main/chat/shell'
import { canonicalPath } from '../src/main/git/paths'

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>()
  return { ...actual, platform: vi.fn(actual.platform) }
})
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

const chat = vi.hoisted(() => ({ active: null as string | null }))
vi.mock('../src/main/chat/service', () => ({ chatHistory: () => ({ activeMessageId: chat.active, messages: [] }) }))
vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), cancelTask: vi.fn(), steerTask: vi.fn(), isRunning: vi.fn(() => false) }))
vi.mock('../src/main/orchestration/titles', () => ({ fallbackTitle: () => 'Task', generateTitle: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))

let dir: string
let root: string
let checkout: string
let project: Project
let messageId: string
let restoreProjectShell: () => void
const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const turn = () => repo.recordChatTurn(project.id, 'Review changes', { provider: 'codex', model: 'test' })[1].id
const command = (command = 'printf done'): ChatApprovalAction => ({ kind: 'command', command, cwd: '', timeoutSec: 10 })
const request = (action: ChatApprovalAction, continueAfter = true, mid = messageId) => requestApproval(project.id, mid, {
  title: 'Reviewed action', reason: 'Agent justification, not a trusted preview', action: action as Exclude<ChatApprovalAction, { kind: 'schedule_activate' }>, continueAfter
})
async function settled(id: string) {
  await vi.waitFor(() => expect(['approved', 'running']).not.toContain(repo.getChatApproval(id)?.status), { timeout: 6000, interval: 10 })
  return repo.getChatApproval(id)!
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}
function taskWorktree() {
  const task = repo.createTask({ projectId: project.id, title: 'Change a', description: '', repo: 'repo', column: 'review' })
  const wt = join(root, '.aide', 'worktrees', task.id)
  const branch = `aide/${task.id}`
  mkdirSync(join(root, '.aide', 'worktrees'), { recursive: true })
  g(checkout, 'worktree', 'add', '-q', '-b', branch, wt)
  writeFileSync(join(wt, 'a.txt'), 'task content\n')
  return repo.updateTask(task.id, { branch, worktreePath: wt, runState: 'waiting' })
}

beforeEach(() => {
  vi.mocked(os.platform).mockReset()
  vi.mocked(childProcess.spawn).mockReset()
  dir = mkdtempSync(join(tmpdir(), 'aide-chat-approvals-'))
  root = join(dir, 'project')
  checkout = join(root, 'repo')
  mkdirSync(checkout, { recursive: true })
  // Test repositories live only in temporary subfolders, never in the workspace.
  g(checkout, 'init', '-q', '-b', 'main')
  g(checkout, 'config', 'user.email', 'test@example.com')
  g(checkout, 'config', 'user.name', 'Test')
  writeFileSync(join(checkout, 'a.txt'), 'base\n')
  g(checkout, 'add', 'a.txt')
  g(checkout, 'commit', '-qm', 'Initial')
  initDb(join(dir, 'db'))
  initAttachments(join(dir, 'attachments'))
  project = repo.createProject('Approvals', root)
  project = repo.updateProject(project.id, { settings: { ...project.settings, repos: ['repo'], chatMode: 'agent', deployCommands: { repo: 'printf deployed' } } })
  messageId = turn()
  chat.active = null
  // Lifecycle tests use a deterministic runner. The isolation tests below restore
  // the production runner and exercise both OS denial and unavailable isolation.
  const runner = vi.spyOn(shell, 'runProjectShell').mockImplementation((_root, cwd, cmd, timeout, onOutput) => runShell(cwd, cmd, timeout, onOutput))
  restoreProjectShell = () => runner.mockRestore()
})
afterEach(() => {
  vi.restoreAllMocks()
  chat.active = null
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('approval requests', () => {
  it('computes a trusted preview, keeps reason separate and deduplicates concurrent pending requests', async () => {
    const [a, b] = await Promise.all([request(command()), request(command())])
    expect(a.id).toBe(b.id)
    expect(a.preview).toContain('printf done')
    expect(a.preview).toContain(root)
    expect(a.preview).toContain('10s')
    expect(a.preview).not.toContain(a.reason)
    expect(a.expiresAt - a.createdAt).toBeLessThanOrEqual(72 * 3600_000)
    expect(a.expiresAt - a.createdAt).toBeGreaterThan(72 * 3600_000 - 1000)
    expect(a).not.toHaveProperty('fingerprint')
    expect(listApprovals(project.id)).toHaveLength(1)
  })

  it('strictly validates actions, paths, turn ownership and internal-only schedule activation', async () => {
    for (const action of [
      { ...command(), extra: true }, { ...command(), timeoutSec: 9 }, { ...command(), timeoutSec: 3601 },
      { ...command(), command: 'x'.repeat(4001) }, { ...command(), cwd: '..' }, { ...command(), cwd: dir },
      { kind: 'repo_push', repo: '../repo' }, { kind: 'repo_push', repo: '.' },
      { kind: 'repo_commit', repo: 'repo', message: 'Save', files: ['../outside'] },
      { kind: 'repo_commit', repo: 'repo', message: 'Save', files: [':(glob)*'] },
      { kind: 'task_remove', taskId: 'missing' }, { kind: 'schedule_activate', scheduleId: 'missing' }
    ]) await expect(request(action as ChatApprovalAction)).rejects.toThrow()
    symlinkSync(dir, join(root, 'escape'))
    await expect(request({ ...command(), cwd: 'escape/new-child' } as ChatApprovalAction)).rejects.toThrow()
    symlinkSync(dir, join(checkout, 'escape'))
    await expect(request({ kind: 'repo_commit', repo: 'repo', message: 'Save', files: ['escape/new-file'] })).rejects.toThrow()
    const other = repo.createProject('Other', dir)
    const task = repo.createTask({ projectId: other.id, title: 'Other', description: '' })
    await expect(request({ kind: 'task_remove', taskId: task.id })).rejects.toThrow(/project/i)
    const foreignTurn = repo.recordChatTurn(other.id, 'Other', { provider: 'codex', model: 'test' })[1].id
    await expect(request(command(), true, foreignTurn)).rejects.toThrow(/project/i)
  })

  it('applies defaults and enforces five new requests per turn across decisions', async () => {
    const a = await request({ kind: 'command', command: 'true' } as ChatApprovalAction)
    expect(a.action).toEqual({ kind: 'command', command: 'true', cwd: '', timeoutSec: 600 })
    for (let i = 1; i < 5; i++) reject((await request(command(`printf ${i}`))).id)
    await expect(request(command('printf sixth'))).rejects.toThrow(/5/)
    expect((await request({ kind: 'command', command: 'true' } as ChatApprovalAction)).id).toBe(a.id)
  })

  it('limits pending requests to twenty per project, then expires them', async () => {
    for (let i = 0; i < 4; i++) {
      const mid = turn()
      await Promise.all(Array.from({ length: 5 }, (_, j) => request(command(`printf ${i}-${j}`), true, mid)))
    }
    await expect(request(command('true'), true, turn())).rejects.toThrow(/20/)
    const a = listApprovals(project.id)[0]
    repo.updateChatApproval(a.id, { expiresAt: Date.now() - 1 })
    expireApprovals()
    expect(repo.getChatApproval(a.id)?.status).toBe('expired')
    expect(approve(a.id).status).toBe('expired')
    expect((await request(command('true'), true, turn())).status).toBe('pending')
  })
})

describe('deterministic executor', () => {
  it('accepts immediately, executes a double click once after chat releases, and saves one atomic depth-zero follow-up', async () => {
    const a = await request(command('printf x >> once; printf done'))
    chat.active = messageId
    expect(approve(a.id).status).toBe('approved')
    expect(approve(a.id).status).toBe('approved')
    await pause(70)
    expect(existsSync(join(root, 'once'))).toBe(false)
    expect(repo.getChatApproval(a.id)?.status).toBe('approved')
    const observations: number[] = []
    const unsubscribe = subscribe((event) => {
      if (event.type === 'chatApprovalChanged' && event.payload.id === a.id && event.payload.status === 'succeeded') {
        observations.push(repo.listChatSchedules(project.id).filter((s) => s.approvalId === a.id).length)
      }
    })
    try {
      chat.active = null
      expect((await settled(a.id)).status).toBe('succeeded')
      expect(observations).toEqual([1])
      expect(readFileSync(join(root, 'once'), 'utf8')).toBe('x')
      expect(shell.runProjectShell).toHaveBeenCalledWith(root, canonicalPath(root), a.action.kind === 'command' ? a.action.command : '', 10)
      approve(a.id)
      recoverApprovals()
      const followups = repo.listChatSchedules(project.id).filter((s) => s.approvalId === a.id)
      expect(followups).toHaveLength(1)
      expect(followups[0]).toMatchObject({ depth: 0, purpose: 'follow_up', mode: 'agent', status: 'active' })
      expect(followups[0].prompt).toContain('Do not execute the approved action again')
    } finally { unsubscribe() }
  })

  it('serializes with the project write gate', async () => {
    const hold = gate()
    const locked = withChatProjectLock(project.id, () => hold.promise)
    const a = await request(command('printf ran > ran'))
    approve(a.id)
    await pause(50)
    expect(repo.getChatApproval(a.id)?.status).toBe('approved')
    hold.release()
    await locked
    expect((await settled(a.id)).status).toBe('succeeded')
  })

  it('marks changed commit content stale after waiting for the repository lock', async () => {
    writeFileSync(join(checkout, 'a.txt'), 'reviewed\n')
    const a = await request({ kind: 'repo_commit', repo: 'repo', message: 'Save', files: ['a.txt'] })
    const hold = gate()
    const locked = withRepositoryLock(checkout, () => hold.promise)
    approve(a.id)
    await pause(30)
    writeFileSync(join(checkout, 'a.txt'), 'changed after review\n')
    hold.release()
    await locked
    expect((await settled(a.id)).status).toBe('stale')
    expect(g(checkout, 'log', '-1', '--format=%s')).toBe('Initial')
    expect(repo.listChatSchedules(project.id)).toHaveLength(1)
  })

  it('refuses a foreign staged file without committing or staging approved paths', async () => {
    writeFileSync(join(checkout, 'a.txt'), 'reviewed\n')
    writeFileSync(join(checkout, 'foreign.txt'), 'foreign\n')
    g(checkout, 'add', 'foreign.txt')
    const a = await request({ kind: 'repo_commit', repo: 'repo', message: 'Save', files: ['a.txt'] })
    approve(a.id)
    expect(await settled(a.id)).toMatchObject({ status: 'failed', result: expect.stringContaining('Other staged') })
    expect(g(checkout, 'diff', '--cached', '--name-only')).toBe('foreign.txt')
    expect(g(checkout, 'log', '-1', '--format=%s')).toBe('Initial')
  })

  it('refuses a staged rename whose source path was not approved', async () => {
    writeFileSync(join(checkout, 'foreign.txt'), 'renamed content\n')
    g(checkout, 'add', 'foreign.txt')
    g(checkout, 'commit', '-qm', 'Add foreign file')
    g(checkout, 'config', 'diff.renames', 'true')
    g(checkout, 'mv', 'foreign.txt', 'approved.txt')
    expect(g(checkout, 'diff', '--cached', '--name-only')).toBe('approved.txt')
    const before = g(checkout, 'rev-parse', 'HEAD')
    const a = await request({ kind: 'repo_commit', repo: 'repo', message: 'Rename', files: ['approved.txt'] })
    approve(a.id)
    expect(await settled(a.id)).toMatchObject({ status: 'failed', result: expect.stringContaining('Other staged') })
    expect(g(checkout, 'rev-parse', 'HEAD')).toBe(before)
    expect(g(checkout, 'diff', '--cached', '--no-renames', '--name-only').split('\n').sort()).toEqual(['approved.txt', 'foreign.txt'])
  })

  it('commits exactly the selected literal path, including names with Git glob characters', async () => {
    writeFileSync(join(checkout, '[a].txt'), 'selected\n')
    writeFileSync(join(checkout, 'b.txt'), 'not selected\n')
    const a = await request({ kind: 'repo_commit', repo: 'repo', message: 'Selected', files: ['[a].txt'] })
    approve(a.id)
    expect((await settled(a.id)).status).toBe('succeeded')
    expect(g(checkout, 'show', '--format=', '--name-only', 'HEAD')).toBe('[a].txt')
    expect(g(checkout, 'status', '--porcelain')).toContain('b.txt')
  })

  it.each(['remote-url', 'push-url', 'refspec', 'upstream'])('marks push stale when %s changes', async (change) => {
    const remote = join(dir, 'origin.git')
    g(dir, 'init', '--bare', '-q', remote)
    g(checkout, 'remote', 'add', 'origin', remote)
    g(checkout, 'push', '-qu', 'origin', 'main')
    const a = await request({ kind: 'repo_push', repo: 'repo' })
    expect(a.preview).toContain(remote)
    expect(a.preview).toContain('main')
    if (change === 'remote-url') g(checkout, 'remote', 'set-url', 'origin', join(dir, 'other.git'))
    if (change === 'push-url') g(checkout, 'remote', 'set-url', '--push', 'origin', join(dir, 'other.git'))
    if (change === 'refspec') g(checkout, 'config', 'remote.origin.push', 'HEAD:refs/heads/other')
    if (change === 'upstream') g(checkout, 'config', 'branch.main.merge', 'refs/heads/other')
    const push = vi.spyOn(gitRepos, 'push')
    approve(a.id)
    expect((await settled(a.id)).status).toBe('stale')
    expect(push).not.toHaveBeenCalled()
  })

  it('previews and pushes the configured release ref instead of the current branch', async () => {
    const remote = join(dir, 'origin.git')
    g(dir, 'init', '--bare', '-q', remote)
    g(checkout, 'remote', 'add', 'origin', remote)
    g(checkout, 'push', '-qu', 'origin', 'main')
    g(checkout, 'switch', '-qc', 'release')
    writeFileSync(join(checkout, 'release.txt'), 'release change')
    g(checkout, 'add', 'release.txt')
    g(checkout, 'commit', '-qm', 'Release only commit')
    const release = g(checkout, 'rev-parse', 'HEAD')
    g(checkout, 'switch', '-q', 'main')
    g(checkout, 'config', 'remote.origin.push', 'refs/heads/release:refs/heads/release')
    writeFileSync(join(checkout, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nprintf hook > hook-ran\n', { mode: 0o755 })
    const a = await request({ kind: 'repo_push', repo: 'repo' })
    expect(a.preview).toContain('refs/heads/release:refs/heads/release')
    expect(a.preview).toContain(`${release} Release only commit`)
    expect(existsSync(join(checkout, 'hook-ran'))).toBe(false)
    expect(g(remote, 'for-each-ref', 'refs/heads/release')).toBe('')
    approve(a.id)
    expect((await settled(a.id)).status).toBe('succeeded')
    expect(g(remote, 'rev-parse', 'refs/heads/release')).toBe(release)
  })

  it('computes outgoing commits against the push remote, including renamed and wildcard target refs', async () => {
    const origin = join(dir, 'origin.git')
    const publish = join(dir, 'publish.git')
    g(dir, 'init', '--bare', '-q', origin)
    g(dir, 'init', '--bare', '-q', publish)
    g(checkout, 'remote', 'add', 'origin', origin)
    g(checkout, 'remote', 'add', 'publish', publish)
    g(checkout, 'push', '-qu', 'origin', 'main')
    g(checkout, 'push', '-q', 'publish', 'main:refs/heads/live/main')
    writeFileSync(join(checkout, 'a.txt'), 'new main')
    g(checkout, 'add', 'a.txt')
    g(checkout, 'commit', '-qm', 'Present upstream but absent from push remote')
    const outgoing = g(checkout, 'rev-parse', 'HEAD')
    g(checkout, 'push', '-q', 'origin', 'main')
    g(checkout, 'config', 'branch.main.pushRemote', 'publish')
    g(checkout, 'config', 'remote.publish.push', 'refs/heads/*:refs/heads/live/*')
    const a = await request({ kind: 'repo_push', repo: 'repo' })
    expect(a.preview).toContain(`Remote URL: ${publish}`)
    expect(a.preview).toContain('refs/heads/main:refs/heads/live/main')
    expect(a.preview).toContain(`${outgoing} Present upstream but absent from push remote`)
    expect(a.preview).not.toContain(' Initial')
    approve(a.id)
    expect((await settled(a.id)).status).toBe('succeeded')
    expect(g(publish, 'rev-parse', 'refs/heads/live/main')).toBe(outgoing)
  })

  it('previews the explicit origin fallback without setting an upstream or using remote push refspecs', async () => {
    const remote = join(dir, 'origin.git')
    g(dir, 'init', '--bare', '-q', remote)
    g(checkout, 'remote', 'add', 'origin', remote)
    g(checkout, 'branch', 'release')
    g(checkout, 'config', 'remote.origin.push', 'refs/heads/release:refs/heads/release')
    const a = await request({ kind: 'repo_push', repo: 'repo' })
    expect(a.preview).toContain('refs/heads/main:refs/heads/main')
    expect(a.preview).not.toContain('refs/heads/release')
    expect(g(checkout, 'config', '--get-regexp', '^remote.origin.')).toContain('remote.origin.push')
    expect(() => g(checkout, 'config', '--get', 'branch.main.remote')).toThrow()
    expect(g(remote, 'for-each-ref')).toBe('')
  })

  it('respects a service ok:false result', async () => {
    const a = await request({ kind: 'repo_deploy', repo: 'repo' })
    vi.spyOn(gitRepos, 'deploy').mockResolvedValue({ ok: false, message: 'Deploy rejected' })
    approve(a.id)
    expect(await settled(a.id)).toMatchObject({ status: 'failed', result: 'Deploy rejected' })
  })

  it('binds deploy approval to command, index, worktree and untracked contents', async () => {
    writeFileSync(join(checkout, 'new.txt'), 'reviewed')
    const a = await request({ kind: 'repo_deploy', repo: 'repo' })
    writeFileSync(join(checkout, 'new.txt'), 'changed')
    approve(a.id)
    expect((await settled(a.id)).status).toBe('stale')
    const b = await request({ kind: 'repo_deploy', repo: 'repo' })
    repo.updateProject(project.id, { settings: { ...project.settings, deployCommands: { repo: 'printf changed' } } })
    approve(b.id)
    expect((await settled(b.id)).status).toBe('stale')
  })

  it('revalidates scope after a repository symlink is redirected outside the project', async () => {
    const a = await request({ kind: 'repo_deploy', repo: 'repo' })
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    rmSync(checkout, { recursive: true })
    symlinkSync(outside, checkout)
    const deploy = vi.spyOn(gitRepos, 'deploy')
    approve(a.id)
    expect((await settled(a.id)).status).toBe('stale')
    expect(deploy).not.toHaveBeenCalled()
  })

  it('does not continue on reject or when continueAfter is disabled; pauses continuations in consult mode', async () => {
    const rejected = await request(command('false'))
    expect(reject(rejected.id).status).toBe('rejected')
    approve(rejected.id)
    expect(repo.listChatSchedules(project.id)).toHaveLength(0)
    const a = await request(command('printf no-followup'), false)
    approve(a.id)
    await settled(a.id)
    expect(repo.listChatSchedules(project.id)).toHaveLength(0)
    repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'consult' } })
    const b = await request(command('exit 7'))
    approve(b.id)
    expect((await settled(b.id)).status).toBe('failed')
    expect(repo.listChatSchedules(project.id)[0]).toMatchObject({ status: 'paused', depth: 0 })
  })

  it('retains at most 64 KiB of complete UTF-8 result characters', async () => {
    const a = await request(command(`node -e 'process.stdout.write("é".repeat(50000) + "TAIL")'`))
    approve(a.id)
    const result = await settled(a.id)
    expect(result.status).toBe('succeeded')
    expect(Buffer.byteLength(result.result!)).toBeLessThanOrEqual(64 * 1024)
    expect(result.result).not.toContain('\ufffd')
    expect(result.result?.endsWith('TAIL')).toBe(true)
  })
})

describe('task and schedule approvals', () => {
  it.each(['task_remove', 'task_discard'] as const)('executes %s for a backlog task without a repository or worktree', async (kind) => {
    const task = repo.createTask({ projectId: project.id, title: 'Not started', description: '', column: 'backlog' })
    expect(task).toMatchObject({ repo: null, branch: null, worktreePath: null })
    expect(project.settings.repos).toEqual(['repo'])
    const removeWorktree = vi.spyOn(worktrees, 'removeWorktree')
    const a = await request({ kind, taskId: task.id })
    approve(a.id)
    expect((await settled(a.id)).status).toBe('succeeded')
    expect(removeWorktree).not.toHaveBeenCalled()
    if (kind === 'task_remove') expect(() => repo.getTask(task.id)).toThrow()
    else expect(repo.getTask(task.id)).toMatchObject({ repo: null, branch: null, worktreePath: null, runState: 'idle' })
  })

  it('marks an unbound removal stale if a worktree is attached while waiting for the task lock', async () => {
    const task = repo.createTask({ projectId: project.id, title: 'Not started', description: '' })
    const a = await request({ kind: 'task_remove', taskId: task.id })
    const hold = gate()
    const locked = withTaskLock(task.id, () => hold.promise)
    approve(a.id)
    await pause(30)
    const source = taskWorktree()
    repo.updateTask(task.id, { repo: source.repo, branch: source.branch, worktreePath: source.worktreePath })
    hold.release()
    await locked
    expect((await settled(a.id)).status).toBe('stale')
    expect(existsSync(source.worktreePath!)).toBe(true)
    expect(repo.getTask(task.id).worktreePath).toBe(source.worktreePath)
  })

  it('atomically links, deduplicates and activates the fingerprinted recurring schedule', async () => {
    const plan = repo.createChatSchedule({ projectId: project.id, title: 'Review', prompt: 'Inspect results', purpose: 'recurring', status: 'pending_approval', createdBy: 'agent', spec: { kind: 'interval', everyMinutes: 30 }, nextRunAt: Date.now() + 60_000 })
    const input = { title: 'Activate', reason: 'Needs checking', action: { kind: 'schedule_activate' as const, scheduleId: plan.id } }
    const observations: boolean[] = []
    const unsubscribe = subscribe((event) => {
      if (event.type === 'chatScheduleChanged' && event.payload.id === plan.id && event.payload.approvalId) {
        observations.push(!!repo.getChatApproval(event.payload.approvalId))
      }
      if (event.type === 'chatApprovalChanged' && event.payload.action.kind === 'schedule_activate' && event.payload.action.scheduleId === plan.id) {
        observations.push(repo.getChatSchedule(plan.id)?.approvalId === event.payload.id)
      }
    })
    try {
      const [a, duplicate] = await Promise.all([
        requestScheduleApproval(project.id, messageId, input), requestScheduleApproval(project.id, messageId, input)
      ])
      expect(a.id).toBe(duplicate.id)
      expect(repo.getChatSchedule(plan.id)).toMatchObject({ approvalId: a.id, revision: plan.revision + 1 })
      expect(observations).toEqual([true, true])
      approve(a.id)
      expect((await settled(a.id)).status).toBe('succeeded')
      expect(repo.getChatSchedule(plan.id)).toMatchObject({ status: 'active', approvalId: a.id, nextRunAt: plan.nextRunAt })
      expect(observations.every(Boolean)).toBe(true)
      const followUps = repo.listChatSchedules(project.id).filter((s) => s.purpose === 'follow_up' && s.approvalId === a.id)
      expect(followUps).toHaveLength(1)
      expect(followUps[0].spec.kind).toBe('once')
    } finally { unsubscribe() }
  })

  it('rolls the schedule link back if creating its approval fails', async () => {
    const plan = repo.createChatSchedule({ projectId: project.id, title: 'Review', prompt: 'Inspect results', status: 'pending_approval', spec: { kind: 'interval', everyMinutes: 30 } })
    getDb().$client.exec("CREATE TRIGGER fail_approval BEFORE INSERT ON chat_approvals BEGIN SELECT RAISE(ABORT, 'approval insert failed'); END")
    const events: string[] = []
    const unsubscribe = subscribe((event) => {
      if (event.type === 'chatScheduleChanged' || event.type === 'chatApprovalChanged') events.push(event.type)
    })
    try {
      await expect(requestScheduleApproval(project.id, messageId, { title: 'Activate', reason: 'Needs checking', action: { kind: 'schedule_activate', scheduleId: plan.id } })).rejects.toThrow('approval insert failed')
      expect(repo.getChatSchedule(plan.id)).toEqual(plan)
      expect(repo.listChatApprovals(project.id)).toHaveLength(0)
      expect(events).toEqual([])
    } finally {
      unsubscribe()
      getDb().$client.exec('DROP TRIGGER fail_approval')
    }
  })

  it('binds apply to target dirty contents even with unchanged HEAD', async () => {
    const task = taskWorktree()
    writeFileSync(join(checkout, 'target.txt'), 'reviewed')
    const a = await request({ kind: 'task_apply', taskId: task.id, stash: true })
    const hold = gate()
    const locked = withTaskLock(task.id, () => hold.promise)
    approve(a.id)
    await pause(30)
    writeFileSync(join(checkout, 'target.txt'), 'changed target')
    hold.release()
    await locked
    const apply = vi.spyOn(worktrees, 'applyToMain')
    expect((await settled(a.id)).status).toBe('stale')
    expect(apply).not.toHaveBeenCalled()
  })

  it('reports an actual apply conflict as a failure with filenames', async () => {
    const task = taskWorktree()
    writeFileSync(join(checkout, 'a.txt'), 'conflicting main\n')
    g(checkout, 'add', 'a.txt')
    g(checkout, 'commit', '-qm', 'Main changed')
    const a = await request({ kind: 'task_apply', taskId: task.id, stash: false })
    approve(a.id)
    const result = await settled(a.id)
    expect(result.status).toBe('failed')
    expect(result.result).toContain('conflict')
    expect(result.result).toContain('a.txt')
    expect(repo.getTask(task.id).worktreePath).toBe(task.worktreePath)
  })

  it('uses the copyToMain options object and keeps the worktree after copying', async () => {
    const task = taskWorktree()
    const copy = vi.spyOn(worktrees, 'copyToMain')
    const a = await request({ kind: 'task_copy_to_main', taskId: task.id, stash: true })
    approve(a.id)
    expect((await settled(a.id)).status).toBe('succeeded')
    expect(copy).toHaveBeenCalledWith(expect.objectContaining({ repo: checkout, worktree: task.worktreePath, branch: task.branch, stash: true }))
    expect(readFileSync(join(checkout, 'a.txt'), 'utf8')).toBe('task content\n')
    expect(repo.getTask(task.id).worktreePath).toBe(task.worktreePath)
  })

  it('marks a removed task stale and refuses redirected worktrees', async () => {
    const task = taskWorktree()
    const a = await request({ kind: 'task_remove', taskId: task.id })
    repo.removeTask(task.id)
    approve(a.id)
    expect((await settled(a.id)).status).toBe('stale')
    const other = taskWorktree()
    repo.updateTask(other.id, { worktreePath: dir })
    await expect(request({ kind: 'task_discard', taskId: other.id })).rejects.toThrow()
  })

  it('activates schedules only through the internal request and detects plan edits', async () => {
    const plan = repo.createChatSchedule({ projectId: project.id, title: 'Check', prompt: 'Inspect results', status: 'pending_approval', createdBy: 'agent', spec: { kind: 'once', at: Date.now() + 60_000 } })
    const input = { title: 'Activate', reason: 'Needs checking', action: { kind: 'schedule_activate' as const, scheduleId: plan.id } }
    const a = await requestScheduleApproval(project.id, messageId, input)
    repo.updateChatSchedule(plan.id, { prompt: 'Changed prompt' })
    approve(a.id)
    expect((await settled(a.id)).status).toBe('stale')
    const b = await requestScheduleApproval(project.id, messageId, input)
    approve(b.id)
    expect((await settled(b.id)).status).toBe('succeeded')
    expect(repo.getChatSchedule(plan.id)?.status).toBe('active')
  })
})

describe('project shell isolation', () => {
  it.each(['relative', 'absolute', 'symlink', 'descendant'])('blocks %s writes outside the project, or refuses an unavailable sandbox', async (kind) => {
    restoreProjectShell()
    symlinkSync(dir, join(root, 'escape'))
    const outside = join(dir, 'outside')
    const payload = kind === 'absolute' ? `printf x > '${outside}'`
      : kind === 'symlink' ? 'printf x > escape/outside'
        : kind === 'descendant' ? `/bin/sh -c 'printf x > ../outside'` : 'printf x > ../outside'
    const a = await request(command(payload))
    approve(a.id)
    expect((await settled(a.id)).status).toBe('failed')
    expect(existsSync(outside)).toBe(false)
  })

  it('refuses unsupported platforms without spawning a shell', async () => {
    restoreProjectShell()
    vi.mocked(os.platform).mockReturnValue('win32')
    const spawn = vi.mocked(childProcess.spawn)
    const a = await request(command('printf x > unsupported'))
    approve(a.id)
    expect(await settled(a.id)).toMatchObject({ status: 'failed', result: expect.stringContaining('sandbox is unavailable') })
    expect(spawn).not.toHaveBeenCalled()
    expect(existsSync(join(root, 'unsupported'))).toBe(false)
  })

  it('uses a default-deny project-only policy and never retries when sandbox startup fails', async () => {
    restoreProjectShell()
    vi.mocked(os.platform).mockReturnValue('darwin')
    const { spawn: originalSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    const spawn = vi.mocked(childProcess.spawn).mockImplementation((_executable, _args, options) => originalSpawn('/unavailable-project-sandbox', [], options))
    const result = await shell.runProjectShell(root, checkout, 'printf x > ran', 10)
    expect(result).toMatchObject({ ok: false, exitCode: null })
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn.mock.calls[0][0]).toBe('/usr/bin/sandbox-exec')
    const profile = spawn.mock.calls[0][1]![1]
    expect(profile).toContain('(deny default)')
    expect(profile).toContain(`(allow file-write* (subpath ${JSON.stringify(canonicalPath(root))}))`)
    expect(profile).not.toContain('(allow default)')
    expect(existsSync(join(checkout, 'ran'))).toBe(false)
  })
})

describe('durability and recovery', () => {
  it('preserves failure identity through approval continuations and a DB reopen', async () => {
    repo.saveChatFailureContext('message', messageId, ['task:original-failure'])
    const a = await request(command('true'))
    repo.transitionChatApproval(a.id, 'pending', 'approved')
    recoverApprovals()
    const followUp = repo.listChatSchedules(project.id)[0]
    repo.clearChatMessages(project.id)
    getDb().$client.close()
    initDb(join(dir, 'db'))
    const messages = repo.reserveAutonomousChatTurn(project.id, followUp.prompt, project.settings.agents.orchestrator, {
      source: 'follow_up', triggerKey: `approval:${a.id}`, scheduleId: followUp.id
    })!
    expect(repo.getChatFailureContext(messages[1].id)).toEqual(['task:original-failure'])
  })

  it('fails approved/running after restart without executing and expires pending', async () => {
    const a = await request(command('printf bad > restarted'))
    const b = await request(command('printf bad > running'))
    const c = await request(command('true'))
    repo.transitionChatApproval(a.id, 'pending', 'approved')
    repo.transitionChatApproval(b.id, 'pending', 'running')
    repo.updateChatApproval(c.id, { expiresAt: Date.now() - 1 })
    getDb().$client.close()
    initDb(join(dir, 'db'))
    const stop = startApprovalMaintenance()
    stop()
    recoverApprovals()
    expect(repo.getChatApproval(a.id)).toMatchObject({ status: 'failed', result: 'Interrupted by app restart' })
    expect(repo.getChatApproval(b.id)).toMatchObject({ status: 'failed', result: 'Interrupted by app restart' })
    expect(repo.getChatApproval(c.id)?.status).toBe('expired')
    expect(repo.listChatSchedules(project.id)).toHaveLength(2)
    expect(existsSync(join(root, 'restarted'))).toBe(false)
    expect(existsSync(join(root, 'running'))).toBe(false)
  })

  it('creates one once follow-up even when a recurring plan and task follow-up share its approvalId', async () => {
    const plan = repo.createChatSchedule({ projectId: project.id, title: 'Recurring review', prompt: 'Inspect results', purpose: 'recurring', createdBy: 'agent', status: 'pending_approval', spec: { kind: 'interval', everyMinutes: 30 } })
    const a = await requestScheduleApproval(project.id, messageId, { title: 'Activate review', reason: 'Periodic inspection', action: { kind: 'schedule_activate', scheduleId: plan.id } })
    expect(repo.getChatSchedule(plan.id)?.approvalId).toBe(a.id)
    repo.createChatSchedule({ projectId: project.id, title: 'Task settlement', prompt: 'Inspect task', purpose: 'follow_up', approvalId: a.id, spec: { kind: 'onTaskSettled', taskId: 'task', startedAt: Date.now() } })
    repo.transitionChatApproval(a.id, 'pending', 'approved')
    recoverApprovals()
    recoverApprovals()
    approve(a.id)
    const plans = repo.listChatSchedules(project.id).filter((s) => s.approvalId === a.id)
    expect(plans.filter((s) => s.purpose === 'recurring')).toHaveLength(1)
    const continuations = plans.filter((s) => s.purpose === 'follow_up' && s.spec.kind === 'once')
    expect(continuations).toHaveLength(1)
    expect(continuations[0]).toMatchObject({ depth: 0, approvalId: a.id })
    expect(repo.getChatApproval(a.id)?.status).toBe('failed')
  })

  it('rolls completion back if its follow-up insert fails, then recovers once without retrying the action', async () => {
    const a = await request(command('printf x >> once'))
    getDb().$client.exec("CREATE TRIGGER fail_followup BEFORE INSERT ON chat_schedules BEGIN SELECT RAISE(ABORT, 'disk failure'); END")
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const events: string[] = []
    const unsubscribe = subscribe((event) => {
      if (event.type === 'chatApprovalChanged' && event.payload.id === a.id) events.push(event.payload.status)
    })
    try {
      approve(a.id)
      await vi.waitFor(() => expect(error).toHaveBeenCalled())
      expect(repo.getChatApproval(a.id)).toMatchObject({ status: 'running', result: null, finishedAt: null })
      expect(repo.listChatSchedules(project.id)).toHaveLength(0)
      expect(events).not.toContain('succeeded')
      getDb().$client.exec('DROP TRIGGER fail_followup')
      recoverApprovals()
      recoverApprovals()
      expect(readFileSync(join(root, 'once'), 'utf8')).toBe('x')
      expect(repo.listChatSchedules(project.id)).toHaveLength(1)
      expect(repo.getChatApproval(a.id)?.status).toBe('failed')
    } finally { unsubscribe() }
  })
})

describe('shell runner', () => {
  it('cancels running approval process groups and awaits cleanup, including TERM-resistant descendants', async () => {
    const a = await request(command(`node -e 'process.on("SIGTERM",()=>{}); require("fs").writeFileSync("quit-ready", "ready"); setTimeout(()=>require("fs").writeFileSync("quit-write", "escaped"), 900)' </dev/null >/dev/null 2>&1 & wait`))
    approve(a.id)
    await vi.waitFor(() => expect(existsSync(join(root, 'quit-ready'))).toBe(true))
    const spawned = vi.mocked(childProcess.spawn).mock.results.at(-1)!.value
    await Promise.all([cancelAllShells(), cancelAllShells()])
    expect(spawned.exitCode !== null || spawned.signalCode !== null).toBe(true)
    expect(() => process.kill(spawned.pid, 0)).toThrow()
    expect(await settled(a.id)).toMatchObject({ status: 'failed', result: expect.stringContaining('cancelled during application shutdown') })
    await pause(950)
    expect(existsSync(join(root, 'quit-write'))).toBe(false)
    await cancelAllShells()
  })

  it('streams decoded output and reports exit codes', async () => {
    const chunks: string[] = []
    const result = await runShell(root, 'printf hello; printf error >&2; exit 7', 10, (s) => chunks.push(s))
    expect(result).toMatchObject({ ok: false, exitCode: 7, timedOut: false })
    expect(result.output).toContain('hello')
    expect(result.output).toContain('error')
    expect(chunks.join('')).toContain('hello')
  })

  it('kills the process group, including a descendant ignoring SIGTERM', async () => {
    const result = await runShell(root, `node -e 'process.on("SIGTERM",()=>{}); setTimeout(()=>require("fs").writeFileSync("survived", "bad"), 900)' & wait`, 0.2)
    expect(result).toMatchObject({ ok: false, timedOut: true })
    expect(result.output).toContain('timed out')
    await pause(950)
    expect(existsSync(join(root, 'survived'))).toBe(false)
  })

  it.each([0, 0.4])('kills background writers with closed output pipes before returning (timeout=%s)', async (timeout) => {
    const result = await runShell(root, `/bin/sh -c 'trap "" TERM; : > ready; sleep 0.9; printf escaped > background-write' </dev/null >/dev/null 2>&1 &
while [ ! -f ready ]; do sleep 0.01; done`, timeout)
    expect(result).toMatchObject({ ok: true, timedOut: false })
    expect(existsSync(join(root, 'ready'))).toBe(true)
    await pause(1050)
    expect(existsSync(join(root, 'background-write'))).toBe(false)
  })

  it('decodes split stdout characters independently of interleaved stderr', async () => {
    const result = await runShell(root, `node -e 'process.stdout.write(Buffer.from([226,130])); setTimeout(()=>process.stderr.write("err"),30); setTimeout(()=>process.stdout.write(Buffer.from([172])),60)'`, 10)
    expect(result.ok).toBe(true)
    expect(result.output).toContain('€')
    expect(result.output).toContain('err')
    expect(result.output).not.toContain('\ufffd')
  })

  it('bounds retained UTF-8 output in bytes and resolves spawn failures', async () => {
    const result = await runShell(root, `node -e 'process.stdout.write("€".repeat(400000)+"TAIL")'`, 10)
    expect(result.ok).toBe(true)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(1024 * 1024 + 100)
    expect(result.output).not.toContain('\ufffd')
    expect(result.output.endsWith('TAIL')).toBe(true)
    expect(outputTail('€€', 4)).toBe('€')
    const failed = await runShell(join(root, 'absent'), 'true', 10)
    expect(failed).toMatchObject({ ok: false, exitCode: null, timedOut: false })
  })

  it('persists originating message conversationId on approval follow-up schedules and resolves null when cleared', async () => {
    const conv = repo.createChatConversation(project.id, 'Approval conv')
    const msgs = repo.recordChatTurn(project.id, 'Run command', { provider: 'codex', model: 'test' }, { source: 'user', conversationId: conv.id })
    const item = await request(command('printf ok'), true, msgs[1].id)
    expect(item.conversationId).toBe(conv.id)
    approve(item.id)
    await settled(item.id)
    const followUps = repo.listChatSchedules(project.id).filter((s) => s.approvalId === item.id)
    expect(followUps).toHaveLength(1)
    expect(followUps[0].conversationId).toBe(conv.id)

    // Clearing the conversation turns approval.conversationId into null dynamically.
    repo.clearChatMessages(project.id, conv.id)
    expect(listApprovals(project.id).find((a) => a.id === item.id)?.conversationId).toBeNull()
  })
})

describe('MCP connection approvals', () => {
  beforeEach(() => {
    configureMcpStorage({
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`enc:${s}`),
      decryptString: (b) => b.toString().slice(4)
    })
  })

  it('validates mcp_add against reserved/duplicate names, bad/credentialed URLs, secret env/args, and transport mismatches', async () => {
    saveServer({
      id: '', name: 'existing_srv', transport: 'http', url: 'https://existing.example/mcp',
      auth: { kind: 'none' }, enabledByDefault: false, allowReadOnlyRoles: false, allowAgent: false
    })
    const badActions: unknown[] = [
      // Reserved and duplicate names
      { kind: 'mcp_add', name: 'aide_agent', transport: 'http', url: 'https://a.example/mcp', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'AIDE_PROJECT', transport: 'http', url: 'https://a.example/mcp', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'aide_browser', transport: 'http', url: 'https://a.example/mcp', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'aide_tests', transport: 'http', url: 'https://a.example/mcp', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'EXISTING_SRV', transport: 'http', url: 'https://a.example/mcp', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      // Invalid / non-http(s) / credentialed URLs
      { kind: 'mcp_add', name: 'bad_proto', transport: 'http', url: 'file:///etc/passwd', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'bad_ftp', transport: 'http', url: 'ftp://example.com/mcp', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'userinfo', transport: 'http', url: 'https://user:pass@example.com/mcp', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'query_tok', transport: 'http', url: 'https://example.com/mcp?api_key=abc', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'query_sig', transport: 'http', url: 'https://example.com/mcp?sig=deadbeef', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      // Secret-looking env keys and values
      { kind: 'mcp_add', name: 'env_key', transport: 'stdio', command: 'npx', env: { GITHUB_TOKEN: 'ok' }, auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'env_key2', transport: 'stdio', command: 'npx', env: { MY_API_KEY: 'ok' }, auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'env_val_sk', transport: 'stdio', command: 'npx', env: { MODE: 'sk-1234567890' }, auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'env_val_jwt', transport: 'stdio', command: 'npx', env: { MODE: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig' }, auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'env_val_long', transport: 'stdio', command: 'npx', env: { MODE: 'a'.repeat(201) }, auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      // Secret-looking args
      { kind: 'mcp_add', name: 'arg_flag', transport: 'stdio', command: 'npx', args: ['--token', 'abc'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_eq', transport: 'stdio', command: 'npx', args: ['--api-key=abc'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_secret', transport: 'stdio', command: 'npx', args: ['--secret=foo'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_ghp', transport: 'stdio', command: 'npx', args: ['ghp_1234567890'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_bearer', transport: 'stdio', command: 'npx', args: ['--header=Bearer mytok'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_access', transport: 'stdio', command: 'npx', args: ['--access-token', 'abc'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_client', transport: 'stdio', command: 'npx', args: ['--client-secret=abc'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_apikey', transport: 'stdio', command: 'npx', args: ['--apikey', 'abc'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_pat', transport: 'stdio', command: 'npx', args: ['github_pat_1234567890'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_header', transport: 'stdio', command: 'npx', args: ['--header', 'Authorization: token abc'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_dsn', transport: 'stdio', command: 'npx', args: ['postgres://user:hunter2@db.example/app'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'arg_url_query', transport: 'stdio', command: 'npx', args: ['https://a.example/mcp?api_key=abc'], auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'env_dsn', transport: 'stdio', command: 'npx', env: { DATABASE_URL: 'redis://:hunter2@db.example' }, auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      // Transport mismatches
      { kind: 'mcp_add', name: 'http_no_url', transport: 'http', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'http_with_cmd', transport: 'http', url: 'https://example.com/mcp', command: 'node', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'stdio_no_cmd', transport: 'stdio', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'stdio_with_url', transport: 'stdio', command: 'node', url: 'https://example.com/mcp', auth: { kind: 'none' }, enableForProject: true, allowAgent: false },
      { kind: 'mcp_add', name: 'stdio_oauth', transport: 'stdio', command: 'node', auth: { kind: 'oauth' }, enableForProject: true, allowAgent: false },
      // Missing server for enable/disable
      { kind: 'mcp_enable', serverId: 'nonexistent', allowAgent: true },
      { kind: 'mcp_disable', serverId: 'nonexistent' }
    ]
    for (const action of badActions) {
      await expect(request(action as ChatApprovalAction), JSON.stringify(action)).rejects.toThrow()
    }

    // Clean http+oauth and stdio configs succeed with safe previews
    const oauthReq = await request({
      kind: 'mcp_add', name: 'linear', transport: 'http', url: 'https://mcp.linear.app/mcp',
      auth: { kind: 'oauth', scopes: 'read' }, enableForProject: true, allowAgent: true
    })
    expect(oauthReq.preview).toContain('Add MCP server: linear')
    expect(oauthReq.preview).toContain('https://mcp.linear.app/mcp')
    expect(oauthReq.preview).toContain('without aIDE approval')

    const stdioReq = await request({
      kind: 'mcp_add', name: 'local_docs', transport: 'stdio', command: 'npx', args: ['-y', '@example/docs'],
      env: { LOG_LEVEL: 'info_unique_val' }, auth: { kind: 'none' }, enableForProject: true, allowAgent: false
    })
    expect(stdioReq.preview).toContain('Command: npx')
    expect(stdioReq.preview).toContain('Env keys: LOG_LEVEL')
    expect(stdioReq.preview).not.toContain('info_unique_val')
  })

  it('requires a user-supplied secret for bearer/header mcp_add, saves encrypted, and never persists the secret in approvals or events', async () => {
    const req = await request({
      kind: 'mcp_add', name: 'github', transport: 'http', url: 'https://api.githubcopilot.com/mcp/',
      auth: { kind: 'bearer' }, enableForProject: true, allowAgent: true
    })
    expect(req.preview).toContain('You will be asked for the token when approving; the agent never sees it.')

    // Missing or blank secret throws without transitioning status
    expect(() => approve(req.id)).toThrow('A token is required to approve this MCP server')
    expect(() => approve(req.id, { secret: '   ' })).toThrow('A token is required to approve this MCP server')
    expect(repo.getChatApproval(req.id)?.status).toBe('pending')

    const SECRET = 'top-secret-user-entered-token-987654'
    const events: unknown[] = []
    const unsub = subscribe((ev) => events.push(ev))
    try {
      expect(approve(req.id, { secret: SECRET }).status).toBe('approved')
      const done = await settled(req.id)
      expect(done.status).toBe('succeeded')
      expect(done.result).toContain('next agent turn')

      const saved = listServers().find((s) => s.name === 'github')!
      expect(saved).toMatchObject({ name: 'github', transport: 'http', allowAgent: true, enabledByDefault: false })
      expect(getSecret(saved.id)?.token).toBe(SECRET)
      expect(repo.getProject(project.id).settings.mcpOverrides?.[saved.id]).toBe(true)

      // Secret must never appear in chat_approvals rows, schedules, or emitted events
      expect(JSON.stringify(getDb().select().from(schema.chatApprovals).all())).not.toContain(SECRET)
      expect(JSON.stringify(getDb().select().from(schema.chatSchedules).all())).not.toContain(SECRET)
      expect(JSON.stringify(events)).not.toContain(SECRET)
    } finally {
      unsub()
    }
  })

  it('starts OAuth login on mcp_add approval and keeps the saved server if OAuth login fails or is cancelled', async () => {
    const login = vi.spyOn(getMcpOAuth(), 'login').mockResolvedValueOnce(undefined)
    const okReq = await request({
      kind: 'mcp_add', name: 'oauth_ok', transport: 'http', url: 'https://ok.example/mcp',
      auth: { kind: 'oauth' }, enableForProject: true, allowAgent: true
    })
    approve(okReq.id)
    const okDone = await settled(okReq.id)
    expect(okDone.status).toBe('succeeded')
    const okServer = listServers().find((s) => s.name === 'oauth_ok')!
    expect(login).toHaveBeenCalledWith(okServer.id)
    expect(repo.getProject(project.id).settings.mcpOverrides?.[okServer.id]).toBe(true)

    login.mockRejectedValueOnce(new Error('OAuth login cancelled or timed out.'))
    const failReq = await request({
      kind: 'mcp_add', name: 'oauth_cancelled', transport: 'http', url: 'https://cancel.example/mcp',
      auth: { kind: 'oauth' }, enableForProject: true, allowAgent: false
    })
    approve(failReq.id)
    const failDone = await settled(failReq.id)
    expect(failDone.status).toBe('failed')
    expect(failDone.result).toContain('OAuth login failed or was cancelled')
    expect(failDone.result).toContain('Settings → MCP')
    const kept = listServers().find((s) => s.name === 'oauth_cancelled')!
    expect(kept).toBeDefined()
    expect(repo.getProject(project.id).settings.mcpOverrides?.[kept.id]).toBe(true)
  })

  it('executes mcp_enable and mcp_disable approvals and marks stale when server config changes', async () => {
    const server = saveServer({
      id: '', name: 'toggle_me', transport: 'http', url: 'https://toggle.example/mcp',
      auth: { kind: 'bearer' }, enabledByDefault: false, allowReadOnlyRoles: false, allowAgent: false
    }, 'keep-this-token')

    const en = await request({ kind: 'mcp_enable', serverId: server.id, allowAgent: true })
    expect(en.preview).toContain('without aIDE approval')
    approve(en.id)
    expect((await settled(en.id)).status).toBe('succeeded')
    expect(listServers().find((s) => s.id === server.id)?.allowAgent).toBe(true)
    expect(repo.getProject(project.id).settings.mcpOverrides?.[server.id]).toBe(true)
    expect(getSecret(server.id)?.token).toBe('keep-this-token')

    const dis = await request({ kind: 'mcp_disable', serverId: server.id })
    approve(dis.id)
    expect((await settled(dis.id)).status).toBe('succeeded')
    expect(repo.getProject(project.id).settings.mcpOverrides?.[server.id]).toBe(false)
    expect(listServers().find((s) => s.id === server.id)).toBeDefined()

    const staleReq = await request({ kind: 'mcp_enable', serverId: server.id, allowAgent: false })
    saveServer({ ...listServers().find((s) => s.id === server.id)!, allowAgent: false })
    approve(staleReq.id)
    expect((await settled(staleReq.id)).status).toBe('stale')
  })
})
