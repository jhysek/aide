import { resolveMcpForRun, mcpRunMessage } from '../mcp/inject'
import { ServiceError } from '../services/errors'
import { authorizeOperation, checkpointOperation, operationsStopping } from '../services/operationContext'
import { isImageAttachment, MAX_ATTACHMENTS_PER_TASK, type AgentEvent, type AttachmentUpload, type ChatActivity, type ChatConversation, type ChatMessage, type ChatMode, type ChatSnapshot, type Project, type TaskAttachment } from '@shared/types'
import { readAsDataUrl, copyAttachments, removeAttachmentFile, removeTaskAttachments, saveAttachments, validateAttachments } from '../attachments'
import { AGENT_TOOL_NAMES, AGENT_TOOLS_SERVER, AGENT_TURN_TIMEOUT_MS, MAX_FOLLOW_UP_DEPTH } from '@shared/agentTools'
import type { AgentProcess, AgentResult } from '../agents/types'
import type { AgentConfig } from '@shared/types'
import { getAdapter } from '../agents/registry'
import { classifyFallbackFailure, createExhaustionTracker, nextFallbackIndex, nextUsableIndex, recordFallbackFailure } from '../agents/fallback'
import { cachedQuotaExhausted } from '../agents/quota'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { loadProjectContext, projectInstructions } from '../orchestration/context'
import { prepareEffectiveContext, resolveLaunchPolicy } from '../orchestration/runContext'
import * as repo from '../repo'
import { clearChatOrigin, watchChatTask } from '../remote/watches'
import { emit } from '../events'
import { buildChatPrompt, CHAT_RESPONSE_SCHEMA, validateChatResponse, type ChatResponse } from './prompt'
import { WORKSPACE_RULE, watchWorkspaceGit } from '../orchestration/workspace'
import { buildProjectToolsContext, projectToolsEnabled, writeProjectToolsContext } from '../projectTools/snapshot'
import { projectToolsScript } from '../projectTools/script'
import { createCheckpoints, diffSinceCheckpoint, restoreCheckpoint, type CheckpointManifest } from './checkpoint'
import { withChatProjectLock } from './approvals'
import { prepareGuard } from '../agentGuard/setup'
import { agentGuardScript } from '../agentGuard/script'
import { chatAgentChain, guardRefusalMessage } from './agentAvailability'
import { checkRuntimeGuardCompatibility, isUnguardedProvider, memoByProvider } from '../agentGuard/compatibility'
import { AgentToolsBridge } from '../agentTools/bridge'
import { createAgentToolActions } from '../agentTools/actions'
import { agentToolsScript, prepareAgentToolsContext } from '../agentTools/script'
import { AgentToolError, type AgentBridgeLease, type BridgeSession } from '../agentTools/types'
import { isRunning } from '../orchestration/pipeline'

export type { StartChatTurnMeta } from '../repo'
type StartChatTurnMeta = repo.StartChatTurnMeta

interface ActiveTurn {
  messageId: string
  conversationId: string
  content: string
  mode: ChatMode
  meta: StartChatTurnMeta
  stopping?: 'user' | 'timeout'
  finalizing: boolean
  process?: AgentProcess
  lease?: AgentBridgeLease
  bridge?: AgentToolsBridge
  checkpoint?: CheckpointManifest
  counters: BridgeSession['counters']
}
const active = new Map<string, ActiveTurn>()
const undoing = new Set<string>()

// T10 supplies delivery and scheduling; neither belongs to the turn executor.
let callbacks: {
  settled?: (message: ChatMessage) => void | Promise<void>
  notify?: (projectId: string, message: string) => boolean | Promise<boolean>
} = {}
export function configureChatRuntime(options: typeof callbacks): void { callbacks = options }

export function chatBusy(projectId: string): boolean {
  return active.has(projectId) || undoing.has(projectId)
}

export function isChatTurnActive(projectId: string, messageId: string): boolean {
  const turn = active.get(projectId)
  return !!turn && turn.messageId === messageId && !turn.stopping && !turn.finalizing
}

export function listConversations(projectId: string): ChatConversation[] {
  repo.getProject(projectId)
  return repo.listChatConversations(projectId)
}

