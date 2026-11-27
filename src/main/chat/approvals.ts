import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { WORKSPACE_TARGET, type ChatApproval, type ChatApprovalAction, type ChatApprovalStatus, type ChatSchedule } from '@shared/types'
import { AGENT_TOOLS_SERVER, APPROVAL_TTL_MS, MAX_PENDING_APPROVALS_PER_PROJECT } from '@shared/agentTools'
import { BROWSER_TOOLS_SERVER } from '@shared/browserTools'
import { getDeployCommand } from '@shared/deployCommands'
import type { McpServerConfig } from '@shared/mcp'
import { PROJECT_TOOLS_SERVER } from '@shared/projectTools'
import { TEST_TOOLS_SERVER } from '@shared/testTools'
import { getDb, schema } from '../db'
import { emit } from '../events'
import * as repo from '../repo'
import { canonicalPath, projectPath } from '../git/paths'
import { assertWorktree, git, GitError, isRepositoryRoot } from '../git/worktrees'
import { repoStatus } from '../git/repos'
import { getServer, listServers, saveServer, validateServer } from '../mcp/registry'
import { getMcpOAuth } from '../mcp/oauth'
import { projects as projectService } from '../services/projects'
import { assertRepoFile, executeRepoApproval, resolveRepo } from '../services/repos'
import { assertTaskInProject, executeTaskApproval } from '../services/tasks'
import { withRepositoryLock } from '../services/taskLock'
import { chatHistory } from './service'
import { activateSchedule } from './schedules'
import { outputTail, runProjectShell } from './shell'
import { authorizeOperation, operationsStopping } from '../services/operationContext'

const nonempty = (max: number) => z.string().min(1).max(max).refine((s) => !!s.trim())
const id = nonempty(200)
const mcpAuthSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('oauth'), clientId: nonempty(500).optional(), scopes: nonempty(1000).optional() }),
  z.strictObject({ kind: z.literal('bearer') }),
  z.strictObject({ kind: z.literal('header'), headerName: nonempty(200) })
])
const actionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('command'), command: nonempty(4000), cwd: z.string().max(4000).default(''), timeoutSec: z.number().int().min(10).max(3600).default(600) }),
  z.strictObject({ kind: z.literal('repo_commit'), repo: id, message: nonempty(2000), files: z.array(nonempty(4000)).min(1).max(500) }),
  z.strictObject({ kind: z.literal('repo_push'), repo: id }),
  z.strictObject({ kind: z.literal('repo_deploy'), repo: id }),
  z.strictObject({ kind: z.literal('task_apply'), taskId: id, stash: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal('task_copy_to_main'), taskId: id, stash: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal('task_discard'), taskId: id }),
  z.strictObject({ kind: z.literal('task_remove'), taskId: id }),
  z.strictObject({ kind: z.literal('schedule_activate'), scheduleId: id }),
  z.strictObject({
    kind: z.literal('mcp_add'),
    name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
    transport: z.enum(['http', 'sse', 'stdio']),
    url: z.string().url().max(4096).optional(),
    command: nonempty(4000).optional(),
    args: z.array(z.string().max(4000)).max(64).optional(),
    env: z.record(z.string().max(200), z.string().max(4000)).refine((r) => Object.keys(r).length <= 32, 'At most 32 env entries').optional(),
    auth: mcpAuthSchema,
    enableForProject: z.boolean().default(true),
    allowAgent: z.boolean().default(false)
  }),
  z.strictObject({ kind: z.literal('mcp_enable'), serverId: id, allowAgent: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal('mcp_disable'), serverId: id })
])
const requestSchema = z.strictObject({
  title: nonempty(120), reason: nonempty(1000), action: actionSchema, continueAfter: z.boolean().default(true)
})
export type PublicChatApprovalAction = Exclude<ChatApprovalAction, { kind: 'schedule_activate' }>
export interface ApprovalInput {
  title: string
  reason: string
  action: PublicChatApprovalAction
  continueAfter?: boolean
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
class StaleApproval extends Error {}
class ChatConflict extends Error {}

type McpApprovalAction = Extract<ChatApprovalAction, { kind: 'mcp_add' | 'mcp_enable' | 'mcp_disable' }>
const RESERVED_MCP_NAMES = new Set([AGENT_TOOLS_SERVER, PROJECT_TOOLS_SERVER, BROWSER_TOOLS_SERVER, TEST_TOOLS_SERVER])
const SECRET_URL_PARAM_RE = /token|key|secret|password|auth|sig/i
const SECRET_ENV_KEY_RE = /token|secret|password|passwd|api[_-]?key|auth|credential|private/i
const SECRET_ARG_FLAG_RE = /^--?(?:[\w-]*[-_])?(?:token|api[-_]?key|password|passwd|secret)(?:=.*)?$/i
const AGENT_MCP_WARNING = 'Warning: MCP tools can read and write external services without aIDE approval. Only enable for servers you trust in Agent mode.'

function isMcpAction(action: ChatApprovalAction): action is McpApprovalAction {
  return action.kind === 'mcp_add' || action.kind === 'mcp_enable' || action.kind === 'mcp_disable'
}

function looksLikeSecret(value: string): boolean {
  const trimmed = value.trim()
  return (
    /^(?:sk|ghp|gho|ghs|ghu|github_pat|xox[abp]|glpat)[-_]/i.test(trimmed) ||
    /(?:^|\s)Bearer\s+\S/i.test(trimmed) ||
    /\bauthorization\s*:/i.test(trimmed) ||
    /^eyJ[\w-]+\.[\w-]+\./.test(trimmed) ||
    // Connection strings with a password, and URLs carrying a credential query parameter.
    /:\/\/[^/?#\s:@]*:[^/?#\s@]+@/.test(trimmed) ||
    /[?&](?:access_token|token|api[-_]?key|key|client_secret|secret|password|sig)=[^&\s]/i.test(trimmed)
  )
}

/** URLs saved in Settings may carry credentials in the query; never show that part to the agent. */
export function redactMcpUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (!parsed.search && !parsed.username && !parsed.password && !parsed.hash) return url
    return `${parsed.origin}${parsed.pathname}${parsed.search ? '?<redacted>' : ''}`
  } catch { return '<invalid URL>' }
}

