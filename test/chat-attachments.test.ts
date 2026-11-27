import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { AgentEvent, Project } from '../src/shared/types'
import type { AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({
  emit: {
    taskChanged: vi.fn(),
    chatChanged: vi.fn(),
    chatCleared: vi.fn(),
    chatConversationChanged: vi.fn(),
    chatConversationRemoved: vi.fn(),
    chatApprovalChanged: vi.fn()
  }
}))
vi.mock('../src/main/orchestration/context', async (orig) => ({ ...await orig<typeof import('../src/main/orchestration/context')>(), loadProjectContext: vi.fn(), projectInstructions: vi.fn(() => 'Project instructions') }))
vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), isRunning: vi.fn(() => false), isGuardedTaskRunning: vi.fn(() => false) }))
vi.mock('../src/main/chat/checkpoint', () => ({ createCheckpoints: vi.fn(), diffSinceCheckpoint: vi.fn(), restoreCheckpoint: vi.fn() }))
vi.mock('../src/main/agentGuard/compatibility', async (orig) => ({ ...await orig<typeof import('../src/main/agentGuard/compatibility')>(), checkRuntimeGuardCompatibility: vi.fn(), detectCliVersion: vi.fn(() => null) }))
vi.mock('../src/main/agentGuard/script', () => ({ agentGuardScript: vi.fn() }))
vi.mock('../src/main/agentGuard/setup', () => ({ prepareGuard: vi.fn() }))
vi.mock('../src/main/agentTools/script', async (orig) => ({ ...await orig<typeof import('../src/main/agentTools/script')>(), agentToolsScript: vi.fn() }))
vi.mock('../src/main/openrouter/catalog', async (orig) => ({ ...await orig<typeof import('../src/main/openrouter/catalog')>(), canUseOpenRouterModel: vi.fn(() => true) }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))
vi.mock('../src/main/projectTools/script', () => ({ projectToolsScript: vi.fn(() => '/app/out/main/projectTools.js') }))
vi.mock('../src/main/projectTools/snapshot', async (orig) => {
  const actual = await orig<typeof import('../src/main/projectTools/snapshot')>()
  return {
    ...actual,
    buildProjectToolsContext: vi.fn(async (proj: Project, opts: { cwd: string; currentRepo: string | null }) => ({
      projectName: proj.name,
      projectPath: proj.path,
      isGitRepo: opts.currentRepo === '.',
      kind: 'single' as const,
      repos: [],
      hiddenRepos: [],
      currentRepo: opts.currentRepo,
      cwd: opts.cwd
    })),
    writeProjectToolsContext: vi.fn(actual.writeProjectToolsContext)
  }
})

