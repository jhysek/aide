import { app, BrowserWindow, ipcMain, safeStorage } from 'electron'
import { IPC } from '@shared/api'
import { McpAccess } from './manager'
import { McpTokenStore } from './tokenStore'
import { McpAudit } from './audit'

let access: McpAccess | undefined
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try { if (!win.isDestroyed()) win.webContents.send(channel, payload) } catch { /* Window closed. */ }
  }
}
const IPC_ERRORS = new Set(['invalid_settings', 'invalid_port', 'secure_storage_unavailable'])

export function startMcpAccess(): void {
  const userData = app.getPath('userData')
  access = new McpAccess({
    tokens: new McpTokenStore(userData, {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      ...(process.platform === 'linux' ? { getSelectedStorageBackend: () => safeStorage.getSelectedStorageBackend() } : {}),
      encryptString: (text) => safeStorage.encryptString(text),
      decryptString: (bytes) => safeStorage.decryptString(bytes)
    }),
    audit: new McpAudit(userData),
    onStatus: (status) => broadcast(IPC.evMcpAccessStatus, status),
    version: app.getVersion()
  })
  const current = access
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    getSettings: current.getSettings,
    setSettings: (input) => current.setSettings(input),
    getStatus: current.getStatus,
    rotateToken: () => current.rotateToken(),
    getAudit: current.getAudit
  }
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`mcpAccess.${name}`, async (_event, ...args) => {
      try { return await handler(...args) } catch (error) {
        // Never serialize raw errors (paths, keychain details) to Electron's IPC logger.
        throw Error(error instanceof Error && IPC_ERRORS.has(error.message) ? error.message : 'mcp_access_failed')
      }
    })
  }
  void access.init().catch(() => {})
}
export function stopMcpAccess(): void { void access?.shutdown().catch(() => {}) }