export function validateMcpAction(projectId: string, action: McpApprovalAction): void {
  repo.getProject(projectId)
  const servers = listServers()
  if (action.kind === 'mcp_enable' || action.kind === 'mcp_disable') {
    if (!servers.some((s) => s.id === action.serverId)) throw new Error('MCP server not found.')
    return
  }
  if (RESERVED_MCP_NAMES.has(action.name.toLowerCase())) {
    throw new Error(`MCP server name "${action.name}" is reserved by aIDE.`)
  }
  if (servers.some((s) => s.name.toLowerCase() === action.name.toLowerCase())) {
    throw new Error(`An MCP server named "${action.name}" already exists.`)
  }
  if (action.transport === 'stdio') {
    if (!action.command?.trim()) throw new Error('A stdio MCP server requires a command.')
    if (action.url !== undefined) throw new Error('A stdio MCP server must not specify a URL.')
  } else {
    if (!action.url?.trim()) throw new Error('An HTTP/SSE MCP server requires a URL.')
    if (action.command !== undefined || action.args !== undefined || action.env !== undefined) {
      throw new Error('An HTTP/SSE MCP server must not specify command, args, or env.')
    }
  }
  if (action.url !== undefined) {
    let parsed: URL
    try { parsed = new URL(action.url) } catch { throw new Error('Invalid MCP server URL.') }
    if (!['https:', 'http:'].includes(parsed.protocol)) {
      throw new Error('MCP server URL must use http or https.')
    }
    if (parsed.username || parsed.password) {
      throw new Error('MCP server URL must not include embedded credentials.')
    }
    if (parsed.hash) {
      throw new Error('MCP server URL must not include a URL fragment.')
    }
    for (const [key, val] of parsed.searchParams.entries()) {
      if (SECRET_URL_PARAM_RE.test(key) || looksLikeSecret(val)) {
        throw new Error(`MCP server URL must not include secret query parameters ("${key}").`)
      }
    }
  }
  if (action.env !== undefined) {
    const entries = Object.entries(action.env)
    if (entries.length > 32) throw new Error('MCP server env supports at most 32 entries.')
    for (const [key, val] of entries) {
      if (SECRET_ENV_KEY_RE.test(key)) {
        throw new Error(`MCP server env key "${key}" looks like a secret; never pass secrets in env.`)
      }
      if (val.length > 200 || looksLikeSecret(val)) {
        throw new Error(`MCP server env value for "${key}" looks like a secret or exceeds 200 characters.`)
      }
    }
  }
  if (action.args !== undefined) {
    for (const arg of action.args) {
      if (SECRET_ARG_FLAG_RE.test(arg)) {
        throw new Error('MCP server args must not include credential flags (--token, --api-key, --password, --secret).')
      }
      if (looksLikeSecret(arg) || (arg.includes('=') && looksLikeSecret(arg.slice(arg.indexOf('=') + 1)))) {
        throw new Error('MCP server args must not include tokens or credentials.')
      }
    }
  }
  const candidate: McpServerConfig = {
    id: randomUUID(),
    name: action.name,
    transport: action.transport,
    ...(action.url !== undefined ? { url: action.url } : {}),
    ...(action.command !== undefined ? { command: action.command } : {}),
    ...(action.args !== undefined ? { args: action.args } : {}),
    ...(action.env !== undefined ? { env: action.env } : {}),
    auth: action.auth,
    enabledByDefault: false,
    allowReadOnlyRoles: false,
    allowAgent: action.allowAgent
  }
  validateServer(candidate)
}

