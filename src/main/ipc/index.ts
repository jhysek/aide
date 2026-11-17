import { BrowserWindow, dialog, ipcMain } from 'electron'
import { IPC } from '@shared/api'
import { projects, createFromPath } from '../services/projects'
import { repos } from '../services/repos'
import { tasks } from '../services/tasks'
import { chat } from '../services/chat'
import { models, usage } from '../services/system'
import { ensureTerminal, killTerminal, resizeTerminal, writeTerminal } from '../terminal/ptyManager'
import { registerWindowSink } from './windowSink'

export function registerIpc(): void {
  registerWindowSink()
  const handle = (channel: string, fn: (...args: any[]) => unknown) =>
    ipcMain.handle(channel, (_e, ...args) => fn(...args))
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
  handle(IPC.projectsInitGit, projects.initGit)
  handle(IPC.projectsSearchFiles, projects.searchFiles)
  handle(IPC.models, models)
  handle(IPC.usage, usage)
  handle(IPC.chatHistory, chat.history)
  handle(IPC.chatSend, chat.send)
  handle(IPC.chatCancel, chat.cancel)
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
