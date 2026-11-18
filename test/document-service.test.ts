import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ shell: { showItemInFolder: vi.fn() } }))
vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn() } }))
vi.mock('../src/main/orchestration/pipeline', () => ({ isRunning: vi.fn(() => false) }))

import { shell } from 'electron'
import { getDb, initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { savePlan } from '../src/main/documents'
import { documents } from '../src/main/services/documents'
import { isRunning } from '../src/main/orchestration/pipeline'
import type { Project, Task } from '../src/shared/types'

let root: string
let project: Project
let task: Task
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(isRunning).mockReturnValue(false)
  root = mkdtempSync(join(tmpdir(), 'aide-doc-service-'))
  mkdirSync(join(root, 'project'))
  initDb(join(root, 'data'))
  project = repo.createProject('Project', join(root, 'project'))
  task = repo.createTask({ projectId: project.id, title: 'Plan', description: 'Make a plan', mode: 'plan' })
  task = repo.updateTask(task.id, { documentPath: savePlan(project, task, '# Implementation plan') })
})
afterEach(() => { getDb().$client.close(); rmSync(root, { recursive: true, force: true }) })

describe('documents service', () => {
  it('lists, reads and reveals a linked project document', async () => {
    expect(await documents.list(project.id)).toEqual([expect.objectContaining({ title: 'Implementation plan', taskId: task.id, path: task.documentPath })])
    expect(await documents.read(project.id, task.documentPath!)).toBe('# Implementation plan\n')
    await documents.reveal(project.id, task.documentPath!)
    expect(shell.showItemInFolder).toHaveBeenCalledWith(join(project.path, task.documentPath!))
  })
  it('deletes the document and clears every matching task link, accepting equivalent relative paths', async () => {
    const second = repo.createTask({ projectId: project.id, title: 'Second', description: '', mode: 'plan' })
    repo.updateTask(second.id, { documentPath: task.documentPath })
    await documents.remove(project.id, `./${task.documentPath}`)
    expect(existsSync(join(project.path, task.documentPath!))).toBe(false)
    expect(repo.getTask(task.id).documentPath).toBeNull()
    expect(repo.getTask(second.id).documentPath).toBeNull()
    expect(repo.listTasks(project.id)).toHaveLength(2)
  })
  it('keeps documents that a planner is currently revising', () => {
    vi.mocked(isRunning).mockReturnValue(true)
    expect(() => documents.remove(project.id, `./${task.documentPath}`)).toThrow('Stop the planner')
    expect(existsSync(join(project.path, task.documentPath!))).toBe(true)
    expect(repo.getTask(task.id).documentPath).toBe(task.documentPath)
  })
  it('keeps old linked plans accessible alongside the new documents folder', async () => {
    project.settings.docsDir = 'design/plans'
    repo.updateProject(project.id, { settings: project.settings })
    expect(await documents.list(project.id)).toEqual([expect.objectContaining({ path: task.documentPath, taskId: task.id })])
    const newPath = savePlan(project, { ...task, title: 'Another plan', documentPath: null }, '# Another plan')
    expect((await documents.list(project.id)).map((d) => d.path).sort()).toEqual([task.documentPath, newPath].sort())
    expect(await documents.read(project.id, `./${task.documentPath}`)).toBe('# Implementation plan\n')
    await documents.reveal(project.id, task.documentPath!)
    expect(shell.showItemInFolder).toHaveBeenCalledWith(join(project.path, task.documentPath!))
    await documents.remove(project.id, `./${task.documentPath}`)
    expect(repo.getTask(task.id).documentPath).toBeNull()
    expect(existsSync(join(project.path, task.documentPath!))).toBe(false)
    expect(await documents.list(project.id)).toEqual([expect.objectContaining({ path: newPath })])
  })
  it('does not expose unlinked files outside the current documents folder', () => {
    project.settings.docsDir = 'design/plans'
    repo.updateProject(project.id, { settings: project.settings })
    writeFileSync(join(project.path, 'private.md'), '# Private')
    expect(() => documents.read(project.id, 'private.md')).toThrow()
    expect(() => documents.reveal(project.id, 'private.md')).toThrow()
    expect(() => documents.remove(project.id, 'private.md')).toThrow()
    expect(existsSync(join(project.path, 'private.md'))).toBe(true)
  })
  it('rejects linked documents that escape the project, including symlinks', async () => {
    project.settings.docsDir = 'design/plans'
    repo.updateProject(project.id, { settings: project.settings })
    writeFileSync(join(root, 'outside.md'), '# Outside')
    symlinkSync(join(root, 'outside.md'), join(project.path, 'escape.md'))
    for (const path of ['../outside.md', join(root, 'outside.md'), 'escape.md']) {
      repo.updateTask(task.id, { documentPath: path })
      expect(() => documents.read(project.id, path)).toThrow()
      expect(() => documents.reveal(project.id, path)).toThrow()
      expect(() => documents.remove(project.id, path)).toThrow()
      expect(await documents.list(project.id)).toEqual([])
    }
    expect(existsSync(join(root, 'outside.md'))).toBe(true)
  })
})
