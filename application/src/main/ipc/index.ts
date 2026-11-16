import { basename, isAbsolute, join, relative } from 'node:path'
import { fallbackTitle, generateTitle } from '../orchestration/titles'
import { isBlankTitle } from '../orchestration/titleText'
import { BrowserWindow, dialog, ipcMain } from 'electron'
import { IPC } from '@shared/api'
import { getDeployCommand } from '@shared/deployCommands'
import { MAX_ATTACHMENTS_PER_TASK, type Column, type ImageUpload } from '@shared/types'
import * as repo from '../repo'
import { readAsDataUrl, removeAttachmentFile, removeTaskAttachments, saveImages, validateImages } from '../attachments'
import * as repos from '../git/repos'
import { getSubscriptionUsage } from '../usage'
import { listModels } from '../agents/registry'
import { loadProjectContext } from '../orchestration/context'
import { cancelTask, isRunning, startTask } from '../orchestration/pipeline'
import { appliedDiff, applyToMain, checkConflicts, copyToMain, diffSummary, fullDiff, git, mergeMainIntoWorktree, parseNumstat, removeWorktree } from '../git/worktrees'
import { ensureTerminal, killTerminal, resizeTerminal, writeTerminal } from '../terminal/ptyManager'
import { cancelChat, chatHistory, sendChat } from '../chat/service'

