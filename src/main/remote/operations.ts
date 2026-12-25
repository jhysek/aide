import { desktopStatus } from './desktopStatus'
import { getSubscriptionUsage } from '../usage'
import { getKeepAwake, setKeepAwake, setKeepAwakeUntilFinished } from '../power/keepAwake'
import { getNotification } from './notifications'
import { setPhoneForeground } from './presence'
import { setChatOrigin, watchTask } from './watches'
import { LOCAL_MCP_DEVICE_ID } from '../mcpServer/device'
import * as repo from '../repo'
import { listDocuments, readDocument } from '../documents'
import { tasks, assertTaskInProject, assertRunInTask, saveTaskSpec } from '../services/tasks'
import * as grill from '../services/grill'
import { chat } from '../services/chat'
import { repos, resolveRepo, statusAll, assertRepoFile, discardFiles as discardRepoFiles } from '../services/repos'
import { isNested } from '../git/repos'
import { relative, resolve } from 'node:path'
import { operationContext } from '../services/operationContext'
import { ServiceError } from '../services/errors'
import { commandStatus, lookupCommand } from './commands'
import { snapshot, resume } from './sync'
import { requireProject, type Device, type Permission } from './devices'
import * as v from './validation'
import { getDeployCommand } from '@shared/deployCommands'
import { normalizeDocsDir, type AgentConfig, type ChatSnapshot, type ModelOption, type ProjectSettings, type RepoActionResult } from '@shared/types'
import { getGlobalRoleDefaults, getGlobalWorkers, setGlobalRoleDefaults, setGlobalWorkers } from '../agents/workers'
import { listModels } from '../agents/registry'
import type { OpenRouterBudget } from '@shared/openrouter'
import { budget, setBudget } from '../openrouter/ledger'
import { projects } from '../services/projects'
import { validateProjectSettings } from '../services/projectSettings'
import { closeRemoteTerminal, openRemoteTerminal, remoteTerminalId, requireTerminalAccess, resizeRemoteTerminal, writeRemoteTerminal } from './terminal'