function describeMcpAction(projectId: string, action: McpApprovalAction): { preview: string; fingerprint: string } {
  validateMcpAction(projectId, action)
  const project = repo.getProject(projectId)
  const servers = listServers()
  if (action.kind === 'mcp_add') {
    const authSummary =
      action.auth.kind === 'header'
        ? `header (${action.auth.headerName})`
        : action.auth.kind === 'oauth'
          ? `oauth${action.auth.clientId ? ` (clientId: ${action.auth.clientId})` : ''}${action.auth.scopes ? ` (scopes: ${action.auth.scopes})` : ''}`
          : action.auth.kind
    const lines = [
      `Add MCP server: ${action.name}`,
      `Transport: ${action.transport}`,
      ...(action.transport === 'stdio'
        ? [
            `Command: ${action.command}`,
            ...(action.args?.length ? [`Args: ${action.args.join(' ')}`] : []),
            ...(action.env && Object.keys(action.env).length ? [`Env keys: ${Object.keys(action.env).sort().join(', ')}`] : [])
          ]
        : [`URL: ${action.url}`]),
      `Auth: ${authSummary}`,
      `Enable for this project: ${action.enableForProject ? 'yes' : 'no'}`,
      `Allow in Agent mode: ${action.allowAgent ? 'yes' : 'no'}`
    ]
    if (action.auth.kind === 'bearer' || action.auth.kind === 'header') {
      lines.push('You will be asked for the token when approving; the agent never sees it.')
    } else if (action.auth.kind === 'oauth') {
      lines.push('Approving will open your browser to complete OAuth login.')
    }
    if (action.allowAgent) lines.push(AGENT_MCP_WARNING)
    const nameExists = servers.some((s) => s.name.toLowerCase() === action.name.toLowerCase())
    return { preview: lines.join('\n'), fingerprint: hash({ action, nameExists }) }
  }
  const server = servers.find((s) => s.id === action.serverId)!
  const override = project.settings.mcpOverrides?.[server.id] ?? null
  if (action.kind === 'mcp_enable') {
    const lines = [
      `Enable MCP server: ${server.name} (${server.id})`,
      `Transport: ${server.transport}`,
      ...(server.url ? [`URL: ${redactMcpUrl(server.url)}`] : server.command ? [`Command: ${server.command}`] : []),
      'Enable for this project: yes',
      `Allow in Agent mode: ${action.allowAgent ? 'yes' : 'no'} (server setting, applies to all projects; currently ${server.allowAgent ? 'yes' : 'no'})`
    ]
    if (action.allowAgent) lines.push(AGENT_MCP_WARNING)
    return { preview: lines.join('\n'), fingerprint: hash({ action, server, override }) }
  }
  const lines = [
    `Disable MCP server for this project: ${server.name} (${server.id})`,
    `Transport: ${server.transport}`,
    'The server configuration is kept; only this project override is disabled.'
  ]
  return { preview: lines.join('\n'), fingerprint: hash({ action, server, override }) }
}

// T09 can use this same gate for an agent turn's complete write lifetime. The
// current chat is read-only; also wait for its active turn before running actions.
const projects = new Map<string, Promise<unknown>>()
export async function withChatProjectLock<T>(projectId: string, run: () => Promise<T>): Promise<T> {
  const previous = projects.get(projectId) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(run)
  projects.set(projectId, next)
  try { return await next } finally { if (projects.get(projectId) === next) projects.delete(projectId) }
}

function commandCwd(projectId: string, cwd: string): string {
  const root = repo.getProject(projectId).path
  if (isAbsolute(cwd)) throw new Error('Command cwd must be relative to the project')
  return canonicalPath(projectPath(root, cwd || '.'))
}

function fileState(root: string, file: string): unknown {
  // Do not follow a symlink, including in a parent of a deleted file.
  const abs = projectPath(root, file)
  try {
    const stat = lstatSync(abs)
    if (stat.isSymbolicLink()) return [file, stat.mode, 'symlink', readlinkSync(abs)]
    if (stat.isDirectory()) return [file, stat.mode, 'directory'] // gitlink
    if (!stat.isFile()) throw new Error(`Unsupported file: ${file}`)
    return [file, stat.mode, createHash('sha256').update(readFileSync(abs)).digest('hex')]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [file, 'deleted']
    throw error
  }
}

