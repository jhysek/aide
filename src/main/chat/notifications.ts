import { BrowserWindow, Notification, ipcMain, type WebContents } from 'electron'
import type { ChatApproval, ChatMessage } from '@shared/types'
import { emit, subscribe } from '../events'
import * as repo from '../repo'
import { readChatState, writeChatState } from './state'
import { operationsStopping } from '../services/operationContext'

/** Internal desktop endpoint, to be exposed by the T11 preload API. */
export const CHAT_VIEW_STATE_CHANNEL = 'chat:setViewState'
const views = new Map<number, string>()
const tracked = new WeakSet<WebContents>()
let unsubscribe: (() => void) | undefined
let activateWindow: (() => BrowserWindow | undefined) | undefined

export function setChatViewState(sender: WebContents, projectId: string | null): void {
  if (projectId !== null && (typeof projectId !== 'string' || !projectId)) throw new Error('Invalid chat view state')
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
  else views.set(sender.id, projectId)
}

function watching(projectId: string): boolean {
  const win = BrowserWindow.getFocusedWindow()
  return !!win && !win.isDestroyed() && win.isFocused() && win.isVisible() && views.get(win.webContents.id) === projectId
}

function deliver(projectId: string, body: string, approvalId?: string): boolean {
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
      emit.openChat({ projectId, ...(approvalId ? { approvalId } : {}) })
    })
    // Denied OS permissions can fail asynchronously. Keep the durable result in chat.
    notification.on('failed', () => {})
    notification.show()
    return true
  } catch { return false }
}

function once(key: string, projectId: string, body: string, approvalId?: string, suppress = false): boolean {
  if (operationsStopping() || readChatState(`notification:${key}`) !== undefined) return false
  writeChatState(`notification:${key}`, Date.now())
  return !suppress && deliver(projectId, body, approvalId)
}

export function notifyChatResult(message: ChatMessage): boolean {
  if (message.role !== 'assistant' || message.source === 'user' || message.status === 'running') return false
  return once(`result:${message.id}`, message.projectId, message.content || message.error || `Chat ${message.status}`, undefined, watching(message.projectId))
}

export function notifyChatApproval(approval: ChatApproval): boolean {
  if (approval.status !== 'pending') return false
  return once(`approval:${approval.id}`, approval.projectId, `Approval required: ${approval.title}`, approval.id)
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

export function startChatNotifications(activate: () => BrowserWindow | undefined): void {
  if (unsubscribe || operationsStopping()) return
  activateWindow = activate
  ipcMain.handle(CHAT_VIEW_STATE_CHANNEL, (event, projectId: string | null) => setChatViewState(event.sender, projectId))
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
  ipcMain.removeHandler(CHAT_VIEW_STATE_CHANNEL)
}