interface Context { device: Device }
export interface Operation {
  kind: 'query' | 'mutation' | 'interactive'
  permission: Permission
  validate: v.Validator<Record<string, unknown>>
  authorize: (params: any, context: Context) => void
  run: (params: any, context: Context) => unknown
}
function operation<P extends Record<string, unknown>>(kind: Operation['kind'], validate: v.Validator<P>, run: (params: P, context: Context) => unknown, authorize?: (params: P, context: Context) => void): Operation {
  return { kind, permission: kind === 'query' ? 'read' : 'control', validate,
    authorize: (params: P, context) => {
      if (typeof params.projectId === 'string') requireProject(context.device, params.projectId)
      if (typeof params.taskId === 'string') {
        if (typeof params.projectId !== 'string') v.invalid('A task requires a project.')
        assertTaskInProject(params.taskId, params.projectId)
      }
      authorize?.(params, context)
    }, run }
}
/** Subscribes the calling phone to the task's notifications once the operation has succeeded. */
async function watched<T>(result: T | Promise<T>, { device }: Context, taskId: (value: T) => string): Promise<T> {
  const value = await result
  // The local MCP pseudo-device polls get_changes; it must never own phone watches.
  if (device.id !== LOCAL_MCP_DEVICE_ID) watchTask(taskId(value), device.id)
  return value
}
const project = { projectId: v.id }
const task = { ...project, taskId: v.id }
const grillRoundShape = v.object({
  questions: v.array(v.object({ question: v.string(110_000), recommendation: v.string(10_000), options: v.optional(v.array(v.string(2_000), 20)) }), 20),
  answers: v.array(v.string(10_000), 20)
})
const grillRound: v.Validator<ReturnType<typeof grillRoundShape>> = (value) => {
  const round = grillRoundShape(value)
  if (round.answers.length !== round.questions.length) v.invalid('Each question requires an answer.')
  return round
}
const grillNextShape = v.object({ ...project, sessionId: v.id, taskId: v.optional(v.id), title: v.string(200), description: v.string(100_000), rounds: v.array(grillRound, 50), finish: v.optional(v.boolean), allowFallback: v.optional(v.boolean), images: v.optional(v.images) })
const grillNext: v.Validator<ReturnType<typeof grillNextShape>> = (value) => {
  const params = grillNextShape(value)
  if (params.taskId !== undefined && params.images !== undefined) v.invalid('Attachments are only allowed for a new task.')
  return params
}
const stash = v.optional(v.object({ stash: v.optional(v.boolean) }))
const columns = v.enumeration(['backlog', 'in_progress', 'review', 'done'] as const)
const repoParams = { ...project, repoPath: v.string(4096, true) }
const knownRepo = (p: { projectId: string; repoPath: string }) => { resolveRepo(p.projectId, p.repoPath) }
const fileList = v.array(v.string(4096, true), 1000)
const discardFiles: v.Validator<string[]> = (value) => {
  const files = fileList(value)
  return files.length ? files : v.invalid('Select at least one file.')
}
const repoFiles: v.Validator<string[] | 'all'> = (value) => value === 'all' ? value : discardFiles(value)
/** Every explicit path must be inside the repo, outside .aide/ and clear of nested registered repos. */
const knownRepoFiles = (p: { projectId: string; repoPath: string; files: string[] | 'all' }) => {
  const { abs, nested } = resolveRepo(p.projectId, p.repoPath)
  if (p.files === 'all') return
  for (const file of p.files) {
    assertRepoFile(p.projectId, p.repoPath, file)
    const path = relative(abs, resolve(abs, file))
    // The repo root and parents of nested repos would pull those repos into the operation.
    if (!path || path.split('/')[0].toLowerCase() === '.aide' || isNested(path, nested) || nested.some((n) => n.startsWith(`${path}/`))) {
      throw new ServiceError('forbidden', 'File path is not allowed.')
    }
  }
}
const repoFileParams = { ...repoParams, files: repoFiles }
const dimension = (min: number, max: number): v.Validator<number> => (value) => {
  const number = v.integer(value)
  return number >= min && number <= max ? number : v.invalid('Invalid terminal dimensions.')
}
const size = { cols: dimension(20, 400), rows: dimension(5, 200) }
const terminal = { ...project, terminalId: v.string(300, true) }
const terminalAccess = (p: { projectId: string; terminalId?: string }, { device }: Context) => {
  if (device.id === LOCAL_MCP_DEVICE_ID) throw new ServiceError('forbidden', 'Terminal access is not available to this device.')
  requireTerminalAccess()
  if (p.terminalId !== undefined && p.terminalId !== remoteTerminalId(device.id, p.projectId)) throw new ServiceError('forbidden', 'Terminal belongs to another device or project.')
}
const terminalInput: v.Validator<string> = (value) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > 8192) v.invalid('Invalid terminal input.')
  return value
}

const MAX_REMOTE_MESSAGE = 64 * 1024
const TRUNCATION_PREFIX = 'Earlier output truncated.\n'
/** Caps the message of a repo action result for the command ledger and relay, keeping the tail. */
export async function remoteRepoAction(result: Promise<RepoActionResult> | RepoActionResult): Promise<RepoActionResult> {
  const r = await result
  const message = r.message ?? ''
  if (message.length <= MAX_REMOTE_MESSAGE) return r
  return { ...r, message: TRUNCATION_PREFIX + message.slice(-MAX_REMOTE_MESSAGE) }
}

