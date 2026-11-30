import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import type { AgentConfig, ChatChange, Project } from '../src/shared/types'
import type { AideEvent } from '../src/shared/remote'
import { MAX_AUTONOMOUS_TURNS_PER_DAY, WATCH_TURNS_PER_HOUR, WATCH_MAX_PER_TASK_PER_DAY } from '../src/shared/agentTools'
import { getDb, initDb, schema } from '../src/main/db'
import { currentSeq, emit, eventsSince, subscribe } from '../src/main/events'
import * as repo from '../src/main/repo'
import { registerDevice, requireDevice } from '../src/main/remote/devices'
import { resume, snapshot, subscribeRemote } from '../src/main/remote/sync'

const agent: AgentConfig = { provider: 'codex', model: 'test' }
let dir: string
let project: Project
let disposers: (() => void)[]
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-chat-agent-'))
  initDb(dir)
  project = repo.createProject('Agent', dir)
  disposers = []
})
afterEach(() => {
  disposers.forEach((dispose) => dispose())
  vi.restoreAllMocks()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})
const turn = () => repo.recordChatTurn(project.id, 'Inspect', agent)
const approval = (messageId = turn()[1].id) => repo.createChatApproval({
  projectId: project.id, messageId, title: 'Commit', reason: 'Ready',
  action: { kind: 'repo_commit', repo: '.', message: 'Save', files: ['a.ts'] },
  preview: 'a.ts', fingerprint: 'private-fingerprint'
})
const schedule = () => repo.createChatSchedule({ projectId: project.id, title: 'Check', prompt: 'Inspect', spec: { kind: 'once', at: 123 }, nextRunAt: 123 })
const changes: ChatChange[] = Array.from({ length: 250 }, (_, i) => ({ repo: '.', path: `${i}.ts`, status: 'modified' }))
const checkpoints = () => [{ id: 'private-checkpoint', expiresAt: Date.now() + 60_000, commit: 'private-commit' }]

