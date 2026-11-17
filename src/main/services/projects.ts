import type { AideApi } from '@shared/api'
import type { Service } from './types'
import { basename } from 'node:path'
import * as repo from '../repo'
import * as repos from '../git/repos'
import { repoScanDepth } from '@shared/types'
import { loadProjectContext } from '../orchestration/context'
import { cancelTask } from '../orchestration/pipeline'
import { listProjectFilesCached } from '../files/projectFiles'
import { rankFiles } from '@shared/fileSearch'
import { git } from '../git/worktrees'
import { killTerminal } from '../terminal/ptyManager'
import { cancelChat } from '../chat/service'

export const projects: Service<Omit<AideApi['projects'], 'create'>> = {
  list: () => repo.listProjects(),
  update: (id: string, patch) => {
    // The repo list is owned by the main process; a stale renderer copy must not overwrite it.
    if (patch.settings) patch = { ...patch, settings: { ...patch.settings, repos: repo.getProject(id).settings.repos, hiddenRepos: repo.getProject(id).settings.hiddenRepos, repoScanDepth: repo.getProject(id).settings.repoScanDepth } }
    return repo.updateProject(id, patch)
  },
  remove: (id: string) => {
    cancelChat(id)
    for (const t of repo.listTasks(id)) cancelTask(t.id)
    killTerminal(`project:${id}`)
    repo.removeProject(id)
  },
  context: (id: string) => {
    const project = repo.getProject(id)
    return loadProjectContext(project.path, { withRepos: true, scanDepth: repoScanDepth(project.settings) })
  },
  initGit: async (id: string) => {
    const { path } = repo.getProject(id)
    await git(path, ['init'])
    await git(path, ['add', '-A'])
    const email = (await git(path, ['config', 'user.email']).catch(() => '')).trim()
    const identity = email ? [] : ['-c', 'user.name=aide', '-c', 'user.email=aide@localhost']
    await git(path, [...identity, 'commit', '--allow-empty', '-m', 'Initial commit'])
  },
  searchFiles: async (id: string, query: string, limit = 50) => {
    const project = repo.getProject(id)
    const files = await listProjectFilesCached(id, project.path, project.settings.repos ?? [])
    const n = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 50))
    return rankFiles(files, String(query ?? '').slice(0, 500), n)
  }
}

export function createFromPath(path: string) {
  const existing = repo.listProjects().find((p) => p.path === path)
  if (existing) return existing
  const created = repo.createProject(basename(path), path)
  return repo.updateProject(created.id, { settings: { ...created.settings, repos: repos.scanRepos(path) } })
}