async function gitState(abs: string, selected?: string[]) {
  if (!(await isRepositoryRoot(abs))) throw new Error('Repository is unavailable')
  const [head, branch, index, status, paths] = await Promise.all([
    git(abs, ['rev-parse', '--verify', 'HEAD']).catch(() => null),
    git(abs, ['symbolic-ref', '-q', 'HEAD']).catch(() => null),
    git(abs, ['ls-files', '--stage', '-z']),
    git(abs, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']),
    selected ? Promise.resolve(selected) : git(abs, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).then((s) => s.split('\0').filter(Boolean))
  ])
  return { cwd: canonicalPath(abs), head, branch, index, status, files: [...new Set(paths)].sort().map((p) => fileState(abs, p)) }
}

async function pushPlan(abs: string) {
  // Match git/repos.push, including its explicit origin fallback when there is
  // no upstream. Let Git resolve default, matching, wildcard and tag refspecs.
  const status = await repoStatus(abs)
  if (status.error) throw new Error(status.error)
  if (!status.branch) throw new Error('Push requires a checked-out branch')
  const configured = async (key: string) => (await git(abs, ['config', '--get', key]).catch(() => '')).trim()
  const remote = status.upstream
    ? await configured(`branch.${status.branch}.pushRemote`) || await configured('remote.pushDefault') || await configured(`branch.${status.branch}.remote`) || 'origin'
    : 'origin'
  if (remote === '.') throw new Error('Push requires a remote repository')
  const urls = (await git(abs, ['remote', 'get-url', '--push', '--all', remote])).trim().split('\n')
  const args = ['-c', 'core.hooksPath=/dev/null', 'push', '--dry-run', '--porcelain', '--no-verify',
    ...(status.upstream ? [] : ['-u', 'origin', status.branch])]
  let output: string
  try { output = await git(abs, args) } catch (error) {
    if (!(error instanceof GitError) || !error.stdout) throw error
    output = error.stdout // Rejected refs still have a useful, reviewable plan.
  }
  const remoteRefs = await Promise.all(urls.map(async (url) => {
    const refs = await git(abs, ['ls-remote', '--refs', '--', url])
    return new Map(refs.trim().split('\n').filter(Boolean).map((line) => {
      const [oid, ref] = line.split('\t')
      return [ref, oid]
    }))
  }))
  const updates: { url: string; source: string; target: string; sourceOid: string | null; targetOid: string | null; flag: string; commits: string }[] = []
  let remoteIndex = -1
  for (const line of output.split('\n')) {
    if (line.startsWith('To ')) { remoteIndex++; continue }
    const match = /^([ =*+!\-])\t([^\t]*):([^\t]+)\t/.exec(line)
    if (!match) continue
    if (!urls[remoteIndex]) throw new Error('Unable to resolve push destination')
    const [, flag, source, target] = match
    const sourceOid = source ? (await git(abs, ['rev-parse', '--verify', '--end-of-options', source])).trim() : null
    const targetOid = remoteRefs[remoteIndex].get(target) ?? null
    let commits = ''
    if (sourceOid && sourceOid !== targetOid) {
      const sourceCommit = (await git(abs, ['rev-parse', '--verify', `${sourceOid}^{commit}`]).catch(() => '')).trim()
      if (sourceCommit) {
        const targetCommit = targetOid ? (await git(abs, ['rev-parse', '--verify', `${targetOid}^{commit}`]).catch(() => '')).trim() : ''
        if (targetOid && !targetCommit) throw new Error(`Fetch ${remote} before requesting approval: target ${target} is not available locally.`)
        commits = await git(abs, ['log', '--format=%H %s', sourceCommit, ...(targetCommit ? [`^${targetCommit}`] : []), '--'])
      }
    }
    updates.push({ url: urls[remoteIndex], source, target, sourceOid, targetOid, flag, commits })
  }
  if (!updates.length || remoteIndex + 1 !== urls.length) throw new Error('Unable to resolve the complete push plan')
  return { branch: status.branch, upstream: status.upstream, remote, urls, updates }
}

function describeSchedule(projectId: string, action: Extract<ChatApprovalAction, { kind: 'schedule_activate' }>, schedule = repo.getChatSchedule(action.scheduleId)) {
  if (!schedule || schedule.projectId !== projectId || schedule.status !== 'pending_approval') throw new Error('Schedule is unavailable for approval')
  return {
    fingerprint: hash({ action, schedule }),
    preview: `${schedule.title}\n${schedule.prompt}\n${JSON.stringify(schedule.spec)}\nMode: ${schedule.mode}\nNext run: ${schedule.nextRunAt}`
  }
}

async function describeAction(projectId: string, action: ChatApprovalAction): Promise<{ preview: string; fingerprint: string }> {
  const project = repo.getProject(projectId)
  let state: unknown
  let preview: string
  if (action.kind === 'command') {
    const cwd = commandCwd(projectId, action.cwd)
    const writeRoot = canonicalPath(project.path)
    state = { action, cwd, writeRoot }
    preview = `${action.command}\n\nWorking directory: ${cwd}\nWritable project: ${writeRoot}\nTimeout: ${action.timeoutSec}s\nShell writes are restricted to this project and the system temp dirs (/tmp, $TMPDIR), excluding aIDE's private temp data. Execution requires an available project sandbox. File contents are not bound by this approval.`
  } else if ('repo' in action) {
    const { abs, nested } = resolveRepo(projectId, action.repo)
    if (action.kind === 'repo_commit') {
      if (new Set(action.files).size !== action.files.length) throw new Error('Duplicate commit paths')
      for (const file of action.files) {
        assertRepoFile(projectId, action.repo, file)
        projectPath(abs, file)
        if (nested.some((n) => file === n || file.startsWith(`${n}/`))) throw new Error('Commit path belongs to a nested repository')
        try { if (lstatSync(resolve(abs, file)).isDirectory()) throw new Error('Commit paths must name individual files') } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      const current = await gitState(abs, action.files)
      state = { action, cwd: current.cwd, head: current.head, index: current.index, files: current.files }
      preview = `Commit message:\n${action.message}\nExact paths:\n${action.files.join('\n')}\nStaged / unstaged / untracked status:\n${current.status.replaceAll('\0', '\n')}\nCommit hooks may have broader effects.`
    } else if (action.kind === 'repo_push') {
      const current = await gitState(abs, [])
      const config = await git(abs, ['config', '--null', '--list'])
      const plan = await pushPlan(abs)
      const refs = await git(abs, ['for-each-ref', '--format=%(refname) %(objectname) %(upstream) %(push)'])
      state = { action, cwd: current.cwd, head: current.head, config, refs, plan }
      preview = `Push branch: ${plan.branch}\nRemote: ${plan.remote}\nUpstream: ${plan.upstream || '(none)'}\n` + plan.updates.map((update) =>
        `Remote URL: ${update.url}\nRefspec: ${update.source}:${update.target}\nSource: ${update.sourceOid ?? '(delete)'}\nTarget: ${update.targetOid ?? '(new ref)'}\nOutgoing commits:\n${update.commits || '(none)'}\n`
      ).join('\n')
    } else {
      const command = getDeployCommand(project.settings.deployCommands, action.repo)
      if (!command.trim()) throw new Error('No deploy command configured')
      const current = await gitState(abs)
      state = { action, command, current }
      preview = `${command}\nWorking directory: ${current.cwd}\nHEAD: ${current.head?.trim() ?? '(unborn)'}\nWorktree / index status:\n${current.status.replaceAll('\0', '\n')}\nDeploy scripts may have effects beyond these files.`
    }
  } else if ('taskId' in action) {
    const task = assertTaskInProject(action.taskId, projectId)
    let source: Awaited<ReturnType<typeof gitState>> | null = null
    let target: Awaited<ReturnType<typeof gitState>> | null = null
    const unboundRemoval = (action.kind === 'task_remove' || action.kind === 'task_discard') && !task.branch && !task.worktreePath
    if (!unboundRemoval && task.mode !== 'plan' && task.repo !== WORKSPACE_TARGET) {
      const { abs } = resolveRepo(projectId, task.repo || '.')
      target = await gitState(abs)
      if (task.worktreePath) {
        const wt = projectPath(project.path, relative(project.path, task.worktreePath))
        await assertWorktree(abs, wt, task.branch)
        source = await gitState(wt)
      }
    } else if (task.worktreePath) {
      throw new Error('Task worktree has no repository binding')
    }
    state = { action, task, source, target, strategy: project.settings.applyStrategy }
    const diffstat = source ? await git(source.cwd, ['diff', '--no-ext-diff', '--stat', target?.head?.trim() || 'HEAD']) : '(no worktree changes)'
    preview = `${task.title}\nBranch: ${task.branch ?? '(none)'}\nRun state: ${task.runState}\nWorktree: ${source?.cwd ?? '(none)'}\nStrategy: ${project.settings.applyStrategy}\nStash: ${'stash' in action ? action.stash : false}\nChanges:\n${diffstat}\nWorktree status:\n${source?.status.replaceAll('\0', '\n') ?? ''}`
  } else if (isMcpAction(action)) {
    return describeMcpAction(projectId, action)
  } else {
    return describeSchedule(projectId, action)
  }
  return { preview, fingerprint: hash(state) }
}

async function createRequest(projectId: string, messageId: string, input: unknown, internal: boolean): Promise<ChatApproval> {
  const value = requestSchema.parse(input)
  if (!internal && value.action.kind === 'schedule_activate') throw new Error('Schedule activation is internal only')
  const message = repo.getChatMessage(messageId)
  if (!message || message.projectId !== projectId || message.role !== 'assistant') throw new Error('Approval turn does not belong to the project')
  if (isMcpAction(value.action)) validateMcpAction(projectId, value.action)
  const description = value.action.kind === 'schedule_activate' ? undefined : await describeAction(projectId, value.action)
  authorizeOperation()
  expireApprovals()
  let linkedSchedule: ChatSchedule | undefined
  const approval = getDb().transaction((tx) => {
    authorizeOperation()
    const currentDescription = value.action.kind === 'schedule_activate' ? describeSchedule(projectId, value.action) : description!
    const approvals = repo.listChatApprovals(projectId)
    const existing = approvals.find((a) => a.status === 'pending' && hash(a.action) === hash(value.action) && repo.getChatApprovalFingerprint(a.id) === currentDescription.fingerprint)
    if (existing) return existing
    if (approvals.filter((a) => a.status === 'pending').length >= MAX_PENDING_APPROVALS_PER_PROJECT) throw new Error('At most 20 pending approvals are allowed per project')
    if (approvals.filter((a) => a.messageId === messageId).length >= 5) throw new Error('At most 5 new approvals are allowed per turn')
    if (value.action.kind === 'schedule_activate') {
      const id = randomUUID()
      const now = Date.now()
      linkedSchedule = tx.update(schema.chatSchedules).set({ approvalId: id, updatedAt: now, revision: sql`${schema.chatSchedules.revision} + 1` })
        .where(and(eq(schema.chatSchedules.id, value.action.scheduleId), eq(schema.chatSchedules.projectId, projectId), eq(schema.chatSchedules.status, 'pending_approval'))).returning().get()!
      const linkedDescription = describeSchedule(projectId, value.action, linkedSchedule)
      const row = tx.insert(schema.chatApprovals).values({
        id, projectId, messageId, ...value, ...linkedDescription, preview: linkedDescription.preview.slice(0, 20_000),
        status: 'pending', result: null, createdAt: now, decidedAt: null, finishedAt: null,
        expiresAt: now + APPROVAL_TTL_MS, revision: 0
      }).returning().get()!
      const { fingerprint: _fingerprint, ...created } = row
      const parentMessage = tx.select({ conversationId: schema.chatMessages.conversationId }).from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, messageId)).get()
      return { ...created, conversationId: parentMessage?.conversationId || null }
    }
    return repo.createChatApproval({ projectId, messageId, ...value, ...currentDescription, expiresAt: Date.now() + APPROVAL_TTL_MS })
  })
  if (linkedSchedule) {
    emit.chatScheduleChanged(linkedSchedule)
    emit.chatApprovalChanged(approval)
  }
  return approval
}

