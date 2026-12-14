import { refreshCatalog } from './openrouter/catalog'
import { reconcile } from './openrouter/ledger'
import { openRouterClient } from './openrouter/client'
import { startRemoteAccess, stopRemoteAccess } from './remote/relay'
import { startMcpAccess, stopMcpAccess } from './mcpServer'
import { join } from 'node:path'
import { configureMcpStorage } from './mcp/registry'
import { configureMcpOAuth, getMcpOAuth } from './mcp/oauth'
import { app, BrowserWindow, safeStorage, shell } from 'electron'
import { initAttachments } from './attachments'
import { configureSubscriptions } from './subscriptions/store'
import { getDb, initDb } from './db'
import { applyPendingRestore, configureBackup, sweepBackupLeftovers } from './backup'
import { loadShellPath } from './env'
import { registerIpc } from './ipc'
import { recoverStaleChatTurns, recoverStaleRuns } from './repo'
import { cancelAllChats, configureChatRuntime } from './chat/service'
import { recoverApprovals } from './chat/approvals'
import { cancelAllGrills } from './services/grill'
import { pruneCheckpoints } from './chat/checkpoint'
import { ChatScheduler, recoverScheduledTurns, settleScheduledTurn } from './chat/scheduler'
import { notifyChatAgentUnavailable, notifyChatBudget, notifyChatResult, notifyChatUser, startChatNotifications, stopChatNotifications } from './chat/notifications'
import { stopNewOperations, operationsStopping } from './services/operationContext'
import { cancelAll } from './orchestration/pipeline'
import { stopKeepAwake } from './sleepGuard'
import { stopKeepAwake as stopUserKeepAwake } from './power/keepAwake'
import { killAllTerminals } from './terminal/ptyManager'
import { cancelAllShells } from './chat/shell'

// main is bundled to out/main/index.js, so resources/ is two levels up
const iconPath = join(__dirname, '../../resources/icon.png')
const chatScheduler = new ChatScheduler({ notifyBudget: notifyChatBudget, notifyAgentUnavailable: notifyChatAgentUnavailable })

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    icon: iconPath,
    backgroundColor: '#15151c',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    vibrancy: 'under-window',
    visualEffectState: 'active',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    }
  })

  win.on('closed', () => getMcpOAuth().cancelAll())
  win.once('ready-to-show', () => win.show())
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.setName('aide')

// Dev affordances: an isolated data dir and a DevTools port for automated checks.
if (process.env.AIDE_USER_DATA) app.setPath('userData', process.env.AIDE_USER_DATA)
if (process.env.AIDE_DEBUG_PORT) app.commandLine.appendSwitch('remote-debugging-port', process.env.AIDE_DEBUG_PORT)

app.whenReady().then(async () => {
  if (process.platform === 'darwin') app.dock?.setIcon(iconPath)
  loadShellPath()
  // A confirmed restore swaps the staged backup in before the database is opened.
  applyPendingRestore(app.getPath('userData'))
  sweepBackupLeftovers(app.getPath('userData'))
  initDb(app.getPath('userData'))
  configureBackup({
    userDataDir: app.getPath('userData'),
    appVersion: app.getVersion(),
    client: () => getDb().$client,
    // Same guard as the relay IdentityStore: no keychain, or Linux's plaintext backend, means the
    // restored identity can't be trusted on this machine.
    decrypt: (data) => {
      if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
        throw Error('secure_storage_unavailable')
      }
      return safeStorage.decryptString(data)
    }
  })
  configureMcpStorage({
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    ...(process.platform === 'linux' ? { getSelectedStorageBackend: () => safeStorage.getSelectedStorageBackend() } : {}),
    encryptString: (value) => safeStorage.encryptString(value),
    decryptString: (value) => safeStorage.decryptString(value)
  })
  configureMcpOAuth({ fetch: (...args) => fetch(...args), openExternal: (url) => shell.openExternal(url) })
  initAttachments(join(app.getPath('userData'), 'attachments'))
  configureSubscriptions(join(app.getPath('userData'), 'subscriptions'))
  recoverStaleRuns()
  recoverStaleChatTurns()
  recoverScheduledTurns()
  recoverApprovals()
  const pruned = await pruneCheckpoints()
  if (pruned.errors.length) console.error('Chat checkpoint pruning failed', pruned.errors)
  if (operationsStopping()) return
  registerIpc()
  void refreshCatalog()
  void reconcile()
  setInterval(() => { void reconcile() }, 60_000).unref()
  startRemoteAccess()
  startMcpAccess()
  createWindow()
  startChatNotifications(() => {
    if (!BrowserWindow.getAllWindows().length) createWindow()
    return BrowserWindow.getAllWindows()[0]
  })
  configureChatRuntime({
    notify: notifyChatUser,
    settled: (message) => {
      if (operationsStopping()) return
      settleScheduledTurn(message)
      notifyChatResult(message)
    }
  })
  chatScheduler.start()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

let quitCleanup: Promise<void> | undefined
let quitCleanupComplete = false
app.on('before-quit', (event) => {
  if (quitCleanupComplete) return
  event.preventDefault()
  if (quitCleanup) return
  stopNewOperations()
  chatScheduler.stop()
  stopChatNotifications()
  getMcpOAuth().cancelAll()
  stopRemoteAccess()
  stopMcpAccess()
  cancelAllChats()
  cancelAll()
  stopKeepAwake()
  stopUserKeepAwake()
  killAllTerminals()
  quitCleanup = Promise.all([cancelAllGrills(), cancelAllShells(), openRouterClient.close()]).then(() => {
    quitCleanupComplete = true
    app.quit()
  })
  void quitCleanup.catch((error) => console.error('Quit cleanup failed', error))
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
