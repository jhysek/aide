import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  dialog: {}, ipcMain: { handle: vi.fn(), on: vi.fn() }
}))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn(), ensureTerminal: vi.fn(), resizeTerminal: vi.fn(), writeTerminal: vi.fn() }))
vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), cancelTask: vi.fn(), isRunning: vi.fn(() => false) }))

import { initDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { tasks as service } from '../src/main/services/tasks'

let dir: string
let pid: string
const done = () => repo.listTasks(pid).filter((t) => t.column === 'done').sort((a, b) => a.order - b.order).map((t) => t.title)
const mk = (title: string, column: 'backlog' | 'done' = 'backlog') => repo.createTask({ projectId: pid, title, description: '', column })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-done-'))
  initDb(dir)
  pid = repo.createProject('P', join(dir, 'p')).id
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('Done column order', () => {
  it('updateTask puts a task entering Done on top, and keeps it when already there', () => {
    const a = mk('a'); const b = mk('b'); const c = mk('c')
    repo.updateTask(a.id, { column: 'done' })
    repo.updateTask(b.id, { column: 'done' })
    expect(done()).toEqual(['b', 'a'])
    repo.updateTask(a.id, { column: 'done' })
    expect(done()).toEqual(['b', 'a'])
    repo.updateTask(c.id, { column: 'done' })
    expect(done()).toEqual(['c', 'b', 'a'])
  })

  it('move into Done ignores the drop position', async () => {
    const a = mk('a', 'done'); const b = mk('b', 'done'); const x = mk('x')
    await service.move(x.id, 'done', [a.id, x.id, b.id].sort((p, q) => repo.getTask(p).order - repo.getTask(q).order))
    expect(done()[0]).toBe('x')
    expect(done()).toHaveLength(3)
  })

  it('reordering within Done keeps the client order', async () => {
    const a = mk('a', 'done'); const b = mk('b', 'done'); const c = mk('c', 'done')
    await service.move(a.id, 'done', [a.id, b.id, c.id])
    expect(done()).toEqual(['a', 'b', 'c'])
  })

  it('splitTask puts the parent on top of Done', () => {
    const old = mk('old', 'done'); const parent = mk('parent')
    repo.splitTask(parent.id, [{ projectId: pid, title: 'child', description: '' }], 'split')
    expect(done()).toEqual(['parent', 'old'])
    expect(repo.getTask(old.id).column).toBe('done')
  })
})