describe('agent chat contracts and persistence', () => {
  it('migrates a pre-agent database twice, preserving rows and supplying defaults', () => {
    getDb().$client.close()
    rmSync(join(dir, 'aide.db'))
    const old = new Database(join(dir, 'aide.db'))
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, settings TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        "column" TEXT NOT NULL, run_state TEXT NOT NULL DEFAULT 'idle', status_text TEXT, "order" INTEGER NOT NULL DEFAULT 0,
        branch TEXT, worktree_path TEXT, applied_commit TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        activity TEXT NOT NULL, created_task_ids TEXT NOT NULL, error TEXT, revision INTEGER NOT NULL DEFAULT 0
      );
    `)
    old.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('old', 'Old', dir, JSON.stringify(project.settings), 1)
    old.exec(`INSERT INTO tasks (id, project_id, title, "column", created_at, updated_at) VALUES ('old-task', 'old', 'Keep', 'backlog', 1, 1);
      INSERT INTO chat_messages VALUES ('old-message', 'old', 1, 'assistant', 'Saved', 'completed', 'codex', 'test', 1, 1, '[]', '[]', NULL, 7);`)
    old.close()
    for (let i = 0; i < 2; i++) {
      initDb(dir)
      expect(repo.getTask('old-task')).toMatchObject({ agentGuard: false, title: 'Keep' })
      expect(repo.listChatMessages('old')).toMatchObject([{
        content: 'Saved', revision: 7, source: 'user', mode: 'consult', scheduleId: null, approvalId: null,
        actions: [], changes: [], changesTruncated: false, undoable: false, undoneAt: null
      }])
      expect(repo.getChatTurnState('old-message')?.checkpoints).toEqual([])
      expect(getDb().$client.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('chat_schedules', 'chat_approvals', 'chat_autonomous_runs')").all()).toHaveLength(3)
      if (i === 0) getDb().$client.close()
    }
  })

  it('defaults new messages and tasks and persists settings and agentGuard', () => {
    const messages = turn()
    expect(messages.map((m) => [m.role, m.status, m.source, m.mode])).toEqual([
      ['user', 'completed', 'user', 'consult'], ['assistant', 'running', 'user', 'consult']
    ])
    const task = repo.createTask({ projectId: project.id, title: 'Task', description: '' })
    expect(task.agentGuard).toBe(false)
    expect(repo.updateTask(task.id, { agentGuard: true }).agentGuard).toBe(true)
    expect(repo.createTask({ projectId: project.id, title: 'Guarded', description: '', agentGuard: true }).agentGuard).toBe(true)
    repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent', agentWatch: false } })
    getDb().$client.close()
    initDb(dir)
    expect(repo.getTask(task.id).agentGuard).toBe(true)
    expect(repo.getProject(project.id).settings).toMatchObject({ chatMode: 'agent', agentWatch: false })
    expect(repo.recordChatTurn(project.id, 'Run now', agent, { source: 'user', mode: 'agent', scheduleId: 'plan', approvalId: 'approval' })[1])
      .toMatchObject({ source: 'user', mode: 'agent', scheduleId: 'plan', approvalId: 'approval' })
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(0)
  })

  it('bounds actions and summaries and only updates running assistant messages', () => {
    const [user, assistant] = turn()
    const action = { ts: 1, tool: 'list_tasks' as const, ok: true, summary: 'x'.repeat(600) }
    expect(repo.addChatAction(user.id, action)).toBeUndefined()
    expect(repo.addChatAction('missing', action)).toBeUndefined()
    for (let i = 0; i < 103; i++) repo.addChatAction(assistant.id, { ...action, ts: i })
    const row = repo.getChatMessage(assistant.id)!
    expect(row.revision).toBe(103)
    expect(row.actions).toHaveLength(100)
    expect(row.actions[0].ts).toBe(3)
    expect(row.actions.every((a) => a.summary.length === 500)).toBe(true)
    repo.completeChatTurn(assistant.id, 'Done', [])
    expect(repo.addChatAction(assistant.id, action)).toBeUndefined()
    expect(repo.getChatMessage(assistant.id)?.revision).toBe(104)
  })

  it('retains all Undo changes, maps every message return and invalidates pruned/expired checkpoints', () => {
    const [user, assistant] = turn()
    expect(repo.setChatTurnChanges(user.id, changes, checkpoints())).toBeUndefined()
    const updated = repo.setChatTurnChanges(assistant.id, changes, checkpoints())!
    expect(updated).toMatchObject({ changesTruncated: true, undoable: true, revision: 1 })
    expect(updated.changes).toHaveLength(200)
    expect(repo.getChatTurnState(assistant.id)?.changes).toEqual(changes)
    const returns = [updated, repo.addChatActivity(assistant.id, { ts: 1, kind: 'progress', text: 'Working' }),
      repo.addChatAction(assistant.id, { ts: 2, tool: 'list_tasks', ok: true, summary: 'Read' }),
      repo.completeChatTurn(assistant.id, 'Done', []), repo.setChatTurnChanges(assistant.id, changes, checkpoints()),
      repo.getChatMessage(assistant.id), ...repo.listChatMessages(project.id)]
    expect(JSON.stringify(returns)).not.toMatch(/checkpoints|private-checkpoint|private-commit/)
    expect(repo.setChatTurnCheckpoints(assistant.id, [])?.undoable).toBe(false)
    expect(repo.setChatTurnCheckpoints(assistant.id, checkpoints().map((checkpoint) => ({ ...checkpoint, expiresAt: Date.now() - 1 })))?.undoable).toBe(false)
    expect(repo.setChatTurnCheckpoints(assistant.id, checkpoints())?.undoable).toBe(true)
    expect(repo.markChatTurnUndone(assistant.id, 123)).toMatchObject({ undoneAt: 123, undoable: false })
    expect(repo.markChatTurnUndone(assistant.id, 456)).toBeUndefined()
    expect(repo.getChatTurnState(assistant.id)?.changes).toHaveLength(250)
    const failed = turn()[1]
    repo.setChatTurnChanges(failed.id, changes, checkpoints())
    expect(JSON.stringify(repo.endChatTurn(failed.id, 'failed', 'error'))).not.toMatch(/checkpoints|private-commit/)
  })

  it('invalidates the whole turn after partial checkpoint prune, including after restart', () => {
    const assistant = turn()[1]
    const manifest: ChatChange[] = [
      { repo: 'application', path: 'a.ts', status: 'modified' },
      { repo: 'relay', path: 'b.ts', status: 'added' }
    ]
    const saved = ['application', 'relay'].map((repo) => ({ id: `${repo}-checkpoint`, repo, expiresAt: Date.now() + 60_000 }))
    expect(repo.setChatTurnChanges(assistant.id, manifest, saved)?.undoable).toBe(true)
    expect(repo.setChatTurnCheckpoints(assistant.id, [...saved].reverse())?.undoable).toBe(true)
    expect(repo.setChatTurnCheckpoints(assistant.id, [saved[1]])).toMatchObject({ undoable: false, revision: 3 })
    expect(repo.getChatTurnState(assistant.id)).toMatchObject({
      changes: manifest,
      checkpoints: expect.arrayContaining([{ ...saved[0], expiresAt: 0 }, saved[1]])
    })
    // Repeating prune must not forget the unavailable checkpoint and re-enable Undo.
    expect(repo.setChatTurnCheckpoints(assistant.id, [saved[1]])).toMatchObject({ undoable: false, revision: 4 })
    getDb().$client.close()
    initDb(dir)
    expect(repo.getChatMessage(assistant.id)?.undoable).toBe(false)
    expect(repo.listChatMessages(project.id)[1].undoable).toBe(false)
    expect(repo.getChatTurnState(assistant.id)?.changes).toEqual(manifest)
  })

  it('increments schedule revisions at the same timestamp and supports CRUD', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1234)
    const plan = schedule()
    expect(repo.listChatSchedules(project.id)).toEqual([plan])
    expect(repo.updateChatSchedule(plan.id, { status: 'paused' })).toMatchObject({ updatedAt: 1234, revision: 1 })
    expect(repo.updateChatSchedule(plan.id, { status: 'active' })).toMatchObject({ updatedAt: 1234, revision: 2 })
    const patch = { title: 'Changed', revision: -1, projectId: 'other', id: 'other', createdAt: -1 }
    expect(repo.updateChatSchedule(plan.id, patch)).toMatchObject({ id: plan.id, projectId: project.id, title: 'Changed', createdAt: 1234, revision: 3 })
    repo.removeChatSchedule(plan.id)
    expect(repo.getChatSchedule(plan.id)).toBeUndefined()
    expect(repo.updateChatSchedule(plan.id, {})).toBeUndefined()
  })

  it('claims approval transitions once and rejects identity, action and revision changes in patches', () => {
    const item = approval()
    const patch = { id: 'other', projectId: 'other', messageId: 'other', revision: -1,
      action: { kind: 'repo_push' as const, repo: 'other' }, fingerprint: 'changed', decidedAt: 123 }
    const approved = repo.transitionChatApproval(item.id, 'pending', 'approved', patch)!
    expect(approved).toMatchObject({ id: item.id, projectId: project.id, messageId: item.messageId, action: item.action, decidedAt: 123, revision: 1 })
    expect(repo.transitionChatApproval(item.id, 'pending', 'approved')).toBeUndefined()
    expect(repo.transitionChatApproval(item.id, 'pending', 'rejected')).toBeUndefined()
    expect(repo.transitionChatApproval(item.id, 'approved', 'running')?.revision).toBe(2)
    expect(repo.transitionChatApproval(item.id, 'approved', 'running')).toBeUndefined()
    expect(repo.transitionChatApproval(item.id, 'running', 'succeeded', { result: 'Done', finishedAt: 456 })?.revision).toBe(3)
    expect(repo.updateChatApproval(item.id, { continueAfter: false, title: 'Updated' })).toMatchObject({ revision: 4, title: 'Updated' })
    expect(repo.getChatApprovalFingerprint(item.id)).toBe('private-fingerprint')
    expect(JSON.stringify([approved, repo.getChatApproval(item.id), repo.listChatApprovals(project.id)])).not.toMatch(/fingerprint/)
    repo.removeChatApproval(item.id)
    expect(repo.getChatApproval(item.id)).toBeUndefined()
    expect(repo.transitionChatApproval(item.id, 'pending', 'approved')).toBeUndefined()
  })

  it('caps approval previews without hiding commands and bounds UTF-8 result tails', () => {
    const base = { projectId: project.id, messageId: 'unanchored', title: 'Command', reason: 'Check', fingerprint: 'secret' }
    const item = repo.createChatApproval({ ...base, action: { kind: 'command', command: 'echo exact-command', cwd: '.', timeoutSec: 10 }, preview: 'x'.repeat(25_000) })
    expect(item.preview).toHaveLength(20_000)
    expect(item.preview).toContain('echo exact-command')
    expect(() => repo.createChatApproval({ ...base, action: { kind: 'command', command: 'x'.repeat(20_001), cwd: '.', timeoutSec: 10 }, preview: 'short' })).toThrow('preview limit')
    const result = repo.transitionChatApproval(item.id, 'pending', 'approved', { result: 'prefix' + 'č'.repeat(40_000) + 'tail' })!.result!
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(64 * 1024)
    expect(result.endsWith('tail')).toBe(true)
    expect(result).not.toContain('\ufffd')
  })

  it('keeps plans, approvals, deduplication and budgets through clear and restart', () => {
    const plan = schedule()
    const messages = repo.reserveAutonomousChatTurn(project.id, 'Scheduled', agent, { source: 'schedule', triggerKey: 'once', scheduleId: plan.id })!
    const item = approval(messages[1].id)
    repo.transitionChatApproval(item.id, 'pending', 'approved')
    repo.clearChatMessages(project.id)
    getDb().$client.close()
    initDb(dir)
    expect(repo.listChatMessages(project.id)).toEqual([])
    expect(repo.getChatSchedule(plan.id)).toEqual(plan)
    expect(repo.getChatApproval(item.id)?.status).toBe('approved')
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(1)
    expect(repo.reserveAutonomousChatTurn(project.id, 'Duplicate', agent, { source: 'schedule', triggerKey: 'once' })).toBeUndefined()
    expect(repo.listChatMessages(project.id)).toEqual([])
    expect(repo.transitionChatApproval(item.id, 'approved', 'running')).toBeDefined()
  })

  it('reserves the trigger, messages and schedule advance atomically and rolls back conflicts', () => {
    const plan = schedule()
    const meta = { source: 'schedule' as const, triggerKey: 'schedule:123', scheduleId: plan.id, mode: 'agent' as const }
    const accepted = repo.reserveAutonomousChatTurn(project.id, 'Check', agent, meta, { revision: 0, patch: { nextRunAt: 456, lastRunAt: 123 } })!
    expect(accepted[1]).toMatchObject({ source: 'schedule', mode: 'agent', scheduleId: plan.id })
    expect(repo.getChatSchedule(plan.id)).toMatchObject({ nextRunAt: 456, revision: 1 })
    expect(getDb().select().from(schema.chatAutonomousRuns).all()).toMatchObject([{ messageId: accepted[1].id }])
    expect(repo.reserveAutonomousChatTurn(project.id, 'Duplicate', agent, meta, { revision: 1, patch: { nextRunAt: 789 } })).toBeUndefined()
    expect(repo.reserveAutonomousChatTurn(project.id, 'Stale schedule', agent, { ...meta, triggerKey: 'new' }, { revision: 0, patch: { nextRunAt: 789 } })).toBeUndefined()
    expect(repo.getChatSchedule(plan.id)).toMatchObject({ nextRunAt: 456, revision: 1 })
    expect(repo.listChatMessages(project.id)).toHaveLength(2)
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(1)
    // Fail the message insert after the ledger reservation and ensure both roll back.
    getDb().$client.exec("CREATE TRIGGER reject_chat BEFORE INSERT ON chat_messages BEGIN SELECT RAISE(ABORT, 'injected failure'); END;")
    expect(() => repo.reserveAutonomousChatTurn(project.id, 'Fail', agent, { ...meta, triggerKey: 'failed' }, { revision: 1, patch: { nextRunAt: 789 } })).toThrow()
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(1)
    expect(repo.getChatSchedule(plan.id)?.revision).toBe(1)
  })

  it('enforces the rolling project budget and lets explicit user turns bypass it', () => {
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    for (let i = 0; i < MAX_AUTONOMOUS_TURNS_PER_DAY; i++) {
      expect(repo.reserveAutonomousChatTurn(project.id, 'Run', agent, { source: 'follow_up', triggerKey: `${i}` })).toBeDefined()
    }
    repo.clearChatMessages(project.id)
    expect(repo.reserveAutonomousChatTurn(project.id, 'Over budget', agent, { source: 'schedule', triggerKey: 'blocked' })).toBeUndefined()
    expect(repo.listChatMessages(project.id)).toHaveLength(0)
    expect(turn()).toHaveLength(2)
    vi.mocked(Date.now).mockReturnValue(now + 24 * 3_600_000)
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(0)
    expect(repo.reserveAutonomousChatTurn(project.id, 'New window', agent, { source: 'schedule', triggerKey: 'next' })).toBeDefined()
    // Expiration of the budget does not expire trigger deduplication.
    expect(repo.reserveAutonomousChatTurn(project.id, 'Old trigger', agent, { source: 'follow_up', triggerKey: '0' })).toBeUndefined()
  })

  it('enforces persistent Watch limits per task/day and across the rolling hour', () => {
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const watch = (key: string, task: string) => repo.reserveAutonomousChatTurn(project.id, 'Watch', agent, { source: 'watch', triggerKey: key, triggerTaskIds: [task, task] })
    for (let i = 0; i < WATCH_MAX_PER_TASK_PER_DAY; i++) expect(watch(`a${i}`, 'a')).toBeDefined()
    expect(watch('a-limit', 'a')).toBeUndefined()
    for (let i = 0; i < WATCH_TURNS_PER_HOUR - WATCH_MAX_PER_TASK_PER_DAY; i++) expect(watch(`b${i}`, 'b')).toBeDefined()
    expect(watch('hour-limit', 'c')).toBeUndefined()
    repo.clearChatMessages(project.id)
    vi.mocked(Date.now).mockReturnValue(now + 3_600_000)
    expect(watch('hour-expired', 'c')).toBeDefined()
    expect(watch('day-still-active', 'a')).toBeUndefined()
    expect(repo.getChatAutonomousBudget(project.id)).toEqual({ turns: 7, watchTurns: 1, watchTaskTurns: { a: 3, b: 3, c: 1 } })
  })

  it('keeps private fields and local agent events out of remote snapshots and replay', () => {
    registerDevice({ id: 'phone', name: 'Phone', canRead: true, canControl: true, projectIds: [project.id] })
    const local: AideEvent[] = []
    const remote: AideEvent[] = []
    disposers.push(subscribe((event) => { local.push(event) }), subscribeRemote('phone', (event) => { remote.push(event) }))
    const state = snapshot(requireDevice('phone'))
    const seq = currentSeq()
    const assistant = turn()[1]
    const message = repo.setChatTurnChanges(assistant.id, changes, checkpoints())!
    emit.chatChanged(message)
    const plan = schedule()
    const item = approval(assistant.id)
    emit.openChat({ projectId: project.id, approvalId: item.id })
    repo.removeChatSchedule(plan.id)
    expect(local.slice(1).map((e) => [e.type, e.localOnly])).toEqual([
      ['chatScheduleChanged', true], ['chatApprovalChanged', false], ['openChat', true], ['chatScheduleRemoved', true]
    ])
    expect(remote.map((e) => e.type)).toEqual(['chatChanged', 'chatApprovalChanged'])
    expect(eventsSince(seq)).toMatchObject({ gap: false, events: remote })
    expect(resume(requireDevice('phone'), state.epoch, state.seq)).toMatchObject({ events: remote })
    const publicState = snapshot(requireDevice('phone'))
    expect(publicState.chat[project.id].messages[1].changes).toHaveLength(200)
    expect(JSON.stringify([publicState, local, remote])).not.toMatch(/checkpoints|fingerprint|private-commit/)
    expect(repo.getChatApprovalFingerprint(item.id)).toBe('private-fingerprint')
    expect(getDb().select().from(schema.chatApprovals).where(eq(schema.chatApprovals.id, item.id)).get()?.fingerprint).toBe('private-fingerprint')
  })

  it('migrates legacy multi-project chat_messages idempotently into chat_conversations and replaces chat_project_sequence', () => {
    getDb().$client.close()
    rmSync(join(dir, 'aide.db'))
    const legacy = new Database(join(dir, 'aide.db'))
    legacy.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, settings TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        activity TEXT NOT NULL, created_task_ids TEXT NOT NULL, error TEXT, revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX chat_project_sequence ON chat_messages(project_id, sequence);
    `)
    legacy.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('p1', 'One', dir, JSON.stringify(project.settings), 1)
    legacy.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('p2', 'Two', dir, JSON.stringify(project.settings), 2)
    const longUserPrompt = '   Plan   a\nmulti-line   architecture   refactor   across   the   entire   backend   and   frontend   layers   soon   '
    legacy.prepare('INSERT INTO chat_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm1', 'p1', 1, 'user', longUserPrompt, 'completed', 'codex', 'test', 100, 100, '[]', '[]', null, 0
    )
    legacy.prepare('INSERT INTO chat_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm2', 'p1', 2, 'assistant', 'Sounds good', 'completed', 'codex', 'test', 101, 250, '[]', '[]', null, 3
    )
    legacy.prepare('INSERT INTO chat_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm3', 'p2', 1, 'assistant', 'Only assistant', 'completed', 'codex', 'test', 50, 60, '[]', '[]', null, 1
    )
    legacy.close()

    let firstRunConvs: ReturnType<typeof repo.listChatConversations> = []
    for (let i = 0; i < 2; i++) {
      initDb(dir)
      const p1Convs = repo.listChatConversations('p1')
      const p2Convs = repo.listChatConversations('p2')
      expect(p1Convs).toHaveLength(1)
      expect(p2Convs).toHaveLength(1)
      expect(p1Convs[0]).toMatchObject({
        projectId: 'p1',
        createdAt: 100,
        updatedAt: 250,
        messageCount: 2,
        revision: 0
      })
      expect(p1Convs[0].title.length).toBeLessThanOrEqual(80)
      expect(p1Convs[0].title.endsWith('…')).toBe(true)
      expect(p1Convs[0].title).not.toMatch(/\s{2,}|\n/)
      expect(p2Convs[0]).toMatchObject({ projectId: 'p2', title: '', createdAt: 50, updatedAt: 60, messageCount: 1 })
      expect(repo.listChatMessages('p1', p1Convs[0].id).map((m) => [m.id, m.sequence, m.revision])).toEqual([
        ['m1', 1, 0], ['m2', 2, 3]
      ])
      const indexes = (getDb().$client.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='chat_messages'").all() as { name: string }[]).map((r) => r.name)
      expect(indexes).not.toContain('chat_project_sequence')
      expect(indexes).toContain('chat_conversation_sequence')
      expect(indexes).toContain('chat_messages_project_conv')
      if (i === 0) {
        firstRunConvs = [...p1Convs, ...p2Convs]
        getDb().$client.close()
      } else {
        expect([...p1Convs, ...p2Convs]).toEqual(firstRunConvs)
      }
    }

    // Independent sequences (1, 2) are allowed in a new conversation of the same project.
    const second = repo.createChatConversation('p1', 'Second')
    const msgs = repo.recordChatTurn('p1', 'Hello second', agent, { source: 'user', conversationId: second.id })
    expect(msgs.map((m) => [m.conversationId, m.sequence])).toEqual([[second.id, 1], [second.id, 2]])
  })

  it('derives conversation titles, resolves dynamic approval.conversationId, and nullifies schedule conversationId on delete', () => {
    expect(repo.deriveConversationTitle('  Hello\n\tworld  ')).toBe('Hello world')
    expect(repo.deriveConversationTitle('x'.repeat(100))).toBe(`${'x'.repeat(79)}…`)
    expect(repo.deriveConversationTitle('   ', [{ id: '1', name: 'design.png', path: '/a', mimeType: 'image/png', size: 1, createdAt: 1 }])).toBe('design.png')
    expect(repo.deriveConversationTitle('', [
      { id: '1', name: 'a.png', path: '/a', mimeType: 'image/png', size: 1, createdAt: 1 },
      { id: '2', name: 'b.pdf', path: '/b', mimeType: 'application/pdf', size: 1, createdAt: 1 }
    ])).toBe('2 attachments')
    expect(repo.deriveConversationTitle('   ')).toBe('')

    const msgs = turn()
    const convId = msgs[1].conversationId
    const item = approval(msgs[1].id)
    expect(item.conversationId).toBe(convId)
    expect(repo.listChatApprovals(project.id)[0].conversationId).toBe(convId)

    const sched = repo.createChatSchedule({
      projectId: project.id,
      title: 'Bound',
      prompt: 'Check',
      spec: { kind: 'once', at: 999 },
      parentMessageId: msgs[1].id
    })
    expect(sched.conversationId).toBe(convId)

    expect(repo.deleteChatConversation(project.id, convId).deleted).toBe(true)
    expect(repo.getChatSchedule(sched.id)?.conversationId).toBeNull()
    expect(repo.getChatApproval(item.id)?.conversationId).toBeNull()
    expect(repo.listChatApprovals(project.id)[0].conversationId).toBeNull()
  })
})