export interface RemoteProjectSettings {
  projectId: string; name: string; path: string
  docsDir: string | null
  chatAgent: AgentConfig | null
  agents: { orchestrator: AgentConfig; reviewer: AgentConfig; imageGenerator: AgentConfig }
  maxReviewRounds: number; applyStrategy: 'squash' | 'merge'; autoStart: boolean; projectTools: boolean
  repos: { path: string; hidden: boolean; description: string; hasDeploy: boolean }[]
  models: ModelOption[]
}
/** Deliberately omits deploy command text, mcpOverrides and the legacy agents.workers. */
export function remoteProjectSettings(projectId: string): RemoteProjectSettings {
  const p = repo.getProject(projectId), s = p.settings
  const hidden = new Set(s.hiddenRepos ?? [])
  const paths = [...new Set([...(s.repos ?? []), ...hidden])].sort((a, b) => a === '.' ? (b === '.' ? 0 : -1) : b === '.' ? 1 : a.localeCompare(b))
  return {
    projectId: p.id, name: p.name, path: p.path, docsDir: s.docsDir ?? null, chatAgent: s.chatAgent ?? null,
    agents: { orchestrator: s.agents.orchestrator, reviewer: s.agents.reviewer, imageGenerator: s.agents.imageGenerator },
    maxReviewRounds: s.maxReviewRounds, applyStrategy: s.applyStrategy, autoStart: s.autoStart, projectTools: s.projectTools ?? true,
    repos: paths.map((path) => ({ path, hidden: hidden.has(path), description: s.repoDescriptions?.[path] ?? '', hasDeploy: getDeployCommand(s.deployCommands, path).trim() !== '' })),
    models: listModels()
  }
}
const asInvalid = <T>(fn: () => T): T => {
  try { return fn() } catch (error) {
    if (error instanceof ServiceError) throw error
    throw new ServiceError('invalid_request', error instanceof Error ? error.message : 'Invalid request.')
  }
}
const projectName: v.Validator<string> = (value) => {
  const name = v.string(200)(value).trim()
  return name ? name : v.invalid('Name must not be empty.')
}
const settingsPatch = v.object({
  name: v.optional(projectName),
  docsDir: v.optional(v.nullable(v.string(512))),
  chatAgent: v.optional(v.nullable(v.agentConfig)),
  agents: v.optional(v.object({ orchestrator: v.optional(v.agentConfig), reviewer: v.optional(v.agentConfig), imageGenerator: v.optional(v.agentConfig) })),
  maxReviewRounds: v.optional((value) => { const n = v.integer(value); return n <= 10 ? n : v.invalid('Review rounds must be 0 to 10.') }),
  applyStrategy: v.optional(v.enumeration(['squash', 'merge'] as const)),
  autoStart: v.optional(v.boolean),
  projectTools: v.optional(v.boolean),
  repoDescriptions: v.optional(v.record(v.string(2000), v.string(4096, true), 500))
})
function updateRemoteSettings(projectId: string, patch: ReturnType<typeof settingsPatch>): RemoteProjectSettings {
  const current = repo.getProject(projectId).settings
  const next: ProjectSettings = { ...current, agents: { ...current.agents } }
  if (patch.docsDir !== undefined) {
    const raw = patch.docsDir?.trim() ?? ''
    if (!raw) delete next.docsDir
    else {
      const docsDir = normalizeDocsDir(raw)
      if (docsDir === null) throw new ServiceError('invalid_request', 'Use a relative folder without .. or .git paths.')
      next.docsDir = docsDir
    }
  }
  if (patch.chatAgent === null) delete next.chatAgent
  else if (patch.chatAgent) next.chatAgent = patch.chatAgent
  for (const role of ['orchestrator', 'reviewer', 'imageGenerator'] as const) {
    const agent = patch.agents?.[role]
    if (agent) next.agents[role] = agent
  }
  if (patch.maxReviewRounds !== undefined) next.maxReviewRounds = patch.maxReviewRounds
  if (patch.applyStrategy !== undefined) next.applyStrategy = patch.applyStrategy
  if (patch.autoStart !== undefined) next.autoStart = patch.autoStart
  if (patch.projectTools !== undefined) next.projectTools = patch.projectTools
  if (patch.repoDescriptions) {
    const known = new Set([...(current.repos ?? []), ...(current.hiddenRepos ?? [])])
    const descriptions = { ...(current.repoDescriptions ?? {}) }
    for (const [path, text] of Object.entries(patch.repoDescriptions)) {
      if (!known.has(path)) throw new ServiceError('not_found', 'Repository not found.')
      const trimmed = text.trim()
      if (trimmed) descriptions[path] = trimmed
      else delete descriptions[path]
    }
    next.repoDescriptions = descriptions
  }
  asInvalid(() => { validateProjectSettings(next) })
  projects.update(projectId, { ...(patch.name !== undefined ? { name: patch.name } : {}), settings: next })
  return remoteProjectSettings(projectId)
}
const knownProjectRepo = (p: { projectId: string; repoPath: string }) => {
  const s = repo.getProject(p.projectId).settings
  if (![...(s.repos ?? []), ...(s.hiddenRepos ?? [])].includes(p.repoPath)) throw new ServiceError('not_found', 'Repository not found.')
}
const openrouterBudget = (): OpenRouterBudget => budget()

