import { desktopStatus } from './desktopStatus'
import { getSubscriptionUsage } from '../usage'
import { getKeepAwake, setKeepAwake } from '../power/keepAwake'
import { getNotification } from './notifications'
import * as repo from '../repo'
import { listDocuments, readDocument } from '../documents'
import { tasks, assertTaskInProject, assertRunInTask } from '../services/tasks'
import { chat } from '../services/chat'
import { repos, resolveRepo, statusAll, assertRepoFile } from '../services/repos'
import { ServiceError } from '../services/errors'
import { commandStatus, lookupCommand } from './commands'
import { snapshot, resume } from './sync'
import { requireProject, type Device, type Permission } from './devices'
import * as v from './validation'
import { getDeployCommand } from '@shared/deployCommands'
import type { RepoActionResult } from '@shared/types'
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
const project = { projectId: v.id }
const task = { ...project, taskId: v.id }
const stash = v.optional(v.object({ stash: v.optional(v.boolean) }))
const columns = v.enumeration(['backlog', 'in_progress', 'review', 'done'] as const)
const repoParams = { ...project, repoPath: v.string(4096, true) }
const knownRepo = (p: { projectId: string; repoPath: string }) => { resolveRepo(p.projectId, p.repoPath) }
const dimension = (min: number, max: number): v.Validator<number> => (value) => {
  const number = v.integer(value)
  return number >= min && number <= max ? number : v.invalid('Invalid terminal dimensions.')
}
const size = { cols: dimension(20, 400), rows: dimension(5, 200) }
const terminal = { ...project, terminalId: v.string(300, true) }
const terminalAccess = (p: { projectId: string; terminalId?: string }, { device }: Context) => {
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

/** Deliberate allowlist, independent of AideApi. Local dialogs, arbitrary shell,
 * destructive removal and project settings stay local. Push and deploy are
 * available to controlling devices for registered repositories only. Terminal
 * access is available to controlling devices only when explicitly enabled.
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
  'notifications.get': operation('query', v.object({ hint: v.id }), (p, { device }) => getNotification(device, p.hint)),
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
  'chat.history': operation('query', v.object(project), (p) => chat.history(p.projectId)),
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
  'repos.push': operation('mutation', v.object(repoParams), (p) => remoteRepoAction(repos.push(p.projectId, p.repoPath)), knownRepo),
  'repos.deploy': operation('mutation', v.object(repoParams), (p) => remoteRepoAction(repos.deploy(p.projectId, p.repoPath)), knownRepo),
  'sync.snapshot': operation('query', v.object({ projectId: v.optional(v.id) }), (p, { device }) => snapshot(device, p.projectId)),
  'sync.resume': operation('query', v.object({ epoch: v.id, sinceSeq: v.integer }), (p, { device }) => resume(device, p.epoch, p.sinceSeq)),
  'commands.status': operation('query', v.object({ commandId: v.id }), (p, { device }) => commandStatus(device.id, p.commandId), (p, { device }) => {
    const row = lookupCommand(device.id, p.commandId)
    if (!row) throw new ServiceError('not_found', 'Command not found.')
    if (row.projectId) requireProject(device, row.projectId)
  }),
  'tasks.create': operation('mutation', v.object({ ...project, title: v.string(200), description: v.string(100_000), images: v.optional(v.images), mode: v.optional(v.enumeration(['implement', 'plan'] as const)) }), (p) => tasks.create(p)),
  'tasks.update': operation('mutation', v.object({ ...task, patch: v.object({ title: v.optional(v.string(200)), description: v.optional(v.string(100_000)) }) }), (p) => tasks.update(p.taskId, p.patch)),
  'tasks.move': operation('mutation', v.object({ ...task, column: columns, orderedIds: v.array(v.id, 10_000) }), (p) => tasks.move(p.taskId, p.column, p.orderedIds)),
  'tasks.start': operation('mutation', v.object({ ...task, opts: v.optional(v.object({ workerIndex: v.optional(v.integer) })) }), (p) => tasks.start(p.taskId, p.opts)),
  'tasks.cancel': operation('mutation', v.object(task), (p) => tasks.cancel(p.taskId)),
  'tasks.requestChanges': operation('mutation', v.object({ ...task, comment: v.string(100_000), images: v.optional(v.images) }), (p) => tasks.requestChanges(p.taskId, p.comment, p.images)),
  'tasks.steer': operation('mutation', v.object({ ...task, comment: v.string(100_000), images: v.optional(v.images) }), (p) => tasks.steer(p.taskId, p.comment, p.images)),
  'tasks.apply': operation('mutation', v.object({ ...task, opts: stash }), (p) => tasks.apply(p.taskId, p.opts)),
  'tasks.resolveConflicts': operation('mutation', v.object({ ...task, mode: v.enumeration(['agent', 'manual'] as const) }), (p) => tasks.resolveConflicts(p.taskId, p.mode)),
  'chat.send': operation('mutation', v.object({ ...project, content: v.string(32_000, true) }), (p) => chat.send(p.projectId, p.content)),
  'chat.cancel': operation('mutation', v.object({ ...project, messageId: v.id }), (p) => chat.cancel(p.projectId, p.messageId), (p) => {
    if (!repo.listChatMessages(p.projectId).some((m) => m.id === p.messageId)) throw new ServiceError('not_found', 'Message not found in this project.')
  })
})
