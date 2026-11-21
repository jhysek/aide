import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig, Project } from '../src/shared/types'
import { WORKSPACE_TARGET } from '../src/shared/types'
import type { GuardContext } from '../src/shared/irreversible'
import * as compatibility from '../src/main/agentGuard/compatibility'
import * as guardScript from '../src/main/agentGuard/script'
import { checkGuardCommand, checkGuardPath, validateGuardContext } from '../src/main/agentGuard/paths'
import { prepareGuard } from '../src/main/agentGuard/setup'
import { getDb, initDb } from '../src/main/db'
import { canonicalPath } from '../src/main/git/paths'
import * as repo from '../src/main/repo'
import { withRepositoryLock } from '../src/main/services/taskLock'
import {
  CHECKPOINT_REF_PREFIX,
  CHECKPOINT_TTL_MS,
  MAX_LOOSE_BYTES,
  MAX_LOOSE_FILES,
  MAX_UNTRACKED_FILE_BYTES,
  CheckpointError,
  configureCheckpoints,
  createCheckpoints,
  diffSinceCheckpoint,
  pruneCheckpoints,
  restoreCheckpoint,
  snapshotLooseFiles
} from '../src/main/chat/checkpoint'

const agent: AgentConfig = { provider: 'claude', model: 'test' }

let rootTmp: string
let dbDir: string
let storageDir: string
let outsideDir: string

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com'
    }
  }).trim()
}

function initGitRepo(dir: string, files?: Record<string, string | Buffer>): void {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  if (files) {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    }
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'initial')
  }
}

function newTurnMessage(projectId: string, prompt = 'Edit files'): string {
  const [, assistant] = repo.recordChatTurn(projectId, prompt, agent, { source: 'user', mode: 'agent' })
  return assistant.id
}

function finishTurn(messageId: string, reply = 'Done'): void {
  repo.completeChatTurn(messageId, reply, [])
}

function createProjectWithRepos(name: string, path: string, repos?: string[], hiddenRepos?: string[]): Project {
  const p = repo.createProject(name, path)
  return repo.updateProject(p.id, {
    settings: {
      ...p.settings,
      ...(repos !== undefined ? { repos } : {}),
      ...(hiddenRepos !== undefined ? { hiddenRepos } : {})
    }
  })
}

beforeEach(() => {
  rootTmp = mkdtempSync(join(tmpdir(), 'aide-ckpt-test-'))
  dbDir = join(rootTmp, 'db')
  storageDir = join(rootTmp, 'private-checkpoints')
  outsideDir = join(rootTmp, 'outside')
  mkdirSync(outsideDir, { recursive: true })
  initDb(dbDir)
  configureCheckpoints(storageDir)
})

afterEach(() => {
  vi.restoreAllMocks()
  configureCheckpoints(null)
  getDb().$client.close()
  rmSync(rootTmp, { recursive: true, force: true })
})

