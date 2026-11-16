import { app, BrowserWindow, ipcMain, net, powerMonitor, safeStorage } from 'electron'
import WebSocket from 'ws'
import { IPC } from '@shared/api'
import { RemoteAccess } from './connection'
import { IdentityStore } from './identity'

let access: RemoteAccess | undefined
let networkPoll: ReturnType<typeof setInterval> | undefined
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try { if (!win.isDestroyed()) win.webContents.send(channel, payload) } catch { /* Window closed. */ }
  }
}
export function startRemoteAccess(): void {
  access = new RemoteAccess(new IdentityStore(app.getPath('userData'), {
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    ...(process.platform === 'linux' ? { getSelectedStorageBackend: () => safeStorage.getSelectedStorageBackend() } : {}),
    encryptString: (text) => safeStorage.encryptString(text),
    decryptString: (bytes) => safeStorage.decryptString(bytes)
  }), WebSocket, {
    status: (value) => broadcast(IPC.evRemoteAccessStatus, value),
    pairing: (value) => broadcast(IPC.evRemoteAccessPairing, value),
    devices: (value) => broadcast(IPC.evRemoteAccessDevices, value)
  })
  const handlers = {
    getSettings: access.getSettings, setSettings: access.setSettings.bind(access), getStatus: access.getStatus,
    retry: access.retry, startPairing: access.startPairing, cancelPairing: access.cancelPairing,
    listDevices: access.listDevices, renameDevice: access.renameDevice, removeDevice: access.removeDevice,
    resetIdentity: access.resetIdentity.bind(access)
  }
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`remoteAccess.${name}`, async (_event, ...args) => {
      try { return await (handler as (...args: unknown[]) => unknown)(...args) }
      catch (error) {
        // Never serialize raw crypto, sodium, QR library or network errors to Electron's IPC logger.
        throw Error(error instanceof Error && error.message === 'invalid_url' ? 'invalid_url' : 'remote_access_failed')
      }
    })
  }
  powerMonitor.on('suspend', () => access?.suspend())
  powerMonitor.on('resume', () => access?.wake())
  powerMonitor.on('unlock-screen', () => access?.wake())
  let online = net.isOnline()
  networkPoll = setInterval(() => {
    try {
      const next = net.isOnline()
      if (next && !online) access?.networkRestored()
      online = next
    } catch { /* Poll again after transient system errors. */ }
  }, 5000)
  void access.init().catch(() => {})
}
export function stopRemoteAccess(): void { clearInterval(networkPoll); access?.shutdown() }