export function createConversation(projectId: string, title?: string): ChatConversation {
  repo.getProject(projectId)
  const conversation = repo.createChatConversation(projectId, title)
  emit.chatConversationChanged(conversation)
  return conversation
}

export function deleteConversation(projectId: string, conversationId: string): ChatSnapshot {
  repo.getProject(projectId)
  const conv = repo.getChatConversation(conversationId)
  if (!conv || conv.projectId !== projectId) throw new ServiceError('not_found', 'Conversation not found.')
  if (active.get(projectId)?.conversationId === conversationId || undoing.has(projectId)) {
    throw new ServiceError('busy', 'Stop the running reply before deleting this conversation.')
  }
  const { deleted, removedAttachments } = repo.deleteChatConversation(projectId, conversationId)
  if (!deleted) throw new ServiceError('not_found', 'Conversation not found.')
  for (const att of removedAttachments) {
    try { removeAttachmentFile(att.path) } catch { /* best effort */ }
  }
  emit.chatConversationRemoved(projectId, conversationId)
  return chatHistory(projectId)
}

export function chatHistory(projectId: string, conversationId?: string): ChatSnapshot {
  repo.getProject(projectId)
  const conversations = repo.listChatConversations(projectId)
  const activeTurn = active.get(projectId)
  const activeMessageId = activeTurn?.messageId || null
  const activeConversationId = activeTurn?.conversationId || null
  if (conversationId !== undefined) {
    if (!conversations.some((c) => c.id === conversationId)) {
      throw new ServiceError('not_found', 'Conversation not found.')
    }
    return {
      conversationId,
      conversations,
      messages: repo.listChatMessages(projectId, conversationId),
      activeMessageId,
      activeConversationId
    }
  }
  const targetId = activeConversationId ?? conversations[0]?.id ?? null
  return {
    conversationId: targetId,
    conversations,
    messages: targetId ? repo.listChatMessages(projectId, targetId) : [],
    activeMessageId,
    activeConversationId
  }
}

export function clearChat(projectId: string, conversationId?: string): ChatSnapshot {
  repo.getProject(projectId)
  const conversations = repo.listChatConversations(projectId)
  const activeTurn = active.get(projectId)
  let targetId: string | null
  if (conversationId !== undefined) {
    if (!conversations.some((c) => c.id === conversationId)) {
      throw new ServiceError('not_found', 'Conversation not found.')
    }
    if (activeTurn?.conversationId === conversationId || undoing.has(projectId)) {
      throw new ServiceError('busy', 'Stop the running reply before clearing chat history.')
    }
    targetId = conversationId
  } else {
    if (chatBusy(projectId)) throw new ServiceError('busy', 'Stop the running reply before clearing chat history.')
    targetId = activeTurn?.conversationId ?? conversations[0]?.id ?? null
  }
  if (!targetId) {
    emit.chatCleared(projectId, null)
    return { conversationId: null, conversations: [], messages: [], activeMessageId: null, activeConversationId: null }
  }
  const { conversation, removedAttachments } = repo.clearChatMessages(projectId, targetId)
  for (const att of removedAttachments) {
    try { removeAttachmentFile(att.path) } catch { /* best effort */ }
  }
  emit.chatCleared(projectId, targetId)
  if (conversation) emit.chatConversationChanged(conversation)
  return chatHistory(projectId, targetId)
}

export const chatAttachmentFolder = (projectId: string): string => `chat-${projectId}`

/** Removes all files saved for a project's chat (clear and project removal). */
export function removeChatAttachments(projectId: string): void {
  removeTaskAttachments(chatAttachmentFolder(projectId))
}

export function chatAttachmentData(messageId: string, attachmentId: string): string {
  const att = repo.getChatMessage(messageId)?.attachments.find((a) => a.id === attachmentId)
  if (!att) throw new ServiceError('not_found', 'Attachment not found.')
  return readAsDataUrl(att)
}

/** Reserve synchronously; return acceptance before context loading or CLI execution. */
export function sendChat(projectId: string, content: string, images: AttachmentUpload[] = [], conversationId?: string): ChatSnapshot {
  return startChatTurn(projectId, content, { source: 'user', depth: 0, ...(conversationId ? { conversationId } : {}) }, undefined, images)
}