export function requestApproval(projectId: string, messageId: string, input: ApprovalInput): Promise<ChatApproval> {
  return createRequest(projectId, messageId, input, false)
}

/** Atomically links the schedule and fingerprints its final state. Callers must
 * not perform a second linking update. Never expose this as an agent tool. */
export function requestScheduleApproval(projectId: string, messageId: string, input: Omit<ApprovalInput, 'action'> & { action: Extract<ChatApprovalAction, { kind: 'schedule_activate' }> }): Promise<ChatApproval> {
  return createRequest(projectId, messageId, input, true)
}

export function listApprovals(projectId: string): ChatApproval[] {
  repo.getProject(projectId)
  expireApprovals()
  return repo.listChatApprovals(projectId)
}

/** Publish only after both completion and the durable continuation have committed. */
function finishApproval(id: string, from: ChatApprovalStatus, status: 'succeeded' | 'failed' | 'stale', result: string): ChatApproval | undefined {
  let followUp: ChatSchedule | undefined
  const finished = getDb().transaction((tx) => {
    const row = tx.update(schema.chatApprovals).set({ status, result: outputTail(result), finishedAt: Date.now(), revision: sql`${schema.chatApprovals.revision} + 1` })
      .where(and(eq(schema.chatApprovals.id, id), eq(schema.chatApprovals.status, from))).returning().get()
    if (!row) return
    const { fingerprint: _fingerprint, ...rest } = row
    const parentMessage = tx.select({ conversationId: schema.chatMessages.conversationId }).from(schema.chatMessages)
      .where(eq(schema.chatMessages.id, row.messageId)).get()
    const conversationId = parentMessage?.conversationId || null
    const approval: ChatApproval = { ...rest, conversationId }
    const existingFollowUp = tx.select().from(schema.chatSchedules).where(and(
      eq(schema.chatSchedules.approvalId, id), eq(schema.chatSchedules.purpose, 'follow_up')
    )).all().some((schedule) => schedule.spec.kind === 'once')
    if (!operationsStopping() && approval.continueAfter && !existingFollowUp) {
      const now = Date.now()
      followUp = tx.insert(schema.chatSchedules).values({
        id: randomUUID(), projectId: approval.projectId, conversationId, purpose: 'follow_up', title: 'Follow-up',
        prompt: `Action "${approval.title}" (${approval.action.kind}) ended as ${status}.\nResult:\n${approval.result?.slice(-4000) ?? ''}\nContinue from this result. Do not execute the approved action again.`,
        spec: { kind: 'once', at: now }, mode: 'agent', createdBy: 'system', depth: 0, approvalId: id,
        status: repo.getProject(approval.projectId).settings.chatMode === 'agent' ? 'active' : 'paused',
        nextRunAt: now, createdAt: now, updatedAt: now, revision: 0
      }).returning().get()
      if (followUp) repo.inheritChatFailureContext(approval.messageId, followUp.id, tx)
    }
    return approval
  })
  if (finished) emit.chatApprovalChanged(finished)
  if (followUp) emit.chatScheduleChanged(followUp)
  return finished
}

