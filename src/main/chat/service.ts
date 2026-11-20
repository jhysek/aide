import { resolveMcpForRun, mcpRunMessage } from '../mcp/inject'
import { ServiceError } from '../services/errors'
import { checkpointOperation } from '../services/operationContext'
import type { AgentEvent, ChatActivity, ChatMessage, ChatSnapshot, Project } from '@shared/types'
import type { AgentProcess, AgentResult } from '../agents/types'
import type { AgentConfig } from '@shared/types'
import { getAdapter } from '../agents/registry'
import { classifyFallbackFailure, exhaustionKey, fallbackChain, isExhausted, modelExhaustionKey } from '../agents/fallback'
import { resolveWorkers } from '../agents/workers'
import { canUseOpenRouterModel, openRouterFallbacks } from '../openrouter/catalog'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { loadProjectContext, projectInstructions } from '../orchestration/context'
import { prepareEffectiveContext, resolveLaunchPolicy } from '../orchestration/runContext'
import * as repo from '../repo'
import { emit } from '../events'
import { buildChatPrompt, CHAT_RESPONSE_SCHEMA, validateChatResponse } from './prompt'
import { WORKSPACE_RULE, watchWorkspaceGit } from '../orchestration/workspace'
import { buildProjectToolsContext, projectToolsEnabled, writeProjectToolsContext } from '../projectTools/snapshot'
import { projectToolsScript } from '../projectTools/script'

interface ActiveTurn {
  messageId: string
  process?: AgentProcess
}
const active = new Map<string, ActiveTurn>()

export function chatHistory(projectId: string): ChatSnapshot {
  repo.getProject(projectId)
  return { messages: repo.listChatMessages(projectId), activeMessageId: active.get(projectId)?.messageId ?? null }
}

export function clearChat(projectId: string): ChatSnapshot {
  repo.getProject(projectId)
  if (active.has(projectId)) throw new ServiceError('busy', 'Stop the running reply before clearing chat history.')
  repo.clearChatMessages(projectId)
  emit.chatCleared(projectId)
  return { messages: [], activeMessageId: null }
}

/** Reserve synchronously; return acceptance before context loading or CLI execution. */
export function sendChat(projectId: string, content: string): ChatSnapshot {
  if (typeof content !== 'string' || !content.trim()) throw new ServiceError('invalid_request', 'Enter a message to send.')
  if (content.length > 32_000) throw new ServiceError('invalid_request', 'Messages must be at most 32,000 characters.')
  const project = repo.getProject(projectId)
  if (active.has(projectId)) throw new ServiceError('busy', 'This project already has a running chat. Stop it or wait for the reply.')
  const turn: ActiveTurn = { messageId: '' }
  active.set(projectId, turn)
  try {
    const messages = repo.recordChatTurn(projectId, content.trim(), project.settings.chatAgent ?? project.settings.agents.orchestrator)
    turn.messageId = messages[1].id
    checkpointOperation({ projectId, messageId: turn.messageId })
    for (const message of messages) emit.chatChanged(message)
    setImmediate(() => { void execute(project, turn) })
    return { messages, activeMessageId: turn.messageId }
  } catch (error) {
    active.delete(projectId)
    throw error
  }
}

function activityForEvent(event: AgentEvent): Omit<ChatActivity, 'ts'> | null {
  switch (event.type) {
    case 'tool':
      if (event.name === 'StructuredOutput' || event.name === 'finish') return null
      return { kind: 'tool', text: `${event.name}${event.input ? `: ${event.input.slice(0, 400)}` : ''}` }
    case 'tool_result': return { kind: event.isError ? 'error' : 'progress', text: event.isError ? 'Tool reported an error' : 'Tool finished' }
    case 'session': return { kind: 'progress', text: 'Reading project context…' }
    case 'thinking': case 'text': return { kind: 'progress', text: 'Preparing reply…' }
    // Final JSON, commentary and tool output are never interpreted as actions or extra replies.
    default: return null
  }
}