import { saveServer } from '../src/main/mcp/registry'
import { setGlobalRoleDefaults } from '../src/main/agents/workers'
import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { emit } from '../src/main/events'
import { getAdapter } from '../src/main/agents/registry'
import { loadProjectContext } from '../src/main/orchestration/context'
import { writeProjectToolsContext } from '../src/main/projectTools/snapshot'
import { cancelAllChats, cancelChat, chatBusy, chatHistory, clearChat, configureChatRuntime, createConversation, deleteConversation, isChatTurnActive, sendChat, startChatTurn, undoChatTurn } from '../src/main/chat/service'
import { createCheckpoints, diffSinceCheckpoint, restoreCheckpoint, type CheckpointManifest } from '../src/main/chat/checkpoint'
import { checkRuntimeGuardCompatibility } from '../src/main/agentGuard/compatibility'
import { agentGuardScript } from '../src/main/agentGuard/script'
import { prepareGuard } from '../src/main/agentGuard/setup'
import { agentToolsScript } from '../src/main/agentTools/script'
import { callBridge } from '../src/main/agentTools/client'
import { AGENT_TURN_TIMEOUT_MS, type AgentToolsContext } from '../src/shared/agentTools'
import { AgentToolsBridge } from '../src/main/agentTools/bridge'
import { isRunning, startTask } from '../src/main/orchestration/pipeline'
import { tasks } from '../src/main/services/tasks'
import * as mcp from '../src/main/mcp/inject'
import { withChatProjectLock } from '../src/main/chat/approvals'
import { canUseOpenRouterModel } from '../src/main/openrouter/catalog'
import { buildChatPrompt } from '../src/main/chat/prompt'
import { initAttachments } from '../src/main/attachments'
import { chatAttachmentData } from '../src/main/chat/service'
import { WORKSPACE_GIT_WARNING, WORKSPACE_RULE } from '../src/main/orchestration/workspace'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10))
const success = (structured: unknown): AgentResult => ({ exitCode: 0, sessionId: 'session', finalText: '', structured, isError: false, cancelled: false })
let dir: string
let project: Project
let calls: { opts: AgentRunOptions; event: (event: AgentEvent) => void; result: ReturnType<typeof deferred<AgentResult>>; cancel: ReturnType<typeof vi.fn> }[]
let manifest: CheckpointManifest
let guardCleanup: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-chat-test-'))
  initDb(dir)
  initAttachments(join(dir, 'attachments'))
  project = repo.createProject('Alpha', join(dir, 'non-git-project'))
  calls = []
  configureChatRuntime({})
  vi.mocked(isRunning).mockReturnValue(false)
  vi.mocked(checkRuntimeGuardCompatibility).mockReturnValue(null)
  vi.mocked(agentToolsScript).mockReturnValue(null)
  vi.mocked(agentGuardScript).mockReturnValue(null)
  guardCleanup = vi.fn()
  vi.mocked(prepareGuard).mockReset().mockReturnValue({ contextFile: '/private/guard.json', script: '/private/guard.js', execPath: process.execPath, codexRules: 'deny', sandboxDenyWrite: [], sandboxAllowWrite: [], cleanup: guardCleanup })
  manifest = {
    coverage: { roots: [project.path], repos: [], forbiddenRoots: ['/private'], uncoveredPaths: [], looseSnapshot: true },
    checkpoints: [{ id: 'checkpoint', expiresAt: Date.now() + 60_000 }], warnings: []
  } as unknown as CheckpointManifest
  vi.mocked(createCheckpoints).mockReset().mockResolvedValue(manifest)
  vi.mocked(diffSinceCheckpoint).mockReset().mockImplementation(async (cp, opts) => {
    const changes = [{ repo: '', path: 'edited.ts', status: 'modified' as const }]
    if (opts?.messageId) repo.setChatTurnChanges(opts.messageId, changes, cp.checkpoints)
    return { changes, changesTruncated: false, checkpoints: cp.checkpoints, historyChanges: [], warnings: [] }
  })
  vi.mocked(restoreCheckpoint).mockReset()
  vi.mocked(loadProjectContext).mockResolvedValue({ claudeMd: null, agentsMd: null, isGitRepo: false })
  vi.mocked(getAdapter).mockImplementation(() => ({ provider: 'claude', run(opts, event) {
    const call = { opts, event, result: deferred<AgentResult>(), cancel: vi.fn() }
    calls.push(call)
    return { result: call.result.promise, cancel: call.cancel }
  } }))
})
afterEach(async () => {
  vi.useRealTimers()
  cancelAllChats()
  for (const call of calls) call.result.resolve({ ...success(null), cancelled: true })
  await tick()
  vi.restoreAllMocks()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})


function enableAgent() {
  project = repo.updateProject(project.id, { settings: { ...project.settings, chatMode: 'agent' } })
  const script = join(dir, 'agent.js')
  writeFileSync(script, '// built artifact')
  vi.mocked(agentToolsScript).mockReturnValue(script)
  vi.mocked(agentGuardScript).mockReturnValue(script)
  vi.mocked(checkRuntimeGuardCompatibility).mockImplementation((provider, profile) => ({ provider, profile, cliVersion: '1.0.0', evidence: 'test boundary only' }))
}

function bridgeContext(index = 0): AgentToolsContext {
  const file = calls[index].opts.mcpServers!.find((s) => s.name === 'aide_agent')!.env!.AIDE_AGENT_TOOLS_CONTEXT
  return JSON.parse(readFileSync(file, 'utf8'))
}

const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3])
const png = (name = 'shot.png') => ({ name, mimeType: 'image/png', data: PNG })
const pdf = { name: 'spec.pdf', mimeType: 'application/pdf', data: new Uint8Array([37, 80, 68, 70, 1]) }
const md = { name: 'notes.md', mimeType: 'text/markdown', data: new Uint8Array([35, 32, 104, 105]) }
const reply = { reply: 'ok', tasks: [] as { title: string; description: string }[] }