export function startChatTurn(projectId: string, content: string, meta: StartChatTurnMeta,
  schedule?: Parameters<typeof repo.reserveAutonomousChatTurn>[4], uploads: AttachmentUpload[] = []): ChatSnapshot {
  authorizeOperation()
  if (!Array.isArray(uploads) || (uploads.length && meta.source !== 'user')) throw new ServiceError('invalid_request', 'Invalid attachments.')
  if (typeof content !== 'string' || (!content.trim() && !uploads.length)) throw new ServiceError('invalid_request', 'Enter a message to send.')
  if (content.length > 32_000) throw new ServiceError('invalid_request', 'Messages must be at most 32,000 characters.')
  try { validateAttachments(uploads) } catch (error) {
    throw new ServiceError('invalid_request', error instanceof Error ? error.message : 'Invalid attachments.')
  }
  const project = repo.getProject(projectId)
  if (chatBusy(projectId)) throw new ServiceError('busy', 'This project already has a running chat. Stop it or wait for the reply.')
  const mode = meta.mode ?? (meta.source === 'watch' || meta.source === 'follow_up' ? 'agent' : project.settings.chatMode ?? 'consult')
  if (!['user', 'schedule', 'follow_up', 'watch'].includes(meta.source) || !['consult', 'agent'].includes(mode) ||
      !Number.isInteger(meta.depth ?? 0) || (meta.depth ?? 0) < 0 || (meta.depth ?? 0) > MAX_FOLLOW_UP_DEPTH) {
    throw new ServiceError('invalid_request', 'Invalid chat turn metadata.')
  }
  if (mode === 'agent' && project.settings.chatMode !== 'agent') {
    throw new ServiceError('forbidden', 'Agent mode requires project opt-in. The automatic trigger was not run.')
  }
  if (meta.source === 'user' && meta.conversationId !== undefined) {
    const conv = repo.getChatConversation(meta.conversationId)
    if (!conv || conv.projectId !== projectId) throw new ServiceError('not_found', 'Conversation not found.')
  }
  const turn: ActiveTurn = { messageId: '', conversationId: meta.conversationId ?? '', content: content.trim(), mode, meta: { ...meta, mode, triggerTaskIds: meta.triggerTaskIds?.slice() }, finalizing: false, counters: {} }
  active.set(projectId, turn)
  let saved: TaskAttachment[] = []
  try {
    const agent = project.settings.chatAgent ?? project.settings.agents.orchestrator
    if (uploads.length) saved = saveAttachments(chatAttachmentFolder(projectId), uploads, 'chat')
    const messages = meta.source === 'user'
      ? repo.recordChatTurn(projectId, content.trim(), agent, turn.meta, saved)
      : repo.reserveAutonomousChatTurn(projectId, content.trim(), agent, { ...turn.meta, source: meta.source }, schedule)
    if (!messages) throw new ServiceError('conflict', 'Autonomous trigger was already reserved or its budget is exhausted.')
    turn.messageId = messages[1].id
    turn.conversationId = messages[1].conversationId
    checkpointOperation({ projectId, messageId: turn.messageId })
    const updatedConversation = repo.getChatConversation(turn.conversationId)
    if (updatedConversation) emit.chatConversationChanged(updatedConversation)
    for (const message of messages) emit.chatChanged(message)
    setImmediate(() => {
      void withChatProjectLock(projectId, () => execute(project, turn)).then(async () => {
        const message = repo.getChatMessage(turn.messageId)
        if (message) await callbacks.settled?.(message)
      }).catch((error) => console.error('Chat finalization or settled callback failed', error))
    })
    return {
      conversationId: turn.conversationId,
      conversations: repo.listChatConversations(projectId),
      messages,
      activeMessageId: turn.messageId,
      activeConversationId: turn.conversationId
    }
  } catch (error) {
    active.delete(projectId)
    for (const att of saved) { try { removeAttachmentFile(att.path) } catch { /* best effort */ } }
    throw error
  }
}