async function execute(project: Project, turn: ActiveTurn): Promise<void> {
  const current = () => active.get(project.id) === turn
  let lastActivity = ''
  let checkWorkspaceGit = () => null as string | null
  let cleanupTools: (() => void) | null = null
  try {
    if (!current()) return
    const context = await loadProjectContext(project.path)
    if (!current()) return
    const primary = project.settings.chatAgent ?? project.settings.agents.orchestrator
    const guidance = [...(context.agentsMd !== null ? ['AGENTS.md'] : []), ...(context.claudeMd !== null ? ['CLAUDE.md'] : []), ...(isDir(join(project.path, 'docs')) ? ['docs/'] : [])]
    const orReq = { structuredOutput: true, imageInput: false }
    const chain = fallbackChain(primary, 'orchestrator', (tier) => openRouterFallbacks(tier, orReq), {
      workers: resolveWorkers(project.settings.agents.workers),
      canUseOpenRouter: (model) => canUseOpenRouterModel(model, { structuredOutput: true })
    })
    const exhausted = new Set<string>()
    const label = (a: AgentConfig) => a.label ?? a.model
    let idx = 0
    let result: AgentResult
    for (;;) {
      const agent = chain[idx]
      cleanupTools?.()
      cleanupTools = null
      const prepared = await prepareEffectiveContext({
        provider: agent.provider,
        wantProjectTools: projectToolsEnabled(project),
        getScript: () => projectToolsScript(),
        createSnapshot: async () => {
          const snapshot = await buildProjectToolsContext(project, { cwd: project.path, currentRepo: context.isGitRepo ? '.' : null })
          const written = writeProjectToolsContext(snapshot)
          return { snapshot, file: written.file, cleanup: written.cleanup }
        },
        resolveMcp: (projectTools) =>
          resolveMcpForRun({ projectId: project.id, readOnly: true, provider: agent.provider, ...(projectTools ? { projectTools } : {}) })
      })
      cleanupTools = prepared.cleanup
      if (!current()) return
      if (prepared.snapshotFailed && prepared.snapshotError) {
        publish(repo.addChatActivity(turn.messageId, { kind: 'progress', text: `Built-in project tools unavailable for this chat turn: ${prepared.snapshotError}`, ts: Date.now() }))
      }
      const mcpMessage = mcpRunMessage({ servers: prepared.mcpServers, skipped: prepared.mcpSkipped })
      if (mcpMessage) publish(repo.addChatActivity(turn.messageId, { kind: 'progress', text: mcpMessage, ts: Date.now() }))

      const policy = resolveLaunchPolicy(agent.provider, 'chat', {
        useTools: prepared.useTools,
        codexApps: project.settings.codexApps,
        webSearch: true
      })
      // When built-in project tools are unavailable (snapshot failure, missing script, gemini, or projectTools=false),
      // restore usable inline/native project context instead of suppressing project docs.
      const skipProjectDocs = policy.skipProjectDocs
      const systemAppend = prepared.useTools
        ? (context.isGitRepo ? undefined : WORKSPACE_RULE)
        : (projectInstructions(agent.provider, context, project.path) || undefined)
      const prompt = buildChatPrompt(project, repo.listTasks(project.id), repo.listChatMessages(project.id), guidance, { tools: prepared.useTools })

      if (idx === 0) checkWorkspaceGit = watchWorkspaceGit(project.path)
      turn.process = getAdapter(agent.provider).run({
        ...(prepared.mcpServers.length ? { mcpServers: prepared.mcpServers } : {}),
        cwd: project.path,
        model: agent.model,
        prompt,
        profile: policy.profile,
        codexApps: policy.codexApps,
        ...(policy.effort ? { effort: policy.effort } : {}),
        ...(systemAppend ? { systemAppend } : {}),
        ...(skipProjectDocs ? { skipProjectDocs } : {}),
        readOnly: true,
        webSearch: true,
        jsonSchema: CHAT_RESPONSE_SCHEMA
      }, (event) => {
        if (!current()) return
        const activity = activityForEvent(event)
        if (!activity || activity.text === lastActivity) return
        lastActivity = activity.text
        publish(repo.addChatActivity(turn.messageId, { ...activity, ts: Date.now() }))
      })
      result = await turn.process.result
      if (!current()) return
      const failure = result.isError ? classifyFallbackFailure(result) : null
      if (!failure) break
      exhausted.add(failure.scope === 'model' ? modelExhaustionKey(agent) : exhaustionKey(agent))
      let n = idx + 1
      while (n < chain.length && isExhausted(exhausted, chain[n])) n++
      if (n >= chain.length) break
      publish(repo.addChatActivity(turn.messageId, { kind: 'progress', text: `${label(agent)} ${failure.reason} - switching to ${label(chain[n])}`, ts: Date.now() }))
      idx = n
    }
    if (result.cancelled) {
      publish(repo.endChatTurn(turn.messageId, 'cancelled', 'Stopped by you.'))
    } else if (result.isError || result.exitCode !== 0) {
      throw new Error(result.errorMessage || 'The chat agent failed. Check the CLI login and project model settings.')
    } else {
      let value = result.structured
      if (value == null) {
        try { value = JSON.parse(result.finalText) } catch { /* validation provides a visible error */ }
      }
      const response = validateChatResponse(value)
      publish(repo.completeChatTurn(turn.messageId, response.reply, response.tasks))
    }
  } catch (error) {
    if (current()) publish(repo.endChatTurn(turn.messageId, 'failed', String(error instanceof Error ? error.message : error).slice(0, 4000)))
  } finally {
    cleanupTools?.()
    const warning = checkWorkspaceGit()
    if (warning) publish(repo.addChatActivity(turn.messageId, { kind: 'error', text: warning, ts: Date.now() }, true))
    if (current()) active.delete(project.id)
  }
}

function isDir(path: string): boolean {
  try { return existsSync(path) && statSync(path).isDirectory() } catch { return false }
}

function publish(message: ChatMessage | undefined): void {
  if (message) emit.chatChanged(message)
}

export function cancelChat(projectId: string, messageId?: string): void {
  const turn = active.get(projectId)
  if (!turn || (messageId && turn.messageId !== messageId)) return
  // Invalidate callbacks before killing the process or touching persistence.
  active.delete(projectId)
  try { turn.process?.cancel() } finally {
    publish(repo.endChatTurn(turn.messageId, 'cancelled', 'Stopped by you.'))
  }
}

export function cancelAllChats(): void {
  for (const projectId of active.keys()) cancelChat(projectId)
}
