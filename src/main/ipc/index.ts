import { connection, saveKey, removeKey, testConnection as testOpenRouter, onOpenRouterChanged } from '../openrouter/settings'
import { budget, setBudget } from '../openrouter/ledger'
import { refreshCatalog, cachedModels, enabledModelIds, setEnabledModels, modelTiers, fallbackEnabled, setFallbackEnabled } from '../openrouter/catalog'
import { listModels } from '../agents/registry'
import { listServerViews, saveServer, deleteServer, setSecret } from '../mcp/registry'
import { getMcpOAuth } from '../mcp/oauth'
import { testConnection } from '../mcp/test'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { backupPath, cancelRestore, createBackup, defaultBackupName, inspectAndStage, requestRestore } from '../backup'
import { IPC } from '@shared/api'
import type { GrillRequest } from '@shared/grill'
import { projects, createFromPath } from '../services/projects'
import { repos } from '../services/repos'
import { saveTaskSpec, tasks } from '../services/tasks'
import { documents } from '../services/documents'
import { chat } from '../services/chat'
import * as grill from '../services/grill'
import { setChatViewState } from '../chat/notifications'
import { models, usage } from '../services/system'
import { getKeepAwake, setKeepAwake as setKeepAwakeService, setKeepAwakeUntilFinished } from '../power/keepAwake'
import { ensureTerminal, killTerminal, resizeTerminal, writeTerminal } from '../terminal/ptyManager'
import { registerWindowSink } from './windowSink'
import { authorizeOperation } from '../services/operationContext'
import { addAccount, listAccounts, loginAccount, onSubscriptionsChanged, removeAccount, renameAccount, setActiveAccount } from '../subscriptions/service'
import { getGlobalRoleDefaults, getGlobalWorkers, getMigratedOpenRouterModels, onRoleDefaultsChanged, onWorkersChanged, setGlobalRoleDefaults, setGlobalWorkers } from '../agents/workers'