export function approve(id: string, input?: { secret?: string }): ChatApproval {
  authorizeOperation()
  const approval = repo.getChatApproval(id)
  if (!approval) throw new Error('Approval not found')
  if (approval.status === 'pending' && approval.expiresAt <= Date.now()) {
    return repo.transitionChatApproval(id, 'pending', 'expired', { finishedAt: Date.now() }) ?? repo.getChatApproval(id)!
  }
  let secret: string | undefined
  const needsSecret =
    approval.action.kind === 'mcp_add' &&
    (approval.action.auth.kind === 'bearer' || approval.action.auth.kind === 'header')
  if (needsSecret && approval.status === 'pending') {
    const raw = input?.secret
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 8192 || /[\r\n\0]/.test(raw)) {
      throw new Error('A token is required to approve this MCP server')
    }
    secret = raw.trim()
  }
  const accepted = repo.transitionChatApproval(id, 'pending', 'approved', { decidedAt: Date.now() })
  if (accepted) setImmediate(() => { void executeApproval(accepted, secret).catch((error) => {
    // A persistence failure must leave the uncertain execution for recovery;
    // never rerun its side effect or publish a non-durable completion.
    console.error('Approval executor failed', error)
  }) })
  return accepted ?? repo.getChatApproval(id)!
}