export function registerIpc(): void {
  const handle = (channel: string, fn: (...args: any[]) => unknown) =>
    ipcMain.handle(channel, (_e, ...args) => fn(...args))

  /** The git repo a task works in (its project folder for tasks that never ran). */
  const taskRepo = (task: { projectId: string; repo: string | null }) => repos.repoRoot(repo.getProject(task.projectId).path, task.repo)

  // ---------- repos ----------
  /** Resolves a repo path from the renderer; it must be one of the project's known repos. */
  const resolveRepo = (projectId: string, repoPath: string) => {
    const project = repo.getProject(projectId)
    const abs = join(project.path, repoPath)
    const rel = relative(project.path, abs)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Repository is outside the project folder.')
    if (!(project.settings.repos ?? []).includes(repoPath)) throw new Error('Unknown repository.')
    return { abs, repoPath, nested: repos.nestedRepos(repoPath, project.settings.repos ?? []) }
  }
  const statusAll = (projectId: string) => {
    const project = repo.getProject(projectId)
    return Promise.all((project.settings.repos ?? []).filter((r) => !(project.settings.hiddenRepos ?? []).includes(r)).map((r) => repos.repoStatus(join(project.path, r), r, repos.nestedRepos(r, project.settings.repos ?? []))))
  }
  const rescan = (projectId: string) => {
    const project = repo.getProject(projectId)
    repo.updateProject(projectId, { settings: { ...project.settings, repos: repos.scanRepos(project.path) } })
    return statusAll(projectId)
  }
  handle(IPC.reposList, (projectId: string) => {
    const project = repo.getProject(projectId)
    const scanned = repos.scanRepos(project.path)
    const known = project.settings.repos
    // Persist only when the list changed, so new/removed repos show up on a plain refresh too.
    if (!known || known.length !== scanned.length || known.some((r, i) => r !== scanned[i])) {
      repo.updateProject(projectId, { settings: { ...project.settings, repos: scanned } })
    }
    return statusAll(projectId)
  })
  handle(IPC.reposSetHidden, (projectId: string, p: string, hidden: boolean) => {
    const project = repo.getProject(projectId)
    // Un-hiding is always allowed so entries whose folder disappeared can still be removed.
    if (hidden && !(project.settings.repos ?? []).includes(p)) throw new Error('Unknown repository.')
    const rest = (project.settings.hiddenRepos ?? []).filter((r) => r !== p)
    return repo.updateProject(projectId, { settings: { ...project.settings, hiddenRepos: hidden ? [...rest, p].sort() : rest } })
  })
  handle(IPC.reposRescan, (projectId: string) => rescan(projectId))
  handle(IPC.reposStatus, (projectId: string, p: string) => {
    const r = resolveRepo(projectId, p)
    return repos.repoStatus(r.abs, p, r.nested)
  })
  handle(IPC.reposDiff, (projectId: string, p: string, opts) => repos.fileDiff(resolveRepo(projectId, p).abs, opts ?? {}))
  handle(IPC.reposStage, (projectId: string, p: string, files) => {
    const r = resolveRepo(projectId, p)
    return repos.stage(r.abs, files, r.nested)
  })
  handle(IPC.reposUnstage, (projectId: string, p: string, files) => repos.unstage(resolveRepo(projectId, p).abs, files))
  handle(IPC.reposCommit, (projectId: string, p: string, message: string) => repos.commit(resolveRepo(projectId, p).abs, message))
  handle(IPC.reposPush, (projectId: string, p: string) => repos.push(resolveRepo(projectId, p).abs))
  handle(IPC.reposDeploy, (projectId: string, p: string) => {
    const r = resolveRepo(projectId, p)
    const command = getDeployCommand(repo.getProject(projectId).settings.deployCommands, p)
    return repos.deploy(projectId, p, r.abs, command)
  })

  // ---------- projects ----------
  handle(IPC.projectsList, () => repo.listProjects())
  handle(IPC.projectsCreate, async () => {
    const win = BrowserWindow.getFocusedWindow()
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose project folder' })
      : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: 'Choose project folder' })
    if (res.canceled || !res.filePaths[0]) return null
    const path = res.filePaths[0]
    const existing = repo.listProjects().find((p) => p.path === path)
    if (existing) return existing
    const created = repo.createProject(basename(path), path)
    return repo.updateProject(created.id, { settings: { ...created.settings, repos: repos.scanRepos(path) } })
  })
  handle(IPC.projectsUpdate, (id: string, patch) => {
    // The repo list is owned by the main process; a stale renderer copy must not overwrite it.
    if (patch.settings) patch = { ...patch, settings: { ...patch.settings, repos: repo.getProject(id).settings.repos, hiddenRepos: repo.getProject(id).settings.hiddenRepos } }
    return repo.updateProject(id, patch)
  })
  handle(IPC.projectsRemove, (id: string) => {
    cancelChat(id)
    for (const t of repo.listTasks(id)) cancelTask(t.id)
    killTerminal(`project:${id}`)
    repo.removeProject(id)
  })
  handle(IPC.projectsContext, (id: string) => loadProjectContext(repo.getProject(id).path, { withRepos: true }))
  handle(IPC.projectsInitGit, async (id: string) => {
    const { path } = repo.getProject(id)
    await git(path, ['init'])
    await git(path, ['add', '-A'])
    const email = (await git(path, ['config', 'user.email']).catch(() => '')).trim()
    const identity = email ? [] : ['-c', 'user.name=aide', '-c', 'user.email=aide@localhost']
    await git(path, [...identity, 'commit', '--allow-empty', '-m', 'Initial commit'])
  })
  handle(IPC.models, () => listModels())
  handle(IPC.usage, (opts?: { force?: boolean }) => getSubscriptionUsage(opts))

  handle(IPC.chatHistory, (projectId: string) => chatHistory(projectId))
  handle(IPC.chatSend, (projectId: string, content: string) => sendChat(projectId, content))
  handle(IPC.chatCancel, (projectId: string, messageId: string) => cancelChat(projectId, messageId))

  // ---------- tasks ----------
  handle(IPC.tasksList, (projectId: string) => repo.listTasks(projectId))
  handle(IPC.tasksCreate, (input) => {
    const { images, ...fields } = input as { projectId: string; title: string; description: string; images?: ImageUpload[] }
    const hasTitle = !!fields.title?.trim()
    if (!hasTitle && !fields.description?.trim()) throw new Error('A task needs a title or a description')
    if (images?.length) validateImages(images) // before creating, so a bad image leaves no half-made task
    let task = repo.createTask(hasTitle ? fields : { ...fields, title: fallbackTitle(fields.description) })
    if (images?.length) task = repo.updateTask(task.id, { attachments: saveImages(task.id, images, 'task') })
    if (!hasTitle) generateTitle(task.id)
    return task
  })
  handle(IPC.tasksAddAttachments, (id: string, images: ImageUpload[]) => {
    const task = repo.getTask(id)
    if (task.attachments.length + images.length > MAX_ATTACHMENTS_PER_TASK) {
      throw new Error(`A task can have at most ${MAX_ATTACHMENTS_PER_TASK} images.`)
    }
    return repo.updateTask(id, { attachments: [...task.attachments, ...saveImages(id, images, 'task')] })
  })
  handle(IPC.tasksRemoveAttachment, (id: string, attachmentId: string) => {
    const task = repo.getTask(id)
    const att = task.attachments.find((a) => a.id === attachmentId)
    if (!att) return task
    const updated = repo.updateTask(id, { attachments: task.attachments.filter((a) => a.id !== attachmentId) })
    removeAttachmentFile(att.path)
    return updated
  })
  handle(IPC.tasksAttachmentData, (id: string, attachmentId: string) => {
    const att = repo.getTask(id).attachments.find((a) => a.id === attachmentId)
    if (!att) throw new Error('Attachment not found.')
    return readAsDataUrl(att)
  })
  handle(IPC.tasksUpdate, (id: string, patch) => {
    const updatedPatch = { ...patch }
    if (typeof updatedPatch.title === 'string') {
      updatedPatch.title = updatedPatch.title.trim()
      if (isBlankTitle(updatedPatch.title)) delete updatedPatch.title
    }
    return repo.updateTask(id, updatedPatch)
  })
  handle(IPC.tasksRemove, async (id: string) => {
    cancelTask(id)
    const task = repo.getTask(id)
    await removeWorktree(taskRepo(task), task.worktreePath, task.branch, true).catch(() => {})
    killTerminal(`worktree:${id}`)
    repo.removeTask(id)
    removeTaskAttachments(id)
  })

  handle(IPC.tasksMove, (id: string, column: Column, orderedIds: string[]) => {
    const before = repo.getTask(id)
    repo.reorderColumn(column, orderedIds)
    const running = isRunning(id)
    if (column === before.column) return repo.getTask(id)

    switch (column) {
      case 'in_progress': {
        const project = repo.getProject(before.projectId)
        if (project.settings.autoStart && !running) {
          startTask(id)
          return repo.getTask(id)
        }
        return repo.updateTask(id, {})
      }
      case 'backlog':
        if (running) cancelTask(id)
        return repo.updateTask(id, { runState: 'idle', statusText: running ? 'Stopped' : before.statusText })
      case 'review':
        if (running) cancelTask(id)
        return repo.updateTask(id, { runState: 'waiting', statusText: running ? 'Stopped, waiting for you' : before.statusText })
      case 'done':
        if (running) cancelTask(id)
        return repo.updateTask(id, { runState: 'idle' })
    }
  })

  handle(IPC.tasksStart, (id: string, opts?: { workerIndex?: number }) => startTask(id, opts))
  handle(IPC.tasksCancel, (id: string) => cancelTask(id))
  handle(IPC.tasksRequestChanges, (id: string, comment: string, images?: ImageUpload[]) => {
    repo.getTask(id)
    const saved = images?.length ? saveImages(id, images, 'followup') : []
    startTask(id, {
      feedback: comment?.trim() || 'See the attached image(s).',
      feedbackImages: saved.map((a) => a.path)
    })
  })

  handle(IPC.tasksDiffSummary, async (id: string) => {
    const task = repo.getTask(id)
    if (!task.worktreePath) {
      if (task.appliedCommit) {
        return parseNumstat(await appliedDiff(taskRepo(task), task.appliedCommit, true))
      }
      return { files: [], insertions: 0, deletions: 0, hasChanges: false }
    }
    return diffSummary(taskRepo(task), task.worktreePath)
  })
  handle(IPC.tasksDiff, async (id: string) => {
    const task = repo.getTask(id)
    if (!task.worktreePath) {
      return task.appliedCommit ? appliedDiff(taskRepo(task), task.appliedCommit) : ''
    }
    return fullDiff(taskRepo(task), task.worktreePath)
  })

  handle(IPC.tasksApply, async (id: string, opts?: { stash?: boolean }) => {
    if (isRunning(id)) return { ok: false, reason: 'error', message: 'Agents are still working on this task. Stop them first.' }
    const task = repo.getTask(id)
    const project = repo.getProject(task.projectId)
    if (!task.worktreePath || !task.branch) return { ok: false, reason: 'error', message: 'This task has no worktree.' }
    const result = await applyToMain({
      repo: taskRepo(task),
      worktree: task.worktreePath,
      branch: task.branch,
      title: isBlankTitle(task.title) ? fallbackTitle(task.description) : task.title,
      taskId: task.id,
      strategy: project.settings.applyStrategy,
      stash: !!opts?.stash
    })
    if (result.ok) {
      killTerminal(`worktree:${id}`)
      await removeWorktree(taskRepo(task), task.worktreePath, task.branch, true)
      repo.updateTask(id, {
        column: 'done',
        runState: 'idle',
        appliedCommit: result.commit,
        statusText: `Applied to main as ${result.commit}`,
        worktreePath: null,
        branch: null
      })
    } else if (result.reason === 'conflict') {
      repo.updateTask(id, { runState: 'waiting', statusText: `Conflicts with main in ${result.files.length} file(s)` })
    }
    return result
  })

  handle(IPC.tasksConflicts, async (id: string) => {
    const empty = { withMain: [] as string[], inWorktree: [] as string[] }
    try {
      const task = repo.getTask(id)
      if (!task.worktreePath || !task.branch) return empty
      return await checkConflicts(taskRepo(task), task.worktreePath, task.branch)
    } catch {
      return empty
    }
  })

  handle(IPC.tasksCopyToMain, async (id: string, opts?: { stash?: boolean }) => {
    if (isRunning(id)) return { ok: false, reason: 'error', message: 'Agents are still working on this task. Stop them first.' }
    const task = repo.getTask(id)
    const project = repo.getProject(task.projectId)
    if (!task.worktreePath || !task.branch) return { ok: false, reason: 'error', message: 'This task has no worktree.' }
    const result = await copyToMain({
      repo: taskRepo(task),
      worktree: task.worktreePath,
      branch: task.branch,
      title: task.title,
      stash: !!opts?.stash
    })
    if (result.ok) {
      const n = result.conflicts.length
      repo.updateTask(id, {
        runState: 'waiting',
        statusText: n
          ? `Copied to main checkout (uncommitted) with ${n} conflict(s) — resolve and commit in your main repo`
          : 'Copied to main checkout (uncommitted) — review and commit in your main repo'
      })
    }
    return result
  })

  handle(IPC.tasksResolveConflicts, async (id: string, mode: 'agent' | 'manual') => {
    if (mode === 'agent') {
      startTask(id, { resolveConflicts: true })
      return { conflicts: [] }
    }
    const task = repo.getTask(id)
    if (!task.worktreePath) return { conflicts: [] }
    const conflicts = await mergeMainIntoWorktree(taskRepo(task), task.worktreePath)
    repo.updateTask(id, {
      runState: 'waiting',
      statusText: conflicts.length
        ? `Resolve ${conflicts.length} conflict(s) in the worktree terminal, run \`git add\` on the resolved files, then Apply again`
        : 'Main merged cleanly. Ready to apply.'
    })
    return { conflicts }
  })

  handle(IPC.tasksDiscard, async (id: string) => {
    cancelTask(id)
    const task = repo.getTask(id)
    killTerminal(`worktree:${id}`)
    await removeWorktree(taskRepo(task), task.worktreePath, task.branch, true)
    repo.updateTask(id, { worktreePath: null, branch: null, runState: 'idle', statusText: 'Changes discarded' })
  })

  handle(IPC.tasksRuns, (id: string) => repo.listRuns(id))
  handle(IPC.tasksEvents, (runId: string) => repo.listRunEvents(runId))

  // ---------- terminal ----------
  handle(IPC.terminalEnsure, (id: string, cwd: string) => ensureTerminal(id, cwd))
  ipcMain.on(IPC.terminalWrite, (_e, id: string, data: string) => writeTerminal(id, data))
  ipcMain.on(IPC.terminalResize, (_e, id: string, cols: number, rows: number) => resizeTerminal(id, cols, rows))
  handle(IPC.terminalKill, (id: string) => killTerminal(id))
}