describe('git checkpoints, diff and restore', () => {
  it('preserves dirty/staged index untouched, restores pre-turn untracked files, and only touches turn-changed paths', async () => {
    const repoDir = join(rootTmp, 'proj-dirty')
    initGitRepo(repoDir, {
      'staged-and-dirty.txt': 'head-version\n',
      'staged-only.txt': 's1\n',
      'staged-deleted.txt': 'to-delete\n',
      'untouched-dirty.txt': 'u1\n'
    })

    // Prepare rich dirty + staged + pre-turn untracked state.
    writeFileSync(join(repoDir, 'staged-and-dirty.txt'), 'staged-version\n')
    git(repoDir, 'add', 'staged-and-dirty.txt')
    writeFileSync(join(repoDir, 'staged-and-dirty.txt'), 'dirty-worktree-version\n')

    writeFileSync(join(repoDir, 'staged-only.txt'), 's2-staged\n')
    git(repoDir, 'add', 'staged-only.txt')

    writeFileSync(join(repoDir, 'staged-new.txt'), 'brand-new-staged\n')
    git(repoDir, 'add', 'staged-new.txt')

    git(repoDir, 'rm', '-q', 'staged-deleted.txt')

    writeFileSync(join(repoDir, 'untouched-dirty.txt'), 'u2-keep-dirty\n')
    writeFileSync(join(repoDir, 'preexisting-untracked.txt'), 'pre-turn-untracked\n')
    writeFileSync(join(repoDir, 'unrelated-untracked.txt'), 'unrelated-untracked\n')

    const indexBefore = git(repoDir, 'ls-files', '--stage')
    const cachedDiffBefore = git(repoDir, 'diff', '--cached')
    const headBefore = git(repoDir, 'rev-parse', 'HEAD')

    const project = createProjectWithRepos('Dirty', repoDir, ['.'])
    const manifest = await createCheckpoints(project)

    // Private manifest file & directory permissions.
    expect(statSync(dirname(manifest.manifestPath)).mode & 0o777).toBe(0o700)
    expect(statSync(manifest.manifestPath).mode & 0o777).toBe(0o600)
    expect(manifest.repos).toHaveLength(1)
    expect(manifest.repos[0].head).toBe(headBefore)
    expect(manifest.repos[0].ref.startsWith(CHECKPOINT_REF_PREFIX)).toBe(true)
    expect(git(repoDir, 'rev-parse', manifest.repos[0].ref)).toBe(manifest.repos[0].commit)

    // Real index, HEAD, and working tree must be untouched by checkpoint creation.
    expect(git(repoDir, 'ls-files', '--stage')).toBe(indexBefore)
    expect(git(repoDir, 'diff', '--cached')).toBe(cachedDiffBefore)
    expect(git(repoDir, 'rev-parse', 'HEAD')).toBe(headBefore)

    // Simulate turn modifications.
    writeFileSync(join(repoDir, 'staged-and-dirty.txt'), 'agent-overwrote\n')
    writeFileSync(join(repoDir, 'preexisting-untracked.txt'), 'agent-clobbered\n')
    rmSync(join(repoDir, 'staged-only.txt'))
    writeFileSync(join(repoDir, 'agent-added.txt'), 'new-by-agent\n')
    mkdirSync(join(repoDir, 'newdir/sub'), { recursive: true })
    writeFileSync(join(repoDir, 'newdir/sub/added.txt'), 'nested-by-agent\n')

    const msgId = newTurnMessage(project.id)
    const diff = await diffSinceCheckpoint(manifest, { messageId: msgId })
    expect(diff.historyChanges).toEqual([])
    expect(diff.changes).toEqual([
      { repo: '.', path: 'agent-added.txt', status: 'added' },
      { repo: '.', path: 'newdir/sub/added.txt', status: 'added' },
      { repo: '.', path: 'preexisting-untracked.txt', status: 'modified' },
      { repo: '.', path: 'staged-and-dirty.txt', status: 'modified' },
      { repo: '.', path: 'staged-only.txt', status: 'deleted' }
    ])
    // Still untouched index after diff.
    expect(git(repoDir, 'ls-files', '--stage')).toBe(indexBefore)

    // User creates an unrelated file AFTER the turn; restore must not run `git clean` or remove it.
    writeFileSync(join(repoDir, 'later-user-note.txt'), 'keep-after-undo\n')

    // Refuses restore while turn is still running.
    const runningAttempt = await restoreCheckpoint(msgId)
    expect(runningAttempt).toMatchObject({ ok: false, reason: 'running' })

    finishTurn(msgId)
    expect(repo.getChatMessage(msgId)?.undoable).toBe(true)

    const restored = await restoreCheckpoint(msgId)
    expect(restored.ok).toBe(true)
    if (!restored.ok) throw new Error(restored.error)
    expect(restored.message.undoneAt).not.toBeNull()
    expect(restored.message.undoable).toBe(false)

    // Restored files match pre-turn working tree state.
    expect(readFileSync(join(repoDir, 'staged-and-dirty.txt'), 'utf8')).toBe('dirty-worktree-version\n')
    expect(readFileSync(join(repoDir, 'preexisting-untracked.txt'), 'utf8')).toBe('pre-turn-untracked\n')
    expect(readFileSync(join(repoDir, 'staged-only.txt'), 'utf8')).toBe('s2-staged\n')
    expect(existsSync(join(repoDir, 'agent-added.txt'))).toBe(false)
    expect(existsSync(join(repoDir, 'newdir'))).toBe(false)

    // Unrelated / later files untouched.
    expect(readFileSync(join(repoDir, 'untouched-dirty.txt'), 'utf8')).toBe('u2-keep-dirty\n')
    expect(readFileSync(join(repoDir, 'unrelated-untracked.txt'), 'utf8')).toBe('unrelated-untracked\n')
    expect(readFileSync(join(repoDir, 'later-user-note.txt'), 'utf8')).toBe('keep-after-undo\n')
    expect(existsSync(join(repoDir, 'staged-deleted.txt'))).toBe(false)

    // Real index preserved bit-for-bit (including staged content different from worktree!).
    expect(git(repoDir, 'ls-files', '--stage')).toBe(indexBefore)
    expect(git(repoDir, 'diff', '--cached')).toBe(cachedDiffBefore)
    expect(git(repoDir, 'show', ':staged-and-dirty.txt')).toBe('staged-version')

    // Second restore attempt is rejected cleanly.
    const second = await restoreCheckpoint(msgId)
    expect(second).toMatchObject({ ok: false, reason: 'already_undone' })
  })

  it('tracks binary changes, mode-only changes, renames as deleted+added, and deleted pre-turn untracked files', async () => {
    const repoDir = join(rootTmp, 'proj-diff-types')
    const origBinary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xfe, 0xff])
    initGitRepo(repoDir, {
      'image.bin': origBinary,
      'run.sh': '#!/bin/sh\necho hi\n',
      'rename-me.txt': 'identical content for rename detection\nline 2\nline 3\n'
    })
    chmodSync(join(repoDir, 'run.sh'), 0o644)
    writeFileSync(join(repoDir, 'untracked-del.txt'), 'restore-this-untracked\n')

    const project = createProjectWithRepos('DiffTypes', repoDir, ['.'])
    const manifest = await createCheckpoints(project)

    // Binary change, mode-only change, exact rename, and deletion of pre-turn untracked file.
    writeFileSync(join(repoDir, 'image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x99, 0xfe, 0xff]))
    chmodSync(join(repoDir, 'run.sh'), 0o755)
    renameSync(join(repoDir, 'rename-me.txt'), join(repoDir, 'renamed-target.txt'))
    rmSync(join(repoDir, 'untracked-del.txt'))

    const msgId = newTurnMessage(project.id)
    const diff = await diffSinceCheckpoint(manifest, { messageId: msgId })
    expect(diff.changes).toEqual([
      { repo: '.', path: 'image.bin', status: 'modified' },
      { repo: '.', path: 'rename-me.txt', status: 'deleted' },
      { repo: '.', path: 'renamed-target.txt', status: 'added' },
      { repo: '.', path: 'run.sh', status: 'modified' },
      { repo: '.', path: 'untracked-del.txt', status: 'deleted' }
    ])

    finishTurn(msgId)
    const restored = await restoreCheckpoint(msgId)
    expect(restored.ok).toBe(true)

    expect(readFileSync(join(repoDir, 'image.bin'))).toEqual(origBinary)
    expect(statSync(join(repoDir, 'run.sh')).mode & 0o111).toBe(0)
    expect(readFileSync(join(repoDir, 'rename-me.txt'), 'utf8')).toContain('identical content')
    expect(existsSync(join(repoDir, 'renamed-target.txt'))).toBe(false)
    expect(readFileSync(join(repoDir, 'untracked-del.txt'), 'utf8')).toBe('restore-this-untracked\n')
  })

  it('supports unborn repositories (empty, staged, and pre-turn untracked) and rejects restore after first commit', async () => {
    const repoDir = join(rootTmp, 'proj-unborn')
    initGitRepo(repoDir) // No commits at all -> unborn HEAD.
    writeFileSync(join(repoDir, 'staged.txt'), 'staged-before-commit\n')
    git(repoDir, 'add', 'staged.txt')
    writeFileSync(join(repoDir, 'untracked.txt'), 'unborn-untracked\n')
    const indexBefore = git(repoDir, 'ls-files', '--stage')

    const project = createProjectWithRepos('Unborn', repoDir, ['.'])
    const manifest = await createCheckpoints(project)
    expect(manifest.repos[0].head).toBeNull()
    expect(manifest.repos[0].headRef).toBe('refs/heads/main')

    // Repo remains unborn after checkpoint.
    expect(() => git(repoDir, 'rev-parse', '--verify', 'HEAD')).toThrow()
    expect(git(repoDir, 'ls-files', '--stage')).toBe(indexBefore)

    // Edit staged, delete untracked, add new file.
    writeFileSync(join(repoDir, 'staged.txt'), 'changed-by-agent\n')
    rmSync(join(repoDir, 'untracked.txt'))
    writeFileSync(join(repoDir, 'agent-created.txt'), 'hello\n')

    const msgId = newTurnMessage(project.id)
    const diff = await diffSinceCheckpoint(manifest, { messageId: msgId })
    expect(diff.historyChanges).toEqual([])
    expect(diff.changes).toEqual([
      { repo: '.', path: 'agent-created.txt', status: 'added' },
      { repo: '.', path: 'staged.txt', status: 'modified' },
      { repo: '.', path: 'untracked.txt', status: 'deleted' }
    ])

    finishTurn(msgId)
    const restored = await restoreCheckpoint(msgId)
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(repoDir, 'staged.txt'), 'utf8')).toBe('staged-before-commit\n')
    expect(readFileSync(join(repoDir, 'untracked.txt'), 'utf8')).toBe('unborn-untracked\n')
    expect(existsSync(join(repoDir, 'agent-created.txt'))).toBe(false)
    expect(git(repoDir, 'ls-files', '--stage')).toBe(indexBefore)
    expect(() => git(repoDir, 'rev-parse', '--verify', 'HEAD')).toThrow()

    // Now make a second turn, create an initial commit (history shift), and verify restore refuses.
    const manifest2 = await createCheckpoints(project)
    writeFileSync(join(repoDir, 'untracked.txt'), 'edited-again\n')
    const msgId2 = newTurnMessage(project.id)
    await diffSinceCheckpoint(manifest2, { messageId: msgId2 })
    finishTurn(msgId2)
    git(repoDir, 'commit', '-q', '-m', 'first commit')

    const refused = await restoreCheckpoint(msgId2)
    expect(refused).toMatchObject({ ok: false, reason: 'history_changed' })
    expect(readFileSync(join(repoDir, 'untracked.txt'), 'utf8')).toBe('edited-again\n')
    expect(repo.getChatMessage(msgId2)?.undoneAt).toBeNull()
  })

  it('detects HEAD and non-internal ref changes, ignores internal refs/aide/chat/*, and refuses restore on history shift', async () => {
    const repoDir = join(rootTmp, 'proj-history')
    initGitRepo(repoDir, { 'a.txt': 'v1\n' })
    const project = createProjectWithRepos('History', repoDir, ['.'])

    const manifest1 = await createCheckpoints(project)
    writeFileSync(join(repoDir, 'a.txt'), 'v2\n')
    const msg1 = newTurnMessage(project.id)
    const diff1 = await diffSinceCheckpoint(manifest1, { messageId: msg1 })
    finishTurn(msg1)

    // Creating another internal checkpoint ref must NOT look like a history/ref shift.
    const manifest2 = await createCheckpoints(project)
    expect(manifest2.repos[0].refsDigest).toBe(manifest1.repos[0].refsDigest)
    expect(diff1.historyChanges).toEqual([])

    // Creating a tag outside refs/aide/ changes refsDigest even though HEAD did not move.
    git(repoDir, 'tag', 'v1.0')
    const diffAfterTag = await diffSinceCheckpoint(manifest1)
    expect(diffAfterTag.historyChanges).toHaveLength(1)

    const refusedTag = await restoreCheckpoint(msg1)
    expect(refusedTag).toMatchObject({ ok: false, reason: 'history_changed' })
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('v2\n')

    // Removing the tag restores the exact refsDigest so undo works again.
    git(repoDir, 'tag', '-d', 'v1.0')

    // Detaching HEAD at the same commit still shifts headRef and refuses restore.
    git(repoDir, 'checkout', '-q', '--detach', 'HEAD')
    const refusedDetach = await restoreCheckpoint(msg1)
    expect(refusedDetach).toMatchObject({ ok: false, reason: 'history_changed' })

    // Returning to main restores HEAD and refsDigest; now commit moves HEAD and refuses restore.
    git(repoDir, 'checkout', '-q', 'main')
    writeFileSync(join(repoDir, 'other.txt'), 'commit-file\n')
    git(repoDir, 'add', 'other.txt')
    git(repoDir, 'commit', '-q', '-m', 'advance history')
    const refusedCommit = await restoreCheckpoint(msg1)
    expect(refusedCommit).toMatchObject({ ok: false, reason: 'history_changed' })
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('v2\n')
  })

  it('restores all files beyond the 200-file public truncation limit', async () => {
    const repoDir = join(rootTmp, 'proj-large-undo')
    const initial: Record<string, string> = {}
    for (let i = 0; i < 5; i++) initial[`base-${i}.txt`] = `orig-${i}\n`
    initGitRepo(repoDir, initial)

    const project = createProjectWithRepos('LargeUndo', repoDir, ['.'])
    const manifest = await createCheckpoints(project)

    for (let i = 0; i < 5; i++) writeFileSync(join(repoDir, `base-${i}.txt`), `modified-${i}\n`)
    for (let i = 0; i < 225; i++) writeFileSync(join(repoDir, `added-${String(i).padStart(3, '0')}.txt`), `new-${i}\n`)

    const msgId = newTurnMessage(project.id)
    const diff = await diffSinceCheckpoint(manifest, { messageId: msgId })
    expect(diff.changes).toHaveLength(230)
    expect(diff.changesTruncated).toBe(true)

    // Public message truncates at 200, while internal turn state preserves all 230.
    const pub = repo.getChatMessage(msgId)!
    expect(pub.changes).toHaveLength(200)
    expect(pub.changesTruncated).toBe(true)
    expect(repo.getChatTurnState(msgId)?.changes).toHaveLength(230)

    finishTurn(msgId)
    const restored = await restoreCheckpoint(msgId)
    expect(restored.ok).toBe(true)
    if (!restored.ok) throw new Error(restored.error)
    expect(restored.restored).toHaveLength(230)

    for (let i = 0; i < 5; i++) {
      expect(readFileSync(join(repoDir, `base-${i}.txt`), 'utf8')).toBe(`orig-${i}\n`)
    }
    for (let i = 0; i < 225; i++) {
      expect(existsSync(join(repoDir, `added-${String(i).padStart(3, '0')}.txt`))).toBe(false)
    }
  })

  it('rejects conflicted/mid-merge repos and describes partial restore failures without marking undone', async () => {
    // 1. Conflicted repo rejected at createCheckpoints time.
    const conflictDir = join(rootTmp, 'proj-conflict')
    initGitRepo(conflictDir, { 'shared.txt': 'base\n' })
    git(conflictDir, 'checkout', '-q', '-b', 'side')
    writeFileSync(join(conflictDir, 'shared.txt'), 'side\n')
    git(conflictDir, 'commit', '-q', '-am', 'side')
    git(conflictDir, 'checkout', '-q', 'main')
    writeFileSync(join(conflictDir, 'shared.txt'), 'main\n')
    git(conflictDir, 'commit', '-q', '-am', 'main')
    expect(() => git(conflictDir, 'merge', 'side')).toThrow()

    const conflictProject = createProjectWithRepos('Conflict', conflictDir, ['.'])
    await expect(createCheckpoints(conflictProject)).rejects.toThrow(CheckpointError)

    // 2. Partial failure on restore leaves undoneAt null and reports restored & failed files.
    const partialDir = join(rootTmp, 'proj-partial')
    initGitRepo(partialDir, { 'ok.txt': 'ok-orig\n', 'blocked.txt': 'blocked-orig\n' })
    const partialProject = createProjectWithRepos('Partial', partialDir, ['.'])
    const manifest = await createCheckpoints(partialProject)

    writeFileSync(join(partialDir, 'ok.txt'), 'ok-edited\n')
    rmSync(join(partialDir, 'blocked.txt'))

    const msgId = newTurnMessage(partialProject.id)
    await diffSinceCheckpoint(manifest, { messageId: msgId })
    finishTurn(msgId)

    // Replace deleted file path with a non-empty directory before undo.
    mkdirSync(join(partialDir, 'blocked.txt'))
    writeFileSync(join(partialDir, 'blocked.txt/keep.txt'), 'user-dir-file\n')

    const partial = await restoreCheckpoint(msgId)
    expect(partial.ok).toBe(false)
    if (partial.ok) throw new Error('expected partial failure')
    expect(partial.reason).toBe('partial_failure')
    expect(partial.partial).toBe(true)
    expect(partial.restored).toEqual([{ repo: '.', path: 'ok.txt', status: 'modified' }])
    expect(partial.failed).toHaveLength(1)
    expect(partial.failed[0].path).toBe('blocked.txt')
    expect(partial.error).toContain('Partially restored 1 of 2')
    expect(partial.error).toContain('blocked.txt')

    // ok.txt was restored, user directory was not destroyed, turn NOT marked undone.
    expect(readFileSync(join(partialDir, 'ok.txt'), 'utf8')).toBe('ok-orig\n')
    expect(readFileSync(join(partialDir, 'blocked.txt/keep.txt'), 'utf8')).toBe('user-dir-file\n')
    expect(repo.getChatMessage(msgId)?.undoneAt).toBeNull()

    // 3. Forged `added` status on a file that existed in checkpoint is refused (never deletes pre-existing files).
    rmSync(join(partialDir, 'blocked.txt'), { recursive: true, force: true })
    writeFileSync(join(partialDir, 'blocked.txt'), 'blocked-orig\n')
    const forgedId = newTurnMessage(partialProject.id)
    repo.setChatTurnChanges(forgedId, [{ repo: '.', path: 'ok.txt', status: 'added' }], manifest.checkpoints)
    finishTurn(forgedId)
    const forged = await restoreCheckpoint(forgedId)
    expect(forged).toMatchObject({ ok: false, reason: 'invalid_state' })
    expect(existsSync(join(partialDir, 'ok.txt'))).toBe(true)

    // 4. Refuses restore when an approved operation is currently running for the project.
    const approval = repo.createChatApproval({
      projectId: partialProject.id,
      messageId: msgId,
      title: 'Deploy',
      reason: 'Ready',
      action: { kind: 'repo_deploy', repo: '.' },
      preview: 'deploy',
      fingerprint: 'fp'
    })
    repo.transitionChatApproval(approval.id, 'pending', 'approved')
    repo.transitionChatApproval(approval.id, 'approved', 'running')
    const busy = await restoreCheckpoint(msgId)
    expect(busy).toMatchObject({ ok: false, reason: 'busy' })
  })
})

