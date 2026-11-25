import { BrowserWindow, Notification, type WebContents } from 'electron'
import type { ChatApproval, ChatMessage } from '@shared/types'
import { emit, subscribe } from '../events'
import * as repo from '../repo'
import { readChatState, writeChatState } from './state'
import { operationsStopping } from '../services/operationContext'

const views = new Map<number, { projectId: string; conversationId?: string | null }>()
const tracked = new WeakSet<WebContents>()
let unsubscribe: (() => void) | undefined
let activateWindow: (() => BrowserWindow | undefined) | undefined

export function setChatViewState(sender: WebContents, projectId: string | null, conversationId?: string | null): void {
  if (projectId !== null && (typeof projectId !== 'string' || !projectId.trim())) throw new Error('Invalid chat view state')
  if (conversationId !== undefined && conversationId !== null && (typeof conversationId !== 'string' || !conversationId.trim())) {
    throw new Error('Invalid chat view state')
  }
  const win = BrowserWindow.fromWebContents(sender)
  if (!win || win.isDestroyed()) return
  if (projectId !== null) repo.getProject(projectId)
  if (!tracked.has(sender)) {
    tracked.add(sender)
    win.on('blur', () => views.delete(sender.id))
    sender.on('destroyed', () => views.delete(sender.id))
    sender.on('did-start-navigation', () => views.delete(sender.id))
  }
  if (projectId === null || !win.isFocused() || !win.isVisible()) views.delete(sender.id)
  else views.set(sender.id, { projectId, ...(conversationId !== undefined ? { conversationId } : {}) })
}

function watching(projectId: string, conversationId?: string): boolean {
  const win = BrowserWindow.getFocusedWindow()
  if (!win || win.isDestroyed() || !win.isFocused() || !win.isVisible()) return false
  const view = views.get(win.webContents.id)
  if (!view || view.projectId !== projectId) return false
  return !view.conversationId || !conversationId || view.conversationId === conversationId
}

function deliver(projectId: string, body: string, opts?: { conversationId?: string; approvalId?: string }): boolean {
  if (operationsStopping() || !Notification.isSupported()) return false
  try {
    const notification = new Notification({ title: `aIDE — ${repo.getProject(projectId).name}`, body: body.slice(0, 1000) })
    notification.on('click', () => {
      if (operationsStopping()) return
      const win = activateWindow?.() ?? BrowserWindow.getAllWindows().find((window) => !window.isDestroyed())
      if (!win) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      emit.openChat({
        projectId,
        ...(opts?.conversationId ? { conversationId: opts.conversationId } : {}),
        ...(opts?.approvalId ? { approvalId: opts.approvalId } : {})
      })
    })
    // Denied OS permissions can fail asynchronously. Keep the durable result in chat.
    notification.on('failed', () => {})
    notification.show()
    return true
  } catch { return false }
}

function once(key: string, projectId: string, body: string, opts?: { conversationId?: string; approvalId?: string }, suppress = false): boolean {
  if (operationsStopping() || readChatState(`notification:${key}`) !== undefined) return false
  writeChatState(`notification:${key}`, Date.now())
  return !suppress && deliver(projectId, body, opts)
}

export function notifyChatResult(message: ChatMessage): boolean {
  if (message.role !== 'assistant' || message.source === 'user' || message.status === 'running') return false
  return once(
    `result:${message.id}`,
    message.projectId,
    message.content || message.error || `Chat ${message.status}`,
    message.conversationId ? { conversationId: message.conversationId } : undefined,
    watching(message.projectId, message.conversationId)
  )
}

export function notifyChatApproval(approval: ChatApproval): boolean {
  if (approval.status !== 'pending') return false
  return once(
    `approval:${approval.id}`,
    approval.projectId,
    `Approval required: ${approval.title}`,
    {
      ...(approval.conversationId ? { conversationId: approval.conversationId } : {}),
      approvalId: approval.id
    }
  )
}

export function notifyChatUser(projectId: string, message: string): boolean {
  if (operationsStopping()) return false
  const key = `notifyUser:${projectId}`
  const last = readChatState<number>(key)
  if (last !== undefined && Date.now() - last < 60_000) return false
  writeChatState(key, Date.now())
  return deliver(projectId, message)
}

export function notifyChatBudget(projectId: string): void {
  deliver(projectId, 'Autonomous chat budget reached. Automatic runs will resume when the budget becomes available.')
}

export function notifyChatAgentUnavailable(projectId: string, reason: string): void {
  deliver(projectId, `Agent mode paused: no configured agent is installed or available. Watch and scheduled Agent runs are skipped until one is. ${reason.slice(0, 300)}`)
}

export function startChatNotifications(activate: () => BrowserWindow | undefined): void {
  if (unsubscribe || operationsStopping()) return
  activateWindow = activate
  unsubscribe = subscribe((event) => {
    if (event.type === 'chatApprovalChanged') notifyChatApproval(event.payload)
  })
  for (const project of repo.listProjects()) for (const approval of repo.listChatApprovals(project.id)) notifyChatApproval(approval)
}

export function stopChatNotifications(): void {
  unsubscribe?.()
  unsubscribe = undefined
  activateWindow = undefined
  views.clear()
}