export function registerIpc(): void {
  registerWindowSink()
  const handle = (channel: string, fn: (...args: any[]) => unknown) =>
    ipcMain.handle(channel, (_e, ...args) => { authorizeOperation(); return fn(...args) })
  // Desktop-only handlers and notifications. They never enter remote operations/events.
  handle(IPC.openrouterConnection, connection)
  handle(IPC.openrouterSaveKey, (input) => { const view = saveKey(input); void refreshCatalog(true); return view })
  handle(IPC.openrouterRemoveKey, removeKey)
  handle(IPC.openrouterTest, async () => { await testOpenRouter(); await refreshCatalog(true); return connection() })
  handle(IPC.openrouterBudget, () => budget())
  handle(IPC.openrouterSetBudget, setBudget)
  handle(IPC.openrouterRefreshModels, async () => { await refreshCatalog(true); return listModels() })
  handle(IPC.openrouterCatalog, () => ({ models: cachedModels(), enabled: enabledModelIds(), tiers: modelTiers(), fallback: fallbackEnabled(), migratedModels: getMigratedOpenRouterModels() }))
  handle(IPC.openrouterSetEnabledModels, setEnabledModels)
  handle(IPC.openrouterSetFallbackEnabled, setFallbackEnabled)
  onOpenRouterChanged(() => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC.evOpenrouterChanged)
    }
  })
  handle(IPC.subscriptionsList, listAccounts)
  handle(IPC.subscriptionsAdd, addAccount)
  handle(IPC.subscriptionsLogin, loginAccount)
  handle(IPC.subscriptionsRemove, removeAccount)
  handle(IPC.subscriptionsSetActive, setActiveAccount)
  handle(IPC.subscriptionsRename, renameAccount)
  onSubscriptionsChanged(() => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC.evSubscriptionsChanged)
    }
  })
  handle(IPC.backupCreate, async () => {
    const win = BrowserWindow.getFocusedWindow()
    const options: Electron.SaveDialogOptions = {
      title: 'Save aIDE backup',
      defaultPath: join(app.getPath('documents'), defaultBackupName()),
      filters: [{ name: 'aIDE backup', extensions: ['gz', 'tgz'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation']
    }
    const res = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    if (res.canceled || !res.filePath) return null
    const dest = backupPath(res.filePath)
    // The dialog only confirmed overwriting the name it returned; ask again for the normalized one.
    if (dest !== res.filePath && existsSync(dest)) {
      const confirm: Electron.MessageBoxOptions = {
        type: 'warning',
        buttons: ['Replace', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: `"${basename(dest)}" already exists. Replace it?`,
        detail: 'The existing backup file will be overwritten.'
      }
      const answer = win ? await dialog.showMessageBox(win, confirm) : await dialog.showMessageBox(confirm)
      if (answer.response !== 0) return null
    }
    return createBackup(dest)
  })
  handle(IPC.backupPickRestore, async () => {
    const win = BrowserWindow.getFocusedWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Restore aIDE backup',
      properties: ['openFile'],
      filters: [{ name: 'aIDE backup', extensions: ['gz', 'tgz'] }]
    }
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return res.canceled || !res.filePaths[0] ? null : inspectAndStage(res.filePaths[0])
  })
  handle(IPC.backupApplyRestore, (stagingId: string) => {
    requestRestore(stagingId)
    // Reply first; the before-quit handler stops agents, terminals and chats, then the swap runs at startup.
    setImmediate(() => { app.relaunch(); app.quit() })
  })
  handle(IPC.backupCancelRestore, (stagingId: string) => cancelRestore(stagingId))
  handle(IPC.backupDataPath, () => app.getPath('userData'))
  handle(IPC.workersGet, getGlobalWorkers)
  handle(IPC.workersSet, setGlobalWorkers)
  onWorkersChanged((workers) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC.evWorkersChanged, workers)
    }
  })
  handle(IPC.roleDefaultsGet, getGlobalRoleDefaults)
  handle(IPC.roleDefaultsSet, setGlobalRoleDefaults)
  onRoleDefaultsChanged((defaults) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC.evRoleDefaultsChanged, defaults)
    }
  })
  handle(IPC.mcpList, listServerViews)
  handle(IPC.mcpSave, (config, secret) => { if (config?.id) getMcpOAuth().cancel(config.id); return saveServer(config, secret) })
  handle(IPC.mcpDelete, (id: string) => { getMcpOAuth().cancel(id); deleteServer(id) })
  handle(IPC.mcpLogin, (id: string) => getMcpOAuth().login(id))
  handle(IPC.mcpCancelLogin, (id: string) => getMcpOAuth().cancel(id))
  handle(IPC.mcpLogout, (id: string) => { getMcpOAuth().cancel(id); setSecret(id, null) })
  handle(IPC.mcpTest, (id: string) => testConnection(id))
  handle(IPC.reposList, repos.list)
  handle(IPC.reposSetHidden, repos.setHidden)
  handle(IPC.reposSetScanDepth, repos.setScanDepth)
  handle(IPC.reposRescan, repos.rescan)
  handle(IPC.reposStatus, repos.status)
  handle(IPC.reposDiff, repos.diff)
  handle(IPC.reposStage, repos.stage)
  handle(IPC.reposUnstage, repos.unstage)
  handle(IPC.reposCommit, repos.commit)
  handle(IPC.reposPush, repos.push)
  handle(IPC.reposDeploy, repos.deploy)
  handle(IPC.projectsList, projects.list)
  handle(IPC.projectsCreate, async () => {
    const win = BrowserWindow.getFocusedWindow()
    const options = { properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[], title: 'Choose project folder' }
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return res.canceled || !res.filePaths[0] ? null : createFromPath(res.filePaths[0])
  })
  handle(IPC.projectsUpdate, projects.update)
  handle(IPC.projectsRemove, projects.remove)
  handle(IPC.projectsContext, projects.context)
  handle(IPC.projectsSearchFiles, projects.searchFiles)
  handle(IPC.documentsList, documents.list)
  handle(IPC.documentsRead, documents.read)
  handle(IPC.documentsRemove, documents.remove)
  handle(IPC.documentsReveal, documents.reveal)
  handle(IPC.models, models)
  handle(IPC.usage, usage)
  handle(IPC.keepAwakeGet, () => getKeepAwake())
  handle(IPC.keepAwakeSet, (enabled: boolean) => setKeepAwakeService(enabled))
  handle(IPC.keepAwakeSetUntilFinished, (enabled: boolean) => setKeepAwakeUntilFinished(enabled))
  handle(IPC.chatConversations, chat.conversations)
  handle(IPC.chatCreateConversation, chat.createConversation)
  handle(IPC.chatDeleteConversation, chat.deleteConversation)
  handle(IPC.chatHistory, chat.history)
  handle(IPC.chatSend, chat.send)
  handle(IPC.chatAttachmentData, chat.attachmentData)
  handle(IPC.chatCancel, chat.cancel)
  handle(IPC.chatClear, chat.clear)
  handle(IPC.chatSchedules, chat.schedules)
  handle(IPC.chatAgentAvailability, chat.agentAvailability)
  handle(IPC.chatScheduleCreate, chat.createSchedule)
  handle(IPC.chatScheduleUpdate, chat.updateSchedule)
  handle(IPC.chatScheduleRemove, chat.removeSchedule)
  handle(IPC.chatScheduleRun, chat.runScheduleNow)
  handle(IPC.chatApprovals, chat.approvals)
  handle(IPC.chatApprove, chat.approve)
  handle(IPC.chatReject, chat.reject)
  handle(IPC.chatUndoTurn, chat.undoTurn)
  ipcMain.handle(IPC.chatSetViewState, (event, projectId: string | null, conversationId?: string | null) => {
    authorizeOperation()
    setChatViewState(event.sender, projectId, conversationId)
  })
  handle(IPC.grillEligible, grill.eligible)
  ipcMain.handle(IPC.grillNext, (event, input: GrillRequest) => {
    authorizeOperation()
    return grill.next(input, event.sender)
  })
  ipcMain.handle(IPC.grillCancel, (event, sessionId: string) => {
    authorizeOperation()
    return grill.cancel(sessionId, event.sender)
  })
  handle(IPC.grillSave, saveTaskSpec)
  handle(IPC.tasksList, tasks.list)
  handle(IPC.tasksCreate, tasks.create)
  handle(IPC.tasksAddAttachments, tasks.addAttachments)
  handle(IPC.tasksRemoveAttachment, tasks.removeAttachment)
  handle(IPC.tasksAttachmentData, tasks.attachmentData)
  handle(IPC.tasksUpdate, tasks.update)
  handle(IPC.tasksRemove, tasks.remove)
  handle(IPC.tasksMove, tasks.move)
  handle(IPC.tasksStart, async (...args: Parameters<typeof tasks.start>) => { await tasks.start(...args) })
  handle(IPC.tasksCancel, tasks.cancel)
  handle(IPC.tasksRequestChanges, async (...args: Parameters<typeof tasks.requestChanges>) => { await tasks.requestChanges(...args) })
  handle(IPC.tasksSteer, async (...args: Parameters<typeof tasks.steer>) => { await tasks.steer(...args) })
  handle(IPC.tasksDiffSummary, tasks.diffSummary)
  handle(IPC.tasksDiff, tasks.diff)
  handle(IPC.tasksApply, tasks.apply)
  handle(IPC.tasksConflicts, tasks.conflicts)
  handle(IPC.tasksCopyToMain, tasks.copyToMain)
  handle(IPC.tasksResolveConflicts, tasks.resolveConflicts)
  handle(IPC.tasksDiscard, tasks.discard)
  handle(IPC.tasksRuns, tasks.runs)
  handle(IPC.tasksEvents, tasks.events)
  handle(IPC.terminalEnsure, (id: string, cwd: string) => ensureTerminal(id, cwd))
  handle(IPC.terminalKill, (id: string) => killTerminal(id))
  ipcMain.on(IPC.terminalWrite, (_e, id: string, data: string) => writeTerminal(id, data))
  ipcMain.on(IPC.terminalResize, (_e, id: string, cols: number, rows: number) => resizeTerminal(id, cols, rows))
}
