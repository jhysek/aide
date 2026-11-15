import { BrowserWindow } from 'electron'
import { IPC } from '@shared/api'
import type { Run, RunEvent, Task } from '@shared/types'

function send(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

export const emit = {
  taskChanged: (task: Task) => send(IPC.evTaskChanged, task),
  taskRemoved: (id: string, projectId: string) => send(IPC.evTaskRemoved, { id, projectId }),
  runEvent: (ev: RunEvent & { taskId: string }) => send(IPC.evRunEvent, ev),
  runChanged: (run: Run) => send(IPC.evRunChanged, run),
  terminalData: (id: string, data: string) => send(IPC.evTerminalData, { id, data }),
  terminalExit: (id: string, code: number) => send(IPC.evTerminalExit, { id, code })
}