function activityForEvent(event: AgentEvent): Omit<ChatActivity, 'ts'> | null {
  switch (event.type) {
    case 'tool':
      if (event.name === 'StructuredOutput' || event.name === 'finish') return null
      // Activity is persisted and streamed remotely. Tool arguments and provider-supplied names
      // can contain guard paths, bridge tokens or checkpoint identities, including on denied calls.
      return { kind: 'tool', text: 'Using a tool…' }
    case 'tool_result': return { kind: event.isError ? 'error' : 'progress', text: event.isError ? 'Tool reported an error' : 'Tool finished' }
    case 'session': return { kind: 'progress', text: 'Reading project context…' }
    case 'thinking': case 'text': return { kind: 'progress', text: 'Preparing reply…' }
    // Final JSON, commentary and tool output are never interpreted as actions or extra replies.
    default: return null
  }
}

async function execute(project: Project, turn: ActiveTurn): Promise<void> {
  const current = () => isChatTurnActive(project.id, turn.messageId)
  const authorize = () => {
    if (operationsStopping() || !current() || turn.mode !== 'agent' || repo.getProject(project.id).settings.chatMode !== 'agent') {
      throw new AgentToolError('revoked', 'Agent turn is no longer authorized')
    }
  }
  let lastActivity = ''
  let checkWorkspaceGit = () => null as string | null
  const cleanups: (() => void)[] = []
  let response: ChatResponse | undefined
  let inherited: TaskAttachment[] = []
  let failure: unknown = new Error('The chat agent did not finish.')
  const warning = (text: string) => {
    try { publish(repo.addChatActivity(turn.messageId, { kind: 'error', text: text.slice(0, 4000), ts: Date.now() }, true)) }
    catch (error) { console.error('Could not save chat warning', error) }
  }
  const timer = turn.mode === 'agent' ? setTimeout(() => stopTurn(turn, 'timeout'), AGENT_TURN_TIMEOUT_MS) : undefined
  timer?.unref()
  try {
    if (!current()) return
    checkWorkspaceGit = watchWorkspaceGit(project.path)
    // Only the triggering user message's images are sent natively; every attachment of the
    // conversation stays readable by path. Missing files are skipped silently.
    const existing = (items: TaskAttachment[]) => items.filter((a) => existsSync(a.path))
    // Deleted files must not leak into the prompt's conversation history either.
    const allMessages = repo.listChatMessages(project.id, turn.conversationId).map((m) => m.attachments.length ? { ...m, attachments: existing(m.attachments) } : m)
    const assistantMessage = allMessages.find((m) => m.id === turn.messageId)
    const triggering = turn.meta.source === 'user' && assistantMessage
      ? allMessages.find((m) => m.role === 'user' && m.sequence === assistantMessage.sequence - 1) : undefined
    const currentAtts = existing(triggering?.attachments ?? [])
    inherited = currentAtts.slice(0, MAX_ATTACHMENTS_PER_TASK)
    const currentImages = currentAtts.filter((a) => isImageAttachment(a)).map((a) => a.path)
    const readable = [...new Set(existing(allMessages.flatMap((m) => m.role === 'user' ? m.attachments : [])).map((a) => a.path))]
    const orReq = { structuredOutput: true, imageInput: currentImages.length > 0 }
    let chain = chatAgentChain(project, orReq)
    const compatibilities = new Map<AgentConfig, NonNullable<ReturnType<typeof checkRuntimeGuardCompatibility>>>()
    let agentScript: string | null = null
    if (turn.mode === 'agent') {
      authorize()
      const candidates = chain
      // One CLI probe per provider, not per model of the chain.
      const admittedFor = memoByProvider((provider) => checkRuntimeGuardCompatibility(provider, 'agent'))
      chain = chain.filter((agent) => {
        const compatibility = admittedFor(agent.provider)
        if (!compatibility) return false
        compatibilities.set(agent, compatibility)
        return true
      })
      // Name each refused provider, its CLI version and why.
      if (!chain.length) {
        throw new Error(guardRefusalMessage(candidates))
      }
      agentScript = agentToolsScript()
      if (!agentScript || !isFile(agentScript) || !agentGuardScript()) throw new Error('Agent guard or aide_agent artifact is missing; build the application first.')
      turn.checkpoint = await createCheckpoints(project)
      if (!turn.checkpoint.checkpoints.length) throw new Error('No writable checkpoint coverage is available for this Agent turn.')
      publish(repo.setChatTurnChanges(turn.messageId, [], turn.checkpoint.checkpoints))
      if (!current()) return
      turn.bridge = new AgentToolsBridge(createAgentToolActions({
        notify: (id, text) => callbacks.notify?.(id, text) ?? false,
        inheritedAttachments: () => inherited, warn: warning
      }))
    }
    const context = await loadProjectContext(project.path)
    if (!current()) return
    const guidance = [...(context.agentsMd !== null ? ['AGENTS.md'] : []), ...(context.claudeMd !== null ? ['CLAUDE.md'] : []), ...(isDir(join(project.path, 'docs')) ? ['docs/'] : [])]
    const exhausted = createExhaustionTracker()
    const label = (a: AgentConfig) => a.label ?? a.model
    // Models already found unavailable in this app session are skipped unless nothing else is left.
    let idx = nextUsableIndex(chain, exhausted, 0)
    if (idx >= chain.length) idx = 0
    let switches = 0
    let result: AgentResult
    let agentToolsAttached = false
    for (;;) {
      if (!current()) return
      const agent = chain[idx]
      let guard: ReturnType<typeof prepareGuard> | undefined
      let agentTools: { file: string; script: string } | undefined
      // Gemini/Cursor have no guard and no per-run MCP: they run Agent turns without hook, sandbox or aide_agent tools.
      if (turn.mode === 'agent' && !isUnguardedProvider(agent.provider)) {
        guard = prepareGuard({
          provider: agent.provider, cliVersion: compatibilities.get(agent)!.cliVersion, profile: 'agent',
          context: { ...turn.checkpoint!.coverage, allowGitCommit: false }
        })
        cleanups.push(guard.cleanup)
        if (!current()) return
        turn.lease = await turn.bridge!.lease({
          projectId: project.id, messageId: turn.messageId, mode: 'agent', depth: turn.meta.depth ?? 0, counters: turn.counters,
          authorize
        })
        if (!current()) return
        const handle = prepareAgentToolsContext({ url: turn.lease.url, token: turn.lease.token, projectName: project.name, tools: [...AGENT_TOOL_NAMES] })
        cleanups.push(handle.cleanup)
        agentTools = { file: handle.file, script: agentScript! }
      }
      agentToolsAttached = !!agentTools
      const prepared = await prepareEffectiveContext({
        provider: agent.provider,
        wantProjectTools: projectToolsEnabled(project),
        getScript: () => projectToolsScript(),
        createSnapshot: async () => {
          const snapshot = await buildProjectToolsContext(project, { cwd: project.path, currentRepo: context.isGitRepo ? '.' : null })
          const written = writeProjectToolsContext(snapshot)
          return { snapshot, file: written.file, cleanup: written.cleanup }
        },
        resolveMcp: (projectTools) => resolveMcpForRun({
          projectId: project.id, readOnly: turn.mode !== 'agent', provider: agent.provider,
          ...(projectTools ? { projectTools } : {}), ...(agentTools ? { agentTools, agent: true } : {})
        })
      })
      cleanups.push(prepared.cleanup)
      if (!current()) return
      if (turn.mode === 'agent' && agentTools && !prepared.mcpServers.some((s) => s.name === AGENT_TOOLS_SERVER)) {
        throw new Error('Required aide_agent MCP server is unavailable.')
      }
      if (prepared.snapshotFailed && prepared.snapshotError) {
        publish(repo.addChatActivity(turn.messageId, { kind: 'progress', text: `Built-in project tools unavailable for this chat turn: ${prepared.snapshotError}`, ts: Date.now() }))
      }
      const mcpMessage = mcpRunMessage({ servers: prepared.mcpServers, skipped: prepared.mcpSkipped, agentAllowed: prepared.mcpAgentAllowed })
      if (mcpMessage) publish(repo.addChatActivity(turn.messageId, { kind: 'progress', text: mcpMessage, ts: Date.now() }))
      const policy = resolveLaunchPolicy(agent.provider, turn.mode === 'agent' ? 'agent' : 'chat', {
        useTools: prepared.useTools, codexApps: project.settings.codexApps, webSearch: true
      })
      const projectAppend = prepared.useTools
        ? (context.isGitRepo ? undefined : WORKSPACE_RULE)
        : (projectInstructions(agent.provider, context, project.path) || undefined)
      const systemAppend = [
        projectAppend,
        ...(!context.isGitRepo && !projectAppend?.includes(WORKSPACE_RULE) ? [WORKSPACE_RULE] : []),
        ...(turn.checkpoint ? [`Authorized checkpoint scope (do not expand): ${JSON.stringify(turn.checkpoint.coverage)}`] : [])
      ].filter(Boolean).join('\n') || undefined
      const approvals = repo.listChatApprovals(project.id)
      const decisions = approvals.filter((a) => !['pending', 'approved', 'running'].includes(a.status))
      const recentDecisions = decisions.slice(-20)
      const triggeringDecision = decisions.find((a) => a.id === turn.meta.approvalId)
      if (triggeringDecision && !recentDecisions.includes(triggeringDecision)) recentDecisions.unshift(triggeringDecision)
      const prompt = buildChatPrompt(project, repo.listTasks(project.id), allMessages, guidance, {
        tools: prepared.useTools, mode: turn.mode, source: turn.meta.source, agentTools: !!agentTools,
        ...(turn.meta.source !== 'user' ? { trigger: turn.content } : {}),
        pendingApprovals: approvals.filter((a) => ['pending', 'approved', 'running'].includes(a.status)),
        recentDecisions,
        actions: repo.getChatMessage(turn.messageId)?.actions ?? [],
        currentAttachments: currentAtts.map((a) => a.path)
      })
      if (turn.mode === 'agent') authorize()
      turn.process = getAdapter(agent.provider).run({
        ...(prepared.mcpServers.length ? { mcpServers: prepared.mcpServers } : {}),
        ...(prepared.mcpAgentAllowed.length ? { agentAllowedMcp: prepared.mcpAgentAllowed } : {}),
        cwd: project.path, model: agent.model, prompt, profile: policy.profile, codexApps: policy.codexApps,
        ...(policy.effort ? { effort: policy.effort } : {}), ...(guard ? { guard } : {}),
        ...(systemAppend ? { systemAppend } : {}), ...(policy.skipProjectDocs ? { skipProjectDocs: true } : {}),
        ...(currentImages.length ? { images: currentImages } : {}), ...(readable.length ? { readablePaths: readable } : {}),
        readOnly: policy.readOnly, webSearch: policy.webSearch, jsonSchema: CHAT_RESPONSE_SCHEMA
      }, (event) => {
        if (!current()) return
        const activity = activityForEvent(event)
        if (!activity || activity.text === lastActivity) return
        lastActivity = activity.text
        publish(repo.addChatActivity(turn.messageId, { ...activity, ts: Date.now() }))
      })
      result = await turn.process.result
      turn.process = undefined
      turn.lease?.revoke()
      await turn.bridge?.drain()
      if (!current()) return
      if (result.cancelled) { turn.stopping = 'user'; return }
      const fallbackFailure = result.isError ? classifyFallbackFailure(result) : null
      if (!fallbackFailure) break
      const quota = await cachedQuotaExhausted()
      if (!current()) return
      const now = Date.now()
      recordFallbackFailure(exhausted, fallbackFailure, agent, result, quota, now)
      const pick = ++switches > chain.length * 3 ? null : nextFallbackIndex(chain, exhausted, idx, now)
      if (!pick) break
      const alt = chain[pick.index]
      const text = pick.wrapped
        ? `${label(agent)} ${fallbackFailure.reason} - ${label(alt)} usage limit has reset, switching back`
        : `${label(agent)} ${fallbackFailure.reason} - switching to ${label(alt)}`
      publish(repo.addChatActivity(turn.messageId, { kind: 'progress', text, ts: Date.now() }))
      idx = pick.index
    }
    if (result.isError || result.exitCode !== 0) {
      throw new Error(result.errorMessage || 'The chat agent failed. Check the CLI login and project model settings.')
    }
    let value = result.structured
    if (value == null) {
      try { value = JSON.parse(result.finalText) } catch { /* validation provides a visible error */ }
    }
    response = validateChatResponse(value, turn.mode, { responseTasks: turn.mode === 'agent' && !agentToolsAttached })
  } catch (error) {
    failure = error
  } finally {
    if (timer) clearTimeout(timer)
    turn.finalizing = true
    turn.lease?.revoke()
    // Authorized mutations must finish recording their outcome while the message is still running.
    try { await turn.bridge?.close() } catch (error) { warning(`Agent bridge cleanup failed: ${error}`) }
    if (turn.checkpoint) {
      try {
        const diff = await diffSinceCheckpoint(turn.checkpoint, { messageId: turn.messageId })
        publish(repo.getChatMessage(turn.messageId))
        for (const text of diff.warnings) warning(text)
      } catch (error) {
        response = undefined
        failure = error
        try { repo.setChatTurnCheckpoints(turn.messageId, []) } catch (error) { warning(`Could not invalidate checkpoints: ${error}`) }
        warning(`Could not determine turn changes: ${error}`)
      }
    }
    for (const cleanup of cleanups.reverse()) {
      try { cleanup() } catch (error) { warning(`Chat cleanup failed: ${error}`) }
    }
    try {
      const text = checkWorkspaceGit()
      if (text) warning(text)
    } catch (error) { warning(`Workspace check failed: ${error}`) }
    try {
      if (turn.stopping) publish(repo.endChatTurn(turn.messageId, turn.stopping === 'timeout' ? 'failed' : 'cancelled',
        turn.stopping === 'timeout' ? 'Agent turn timed out after 30 minutes.' : 'Stopped by you.'))
      else if (response) {
        const completed = repo.completeChatTurn(turn.messageId, response.reply, response.tasks,
          inherited.length ? (task) => copyAttachments(task.id, inherited) : undefined)
        for (const taskId of completed?.createdTaskIds ?? []) watchChatTask(turn.messageId, taskId)
        publish(completed)
      }
      else publish(repo.endChatTurn(turn.messageId, 'failed', String(failure instanceof Error ? failure.message : failure).slice(0, 4000)))
    } catch (error) {
      publish(repo.endChatTurn(turn.messageId, 'failed', String(error instanceof Error ? error.message : error).slice(0, 4000)))
    } finally {
      try {
        const updatedConversation = repo.getChatConversation(turn.conversationId)
        if (updatedConversation) emit.chatConversationChanged(updatedConversation)
      } catch { /* best effort */ }
      clearChatOrigin(turn.messageId)
      if (active.get(project.id) === turn) active.delete(project.id)
    }
  }
}