export function invalidateScheduleApproval(approvalId: string): void {
  const approval = repo.getChatApproval(approvalId)
  if (!approval) return
  if (approval.status === 'pending') {
    repo.transitionChatApproval(approvalId, 'pending', 'stale', { finishedAt: Date.now(), result: 'Schedule changed or removed.' })
  } else if (approval.status === 'approved') {
    repo.transitionChatApproval(approvalId, 'approved', 'stale', { finishedAt: Date.now(), result: 'Schedule changed or removed.' })
  }
}

export function reject(id: string, note?: string): ChatApproval {
  if (note !== undefined && typeof note !== 'string') throw new Error('Invalid rejection note')
  const approval = repo.getChatApproval(id)
  if (!approval) throw new Error('Approval not found')
  if (approval.status === 'pending' && approval.expiresAt <= Date.now()) {
    return repo.transitionChatApproval(id, 'pending', 'expired', { finishedAt: Date.now() }) ?? repo.getChatApproval(id)!
  }
  const trimmed = note?.trim()
  return repo.transitionChatApproval(id, 'pending', 'rejected', {
    decidedAt: Date.now(),
    finishedAt: Date.now(),
    ...(trimmed ? { result: trimmed.slice(0, 4000) } : {})
  }) ?? repo.getChatApproval(id)!
}