describe('scope boundaries, uncovered files, submodules, symlinks and loose snapshot limits', () => {
  it('excludes hidden/nested/unknown repos, submodules, gitignored files, >50 MiB untracked files, and outside symlinks and reports them to the guard', async () => {
    const ws = join(rootTmp, 'workspace-scope')
    const appRepo = join(ws, 'app')
    const hiddenRepo = join(ws, 'hidden-repo')
    const unknownRepo = join(ws, 'scratch/unknown-repo')
    const nestedRepo = join(appRepo, 'nested-repo')
    const submodSource = join(rootTmp, 'submod-src')

    initGitRepo(submodSource, { 'lib.txt': 'submod-content\n' })
    initGitRepo(appRepo, {
      '.gitignore': 'secret.env\nignored-dir/\n',
      'tracked.txt': 'tracked\n'
    })
    // Add a real git submodule inside appRepo.
    git(appRepo, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', submodSource, 'submod')
    git(appRepo, 'commit', '-q', '-m', 'add submodule')

    // Gitignored files & >50 MiB sparse untracked file inside appRepo.
    writeFileSync(join(appRepo, 'secret.env'), 'API_KEY=123\n')
    mkdirSync(join(appRepo, 'ignored-dir'), { recursive: true })
    writeFileSync(join(appRepo, 'ignored-dir/dump.txt'), 'ignored\n')

    const hugePath = join(appRepo, 'huge.bin')
    writeFileSync(hugePath, '')
    truncateSync(hugePath, MAX_UNTRACKED_FILE_BYTES + 1)

    // Nested git repo inside appRepo, hidden sibling repo, unknown repo, loose file, outside symlink.
    initGitRepo(nestedRepo, { 'inner.txt': 'nested\n' })
    initGitRepo(hiddenRepo, { 'hidden.txt': 'hidden\n' })
    initGitRepo(unknownRepo, { 'unknown.txt': 'unknown\n' })

    writeFileSync(join(ws, 'notes.md'), 'workspace note\n')
    writeFileSync(join(outsideDir, 'external.txt'), 'do-not-traverse\n')
    symlinkSync(outsideDir, join(ws, 'escape'))

    const project = createProjectWithRepos('MultiScope', ws, ['app', 'hidden-repo'], ['hidden-repo'])
    const manifest = await createCheckpoints(project)

    // Never initializes .git in workspace root.
    expect(existsSync(join(ws, '.git'))).toBe(false)

    expect(manifest.coverage.repos).toEqual([canonicalPath(appRepo)])
    expect(manifest.coverage.looseSnapshot).toBe(true)
    expect(manifest.loose?.fileCount).toBe(1) // Only notes.md; repos & outside symlink excluded.
    expect(manifest.loose?.skippedSymlinks).toContain(canonicalPath(ws) + '/escape')

    // Verify huge.bin, gitignored, and nested files were NOT included in appRepo's checkpoint tree.
    const treeFiles = git(appRepo, 'ls-tree', '-r', '--name-only', manifest.repos[0].tree).split('\n')
    expect(treeFiles).toContain('tracked.txt')
    expect(treeFiles).not.toContain('huge.bin')
    expect(treeFiles).not.toContain('secret.env')
    expect(treeFiles).not.toContain('ignored-dir/dump.txt')
    expect(treeFiles).not.toContain('nested-repo/inner.txt')

    // Verify GuardContext built directly from manifest.coverage passes validation and enforces every boundary!
    const guardCtx: GuardContext = validateGuardContext({
      ...manifest.coverage,
      allowGitCommit: false
    })

    expect(checkGuardPath('tracked.txt', guardCtx, appRepo).allow).toBe(true)
    expect(checkGuardPath('notes.md', guardCtx, ws).allow).toBe(true)

    // Uncovered & forbidden boundaries MUST all be denied by the guard.
    expect(checkGuardPath('secret.env', guardCtx, appRepo).allow).toBe(false)
    expect(checkGuardPath('ignored-dir/dump.txt', guardCtx, appRepo).allow).toBe(false)
    expect(checkGuardPath('huge.bin', guardCtx, appRepo).allow).toBe(false)
    expect(checkGuardPath('nested-repo/inner.txt', guardCtx, appRepo).allow).toBe(false)
    expect(checkGuardPath('submod/lib.txt', guardCtx, appRepo).allow).toBe(false)
    expect(checkGuardPath('hidden-repo/hidden.txt', guardCtx, ws).allow).toBe(false)
    expect(checkGuardPath('scratch/unknown-repo/unknown.txt', guardCtx, ws).allow).toBe(false)
    expect(checkGuardPath('escape/external.txt', guardCtx, ws).allow).toBe(false)
    expect(checkGuardPath(manifest.manifestPath, guardCtx, ws, 'read').allow).toBe(false)
    expect(checkGuardPath(manifest.manifestPath, guardCtx, ws, 'write').allow).toBe(false)

    // Explicit uncoveredPaths assertions.
    expect(manifest.coverage.uncoveredPaths).toEqual(
      expect.arrayContaining([
        canonicalPath(join(appRepo, 'secret.env')),
        canonicalPath(join(appRepo, 'ignored-dir')),
        canonicalPath(hugePath),
        canonicalPath(nestedRepo),
        canonicalPath(join(appRepo, 'submod')),
        canonicalPath(hiddenRepo),
        canonicalPath(unknownRepo),
        join(canonicalPath(ws), 'escape')
      ])
    )
  })

  it('snapshots, diffs, and restores loose workspace files without traversing symlinks outside', async () => {
    const ws = join(rootTmp, 'loose-only')
    mkdirSync(join(ws, 'docs'), { recursive: true })
    const origBin = Buffer.from([0x00, 0x01, 0x02, 0xff])
    writeFileSync(join(ws, 'docs/plan.md'), '# Plan v1\n')
    writeFileSync(join(ws, 'data.bin'), origBin)
    writeFileSync(join(ws, 'tool.sh'), '#!/bin/sh\n')
    chmodSync(join(ws, 'tool.sh'), 0o644)

    // Symlink pointing outside to a directory with many/large files must never be traversed.
    for (let i = 0; i < 5; i++) writeFileSync(join(outsideDir, `out-${i}.txt`), 'x'.repeat(1024))
    symlinkSync(outsideDir, join(ws, 'outside-link'))

    const project = createProjectWithRepos('LooseOnly', ws, [])
    const manifest = await createCheckpoints(project)

    expect(existsSync(join(ws, '.git'))).toBe(false)
    expect(manifest.repos).toEqual([])
    expect(manifest.loose?.complete).toBe(true)
    expect(manifest.loose?.fileCount).toBe(3)
    expect(manifest.coverage.looseSnapshot).toBe(true)

    // Mutate loose files: modify, binary modify, mode change, add.
    writeFileSync(join(ws, 'docs/plan.md'), '# Plan v2\n')
    writeFileSync(join(ws, 'data.bin'), Buffer.from([0xaa, 0xbb]))
    chmodSync(join(ws, 'tool.sh'), 0o755)
    mkdirSync(join(ws, 'extra'), { recursive: true })
    writeFileSync(join(ws, 'extra/added.txt'), 'created\n')

    const msgId = newTurnMessage(project.id)
    const diff = await diffSinceCheckpoint(manifest, { messageId: msgId })
    expect(diff.changes).toEqual([
      { repo: WORKSPACE_TARGET, path: 'data.bin', status: 'modified' },
      { repo: WORKSPACE_TARGET, path: 'docs/plan.md', status: 'modified' },
      { repo: WORKSPACE_TARGET, path: 'extra/added.txt', status: 'added' },
      { repo: WORKSPACE_TARGET, path: 'tool.sh', status: 'modified' }
    ])

    finishTurn(msgId)
    const restored = await restoreCheckpoint(msgId)
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(ws, 'docs/plan.md'), 'utf8')).toBe('# Plan v1\n')
    expect(readFileSync(join(ws, 'data.bin'))).toEqual(origBin)
    expect(statSync(join(ws, 'tool.sh')).mode & 0o111).toBe(0)
    expect(existsSync(join(ws, 'extra'))).toBe(false)
    expect(lstatSync(join(ws, 'outside-link')).isSymbolicLink()).toBe(true)
    expect(existsSync(join(outsideDir, 'out-0.txt'))).toBe(true)
  })

  it('enforces loose snapshot 2000-file and 20 MiB limits and never silently permits writes when incomplete', async () => {
    expect(MAX_LOOSE_FILES).toBe(2_000)
    expect(MAX_LOOSE_BYTES).toBe(20 * 1024 * 1024)

    // 1. Exceeds 2000-file limit (with a sibling covered git repo).
    const wsFiles = join(rootTmp, 'loose-too-many')
    const appRepo = join(wsFiles, 'app')
    initGitRepo(appRepo, { 'ok.txt': 'ok\n' })
    mkdirSync(join(wsFiles, 'many'), { recursive: true })
    for (let i = 0; i < MAX_LOOSE_FILES + 1; i++) {
      writeFileSync(join(wsFiles, 'many', `f${i}.txt`), 'a')
    }

    const projMany = createProjectWithRepos('ManyLoose', wsFiles, ['app'])
    const mMany = await createCheckpoints(projMany)
    expect(mMany.loose?.complete).toBe(false)
    expect(mMany.loose?.limitExceeded).toBe('files')
    expect(mMany.coverage.looseSnapshot).toBe(false)

    const ctxMany: GuardContext = validateGuardContext({ ...mMany.coverage, allowGitCommit: false })
    expect(checkGuardPath('many/f0.txt', ctxMany, wsFiles).allow).toBe(false)
    expect(checkGuardPath('brand-new-loose.txt', ctxMany, wsFiles).allow).toBe(false)
    expect(checkGuardPath('ok.txt', ctxMany, appRepo).allow).toBe(true)

    // 2. Exceeds 20 MiB byte limit.
    const wsBytes = join(rootTmp, 'loose-too-big')
    mkdirSync(wsBytes, { recursive: true })
    writeFileSync(join(wsBytes, 'small.txt'), 'ok\n')
    const bigLoose = join(wsBytes, 'big.bin')
    writeFileSync(bigLoose, '')
    truncateSync(bigLoose, MAX_LOOSE_BYTES + 1)

    const directSnap = await snapshotLooseFiles(wsBytes, { storageDir })
    expect(directSnap.complete).toBe(false)
    expect(directSnap.limitExceeded).toBe('bytes')
    expect(directSnap.uncoveredPaths).toContain(canonicalPath(bigLoose))

    const projBig = createProjectWithRepos('BigLoose', wsBytes, [])
    const mBig = await createCheckpoints(projBig)
    expect(mBig.loose?.complete).toBe(false)
    expect(mBig.coverage.looseSnapshot).toBe(false)

    const ctxBig: GuardContext = validateGuardContext({ ...mBig.coverage, allowGitCommit: false })
    expect(checkGuardPath('small.txt', ctxBig, wsBytes).allow).toBe(false)
    expect(checkGuardPath('big.bin', ctxBig, wsBytes).allow).toBe(false)
  })
})