function isFile(path: string): boolean {
  try { const stat = statSync(path); return stat.isFile() && stat.size > 0 } catch { return false }
}

function isDir(path: string): boolean {
  try { return existsSync(path) && statSync(path).isDirectory() } catch { return false }
}

function publish(message: ChatMessage | undefined): void {
  if (message) emit.chatChanged(message)
}

function stopTurn(turn: ActiveTurn, reason: 'user' | 'timeout'): void {
  if (turn.stopping) return
  turn.stopping = reason
  turn.lease?.revoke()
  turn.process?.cancel()
}

export function cancelChat(projectId: string, messageId?: string): void {
  const turn = active.get(projectId)
  if (!turn || (messageId && turn.messageId !== messageId)) return
  stopTurn(turn, 'user')
}

export async function undoChatTurn(messageId: string): Promise<ChatMessage> {
  const message = repo.getChatMessage(messageId)
  if (!message) throw new ServiceError('not_found', 'Chat turn not found.')
  const projectId = message.projectId
  const assertCanRestore = () => {
    if (active.has(projectId) || repo.listChatApprovals(projectId).some((a) => a.status === 'running') ||
        repo.listTasks(projectId).some((task) => isRunning(task.id))) {
      throw new ServiceError('busy', 'Wait for the running chat or approval executor before Undo.')
    }
  }
  if (undoing.has(projectId)) throw new ServiceError('busy', 'An Undo operation is already running.')
  assertCanRestore()
  undoing.add(projectId)
  try {
    return await withChatProjectLock(projectId, async () => {
      assertCanRestore()
      const result = await restoreCheckpoint(messageId, { assertCanRestore })
      if (!result.ok) throw new ServiceError(result.reason === 'busy' || result.reason === 'running' ? 'busy' : 'conflict', result.error)
      return result.message
    })
  } finally { undoing.delete(projectId) }
}

export function cancelAllChats(): void {
  for (const projectId of active.keys()) cancelChat(projectId)
}
