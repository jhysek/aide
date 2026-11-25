import type { AideApi } from '@shared/api'
import type { Service } from './types'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { ServiceError } from './errors'
import { getDeployCommand } from '@shared/deployCommands'
import { emit } from '../events'
import * as repo from '../repo'
import * as gitRepos from '../git/repos'
import { MAX_REPO_SCAN_DEPTH, repoScanDepth } from '@shared/types'
import type { ChatApprovalAction } from '@shared/types'
import { canonicalPath } from '../git/paths'
import { withRepositoryLock } from './taskLock'
import { authorizeOperation } from './operationContext'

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
  // Deleted tracked files are still valid targets, also when a file replaced their folder:
  // check the nearest existing path so a symlinked parent cannot lead outside.
  for (let target = path; target !== resolve(abs); target = dirname(target)) {
    let real: string
    try { real = relative(realpathSync(abs), realpathSync(target)) } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
      throw error
    }
    if (real.startsWith('..') || isAbsolute(real)) throw new ServiceError('forbidden', 'File is outside the repository.')
    return
  }
}

async function repositoryOperation<T>(projectId: string, p: string, validate: () => Promise<void> | void, run: (r: ReturnType<typeof resolveRepo>) => Promise<T>): Promise<T> {
  const lockedPath = canonicalPath(resolveRepo(projectId, p).abs)
  return withRepositoryLock(lockedPath, async () => {
    authorizeOperation()
    const r = resolveRepo(projectId, p)
    if (canonicalPath(r.abs) !== lockedPath) throw new Error('Repository binding changed')
    await validate()
    authorizeOperation()
    return run(r)
  })
}

/** Internal entry: validation and side effect share the public service lock. */
export function executeRepoApproval(projectId: string, action: Extract<ChatApprovalAction, { repo: string }>, validate: () => Promise<void>) {
  return repositoryOperation(projectId, action.repo, validate, async (r) => {
    switch (action.kind) {
      case 'repo_commit': {
        for (const file of action.files) assertRepoFile(projectId, action.repo, file)
        const { git } = await import('../git/worktrees')
        const hasForeignStaged = async () => (await git(r.abs, ['diff', '--cached', '--no-renames', '--name-only', '-z'])).split('\0')
          .filter(Boolean).some((file) => !action.files.includes(file))
        if (await hasForeignStaged()) return { ok: false, message: 'Other staged paths are not included in this approval.' }
        await git(r.abs, ['--literal-pathspecs', 'add', '-A', '--', ...action.files])
        if (await hasForeignStaged()) return { ok: false, message: 'Other staged paths are not included in this approval.' }
        return gitRepos.commit(r.abs, action.message)
      }
      case 'repo_push': return gitRepos.push(r.abs)
      case 'repo_deploy': return gitRepos.deploy(projectId, action.repo, r.abs,
        getDeployCommand(repo.getProject(projectId).settings.deployCommands, action.repo),
        (data) => emit.deployOutput(projectId, action.repo, data))
    }
  })
}

/** Remote-only entry point: deliberately not part of AideApi. */
export function discardFiles(projectId: string, p: string, files: string[]) {
  return repositoryOperation(projectId, p, () => {}, (r) => gitRepos.discard(r.abs, files, r.nested))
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
    return repositoryOperation(projectId, p, () => {}, (r) => gitRepos.stage(r.abs, files, r.nested))
  },
  unstage: (projectId: string, p: string, files) => repositoryOperation(projectId, p, () => {}, (r) => gitRepos.unstage(r.abs, files)),
  commit: (projectId: string, p: string, message: string) => repositoryOperation(projectId, p, () => {}, (r) => gitRepos.commit(r.abs, message)),
  push: (projectId: string, p: string) => repositoryOperation(projectId, p, () => {}, (r) => gitRepos.push(r.abs)),
  deploy: (projectId: string, p: string) => {
    return repositoryOperation(projectId, p, () => {}, (r) => {
      const command = getDeployCommand(repo.getProject(projectId).settings.deployCommands, p)
      return gitRepos.deploy(projectId, p, r.abs, command, (data) => emit.deployOutput(projectId, p, data))
    })
  }
}