describe('multi-repo locking and checkpoint pruning', () => {
  it('restores multiple repos under deterministic locks and serializes concurrent undo calls', async () => {
    const ws = join(rootTmp, 'multi-lock')
    const repoB = join(ws, 'b-repo')
    const repoA = join(ws, 'a-repo')
    initGitRepo(repoB, { 'b.txt': 'b1\n' })
    initGitRepo(repoA, { 'a.txt': 'a1\n' })

    const project = createProjectWithRepos('MultiLock', ws, ['b-repo', 'a-repo'])
    const manifest = await createCheckpoints(project)

    writeFileSync(join(repoA, 'a.txt'), 'a2\n')
    writeFileSync(join(repoB, 'b.txt'), 'b2\n')
    writeFileSync(join(ws, 'loose.txt'), 'new-loose\n')

    const msgId = newTurnMessage(project.id)
    const diff = await diffSinceCheckpoint(manifest, { messageId: msgId })
    expect(diff.changes).toHaveLength(3)
    finishTurn(msgId)

    // Launch two concurrent restores for the same message: exactly one succeeds, one sees already_undone.
    const [r1, r2] = await Promise.all([restoreCheckpoint(msgId), restoreCheckpoint(msgId)])
    const okResults = [r1, r2].filter((r) => r.ok)
    const failedResults = [r1, r2].filter((r) => !r.ok)
    expect(okResults).toHaveLength(1)
    expect(failedResults).toHaveLength(1)
    expect(failedResults[0]).toMatchObject({ ok: false, reason: 'already_undone' })
    expect(readFileSync(join(repoA, 'a.txt'), 'utf8')).toBe('a1\n')
    expect(readFileSync(join(repoB, 'b.txt'), 'utf8')).toBe('b1\n')
    expect(existsSync(join(ws, 'loose.txt'))).toBe(false)
  })

  it('prunes checkpoints after 30 days and invalidates undoable in DB and git refs', async () => {
    const ws = join(rootTmp, 'prune-ttl')
    const appRepo = join(ws, 'app')
    initGitRepo(appRepo, { 'a.txt': 'v1\n' })
    writeFileSync(join(ws, 'note.txt'), 'n1\n')
    const project = createProjectWithRepos('PruneTTL', ws, ['app'])

    const t0 = 1_700_000_000_000
    const manifest = await createCheckpoints(project, { now: t0 })
    writeFileSync(join(appRepo, 'a.txt'), 'v2\n')
    writeFileSync(join(ws, 'note.txt'), 'n2\n')
    const msgId = newTurnMessage(project.id)
    await diffSinceCheckpoint(manifest, { messageId: msgId })
    finishTurn(msgId)

    // Not expired yet (29 days later).
    const early = await pruneCheckpoints({ projectId: project.id, now: t0 + CHECKPOINT_TTL_MS - 1_000 })
    expect(early.prunedRefs).toBe(0)
    expect(early.invalidatedMessages).toEqual([])
    expect(existsSync(manifest.loose!.storageDir)).toBe(true)

    // Expired at 30 days.
    const pruned = await pruneCheckpoints({ projectId: project.id, now: t0 + CHECKPOINT_TTL_MS + 1 })
    expect(pruned.prunedRefs).toBe(1)
    expect(pruned.prunedLooseSnapshots).toBe(1)
    expect(pruned.invalidatedMessages).toEqual([msgId])

    expect(git(appRepo, 'for-each-ref', CHECKPOINT_REF_PREFIX)).toBe('')
    expect(existsSync(manifest.loose!.storageDir)).toBe(false)
    expect(repo.getChatMessage(msgId)?.undoable).toBe(false)

    // Repeating prune is a clean no-op and keeps undoable false.
    const repeat = await pruneCheckpoints({ projectId: project.id, now: t0 + CHECKPOINT_TTL_MS + 10 })
    expect(repeat.invalidatedMessages).toEqual([])
    expect(repo.getChatMessage(msgId)?.undoable).toBe(false)

    const undo = await restoreCheckpoint(msgId, { now: t0 + CHECKPOINT_TTL_MS + 10 })
    expect(undo).toMatchObject({ ok: false, reason: 'expired' })
  })

  it('prunes beyond max 50 checkpoints per repo, invalidates oldest undoable turns, and keeps newest 50 intact', async () => {
    const repoDir = join(rootTmp, 'prune-cap')
    initGitRepo(repoDir, { 'counter.txt': '0\n' })
    const project = createProjectWithRepos('PruneCap', repoDir, ['.'])

    const baseNow = Date.now()
    const msgIds: string[] = []
    let templateCp!: Awaited<ReturnType<typeof createCheckpoints>>['repos'][number]

    // Create the 3 oldest turns with full createCheckpoints + diffSinceCheckpoint.
    for (let i = 0; i < 3; i++) {
      const manifest = await createCheckpoints(project, { now: baseNow + i })
      templateCp = manifest.repos[0]
      writeFileSync(join(repoDir, 'counter.txt'), `${i + 1}\n`)
      const msgId = newTurnMessage(project.id, `Turn ${i}`)
      await diffSinceCheckpoint(manifest, { messageId: msgId })
      finishTurn(msgId)
      msgIds.push(msgId)
    }

    // Batch-register 49 intermediate real git checkpoint refs + DB turns to test the exact default 50-ref cap quickly.
    const refUpdates: string[] = []
    for (let i = 3; i < 52; i++) {
      const ts = baseNow + i
      const id = `${ts.toString(36).padStart(9, '0')}-${i.toString(36).padStart(4, '0')}-mid${i}`
      const ref = `${CHECKPOINT_REF_PREFIX}${id}`
      refUpdates.push(`update ${ref} ${templateCp.commit}`)
      const msgId = newTurnMessage(project.id, `Turn ${i}`)
      repo.setChatTurnChanges(msgId, [{ repo: '.', path: 'counter.txt', status: 'modified' }], [
        { ...templateCp, id, ref, createdAt: ts, expiresAt: ts + CHECKPOINT_TTL_MS }
      ])
      finishTurn(msgId)
      msgIds.push(msgId)
    }
    execFileSync('git', ['update-ref', '--stdin'], {
      cwd: repoDir,
      input: `${refUpdates.join('\n')}\n`,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    // Create the 53rd (newest) turn with full createCheckpoints + diffSinceCheckpoint.
    writeFileSync(join(repoDir, 'counter.txt'), '52\n')
    const lastManifest = await createCheckpoints(project, { now: baseNow + 52 })
    writeFileSync(join(repoDir, 'counter.txt'), '53\n')
    const lastMsgId = newTurnMessage(project.id, 'Turn 52')
    await diffSinceCheckpoint(lastManifest, { messageId: lastMsgId })
    finishTurn(lastMsgId)
    msgIds.push(lastMsgId)

    const refsBefore = git(repoDir, 'for-each-ref', '--format=%(refname)', CHECKPOINT_REF_PREFIX).split('\n').filter(Boolean)
    expect(refsBefore).toHaveLength(53)

    const pruned = await pruneCheckpoints({ projectId: project.id, now: baseNow + 100 })
    expect(pruned.prunedRefs).toBe(3)
    expect(pruned.invalidatedMessages).toHaveLength(3)
    expect(new Set(pruned.invalidatedMessages)).toEqual(new Set(msgIds.slice(0, 3)))

    const refsAfter = git(repoDir, 'for-each-ref', '--format=%(refname)', CHECKPOINT_REF_PREFIX).split('\n').filter(Boolean)
    expect(refsAfter).toHaveLength(50)

    // Oldest 3 turns are invalidated; newest 50 remain undoable.
    for (const oldId of msgIds.slice(0, 3)) {
      expect(repo.getChatMessage(oldId)?.undoable).toBe(false)
      expect(await restoreCheckpoint(oldId)).toMatchObject({ ok: false, reason: 'expired' })
    }
    for (const recentId of msgIds.slice(3)) {
      expect(repo.getChatMessage(recentId)?.undoable).toBe(true)
    }

    // Newest turn still restores accurately.
    const latestUndo = await restoreCheckpoint(msgIds[52])
    expect(latestUndo.ok).toBe(true)
    expect(readFileSync(join(repoDir, 'counter.txt'), 'utf8')).toBe('52\n')
  }, 15_000)

  it('invalidates a multi-repo turn when one of its repositories is pruned, and handles file/directory replacements and added external symlinks safely', async () => {
    const ws = join(rootTmp, 'multi-prune-and-df')
    const repoA = join(ws, 'repo-a')
    const repoB = join(ws, 'repo-b')
    initGitRepo(repoA, { 'file-to-dir': 'was-a-file\n', 'dir-to-file/inner.txt': 'was-in-dir\n' })
    initGitRepo(repoB, { 'b.txt': 'b0\n' })
    writeFileSync(join(outsideDir, 'precious.txt'), 'never-delete-target\n')

    const project = createProjectWithRepos('MultiEdge', ws, ['repo-a', 'repo-b'])
    const baseNow = Date.now()

    // Turn 1: D/F replacements + new symlink pointing outside inside repoA, edit in repoB.
    const m1 = await createCheckpoints(project, { now: baseNow })
    rmSync(join(repoA, 'file-to-dir'))
    mkdirSync(join(repoA, 'file-to-dir'))
    writeFileSync(join(repoA, 'file-to-dir/child.txt'), 'child\n')
    rmSync(join(repoA, 'dir-to-file'), { recursive: true })
    writeFileSync(join(repoA, 'dir-to-file'), 'now-a-file\n')
    symlinkSync(outsideDir, join(repoA, 'added-outside-link'))
    writeFileSync(join(repoB, 'b.txt'), 'b1\n')

    const msg1 = newTurnMessage(project.id, 'Turn 1')
    const diff1 = await diffSinceCheckpoint(m1, { messageId: msg1 })
    expect(diff1.changes).toEqual(
      expect.arrayContaining([
        { repo: 'repo-a', path: 'added-outside-link', status: 'added' },
        { repo: 'repo-a', path: 'dir-to-file', status: 'added' },
        { repo: 'repo-a', path: 'dir-to-file/inner.txt', status: 'deleted' },
        { repo: 'repo-a', path: 'file-to-dir', status: 'deleted' },
        { repo: 'repo-a', path: 'file-to-dir/child.txt', status: 'added' },
        { repo: 'repo-b', path: 'b.txt', status: 'modified' }
      ])
    )
    finishTurn(msg1)

    // Restore Turn 1: D/F swaps reverse cleanly and added external symlink is unlinked without touching target!
    const undo1 = await restoreCheckpoint(msg1)
    expect(undo1.ok).toBe(true)
    expect(readFileSync(join(repoA, 'file-to-dir'), 'utf8')).toBe('was-a-file\n')
    expect(readFileSync(join(repoA, 'dir-to-file/inner.txt'), 'utf8')).toBe('was-in-dir\n')
    expect(existsSync(join(repoA, 'added-outside-link'))).toBe(false)
    expect(readFileSync(join(outsideDir, 'precious.txt'), 'utf8')).toBe('never-delete-target\n')
    expect(readFileSync(join(repoB, 'b.txt'), 'utf8')).toBe('b0\n')

    // Turn 2 touches both repos, then Turn 3 & 4 touch only repoA (separate project pointing at repoA).
    const m2 = await createCheckpoints(project, { now: baseNow + 10 })
    writeFileSync(join(repoA, 'file-to-dir'), 't2\n')
    writeFileSync(join(repoB, 'b.txt'), 'b2\n')
    const msg2 = newTurnMessage(project.id, 'Turn 2')
    await diffSinceCheckpoint(m2, { messageId: msg2 })
    finishTurn(msg2)
    expect(repo.getChatMessage(msg2)?.undoable).toBe(true)

    const projAOnly = createProjectWithRepos('RepoAOnly', repoA, ['.'])
    for (let i = 0; i < 2; i++) {
      const m = await createCheckpoints(projAOnly, { now: baseNow + 20 + i })
      writeFileSync(join(repoA, 'file-to-dir'), `t-${i}\n`)
      const id = newTurnMessage(projAOnly.id, `Only A ${i}`)
      await diffSinceCheckpoint(m, { messageId: id })
      finishTurn(id)
    }

    // Pruning with maxPerRepo=2 removes msg2's repoA checkpoint -> invalidates the whole multi-repo turn msg2!
    const pruned = await pruneCheckpoints({ now: baseNow + 100, maxPerRepo: 2 })
    expect(pruned.invalidatedMessages).toContain(msg2)
    expect(repo.getChatMessage(msg2)?.undoable).toBe(false)
    expect(await restoreCheckpoint(msg2)).toMatchObject({ ok: false, reason: 'expired' })
  }, 15_000)

  it('restores symlink <-> regular file replacements and symlink retargeting without EEXIST', async () => {
    const repoDir = join(rootTmp, 'symlink-swap')
    initGitRepo(repoDir, {
      'target.txt': 'target-content\n',
      'other.txt': 'other-content\n',
      'file-to-sym.txt': 'original-regular-file\n'
    })
    symlinkSync('target.txt', join(repoDir, 'sym-to-file'))
    symlinkSync('target.txt', join(repoDir, 'retarget-sym'))
    git(repoDir, 'add', 'sym-to-file', 'retarget-sym')
    git(repoDir, 'commit', '-q', '-m', 'add symlinks')

    const project = createProjectWithRepos('SymSwap', repoDir, ['.'])
    const manifest = await createCheckpoints(project)

    // Replace symlink with regular file, regular file with symlink, and retarget another symlink.
    rmSync(join(repoDir, 'sym-to-file'))
    writeFileSync(join(repoDir, 'sym-to-file'), 'now-a-regular-file\n')
    rmSync(join(repoDir, 'file-to-sym.txt'))
    symlinkSync('other.txt', join(repoDir, 'file-to-sym.txt'))
    rmSync(join(repoDir, 'retarget-sym'))
    symlinkSync('other.txt', join(repoDir, 'retarget-sym'))

    const msgId = newTurnMessage(project.id)
    const diff = await diffSinceCheckpoint(manifest, { messageId: msgId })
    expect(diff.changes).toEqual([
      { repo: '.', path: 'file-to-sym.txt', status: 'modified' },
      { repo: '.', path: 'retarget-sym', status: 'modified' },
      { repo: '.', path: 'sym-to-file', status: 'modified' }
    ])
    finishTurn(msgId)

    const restored = await restoreCheckpoint(msgId)
    expect(restored.ok).toBe(true)
    expect(lstatSync(join(repoDir, 'sym-to-file')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(repoDir, 'sym-to-file'))).toBe('target.txt')
    expect(lstatSync(join(repoDir, 'file-to-sym.txt')).isFile()).toBe(true)
    expect(readFileSync(join(repoDir, 'file-to-sym.txt'), 'utf8')).toBe('original-regular-file\n')
    expect(lstatSync(join(repoDir, 'retarget-sym')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(repoDir, 'retarget-sym'))).toBe('target.txt')
    expect(readFileSync(join(repoDir, 'other.txt'), 'utf8')).toBe('other-content\n')
  })

  it('does not let in-project symlinks targeting covered repos/directories poison prepareGuard and checkGuardPath', async () => {
    const ws = join(rootTmp, 'symlink-coverage')
    const appRepo = join(ws, 'app')
    const libRepo = join(ws, 'lib')
    initGitRepo(appRepo, {
      '.gitignore': 'src-link\nsecret.env\nsecret-link\n',
      'src/index.ts': 'export const x = 1\n'
    })
    initGitRepo(libRepo, { 'util.ts': 'export const u = 2\n' })
    writeFileSync(join(appRepo, 'secret.env'), 'SECRET=1\n')
    writeFileSync(join(ws, 'notes.md'), 'workspace note\n')
    writeFileSync(join(outsideDir, 'ext.txt'), 'external\n')

    // Symlinks pointing to covered targets inside projectRoot must NOT poison uncoveredPaths.
    symlinkSync(appRepo, join(ws, 'current'))
    symlinkSync('../lib', join(appRepo, 'lib-link'))
    symlinkSync('src', join(appRepo, 'src-link'))
    symlinkSync('notes.md', join(ws, 'notes-link'))
    // Symlinks pointing to genuinely uncovered / external / broken targets.
    symlinkSync('secret.env', join(appRepo, 'secret-link'))
    symlinkSync(outsideDir, join(ws, 'escape'))
    symlinkSync(join(rootTmp, 'does-not-exist'), join(ws, 'broken'))

    const project = createProjectWithRepos('SymGuard', ws, ['app', 'lib'])
    const manifest = await createCheckpoints(project)

    const fakeArtifactDir = join(rootTmp, 'guard-bin')
    mkdirSync(fakeArtifactDir, { recursive: true })
    const fakeArtifact = join(fakeArtifactDir, 'agentGuard.js')
    writeFileSync(fakeArtifact, '// fake guard artifact')
    vi.spyOn(guardScript, 'agentGuardScript').mockReturnValue(fakeArtifact)
    vi.spyOn(compatibility, 'requireGuardCompatibility').mockImplementation(() => {})

    const prepared = prepareGuard({
      provider: 'claude',
      cliVersion: 'test',
      profile: 'agent',
      context: { ...manifest.coverage, allowGitCommit: false }
    })
    try {
      const savedCtx = JSON.parse(readFileSync(prepared.contextFile, 'utf8')) as GuardContext
      // Covered targets remain readable, writable, and usable as cwd.
      expect(checkGuardPath('src/index.ts', savedCtx, appRepo, 'read')).toEqual({ allow: true })
      expect(checkGuardPath('src/index.ts', savedCtx, appRepo, 'write')).toEqual({ allow: true })
      expect(checkGuardPath(appRepo, savedCtx, ws, 'cwd')).toEqual({ allow: true })
      expect(checkGuardCommand('git status', savedCtx, appRepo)).toEqual({ allow: true })
      expect(checkGuardPath('util.ts', savedCtx, libRepo, 'read')).toEqual({ allow: true })
      expect(checkGuardPath('util.ts', savedCtx, libRepo, 'write')).toEqual({ allow: true })
      expect(checkGuardPath('notes.md', savedCtx, ws, 'write')).toEqual({ allow: true })

      // Genuinely uncovered/external/broken targets remain blocked.
      expect(checkGuardPath('secret.env', savedCtx, appRepo).allow).toBe(false)
      expect(checkGuardPath('secret-link', savedCtx, appRepo).allow).toBe(false)
      expect(checkGuardPath('escape/ext.txt', savedCtx, ws).allow).toBe(false)
      expect(checkGuardPath('broken', savedCtx, ws).allow).toBe(false)
    } finally {
      prepared.cleanup()
    }
  })

  it('sweeps project-scoped incomplete loose snapshots and orphaned turn manifests without touching other projects', async () => {
    const wsA = join(rootTmp, 'sweep-a')
    const wsB = join(rootTmp, 'sweep-b')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    writeFileSync(join(wsA, 'f1.txt'), 'a1')
    writeFileSync(join(wsA, 'f2.txt'), 'a2')
    writeFileSync(join(wsA, 'f3.txt'), 'a3')
    writeFileSync(join(wsB, 'b1.txt'), 'b1')

    const projA = createProjectWithRepos('SweepA', wsA, [])
    const projB = createProjectWithRepos('SweepB', wsB, [])
    const t0 = 1_700_000_000_000

    // projA creates an incomplete loose snapshot (excluded from manifest.checkpoints) + turn manifest.
    const mA = await createCheckpoints(projA, { now: t0, maxLooseFiles: 2 })
    expect(mA.loose?.complete).toBe(false)
    expect(mA.checkpoints).toEqual([])
    const mB = await createCheckpoints(projB, { now: t0 })

    expect(existsSync(mA.loose!.storageDir)).toBe(true)
    expect(existsSync(dirname(mA.manifestPath))).toBe(true)
    expect(existsSync(mB.loose!.storageDir)).toBe(true)
    expect(existsSync(dirname(mB.manifestPath))).toBe(true)

    const pruned = await pruneCheckpoints({ projectId: projA.id, now: t0 + CHECKPOINT_TTL_MS + 1 })
    expect(pruned.prunedLooseSnapshots).toBe(1)
    expect(existsSync(mA.loose!.storageDir)).toBe(false)
    expect(existsSync(dirname(mA.manifestPath))).toBe(false)
    // Project B's storage dirs are untouched during project A's scoped prune.
    expect(existsSync(mB.loose!.storageDir)).toBe(true)
    expect(existsSync(dirname(mB.manifestPath))).toBe(true)
  })

  it('handles shared repos across projects, preserves newer in-flight checkpoints at cap, and locks loose roots before deletion', async () => {
    // 1. Shared repo across two projects: project-scoped prune sees other project's active refs
    //    and invalidates DB `undoable` if eviction deletes them.
    const sharedRepo = join(rootTmp, 'shared-repo')
    initGitRepo(sharedRepo, { 'shared.txt': 'v0\n' })
    const projA = createProjectWithRepos('SharedA', sharedRepo, ['.'])
    const projB = createProjectWithRepos('SharedB', sharedRepo, ['.'])

    const t0 = Date.now()
    const mB = await createCheckpoints(projB, { now: t0 })
    writeFileSync(join(sharedRepo, 'shared.txt'), 'b1\n')
    const msgB = newTurnMessage(projB.id, 'B turn')
    await diffSinceCheckpoint(mB, { messageId: msgB })
    finishTurn(msgB)

    const mA1 = await createCheckpoints(projA, { now: t0 + 10 })
    writeFileSync(join(sharedRepo, 'shared.txt'), 'a1\n')
    const msgA1 = newTurnMessage(projA.id, 'A turn 1')
    await diffSinceCheckpoint(mA1, { messageId: msgA1 })
    finishTurn(msgA1)

    const mA2 = await createCheckpoints(projA, { now: t0 + 20 })
    writeFileSync(join(sharedRepo, 'shared.txt'), 'a2\n')
    const msgA2 = newTurnMessage(projA.id, 'A turn 2')
    await diffSinceCheckpoint(mA2, { messageId: msgA2 })
    finishTurn(msgA2)

    // Under cap (maxPerRepo=50): project A prune preserves project B's active ref & undoable.
    const underCap = await pruneCheckpoints({ projectId: projA.id, now: t0 + 30, maxPerRepo: 50 })
    expect(underCap.prunedRefs).toBe(0)
    expect(repo.getChatMessage(msgB)?.undoable).toBe(true)

    // Over cap (maxPerRepo=2): oldest ref (msgB) is evicted AND msgB's DB undoable is invalidated!
    const overCap = await pruneCheckpoints({ projectId: projA.id, now: t0 + 30, maxPerRepo: 2 })
    expect(overCap.prunedRefs).toBe(1)
    expect(overCap.invalidatedMessages).toContain(msgB)
    expect(repo.getChatMessage(msgB)?.undoable).toBe(false)
    expect(repo.getChatMessage(msgA1)?.undoable).toBe(true)
    expect(repo.getChatMessage(msgA2)?.undoable).toBe(true)
    expect(await restoreCheckpoint(msgB)).toMatchObject({ ok: false, reason: 'expired' })

    // 2. In-flight checkpoint at maxPerRepo cap must NOT be evicted ahead of older DB checkpoints.
    const ws = join(rootTmp, 'inflight-cap')
    const appRepo = join(ws, 'app')
    initGitRepo(appRepo, { 'f.txt': '0\n' })
    writeFileSync(join(ws, 'loose.txt'), '0\n')
    const projCap = createProjectWithRepos('InFlightCap', ws, ['app'])

    const persistedIds: string[] = []
    for (let i = 0; i < 3; i++) {
      const m = await createCheckpoints(projCap, { now: t0 + 100 + i })
      writeFileSync(join(appRepo, 'f.txt'), `${i + 1}\n`)
      writeFileSync(join(ws, 'loose.txt'), `${i + 1}\n`)
      const id = newTurnMessage(projCap.id, `Persisted ${i}`)
      await diffSinceCheckpoint(m, { messageId: id })
      finishTurn(id)
      persistedIds.push(id)
    }

    // Turn #4 creates checkpoint (in-flight: NOT persisted to chat_messages yet).
    const inFlight = await createCheckpoints(projCap, { now: t0 + 200 })
    writeFileSync(join(appRepo, 'f.txt'), 'inflight\n')
    writeFileSync(join(ws, 'loose.txt'), 'inflight\n')

    const pruneInFlight = await pruneCheckpoints({ projectId: projCap.id, now: t0 + 210, maxPerRepo: 3 })
    // Oldest persisted turn (#0) is evicted; newest in-flight turn (#4) is preserved!
    expect(pruneInFlight.invalidatedMessages).toEqual([persistedIds[0]])
    expect(repo.getChatMessage(persistedIds[0])?.undoable).toBe(false)
    expect(git(appRepo, 'rev-parse', inFlight.repos[0].ref)).toBe(inFlight.repos[0].commit)
    expect(existsSync(inFlight.loose!.storageDir)).toBe(true)

    const inFlightMsg = newTurnMessage(projCap.id, 'In-flight finish')
    await diffSinceCheckpoint(inFlight, { messageId: inFlightMsg })
    finishTurn(inFlightMsg)
    expect((await restoreCheckpoint(inFlightMsg)).ok).toBe(true)
    expect(readFileSync(join(appRepo, 'f.txt'), 'utf8')).toBe('3\n')
    expect(readFileSync(join(ws, 'loose.txt'), 'utf8')).toBe('3\n')

    // 3. Loose snapshot deletion waits for withRepositoryLock(rootPath).
    const lockWs = join(rootTmp, 'loose-lock-race')
    mkdirSync(lockWs, { recursive: true })
    writeFileSync(join(lockWs, 'note.txt'), 'locked\n')
    const projLock = createProjectWithRepos('LooseLock', lockWs, [])
    const mLock = await createCheckpoints(projLock, { now: t0 })

    let releaseLock!: () => void
    let lockAcquired!: () => void
    const held = new Promise<void>((r) => { releaseLock = r })
    const acquired = new Promise<void>((r) => { lockAcquired = r })
    const lockTask = withRepositoryLock(lockWs, async () => {
      lockAcquired()
      await held
    })
    await acquired

    const prunePromise = pruneCheckpoints({ projectId: projLock.id, now: t0 + CHECKPOINT_TTL_MS + 1 })
    // Give prune a tick to reach the root lock; loose dir must NOT be deleted while lock is held.
    await new Promise((r) => setTimeout(r, 30))
    expect(existsSync(mLock.loose!.storageDir)).toBe(true)

    releaseLock()
    await lockTask
    const lockPruned = await prunePromise
    expect(lockPruned.prunedLooseSnapshots).toBe(1)
    expect(existsSync(mLock.loose!.storageDir)).toBe(false)
  }, 15_000)
})
