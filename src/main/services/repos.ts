import type { AideApi } from '@shared/api'
import type { Service } from './types'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { ServiceError } from './errors'
import { getDeployCommand } from '@shared/deployCommands'
import { emit } from '../events'
import * as repo from '../repo'
import * as gitRepos from '../git/repos'
import { MAX_REPO_SCAN_DEPTH, repoScanDepth } from '@shared/types'

/** Resolve only repositories registered on the project. */
export function resolveRepo(projectId: string, repoPath: string) {
  const project = repo.getProject(projectId)
  const abs = join(project.path, repoPath)
  const rel = relative(project.path, abs)
  if (isAbsolute(repoPath) || rel.startsWith('..') || isAbsolute(rel)) throw new ServiceError('forbidden', 'Repository is outside the project folder.')
  if (!(project.settings.repos ?? []).includes(repoPath)) throw new ServiceError('not_found', 'Unknown repository.')
  try {
    const real = relative(realpathSync(project.path), realpathSync(abs))
    if (real.startsWith('..') || isAbsolute(real)) throw new ServiceError('forbidden', 'Repository is outside the project folder.')
  } catch (error) {
    // Preserve status reporting for a registered repository that disappeared.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return { abs, repoPath, nested: gitRepos.nestedRepos(repoPath, project.settings.repos ?? []) }
}

export function statusAll(projectId: string) {
  const project = repo.getProject(projectId)
  return Promise.all((project.settings.repos ?? [])
    .filter((r) => !(project.settings.hiddenRepos ?? []).includes(r))
    .map((r) => {
      const resolved = resolveRepo(projectId, r)
      return gitRepos.repoStatus(resolved.abs, r, resolved.nested)
    }))
}

export function rescan(projectId: string) {
  const project = repo.getProject(projectId)
  repo.updateProject(projectId, { settings: { ...project.settings, repos: gitRepos.scanRepos(project.path, repoScanDepth(project.settings)) } })
  return statusAll(projectId)
}

/** Git's --no-index follows symlinks. Restrict file reads for every caller. */
export function assertRepoFile(projectId: string, repoPath: string, file?: string): void {
  const { abs } = resolveRepo(projectId, repoPath)
  if (!file) return
  const path = resolve(abs, file)
  const rel = relative(abs, path)
  if (isAbsolute(file) || rel.startsWith('..') || isAbsolute(rel) || file.startsWith(':')) throw new ServiceError('forbidden', 'File is outside the repository.')
  try {
    const real = relative(realpathSync(abs), realpathSync(path))
    if (real.startsWith('..') || isAbsolute(real)) throw new ServiceError('forbidden', 'File is outside the repository.')
  } catch (error) {
    if (error instanceof ServiceError) throw error
    // Deleted tracked files are still valid diff targets.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export const repos: Service<AideApi['repos']> = {
  list: (projectId: string) => {
    const project = repo.getProject(projectId)
    const scanned = gitRepos.scanRepos(project.path, repoScanDepth(project.settings))
    const known = project.settings.repos
    // Persist only when the list changed, so new/removed repos show up on a plain refresh too.
    if (!known || known.length !== scanned.length || known.some((r, i) => r !== scanned[i])) {
      repo.updateProject(projectId, { settings: { ...project.settings, repos: scanned } })
    }
    return statusAll(projectId)
  },
  setHidden: (projectId: string, p: string, hidden: boolean) => {
    const project = repo.getProject(projectId)
    // Un-hiding is always allowed so entries whose folder disappeared can still be removed.
    if (hidden && !(project.settings.repos ?? []).includes(p)) throw new Error('Unknown repository.')
    const rest = (project.settings.hiddenRepos ?? []).filter((r) => r !== p)
    return repo.updateProject(projectId, { settings: { ...project.settings, hiddenRepos: hidden ? [...rest, p].sort() : rest } })
  },
  setScanDepth: (projectId: string, depth: number) => {
    if (!Number.isInteger(depth) || depth < 1 || depth > MAX_REPO_SCAN_DEPTH) throw new ServiceError('invalid_request', `Search depth must be a whole number from 1 to ${MAX_REPO_SCAN_DEPTH}.`)
    const project = repo.getProject(projectId)
    return repo.updateProject(projectId, { settings: { ...project.settings, repoScanDepth: depth, repos: gitRepos.scanRepos(project.path, depth) } })
  },
  rescan: (projectId: string) => rescan(projectId),
  status: (projectId: string, p: string) => {
    const r = resolveRepo(projectId, p)
    return gitRepos.repoStatus(r.abs, p, r.nested)
  },
  diff: (projectId: string, p: string, opts) => {
    assertRepoFile(projectId, p, opts?.file)
    return gitRepos.fileDiff(resolveRepo(projectId, p).abs, opts ?? {})
  },
  stage: (projectId: string, p: string, files) => {
    const r = resolveRepo(projectId, p)
    return gitRepos.stage(r.abs, files, r.nested)
  },
  unstage: (projectId: string, p: string, files) => gitRepos.unstage(resolveRepo(projectId, p).abs, files),
  commit: (projectId: string, p: string, message: string) => gitRepos.commit(resolveRepo(projectId, p).abs, message),
  push: (projectId: string, p: string) => gitRepos.push(resolveRepo(projectId, p).abs),
  deploy: (projectId: string, p: string) => {
    const r = resolveRepo(projectId, p)
    const command = getDeployCommand(repo.getProject(projectId).settings.deployCommands, p)
    return gitRepos.deploy(projectId, p, r.abs, command, (data) => emit.deployOutput(projectId, p, data))
  }
}