async function executeApproval(approval: ChatApproval, secret?: string): Promise<void> {
  for (;;) {
    if (operationsStopping()) return
    if (repo.getChatApproval(approval.id)?.status !== 'approved') return
    if (chatHistory(approval.projectId).activeMessageId) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      continue
    }
    const done = await withChatProjectLock(approval.projectId, async () => {
      if (repo.getChatApproval(approval.id)?.status !== 'approved') return true
      let started = false
      const validate = async () => {
        authorizeOperation()
        if (repo.getChatApproval(approval.id)?.status !== 'approved') throw new StaleApproval('Approval is no longer approved')
        if (chatHistory(approval.projectId).activeMessageId) throw new ChatConflict()
        let current: Awaited<ReturnType<typeof describeAction>>
        try { current = await describeAction(approval.projectId, approval.action) } catch (error) { throw new StaleApproval(errorText(error)) }
        authorizeOperation()
        if (current.fingerprint !== repo.getChatApprovalFingerprint(approval.id)) throw new StaleApproval('The approved state changed. Request a new approval.')
        if (chatHistory(approval.projectId).activeMessageId) throw new ChatConflict()
        started = !!repo.transitionChatApproval(approval.id, 'approved', 'running')
        if (!started) throw new StaleApproval('Approval is no longer approved')
      }
      let status: 'succeeded' | 'failed' | 'stale'
      let message: string
      try {
        let result: unknown
        const action = approval.action
        if ('repo' in action) result = await executeRepoApproval(approval.projectId, action, validate)
        else if ('taskId' in action) result = await executeTaskApproval(action, validate)
        else if (action.kind === 'command') {
          const cwd = commandCwd(approval.projectId, action.cwd)
          result = await withRepositoryLock(cwd, async () => {
            await validate()
            authorizeOperation()
            return runProjectShell(repo.getProject(approval.projectId).path, cwd, action.command, action.timeoutSec)
          })
        } else if (action.kind === 'mcp_add') {
          await validate()
          authorizeOperation()
          const saved = saveServer({
            id: '',
            name: action.name,
            transport: action.transport,
            ...(action.url !== undefined ? { url: action.url } : {}),
            ...(action.command !== undefined ? { command: action.command } : {}),
            ...(action.args !== undefined ? { args: action.args } : {}),
            ...(action.env !== undefined ? { env: action.env } : {}),
            auth: action.auth,
            enabledByDefault: false,
            allowReadOnlyRoles: false,
            allowAgent: action.allowAgent
          }, secret)
          if (action.enableForProject) {
            const currentProject = repo.getProject(approval.projectId)
            projectService.update(approval.projectId, {
              settings: {
                ...currentProject.settings,
                mcpOverrides: { ...(currentProject.settings.mcpOverrides ?? {}), [saved.id]: true }
              }
            })
          }
          if (action.auth.kind === 'oauth') {
            try {
              await getMcpOAuth().login(saved.id)
              result = {
                ok: true,
                message: `MCP server "${saved.name}" saved, logged in via OAuth${action.enableForProject ? ', and enabled for this project' : ''}. It becomes available from the next agent turn.`
              }
            } catch (error) {
              result = {
                ok: false,
                message: `Saved "${saved.name}"${action.enableForProject ? ' and enabled for this project' : ''}; OAuth login failed or was cancelled: ${errorText(error)}. Log in from Settings → MCP.`
              }
            }
          } else {
            result = {
              ok: true,
              message: `MCP server "${saved.name}" saved${action.enableForProject ? ' and enabled for this project' : ''}. It becomes available from the next agent turn.`
            }
          }
        } else if (action.kind === 'mcp_enable') {
          await validate()
          authorizeOperation()
          const existing = getServer(action.serverId)
          const updated = saveServer({ ...existing, allowAgent: action.allowAgent })
          const currentProject = repo.getProject(approval.projectId)
          projectService.update(approval.projectId, {
            settings: {
              ...currentProject.settings,
              mcpOverrides: { ...(currentProject.settings.mcpOverrides ?? {}), [updated.id]: true }
            }
          })
          result = {
            ok: true,
            message: `MCP server "${updated.name}" enabled for this project${action.allowAgent ? ' and allowed in Agent mode' : ''}. It becomes available from the next agent turn.`
          }
        } else if (action.kind === 'mcp_disable') {
          await validate()
          authorizeOperation()
          const existing = getServer(action.serverId)
          const currentProject = repo.getProject(approval.projectId)
          projectService.update(approval.projectId, {
            settings: {
              ...currentProject.settings,
              mcpOverrides: { ...(currentProject.settings.mcpOverrides ?? {}), [existing.id]: false }
            }
          })
          result = {
            ok: true,
            message: `MCP server "${existing.name}" disabled for this project. It will no longer be supplied from the next agent turn.`
          }
        } else {
          const schedule = repo.getChatSchedule(action.scheduleId)
          await validate()
          try { result = activateSchedule(approval.projectId, action.scheduleId, schedule!.revision) } catch (error) {
            throw new StaleApproval(errorText(error))
          }
        }
        const outcome = result as { ok?: boolean; message?: string; output?: string } | undefined
        const ok = outcome?.ok !== false
        message = outcome?.message ?? outcome?.output ?? (result === undefined ? 'Action completed.' : JSON.stringify(result))
        status = ok ? 'succeeded' : 'failed'
      } catch (error) {
        if (error instanceof ChatConflict) return false // No side effect started; release all gates before waiting.
        status = error instanceof StaleApproval || !started ? 'stale' : 'failed'
        message = errorText(error)
      }
      if (secret) message = message.split(secret).join('[redacted]')
      finishApproval(approval.id, started ? 'running' : 'approved', status, message)
      return true
    })
    if (done) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

export function expireApprovals(now = Date.now()): void {
  for (const project of repo.listProjects()) for (const approval of repo.listChatApprovals(project.id)) {
    if (approval.status === 'pending' && approval.expiresAt <= now) repo.transitionChatApproval(approval.id, 'pending', 'expired', { finishedAt: now })
  }
}

/** Startup only: never replay an action with an uncertain side effect. */
export function recoverApprovals(): void {
  for (const project of repo.listProjects()) for (const approval of repo.listChatApprovals(project.id)) {
    if (approval.status === 'approved' || approval.status === 'running') finishApproval(approval.id, approval.status, 'failed', 'Interrupted by app restart')
  }
  expireApprovals()
}

/** Returns shutdown cleanup; startup/recovery is explicit for the app lifecycle. */
export function startApprovalMaintenance(): () => void {
  recoverApprovals()
  const timer = setInterval(() => expireApprovals(), 60_000)
  timer.unref()
  return () => clearInterval(timer)
}
