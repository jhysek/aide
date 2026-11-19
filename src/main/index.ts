import { refreshCatalog } from './openrouter/catalog'
import { reconcile } from './openrouter/ledger'
import { openRouterGateway } from './openrouter/gateway'
import { startRemoteAccess, stopRemoteAccess } from './remote/relay'
import { join } from 'node:path'
import { configureMcpStorage } from './mcp/registry'
import { configureMcpOAuth, getMcpOAuth } from './mcp/oauth'
import { app, BrowserWindow, safeStorage, shell } from 'electron'
import { initAttachments } from './attachments'
import { configureSubscriptions } from './subscriptions/store'
import { initDb } from './db'
import { loadShellPath } from './env'
import { registerIpc } from './ipc'
import { recoverStaleChatTurns, recoverStaleRuns } from './repo'
import { cancelAllChats } from './chat/service'
import { cancelAll } from './orchestration/pipeline'
import { stopKeepAwake } from './sleepGuard'
import { stopKeepAwake as stopUserKeepAwake } from './power/keepAwake'
import { killAllTerminals } from './terminal/ptyManager'

// main is bundled to out/main/index.js, so resources/ is two levels up
const iconPath = join(__dirname, '../../resources/icon.png')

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

app.whenReady().then(() => {
  if (process.platform === 'darwin') app.dock?.setIcon(iconPath)
  loadShellPath()
  initDb(app.getPath('userData'))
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
  registerIpc()
  void refreshCatalog()
  void reconcile()
  setInterval(() => { void reconcile() }, 60_000).unref()
  startRemoteAccess()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  void openRouterGateway.close()
  getMcpOAuth().cancelAll()
  stopRemoteAccess()
  cancelAllChats()
  cancelAll()
  stopKeepAwake()
  stopUserKeepAwake()
  killAllTerminals()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