const approvalParams = { ...project, approvalId: v.id }
function projectApproval(p: { projectId: string; approvalId: string }) {
  const approval = repo.getChatApproval(p.approvalId)
  if (!approval || approval.projectId !== p.projectId) throw new ServiceError('not_found', 'Approval not found in this project.')
  return approval
}
/** Tokens are only ever entered on the desktop, so there is no remote `secret` param. */
const remotelyApprovable = (p: { projectId: string; approvalId: string }) => {
  const { action } = projectApproval(p)
  if (action.kind === 'mcp_add' && (action.auth.kind === 'bearer' || action.auth.kind === 'header')) {
    throw new ServiceError('forbidden', 'This approval requires a token. Approve it on the desktop.')
  }
}

/** Deliberate allowlist, independent of AideApi. Local dialogs, arbitrary shell,
 * deploy commands, MCP settings, project removal, subscriptions/logins, the
 * OpenRouter key and remote-access settings stay local. Global model settings and
 * project settings are editable through a deliberate field allowlist. Stage, unstage,
 * commit, discard, push and deploy are available to controlling devices for registered
 * repositories only; file paths must stay inside the repo, outside .aide/ and nested
 * repos, and discard needs an explicit file list. Terminal
 * access is available to controlling devices only when explicitly enabled. Chat
 * approvals can be decided by controlling devices, except that approvals requiring
 * a secret token can only be rejected remotely, not approved.
 * Grill interviews are available remotely with device-scoped sessions.
 */
