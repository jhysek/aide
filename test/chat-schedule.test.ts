import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatScheduleSpec, Project } from '../src/shared/types'
import { computeNextRun, describeSchedule, validateScheduleSpec } from '../src/shared/chatSchedule'
import { getDb, initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { subscribe } from '../src/main/events'
import { ChatScheduler, recoverScheduledTurns, runScheduleNow } from '../src/main/chat/scheduler'
import { startChatTurn } from '../src/main/chat/service'
import { ServiceError } from '../src/main/services/errors'
import {
  activateSchedule, createSchedule, enqueueFollowUp, enqueueTaskFollowUp,
  listSchedules, pauseSchedule, prepareRunNow, removeSchedule, resumeSchedule, updateSchedule
} from '../src/main/chat/schedules'

vi.mock('../src/main/orchestration/pipeline', () => ({ cancelTask: vi.fn(), startTask: vi.fn(), isRunning: vi.fn() }))
vi.mock('../src/main/orchestration/titles', () => ({ fallbackTitle: vi.fn(), generateTitle: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/chat/service', () => ({ cancelChat: vi.fn(), chatBusy: vi.fn(() => false), startChatTurn: vi.fn() }))

import { projects } from '../src/main/services/projects'
import { tasks } from '../src/main/services/tasks'
import { initAttachments } from '../src/main/attachments'

describe('schedule specifications', () => {
  const originalTZ = process.env.TZ
  beforeEach(() => { process.env.TZ = 'Europe/Prague' })
  afterEach(() => {
    if (originalTZ === undefined) delete process.env.TZ
    else process.env.TZ = originalTZ
  })

  it.each([
    null, {}, { kind: 'unknown' }, { kind: 'once', at: NaN }, { kind: 'once', at: Infinity },
    { kind: 'once', at: 9e15 }, { kind: 'once', at: '123' },
    ...[0, 14, 15.5, 10081, NaN, Infinity, '15'].map((everyMinutes) => ({ kind: 'interval', everyMinutes })),
    ...['2:30', '24:00', '12:60', '02:30:00', ' 02:30', '02:30\n', null].map((time) => ({ kind: 'daily', time })),
    ...[[], [0, 0], [-1], [7], [1.5], ['1'], null].map((weekdays) => ({ kind: 'daily', time: '02:30', weekdays })),
    { kind: 'onTaskSettled', taskId: '', startedAt: 0 }, { kind: 'onTaskSettled', taskId: 't', startedAt: NaN }
  ])('rejects invalid spec %j', (spec) => {
    expect(() => validateScheduleSpec(spec as ChatScheduleSpec)).toThrow()
  })

  it.each<ChatScheduleSpec>([
    { kind: 'once', at: 0 }, { kind: 'interval', everyMinutes: 15 }, { kind: 'interval', everyMinutes: 10080 },
    { kind: 'daily', time: '00:00' }, { kind: 'daily', time: '23:59', weekdays: [0, 6] },
    { kind: 'onTaskSettled', taskId: 'task', startedAt: 0 }
  ])('validates and describes %j', (spec) => {
    expect(() => validateScheduleSpec(spec)).not.toThrow()
    expect(describeSchedule(spec).length).toBeGreaterThan(0)
  })

  it('computes strictly future once dates and skips all historical interval runs', () => {
    expect(computeNextRun({ kind: 'once', at: 100 }, 99)).toBe(100)
    expect(computeNextRun({ kind: 'once', at: 100 }, 100)).toBeNull()
    expect(computeNextRun({ kind: 'once', at: 100 }, 101)).toBeNull()
    const after = Date.parse('2026-11-21T12:00:00Z')
    expect(computeNextRun({ kind: 'interval', everyMinutes: 15 }, after)).toBe(after + 15 * 60_000)
    expect(computeNextRun({ kind: 'onTaskSettled', taskId: 't', startedAt: 1 }, after)).toBeNull()
    expect(() => computeNextRun({ kind: 'interval', everyMinutes: 15 }, NaN)).toThrow()
  })

  it('uses local weekdays, wrapping to the next week after an exact deadline', () => {
    const spec = { kind: 'daily' as const, time: '09:00', weekdays: [1, 5] }
    expect(computeNextRun(spec, new Date('2026-11-20T09:00:00+01:00').getTime()))
      .toBe(new Date('2026-11-23T09:00:00+01:00').getTime())
    expect(computeNextRun({ ...spec, weekdays: [5] }, new Date('2026-11-20T09:00:00+01:00').getTime()))
      .toBe(new Date('2026-11-27T09:00:00+01:00').getTime())
    expect(describeSchedule(spec)).toBe('Mon, Fri at 09:00 (local time)')
  })

  it('moves a missing DST time to the first valid minute, and keeps subsequent days at the requested time', () => {
    const spec = { kind: 'daily' as const, time: '02:30' }
    const next = computeNextRun(spec, new Date('2026-03-29T00:00:00+01:00').getTime())!
    expect(next).toBe(new Date('2026-03-29T03:00:00+02:00').getTime())
    expect(computeNextRun(spec, next)).toBe(new Date('2026-03-30T02:30:00+02:00').getTime())
  })

  it('runs a repeated DST hour once per local calendar day', () => {
    const spec = { kind: 'daily' as const, time: '02:30' }
    const first = new Date('2026-10-25T02:30:00+02:00').getTime()
    const tomorrow = new Date('2026-10-26T02:30:00+01:00').getTime()
    expect(computeNextRun(spec, first - 1)).toBe(first)
    expect(computeNextRun(spec, first)).toBe(tomorrow)
    expect(computeNextRun(spec, new Date('2026-10-25T02:00:00+01:00').getTime())).toBe(tomorrow)
  })

  it('handles half-hour DST gaps and folds', () => {
    process.env.TZ = 'Australia/Lord_Howe'
    expect(computeNextRun({ kind: 'daily', time: '02:15' }, Date.parse('2026-10-04T00:00:00+10:30')))
      .toBe(Date.parse('2026-10-04T02:30:00+11:00'))
    const spec = { kind: 'daily' as const, time: '01:45' }
    const first = Date.parse('2026-04-05T01:45:00+11:00')
    expect(computeNextRun(spec, first - 1)).toBe(first)
    expect(computeNextRun(spec, first)).toBe(Date.parse('2026-04-06T01:45:00+10:30'))
  })
})

describe('scheduler', () => {
  let dir: string
  let project: Project
  let scheduler: ChatScheduler
  let busy: boolean
  let accept: ReturnType<typeof vi.fn<typeof startChatTurn>>
  let notifyBudget: ReturnType<typeof vi.fn>
  let notifyUnavailable: ReturnType<typeof vi.fn>
  let availability: { available: true } | { available: false; reason: string }
  const due = (spec: ChatScheduleSpec = { kind: 'once', at: Date.now() }) => repo.createChatSchedule({
    projectId: project.id, title: 'Due', prompt: 'Inspect', spec, mode: 'agent', nextRunAt: Date.now()
  })
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-11-21T12:00:00Z'))
    dir = mkdtempSync(join(tmpdir(), 'aide-scheduler-'))
    initDb(dir)
    project = repo.createProject('Scheduler', dir)
    project = repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent' } })
    busy = false
    notifyBudget = vi.fn()
    notifyUnavailable = vi.fn()
    availability = { available: true }
    accept = vi.fn((id, content, meta, reservation) => {
      const messages = meta.source === 'user'
        ? repo.recordChatTurn(id, content, project.settings.agents.orchestrator, meta)
        : repo.reserveAutonomousChatTurn(id, content, project.settings.agents.orchestrator, { ...meta, source: meta.source }, reservation)
      if (!messages) throw new ServiceError('conflict', 'Rejected')
      busy = true
      return { messages, activeMessageId: messages[1].id }
    })
    vi.mocked(startChatTurn).mockImplementation(accept)
    scheduler = new ChatScheduler({ start: accept, busy: () => busy, notifyBudget, notifyAgentUnavailable: notifyUnavailable, agentAvailability: () => availability })
  })
  it('skips agent-mode plans while Agent mode is unavailable without consuming them, and still runs consult plans', () => {
    availability = { available: false, reason: 'no guard' }
    const agentPlan = due()
    const consultPlan = repo.createChatSchedule({
      projectId: project.id, title: 'Consult', prompt: 'Think', spec: { kind: 'once', at: Date.now() }, mode: 'consult', nextRunAt: Date.now()
    })
    const before = agentPlan.nextRunAt
    scheduler.start()
    expect(accept).toHaveBeenCalledOnce()
    expect(accept.mock.calls[0][2]).toMatchObject({ scheduleId: consultPlan.id })
    expect(repo.getChatSchedule(agentPlan.id)).toMatchObject({ nextRunAt: before, status: 'active', lastRunAt: null })
    expect(notifyUnavailable).toHaveBeenCalledOnce()
    expect(notifyUnavailable).toHaveBeenCalledWith(project.id, 'no guard')
    busy = false
    scheduler.tick()
    expect(notifyUnavailable).toHaveBeenCalledOnce()
    availability = { available: true }
    scheduler.tick()
    expect(accept.mock.calls.at(-1)![2]).toMatchObject({ scheduleId: agentPlan.id })
  })

  afterEach(() => {
    scheduler.stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts/stops idempotently, ticks every 30 seconds and rejects reentrancy', () => {
    const plan = due({ kind: 'interval', everyMinutes: 15 })
    const regular = accept.getMockImplementation()!
    accept.mockImplementation((...args) => { scheduler.tick(); return regular(...args) })
    scheduler.start()
    scheduler.start()
    expect(accept).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    busy = false
    repo.updateChatSchedule(plan.id, { nextRunAt: Date.now() + 30_000 })
    vi.advanceTimersByTime(29_999)
    expect(accept).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(accept).toHaveBeenCalledTimes(2)
    scheduler.stop()
    scheduler.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(60_000)
    expect(accept).toHaveBeenCalledTimes(2)
  })

  it('expires approvals before follow-ups and prioritizes follow-ups over regular plans', () => {
    const regular = due()
    const followUp = enqueueFollowUp(project.id, 'Continue', { depth: 1 })
    const approval = repo.createChatApproval({ projectId: project.id, messageId: 'old', title: 'Expired', reason: 'Test',
      action: { kind: 'command', command: 'echo ok', cwd: '', timeoutSec: 10 }, preview: 'echo ok', fingerprint: 'x', expiresAt: Date.now() })
    const run = accept.getMockImplementation()!
    accept.mockImplementation((...args) => {
      expect(repo.getChatApproval(approval.id)?.status).toBe('expired')
      return run(...args)
    })
    scheduler.start()
    expect(accept.mock.calls[0][2]).toMatchObject({ source: 'follow_up', scheduleId: followUp.id })
    expect(repo.getChatSchedule(regular.id)).toEqual(regular)
  })

  it('defers busy plans without consuming them, then accepts exactly once', () => {
    const plan = due()
    busy = true
    scheduler.start()
    scheduler.tick()
    expect(accept).not.toHaveBeenCalled()
    expect(repo.getChatSchedule(plan.id)).toEqual(plan)
    busy = false
    scheduler.tick()
    scheduler.tick()
    const message = accept.mock.results[0].value!.messages[1]
    expect(repo.getChatSchedule(plan.id)).toMatchObject({ status: 'finished', lastRunAt: Date.now(), lastMessageId: message.id, lastStatus: 'running' })
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(1)
  })

  it('catches up once at 24h, skips older once and advances stale recurring plans', () => {
    const recent = due()
    const old = due()
    const recurring = due({ kind: 'interval', everyMinutes: 15 })
    repo.updateChatSchedule(recent.id, { nextRunAt: Date.now() - 24 * 3_600_000 })
    repo.updateChatSchedule(old.id, { nextRunAt: Date.now() - 24 * 3_600_000 - 1 })
    repo.updateChatSchedule(recurring.id, { nextRunAt: Date.now() - 2 * 86400_000 })
    scheduler.start()
    expect(accept).toHaveBeenCalledTimes(1)
    expect(accept.mock.calls[0][2].scheduleId).toBe(recent.id)
    expect(repo.getChatSchedule(old.id)).toMatchObject({ status: 'finished', nextRunAt: null, lastStatus: 'interrupted' })
    expect(repo.getChatSchedule(recurring.id)).toMatchObject({ status: 'active', nextRunAt: Date.now() + 15 * 60_000 })
  })

  it('catches up recurring plans once without replaying their backlog', () => {
    const plan = due({ kind: 'interval', everyMinutes: 15 })
    repo.updateChatSchedule(plan.id, { nextRunAt: Date.now() - 3 * 3_600_000 })
    scheduler.start()
    busy = false
    scheduler.tick()
    expect(accept).toHaveBeenCalledTimes(1)
    expect(repo.getChatSchedule(plan.id)?.nextRunAt).toBe(Date.now() + 15 * 60_000)
  })

  it('does not replay an accepted trigger after DB recovery and restart', () => {
    const plan = due()
    scheduler.start()
    scheduler.stop()
    getDb().$client.close()
    initDb(dir)
    repo.recoverStaleChatTurns()
    recoverScheduledTurns()
    const recovered = repo.getChatSchedule(plan.id)!
    recoverScheduledTurns()
    expect(repo.getChatSchedule(plan.id)).toEqual(recovered)
    busy = false
    scheduler.start()
    scheduler.tick()
    expect(accept).toHaveBeenCalledTimes(1)
    expect(repo.getChatSchedule(plan.id)).toMatchObject({ status: 'finished', lastStatus: 'interrupted' })
    expect(repo.listChatMessages(project.id).at(-1)?.status).toBe('interrupted')
  })

  it('rolls back plan and ledger together if message insertion fails', () => {
    const plan = due()
    getDb().$client.exec("CREATE TRIGGER reject_chat BEFORE INSERT ON chat_messages BEGIN SELECT RAISE(ABORT, 'injected failure'); END;")
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    scheduler.start()
    expect(error).toHaveBeenCalled()
    expect(repo.getChatSchedule(plan.id)).toEqual(plan)
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(0)
    getDb().$client.exec('DROP TRIGGER reject_chat')
    scheduler.tick()
    expect(repo.getChatSchedule(plan.id)?.status).toBe('finished')
  })

  it('rechecks Consult before each new agent start', () => {
    const plan = due()
    project = repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'consult' } })
    scheduler.start()
    expect(accept).not.toHaveBeenCalled()
    expect(repo.getChatSchedule(plan.id)).toEqual(plan)
    repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent' } })
    scheduler.tick()
    expect(accept).toHaveBeenCalledOnce()
  })

  it('notifies a persisted budget limit once across ticks, clear and restart', () => {
    const plan = due()
    for (let i = 0; i < 50; i++) repo.reserveAutonomousChatTurn(project.id, 'Seed', project.settings.agents.orchestrator, { source: 'follow_up', triggerKey: `seed:${i}` })
    scheduler.start()
    scheduler.tick()
    repo.clearChatMessages(project.id)
    scheduler.stop()
    getDb().$client.close()
    initDb(dir)
    scheduler.start()
    expect(notifyBudget).toHaveBeenCalledExactlyOnceWith(project.id, 'day')
    expect(accept).not.toHaveBeenCalled()
    expect(repo.getChatSchedule(plan.id)).toEqual(plan)
  })

  it('Run now uses user source and preserves both recurring and future once deadlines', () => {
    for (const spec of [{ kind: 'interval' as const, everyMinutes: 15 }, { kind: 'once' as const, at: Date.now() + 60_000 }]) {
      const plan = createSchedule(project.id, { title: 'Manual', prompt: 'Check', spec })
      runScheduleNow(project.id, plan.id)
      expect(accept.mock.lastCall![2]).toMatchObject({ source: 'user', scheduleId: plan.id })
      expect(repo.getChatSchedule(plan.id)).toEqual(plan)
    }
    expect(repo.getChatAutonomousBudget(project.id).turns).toBe(0)
  })
})