describe('chat attachments', () => {
  it('persists attachments on the user message and returns them in history', () => {
    sendChat(project.id, 'Look at these', [png(), pdf, md])
    const [user, assistant] = chatHistory(project.id).messages
    expect(user.attachments.map((a) => a.name)).toEqual(['shot.png', 'spec.pdf', 'notes.md'])
    expect(user.attachments[0].path).toContain(`chat-${project.id}`)
    expect(user.attachments.every((a) => existsSync(a.path))).toBe(true)
    expect(assistant.attachments).toEqual([])
    expect(chatAttachmentData(user.id, user.attachments[0].id)).toMatch(/^data:image\/png;base64,/)
    getDb().$client.close()
    initDb(dir)
    expect(repo.listChatMessages(project.id)[0].attachments).toEqual(user.attachments)
  })

  it('rejects invalid uploads before reserving a turn and handles empty text', () => {
    expect(() => sendChat(project.id, 'x', [{ name: 'a.exe', mimeType: 'application/x-msdownload', data: PNG }])).toThrow(/unsupported/)
    expect(() => sendChat(project.id, 'x', [{ ...png(), data: new Uint8Array(10 * 1024 * 1024 + 1) }])).toThrow(/larger/)
    expect(chatBusy(project.id)).toBe(false)
    expect(repo.listChatMessages(project.id)).toEqual([])
    expect(() => sendChat(project.id, '   ')).toThrow('Enter a message to send.')
    expect(sendChat(project.id, '', [png()]).messages[0].content).toBe('')
  })

  it('passes current images natively and all attachments as readable paths; earlier ones are never resent', async () => {
    sendChat(project.id, 'first', [png('old.png')])
    await tick()
    calls[0].result.resolve(success(reply))
    await tick()
    const old = repo.listChatMessages(project.id)[0].attachments[0]
    sendChat(project.id, 'second', [png('new.png'), pdf])
    await tick()
    const [, , user2] = repo.listChatMessages(project.id)
    const [newImage, doc] = user2.attachments
    expect(calls[1].opts.images).toEqual([newImage.path])
    expect(calls[1].opts.readablePaths).toEqual(expect.arrayContaining([old.path, newImage.path, doc.path]))
    expect(calls[1].opts.readablePaths).toHaveLength(3)
    expect(calls[1].opts.prompt).toContain('<attachments>')
    expect(calls[1].opts.prompt).toContain(`- ${newImage.path}`)
    expect(calls[1].opts.prompt).toContain(`- ${doc.path}`)
    expect(calls[1].opts.prompt).toContain(JSON.stringify({ name: 'old.png', path: old.path }))
    expect(calls[1].opts.prompt.split(old.path).length - 1).toBe(1)
    // A document-only message sends no native images.
    calls[1].result.resolve(success(reply))
    await tick()
    sendChat(project.id, 'third', [md])
    await tick()
    expect(calls[2].opts.images).toBeUndefined()
    expect(calls[2].opts.readablePaths).toHaveLength(4)
  })

  it('skips attachment files that are missing on disk', async () => {
    sendChat(project.id, 'x', [png()])
    const att = repo.listChatMessages(project.id)[0].attachments[0]
    rmSync(att.path)
    await tick()
    expect(calls[0].opts.images).toBeUndefined()
    expect(calls[0].opts.readablePaths).toBeUndefined()
    expect(calls[0].opts.prompt).not.toContain('<attachments>')
    expect(calls[0].opts.prompt).not.toContain(att.path)
  })

  it('builds the prompt block only for the current attachments', () => {
    const prompt = buildChatPrompt(project, [], [], [], { currentAttachments: ['/a/x.png', '/a/y.pdf'] })
    expect(prompt).toContain('<attachments>')
    expect(prompt).toContain('- /a/x.png')
    expect(prompt).toContain('- /a/y.pdf')
    expect(buildChatPrompt(project, [], [], [])).not.toContain('<attachments>')
  })

  it('removes the files when chat is cleared', async () => {
    sendChat(project.id, 'x', [png()])
    const att = repo.listChatMessages(project.id)[0].attachments[0]
    await tick()
    calls[0].result.resolve(success(reply))
    await tick()
    expect(existsSync(att.path)).toBe(true)
    clearChat(project.id)
    expect(existsSync(att.path)).toBe(false)
    expect(repo.listChatMessages(project.id)).toEqual([])
  })

  it('copies attachments into tasks created by the turn', async () => {
    sendChat(project.id, 'make a task', [png(), pdf])
    const source = repo.listChatMessages(project.id)[0].attachments
    await tick()
    calls[0].result.resolve(success({ reply: 'done', tasks: [{ title: 'T1', description: 'd' }, { title: 'T2', description: 'd' }] }))
    await tick()
    const created = repo.listTasks(project.id)
    expect(created).toHaveLength(2)
    for (const task of created) {
      expect(task.attachments.map((a) => a.name)).toEqual(['shot.png', 'spec.pdf'])
      for (const [i, a] of task.attachments.entries()) {
        expect(a.path).not.toBe(source[i].path)
        expect(a.path).toContain(task.id)
        expect(existsSync(a.path)).toBe(true)
      }
    }
    expect(emit.taskChanged).toHaveBeenCalledTimes(2)
    expect(vi.mocked(emit.taskChanged).mock.calls[0][0].attachments).toHaveLength(2)
    clearChat(project.id)
    expect(existsSync(repo.listTasks(project.id)[0].attachments[0].path)).toBe(true)
  })

  it('Agent mode: create_task inherits attachments and the OpenRouter image requirement is applied', async () => {
    enableAgent()
    sendChat(project.id, 'delegate', [png(), md])
    await tick()
    const user = repo.listChatMessages(project.id)[0]
    const ctx = bridgeContext()
    expect(calls[0].opts.images).toEqual([user.attachments[0].path])
    expect(calls[0].opts.readablePaths).toHaveLength(2)
    const res = await callBridge(ctx, 'create_task', { title: 'Delegated', description: 'do it', start: false })
    expect(res).toBeTruthy()
    const [task] = repo.listTasks(project.id)
    expect(task.attachments.map((a) => a.name)).toEqual(['shot.png', 'notes.md'])
    expect(task.attachments.every((a) => existsSync(a.path) && a.path.includes(task.id))).toBe(true)
    calls[0].result.resolve(success(reply))
    await tick()
  })

  it('requires image input from OpenRouter candidates only when images are attached', async () => {
    const spy = vi.mocked(canUseOpenRouterModel)
    spy.mockClear()
    project = repo.updateProject(project.id, { settings: { ...project.settings, agents: { ...project.settings.agents, workers: [{ provider: 'openrouter', model: 'vendor/model', tier: 'hard' }] } } })
    sendChat(project.id, 'with image', [png()])
    await tick()
    calls[0].result.resolve(success(reply))
    await tick()
    expect(spy.mock.calls.length).toBeGreaterThan(0)
    expect(spy.mock.calls.every((c) => c[1]?.imageInput === true)).toBe(true)
    spy.mockClear()
    sendChat(project.id, 'doc only', [md])
    await tick()
    expect(spy.mock.calls.every((c) => c[1]?.imageInput === false)).toBe(true)
    expect(calls[1].opts.images).toBeUndefined()
  })

  it('isolates readable attachments per conversation and only deletes files for the cleared or deleted conversation', async () => {
    const t1 = sendChat(project.id, '', [png('alpha.png')])
    const conv1Id = t1.conversationId!
    expect(t1.conversations[0].title).toBe('alpha.png')
    const att1 = t1.messages[0].attachments[0]
    await tick()
    calls[0].result.resolve(success(reply))
    await tick()

    const conv2 = createConversation(project.id)
    const t2 = sendChat(project.id, '', [png('beta.png'), md], conv2.id)
    expect(t2.conversations.find((c) => c.id === conv2.id)?.title).toBe('2 attachments')
    const [att2a, att2b] = t2.messages[0].attachments
    await tick()
    // conv2 must NOT receive conv1's readable attachments.
    expect(calls[1].opts.readablePaths).toEqual([att2a.path, att2b.path])
    expect(calls[1].opts.readablePaths).not.toContain(att1.path)
    calls[1].result.resolve(success(reply))
    await tick()

    // Clearing conv2 deletes only conv2's attachment files, preserving conv1's file.
    clearChat(project.id, conv2.id)
    expect(existsSync(att2a.path)).toBe(false)
    expect(existsSync(att2b.path)).toBe(false)
    expect(existsSync(att1.path)).toBe(true)

    // Re-attach to conv2 and then delete conv1: only conv1's file is removed.
    const t3 = sendChat(project.id, 'keep me', [md], conv2.id)
    const att3 = t3.messages[0].attachments[0]
    await tick()
    calls[2].result.resolve(success(reply))
    await tick()

    deleteConversation(project.id, conv1Id)
    expect(existsSync(att1.path)).toBe(false)
    expect(existsSync(att3.path)).toBe(true)
  })
})