export const operations: Readonly<Record<string, Operation>> = Object.freeze({
  'terminal.open': operation('interactive', v.object({ ...project, ...size }), (p, { device }) => openRemoteTerminal(device.id, p.projectId, repo.getProject(p.projectId).path, p.cols, p.rows), terminalAccess),
  'terminal.write': operation('interactive', v.object({ ...terminal, data: terminalInput }), (p) => writeRemoteTerminal(p.terminalId, p.data), terminalAccess),
  'terminal.resize': operation('interactive', v.object({ ...terminal, ...size }), (p) => resizeRemoteTerminal(p.terminalId, p.cols, p.rows), terminalAccess),
  'terminal.close': operation('interactive', v.object(terminal), (p) => closeRemoteTerminal(p.terminalId), terminalAccess),
  'desktop.status': operation('query', v.object({}), (_p, { device }) => desktopStatus(device)),
  'usage.get': operation('query', v.object({ force: v.optional(v.boolean) }), (p) => getSubscriptionUsage(p.force ? { force: true, minAge: 30_000 } : undefined)),
  'keepAwake.get': operation('query', v.object({}), () => getKeepAwake()),
  'keepAwake.set': operation('mutation', v.object({ enabled: v.boolean }), (p) => {
    try { return setKeepAwake(p.enabled) } catch (error) {
      console.warn('Keep awake failed:', error)
      throw new ServiceError('internal', 'Keeping the computer awake is not supported on this system.')
    }
  }),
  'keepAwake.setUntilFinished': operation('mutation', v.object({ enabled: v.boolean }), (p) => {
    try { return setKeepAwakeUntilFinished(p.enabled) } catch (error) {
      console.warn('Keep awake failed:', error)
      throw new ServiceError('internal', 'Keeping the computer awake is not supported on this system.')
    }
  }),
  'notifications.get': operation('query', v.object({ hint: v.id }), (p, { device }) => getNotification(device, p.hint)),
  'notifications.presence': operation('query', v.object({ foreground: v.boolean }), (p, { device }) => setPhoneForeground(device.id, p.foreground)),
  'projects.list': operation('query', v.object({}), (_p, { device }) => snapshot(device).projects),
  'tasks.list': operation('query', v.object(project), (p) => tasks.list(p.projectId)),
  'tasks.get': operation('query', v.object(task), (p) => assertTaskInProject(p.taskId, p.projectId)),
  'tasks.runs': operation('query', v.object(task), (p) => tasks.runs(p.taskId)),
  'tasks.events': operation('query', v.object({ ...task, runId: v.id }), (p) => tasks.events(p.runId), (p) => { assertRunInTask(p.runId, p.taskId) }),
  'tasks.diffSummary': operation('query', v.object(task), (p) => tasks.diffSummary(p.taskId)),
  'tasks.diff': operation('query', v.object(task), (p) => tasks.diff(p.taskId)),
  'tasks.conflicts': operation('query', v.object(task), (p) => tasks.conflicts(p.taskId)),
  'tasks.attachmentData': operation('query', v.object({ ...task, attachmentId: v.id }), (p) => tasks.attachmentData(p.taskId, p.attachmentId), (p) => {
    if (!repo.getTask(p.taskId).attachments.some((a) => a.id === p.attachmentId)) throw new ServiceError('not_found', 'Attachment not found in this task.')
  }),
  'chat.history': operation('query', v.object({ ...project, conversationId: v.optional(v.id) }), (p) => chat.history(p.projectId, p.conversationId)),
  'chat.conversations': operation('query', v.object(project), (p) => chat.conversations(p.projectId)),
  'chat.createConversation': operation('mutation', v.object({ ...project, title: v.optional(v.string(120)) }), (p) => chat.createConversation(p.projectId, p.title)),
  'chat.deleteConversation': operation('mutation', v.object({ ...project, conversationId: v.id }), (p) => chat.deleteConversation(p.projectId, p.conversationId)),
  'chat.approvals': operation('query', v.object(project), (p) => chat.approvals(p.projectId)),
  // Execution is deferred by approve(). Leave the request context so the action runs like a desktop approval
  // and cannot overwrite this command's receipt; the dispatcher has just authorized the decision.
  'chat.approve': operation('mutation', v.object(approvalParams), (p) => operationContext.exit(() => chat.approve(p.approvalId)), remotelyApprovable),
  'chat.reject': operation('mutation', v.object({ ...approvalParams, note: v.optional(v.string(4000)) }), (p) => chat.reject(p.approvalId, p.note), projectApproval),
  'documents.list': operation('query', v.object(project), (p) => listDocuments(repo.getProject(p.projectId), repo.listTasks(p.projectId))),
  'documents.read': operation('query', v.object({ ...project, path: v.string(4096, true) }), (p) => {
    const project = repo.getProject(p.projectId)
    const tasks = repo.listTasks(p.projectId)
    try { return readDocument(project, p.path, tasks) } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new ServiceError('not_found', 'Document not found.')
      if (error instanceof Error) {
        if (error.message === 'Document is larger than 2 MB.') throw new ServiceError('invalid_request', error.message)
        if (error.message === 'Document must be a Markdown file inside the project folder.' ||
            (error.message.startsWith('Resolve repository path failed in ') && error.message.endsWith(': path must stay inside the project folder.'))) {
          throw new ServiceError('forbidden', 'Document path is not allowed.')
        }
      }
      throw error
    }
  }),
  // Remote reads do not trigger discovery or modify project metadata.
  'repos.list': operation('query', v.object(project), async (p) => {
    const deployCommands = repo.getProject(p.projectId).settings.deployCommands
    return (await statusAll(p.projectId)).map((status) => ({ ...status, hasDeploy: getDeployCommand(deployCommands, status.path).trim() !== '' }))
  }),
  'repos.status': operation('query', v.object(repoParams), (p) => repos.status(p.projectId, p.repoPath), knownRepo),
  'repos.diff': operation('query', v.object({ ...repoParams, opts: v.optional(v.object({ file: v.optional(v.string(4096, true)), staged: v.optional(v.boolean), untracked: v.optional(v.boolean) })) }), (p) => repos.diff(p.projectId, p.repoPath, p.opts ?? {}), (p) => assertRepoFile(p.projectId, p.repoPath, p.opts?.file)),
  'repos.stage': operation('mutation', v.object(repoFileParams), async (p) => {
    await repos.stage(p.projectId, p.repoPath, p.files)
    return { ok: true, message: 'Staged.' }
  }, knownRepoFiles),
  'repos.unstage': operation('mutation', v.object(repoFileParams), async (p) => {
    await repos.unstage(p.projectId, p.repoPath, p.files)
    return { ok: true, message: 'Unstaged.' }
  }, knownRepoFiles),
  'repos.commit': operation('mutation', v.object({ ...repoParams, message: v.string(10_000, true) }), (p) => remoteRepoAction(repos.commit(p.projectId, p.repoPath, p.message)), knownRepo),
  'repos.discard': operation('mutation', v.object({ ...repoParams, files: discardFiles }), (p) => remoteRepoAction(discardRepoFiles(p.projectId, p.repoPath, p.files)), knownRepoFiles),
  'repos.push': operation('mutation', v.object(repoParams), (p) => remoteRepoAction(repos.push(p.projectId, p.repoPath)), knownRepo),
  'repos.deploy': operation('mutation', v.object(repoParams), (p) => remoteRepoAction(repos.deploy(p.projectId, p.repoPath)), knownRepo),
  'settings.get': operation('query', v.object({}), () => ({
    workers: getGlobalWorkers(), roleDefaults: getGlobalRoleDefaults(), models: listModels(), openrouterBudget: openrouterBudget()
  })),
  'settings.setWorkers': operation('mutation', v.object({ workers: v.array(v.agentConfig, 50) }), (p) => asInvalid(() => setGlobalWorkers(p.workers))),
  'settings.setRoleDefaults': operation('mutation', v.object({ orchestrator: v.agentConfig, reviewer: v.agentConfig }), (p) => asInvalid(() => setGlobalRoleDefaults(p))),
  'settings.setBudget': operation('mutation', v.object({ limitUsd: v.nullable(v.finiteNumber) }), (p) => asInvalid(() => setBudget(p))),
  'projects.settings': operation('query', v.object(project), (p) => remoteProjectSettings(p.projectId)),
  'projects.updateSettings': operation('mutation', v.object({ ...project, patch: settingsPatch }), (p) => updateRemoteSettings(p.projectId, p.patch)),
  'projects.setRepoHidden': operation('mutation', v.object({ ...repoParams, hidden: v.boolean }), (p) => {
    asInvalid(() => repos.setHidden(p.projectId, p.repoPath, p.hidden))
    return remoteProjectSettings(p.projectId)
  }, knownProjectRepo),
  'sync.snapshot': operation('query', v.object({ projectId: v.optional(v.id) }), (p, { device }) => snapshot(device, p.projectId)),
  'sync.resume': operation('query', v.object({ epoch: v.id, sinceSeq: v.integer }), (p, { device }) => resume(device, p.epoch, p.sinceSeq)),
  'commands.status': operation('query', v.object({ commandId: v.id }), (p, { device }) => commandStatus(device.id, p.commandId), (p, { device }) => {
    const row = lookupCommand(device.id, p.commandId)
    if (!row) throw new ServiceError('not_found', 'Command not found.')
    if (row.projectId) requireProject(device, row.projectId)
  }),
  'grill.eligible': operation('query', v.object(task), (p) => grill.eligible(p.projectId, p.taskId)),
  'grill.next': operation('mutation', grillNext, async (p, { device }) => {
    try { return await grill.next({ ...p, sessionId: `remote-${device.id}-${p.sessionId}` }) } catch (error) {
      if (error instanceof ServiceError) throw error
      throw new ServiceError('internal', 'The interview agent failed. Check the CLI login and project model settings on the desktop.')
    }
  }),
  'grill.cancel': operation('mutation', v.object({ ...project, sessionId: v.id }), async (p, { device }) => { await grill.cancel(`remote-${device.id}-${p.sessionId}`); return null }),
  'grill.save': operation('mutation', v.object({ ...task, title: v.optional(v.string(200)), description: v.string(100_000) }), (p) => saveTaskSpec(p)),
  'tasks.create': operation('mutation', v.object({ ...project, title: v.string(200), description: v.string(100_000), images: v.optional(v.images), mode: v.optional(v.enumeration(['implement', 'plan'] as const)), skipReview: v.optional(v.boolean), direct: v.optional(v.boolean) }), (p, context) => watched(tasks.create(p), context, (created) => created.id)),
  'tasks.update': operation('mutation', v.object({ ...task, patch: v.object({ title: v.optional(v.string(200)), description: v.optional(v.string(100_000)) }) }), (p) => tasks.update(p.taskId, p.patch)),
  'tasks.move': operation('mutation', v.object({ ...task, column: columns, orderedIds: v.array(v.id, 10_000) }), (p) => tasks.move(p.taskId, p.column, p.orderedIds)),
  'tasks.start': operation('mutation', v.object({ ...task, opts: v.optional(v.object({ workerIndex: v.optional(v.integer) })) }), (p, context) => watched(tasks.start(p.taskId, p.opts), context, () => p.taskId)),
  'tasks.cancel': operation('mutation', v.object(task), (p) => tasks.cancel(p.taskId)),
  'tasks.requestChanges': operation('mutation', v.object({ ...task, comment: v.string(100_000), images: v.optional(v.images) }), (p, context) => watched(tasks.requestChanges(p.taskId, p.comment, p.images), context, () => p.taskId)),
  'tasks.steer': operation('mutation', v.object({ ...task, comment: v.string(100_000), images: v.optional(v.images) }), (p, context) => watched(tasks.steer(p.taskId, p.comment, p.images), context, () => p.taskId)),
  'tasks.apply': operation('mutation', v.object({ ...task, opts: stash }), (p) => tasks.apply(p.taskId, p.opts)),
  'tasks.resolveConflicts': operation('mutation', v.object({ ...task, mode: v.enumeration(['agent', 'manual'] as const) }), (p, context) => watched(tasks.resolveConflicts(p.taskId, p.mode), context, () => p.taskId)),
  'chat.send': operation('mutation', v.object({ ...project, content: v.string(32_000), images: v.optional(v.images), conversationId: v.optional(v.id) }), (p, { device }) => {
    const snapshot = chat.send(p.projectId, p.content, p.images, p.conversationId) as ChatSnapshot
    // Recorded before the turn executes (it is deferred with setImmediate).
    if (snapshot.activeMessageId && device.id !== LOCAL_MCP_DEVICE_ID) setChatOrigin(snapshot.activeMessageId, device.id)
    return snapshot
  }),
  'chat.cancel': operation('mutation', v.object({ ...project, messageId: v.id }), (p) => chat.cancel(p.projectId, p.messageId), (p) => {
    const msg = repo.getChatMessage(p.messageId)
    if (!msg || msg.projectId !== p.projectId) throw new ServiceError('not_found', 'Message not found in this project.')
  }),
  'chat.clear': operation('mutation', v.object({ ...project, conversationId: v.optional(v.id) }), (p) => chat.clear(p.projectId, p.conversationId))
})