describe('persistent schedules', () => {
  let dir: string
  let project: Project
  let off: () => void
  let changes: { type: string; payload: unknown }[]
  const input = () => ({ title: 'Check', prompt: 'Inspect project', spec: { kind: 'interval' as const, everyMinutes: 15 } })
  const agentMode = () => { project = repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent' } }) }
  const get = (id: string) => repo.getChatSchedule(id)!

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-21T12:00:00Z'))
    dir = mkdtempSync(join(tmpdir(), 'aide-chat-schedule-'))
    initDb(dir)
    initAttachments(join(dir, 'attachments'))
    project = repo.createProject('Schedule', dir)
    changes = []
    off = subscribe((event) => { changes.push(event) })
  })
  afterEach(() => {
    off()
    vi.restoreAllMocks()
    getDb().$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('validates public content, future deadlines and modes at create and update', () => {
    for (const patch of [
      { title: '' }, { title: ' ' }, { title: null }, { title: 'x'.repeat(121) }, { prompt: '' }, { prompt: null }, { prompt: 'x'.repeat(8001) },
      { mode: 'bad' }, { mode: null }, { spec: { kind: 'once', at: Date.now() } }, { spec: { kind: 'once', at: Date.now() - 1 } },
      { spec: { kind: 'onTaskSettled', taskId: 't', startedAt: 1 } }
    ]) {
      expect(() => createSchedule(project.id, { ...input(), ...patch } as never)).toThrow()
    }
    const plan = createSchedule(project.id, { ...input(), title: 'x'.repeat(120), prompt: 'x'.repeat(8000) })
    expect(plan).toMatchObject({ status: 'active', createdBy: 'user', purpose: 'recurring', depth: 0 })
    for (const patch of [{ title: '' }, { title: null }, { prompt: null }, { prompt: 'x'.repeat(8001) }, { spec: { kind: 'once', at: Date.now() } }, { mode: 'bad' }, { mode: null }]) {
      expect(() => updateSchedule(project.id, plan.id, patch as never)).toThrow()
    }
    expect(get(plan.id)).toEqual(plan)
    expect(createSchedule(project.id, { ...input(), spec: { kind: 'once', at: Date.now() + 1 } }).nextRunAt).toBe(Date.now() + 1)
  })

  it('bounds unfinished recurring plans per project, including paused and pending plans', () => {
    const first = createSchedule(project.id, input())
    pauseSchedule(project.id, first.id)
    for (let i = 1; i < 20; i++) createSchedule(project.id, input(), 'agent')
    enqueueFollowUp(project.id, 'Continue', { depth: 1 })
    expect(() => createSchedule(project.id, input())).toThrow(/20/)
    const other = repo.createProject('Other', dir)
    expect(createSchedule(other.id, input()).status).toBe('active')
    repo.updateChatSchedule(first.id, { status: 'finished' })
    expect(createSchedule(project.id, input()).status).toBe('active')
  })

  it('creates agent plans pending approval, activates exactly the reviewed revision', () => {
    const plan = createSchedule(project.id, input(), 'agent')
    expect(plan.status).toBe('pending_approval')
    expect(repo.listChatApprovals(project.id)).toEqual([])
    expect(() => prepareRunNow(project.id, plan.id)).toThrow()
    expect(() => pauseSchedule(project.id, plan.id)).toThrow()
    expect(() => resumeSchedule(project.id, plan.id)).toThrow()
    expect(() => activateSchedule(project.id, plan.id, plan.revision + 1)).toThrow(/stale/)
    expect(activateSchedule(project.id, plan.id, plan.revision)).toMatchObject({ status: 'active', revision: 1 })
    expect(() => activateSchedule(project.id, plan.id, plan.revision)).toThrow(/stale/)
  })

  it.each([
    { title: 'Changed title' }, { prompt: 'Changed prompt' }, { mode: 'agent' as const },
    { spec: { kind: 'daily' as const, time: '12:00' } }
  ])('invalidates pending approval for reviewed field changes %j', (patch) => {
    const plan = createSchedule(project.id, input(), 'agent')
    repo.updateChatSchedule(plan.id, { approvalId: 'original' })
    const invalidateApproval = vi.fn()
    const edited = updateSchedule(project.id, plan.id, patch, { invalidateApproval })
    expect(invalidateApproval).toHaveBeenCalledExactlyOnceWith('original')
    expect(edited).toMatchObject({ status: 'pending_approval', approvalId: null, revision: 2 })
    expect(activateSchedule(project.id, plan.id, edited.revision).status).toBe('active')
  })

  it('requires the caller to invalidate approval before editing reviewed content', () => {
    const plan = createSchedule(project.id, input(), 'agent')
    repo.updateChatSchedule(plan.id, { approvalId: 'approval' })
    const reviewed = get(plan.id)
    expect(updateSchedule(project.id, plan.id, {})).toEqual(reviewed)
    expect(() => updateSchedule(project.id, plan.id, { prompt: 'New' })).toThrow(/invalidate/)
    expect(() => updateSchedule(project.id, plan.id, { prompt: 'New' }, { invalidateApproval: () => { throw new Error('Failed') } })).toThrow('Failed')
    expect(get(plan.id)).toEqual(reviewed)
    const invalidateApproval = vi.fn((approvalId: string) => {
      expect(approvalId).toBe('approval')
      expect(get(plan.id).prompt).toBe(reviewed.prompt)
    })
    const edited = updateSchedule(project.id, plan.id, { prompt: 'New', mode: 'agent' }, { invalidateApproval })
    expect(invalidateApproval).toHaveBeenCalledOnce()
    expect(edited).toMatchObject({ status: 'pending_approval', approvalId: null, prompt: 'New', revision: 2 })
    expect(() => activateSchedule(project.id, plan.id, reviewed.revision)).toThrow(/stale/)
  })

  it('pauses and resumes with revisions, skipping interval backlog and retaining overdue once plans', () => {
    const plan = createSchedule(project.id, input())
    const paused = pauseSchedule(project.id, plan.id)
    expect(paused).toMatchObject({ status: 'paused', nextRunAt: plan.nextRunAt, revision: 1 })
    expect(pauseSchedule(project.id, plan.id)).toEqual(paused)
    vi.mocked(Date.now).mockReturnValue(Date.now() + 3 * 86400_000)
    expect(resumeSchedule(project.id, plan.id)).toMatchObject({ status: 'active', revision: 2, nextRunAt: Date.now() + 15 * 60_000 })
    const once = createSchedule(project.id, { ...input(), spec: { kind: 'once', at: Date.now() + 1000 } })
    pauseSchedule(project.id, once.id)
    vi.mocked(Date.now).mockReturnValue(Date.now() + 2000)
    expect(resumeSchedule(project.id, once.id)).toMatchObject({ status: 'active', nextRunAt: once.nextRunAt })
    expect(changes.filter((event) => event.type === 'chatScheduleChanged')).toHaveLength(6)
  })

  it('prepares manual runs without changing regular deadlines, revisions or once exhaustion', () => {
    for (const spec of [input().spec, { kind: 'once' as const, at: Date.now() + 1000 }]) {
      const plan = createSchedule(project.id, { ...input(), spec })
      expect(prepareRunNow(project.id, plan.id)).toMatchObject({ source: 'user', scheduleId: plan.id, depth: 0, prompt: plan.prompt })
      expect(prepareRunNow(project.id, plan.id).scheduleId).toBe(plan.id)
      expect(get(plan.id)).toEqual(plan)
    }
    expect(changes.filter((event) => event.type === 'chatScheduleChanged')).toHaveLength(2)
  })

  it('persists immediately due and past internal follow-ups across a database reopen', () => {
    agentMode()
    const now = enqueueFollowUp(project.id, 'Continue', { depth: 1, approvalId: 'approved' })
    const past = enqueueFollowUp(project.id, 'Catch up', { depth: 5, at: Date.now() - 1000 })
    expect(now).toMatchObject({ status: 'active', purpose: 'follow_up', createdBy: 'system', mode: 'agent', nextRunAt: Date.now(), approvalId: 'approved' })
    expect(past.nextRunAt).toBe(Date.now() - 1000)
    getDb().$client.close()
    initDb(dir)
    expect(listSchedules(project.id)).toEqual([now, past])
    expect(enqueueFollowUp(project.id, 'Retry', { depth: 1, approvalId: 'approved' })).toEqual(now)
    expect(repo.listChatApprovals(project.id)).toEqual([])
  })

  it.each([-1, 6, 1.5, NaN])('rejects follow-up depth %s', (depth) => {
    expect(() => enqueueFollowUp(project.id, 'Continue', { depth })).toThrow(/depth/)
    expect(listSchedules(project.id)).toEqual([])
  })

  it('preserves TaskStartResult.startedAt and deduplicates even a finished task start across restarts', () => {
    agentMode()
    const task = repo.createTask({ projectId: project.id, title: 'Task', description: '' })
    const start = { taskId: task.id, startedAt: Date.now() - 5000, runState: 'running' as const }
    const plan = enqueueTaskFollowUp(project.id, 'Review', start, { depth: 1 })
    expect(plan.spec).toEqual({ kind: 'onTaskSettled', taskId: task.id, startedAt: start.startedAt })
    expect(plan.nextRunAt).toBeNull()
    expect(enqueueTaskFollowUp(project.id, 'Duplicate', start, { depth: 2 })).toEqual(plan)
    repo.updateChatSchedule(plan.id, { status: 'finished' })
    getDb().$client.close()
    initDb(dir)
    expect(enqueueTaskFollowUp(project.id, 'Retry', start, { depth: 1 }).id).toBe(plan.id)
    expect(enqueueTaskFollowUp(project.id, 'New run', { ...start, startedAt: start.startedAt + 1 }, { depth: 1 }).id).not.toBe(plan.id)
    expect(listSchedules(project.id)).toHaveLength(2)
    expect(() => enqueueFollowUp(project.id, 'Missing start', { taskId: task.id, depth: 1 } as never)).toThrow(/start timestamp/)
    const other = repo.createProject('Other', dir)
    expect(() => enqueueTaskFollowUp(other.id, 'Cross project', start, { depth: 1 })).toThrow(/another project/)
  })

  it('finishes task follow-ups on task removal and pauses automatic agent follow-ups on Consult', async () => {
    agentMode()
    project = repo.updateProject(project.id, { settings: { ...project.settings, agentWatch: true } })
    const task = repo.createTask({ projectId: project.id, title: 'Task', description: '' })
    const taskPlan = enqueueTaskFollowUp(project.id, 'Review', { taskId: task.id, startedAt: Date.now(), runState: 'running' }, { depth: 1 })
    const followUp = enqueueFollowUp(project.id, 'Continue', { depth: 1 })
    const regular = createSchedule(project.id, input())
    projects.update(project.id, { settings: { ...project.settings, chatMode: 'consult' } })
    expect(get(taskPlan.id)).toMatchObject({ status: 'paused', revision: 1 })
    expect(get(followUp.id)).toMatchObject({ status: 'paused', revision: 1 })
    expect(get(regular.id)).toEqual(regular)
    expect(() => resumeSchedule(project.id, followUp.id)).toThrow(/Agent mode/)
    expect(enqueueFollowUp(project.id, 'While Consult', { depth: 1 }).status).toBe('paused')
    await tasks.remove(task.id)
    expect(get(taskPlan.id)).toMatchObject({ status: 'finished', nextRunAt: null, revision: 2 })
    expect(() => resumeSchedule(project.id, taskPlan.id)).toThrow()
    projects.update(project.id, { settings: { ...project.settings, chatMode: 'agent' } })
    expect(get(followUp.id).status).toBe('paused')
    expect(resumeSchedule(project.id, followUp.id).status).toBe('active')
  })

  it('invalidates a pending approval through the caller when removing its schedule', () => {
    const plan = createSchedule(project.id, input(), 'agent')
    repo.updateChatSchedule(plan.id, { approvalId: 'original' })
    expect(() => removeSchedule(project.id, plan.id)).toThrow(/invalidate/)
    const invalidateApproval = vi.fn()
    removeSchedule(project.id, plan.id, { invalidateApproval })
    expect(invalidateApproval).toHaveBeenCalledExactlyOnceWith('original')
    expect(repo.getChatSchedule(plan.id)).toBeUndefined()
  })

  it('scopes reads and mutations to the project and emits removal events', () => {
    const plan = createSchedule(project.id, input())
    const other = repo.createProject('Other', dir)
    for (const operation of [
      () => updateSchedule(other.id, plan.id, { prompt: 'New' }), () => removeSchedule(other.id, plan.id),
      () => pauseSchedule(other.id, plan.id), () => resumeSchedule(other.id, plan.id),
      () => activateSchedule(other.id, plan.id, 0), () => prepareRunNow(other.id, plan.id)
    ]) expect(operation).toThrow(/not found/)
    removeSchedule(project.id, plan.id)
    expect(listSchedules(project.id)).toEqual([])
    expect(changes.at(-1)).toMatchObject({ type: 'chatScheduleRemoved', payload: { id: plan.id, projectId: project.id } })
  })

  it('inherits conversationId from parentMessageId and routes scheduled/manual runs with safe fallback on delete', () => {
    agentMode()
    const convA = repo.createChatConversation(project.id, 'Conv A')
    const convB = repo.createChatConversation(project.id, 'Conv B')
    const msgsA = repo.recordChatTurn(project.id, 'Start A', project.settings.agents.orchestrator, { source: 'user', conversationId: convA.id })
    const followUp = enqueueFollowUp(project.id, 'Check A later', { depth: 1, at: Date.now() - 1, parentMessageId: msgsA[1].id })
    expect(followUp.conversationId).toBe(convA.id)

    const started: unknown[] = []
    const scheduler = new ChatScheduler({
      busy: () => false,
      agentAvailability: () => ({ available: true }),
      start: ((_pid, _prompt, meta) => {
        started.push(meta)
        return { conversationId: meta.conversationId ?? null, conversations: [], messages: [], activeMessageId: null, activeConversationId: null }
      }) as typeof startChatTurn
    })
    scheduler.start()
    scheduler.stop()
    expect(started[0]).toMatchObject({ source: 'follow_up', conversationId: convA.id })

    // Run now prefers explicit conversationId over schedule's saved conversationId.
    const manual = createSchedule(project.id, { ...input(), conversationId: convA.id })
    vi.mocked(startChatTurn).mockClear()
    runScheduleNow(project.id, manual.id)
    expect(vi.mocked(startChatTurn).mock.lastCall?.[2]).toMatchObject({ source: 'user', conversationId: convA.id })
    runScheduleNow(project.id, manual.id, convB.id)
    expect(vi.mocked(startChatTurn).mock.lastCall?.[2]).toMatchObject({ source: 'user', conversationId: convB.id })

    // Deleting convA clears schedule.conversationId so autonomous fallback targets latest existing conversation (convB).
    repo.deleteChatConversation(project.id, convA.id)
    expect(repo.getChatSchedule(manual.id)?.conversationId).toBeNull()
    const fallbackMsgs = repo.reserveAutonomousChatTurn(project.id, 'After delete', project.settings.agents.orchestrator, {
      source: 'follow_up',
      conversationId: convA.id,
      triggerKey: 'fallback-after-delete'
    })!
    expect(fallbackMsgs[0].conversationId).toBe(convB.id)
  })
})
