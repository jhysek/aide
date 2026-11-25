import { BrowserWindow } from 'electron'
import { IPC } from '@shared/api'
import { subscribe } from '../events'

const channels = {
  chatChanged: IPC.evChatChanged,
  chatConversationChanged: IPC.evChatConversationChanged,
  chatConversationRemoved: IPC.evChatConversationRemoved,
  chatScheduleChanged: IPC.evChatScheduleChanged,
  chatScheduleRemoved: IPC.evChatScheduleRemoved,
  chatApprovalChanged: IPC.evChatApprovalChanged,
  openChat: IPC.evOpenChat,
  chatCleared: IPC.evChatCleared,
  taskChanged: IPC.evTaskChanged,
  taskRemoved: IPC.evTaskRemoved,
  runEvent: IPC.evRunEvent,
  runChanged: IPC.evRunChanged,
  terminalData: IPC.evTerminalData,
  terminalExit: IPC.evTerminalExit,
  deployOutput: IPC.evDeployOutput,
  keepAwakeChanged: IPC.evKeepAwakeChanged
}
let unsubscribe: (() => void) | undefined
export function registerWindowSink(): void {
  unsubscribe?.()
  unsubscribe = subscribe((event) => {
    if (!(event.type in channels)) return
    const channel = channels[event.type as keyof typeof channels]
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, event.payload)
    }
  })
}
