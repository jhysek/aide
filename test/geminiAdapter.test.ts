import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import { isUnavailableError } from '../src/main/agents/fallback'
import { geminiAdapter } from '../src/main/agents/geminiAdapter'
import type { AgentEvent } from '../src/shared/types'

beforeEach(() => {
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
})

describe('geminiAdapter', () => {
  it('configures read-only runs with sandbox-exec write protection, deny --settings, and a read-only guardrail', async () => {
    await geminiAdapter.run({
      cwd: '/project',
      model: 'gemini-4-neon-high',
      prompt: 'Inspect the repo',
      systemAppend: 'Extra system note',
      readOnly: true,
      jsonSchema: { type: 'object' },
      resumeSessionId: 'conv-1',
      images: ['/tmp/imgs/a.png', '/tmp/imgs/b.png']
    }, () => {}).result

    const [cmd, args, spawnOpts] = vi.mocked(spawnLines).mock.calls[0]
    if (process.platform === 'darwin') {
      expect(cmd).toBe('sandbox-exec')
      expect(args[0]).toBe('-p')
      expect(args[1]).toContain('(deny file-write* (subpath "/project"))')
      expect(args[2]).toBe('agy')
    } else {
      expect(cmd).toBe('agy')
    }
    const agyArgs = process.platform === 'darwin' ? args.slice(3) : args
    const settingsIdx = agyArgs.indexOf('--settings')
    expect(settingsIdx).toBeGreaterThan(-1)
    const settings = JSON.parse(agyArgs[settingsIdx + 1])
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining(['write_file(/)', 'edit_file(/)', 'command(rm)', 'command(git reset)'])
    )
    expect(agyArgs.slice(0, settingsIdx)).toEqual([
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', 'gemini-4-neon-high',
      '--dangerously-skip-permissions'
    ])
    expect(agyArgs.slice(settingsIdx + 2)).toEqual([
      '--conversation', 'conv-1',
      '--json-schema', JSON.stringify({ type: 'object' }),
      '--add-dir', '/tmp/imgs'
    ])
    expect(agyArgs).not.toContain('--mode')
    const sent = JSON.parse(spawnOpts.stdin!.trim())
    expect(sent.message.content).toContain('<instructions>')
    expect(sent.message.content).toContain('Read-only run:')
    expect(sent.message.content).toContain('Extra system note')
    expect(sent.message.content).toContain('Inspect the repo')
  })

  it('denies writes to both the worktree and its linked common .git directory in read-only mode', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aide-gem-ro-'))
    try {
      const mainGit = join(tmp, 'repo', '.git')
      const wtGit = join(mainGit, 'worktrees', 'task-1')
      const wt = join(tmp, 'wt')
      mkdirSync(wtGit, { recursive: true })
      mkdirSync(wt, { recursive: true })
      writeFileSync(join(wt, '.git'), `gitdir: ${wtGit}\n`)

      await geminiAdapter.run({ cwd: wt, model: 'gemini-4-neon-high', prompt: 'Review', readOnly: true }, () => {}).result
      const [cmd, args] = vi.mocked(spawnLines).mock.calls[0]
      if (process.platform === 'darwin') {
        expect(cmd).toBe('sandbox-exec')
        expect(args[1]).toContain(JSON.stringify(realpathSync(wt)))
        expect(args[1]).toContain(JSON.stringify(realpathSync(mainGit)))
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('configures write runs with --dangerously-skip-permissions and no --mode or --settings', async () => {
    await geminiAdapter.run({
      cwd: '/project/wt',
      model: 'gemini-4-neon-medium',
      prompt: 'Implement feature',
      systemAppend: 'Follow conventions',
      readOnly: false
    }, () => {}).result

    const [, args, spawnOpts] = vi.mocked(spawnLines).mock.calls[0]
    expect(args).toEqual([
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', 'gemini-4-neon-medium',
      '--dangerously-skip-permissions'
    ])
    expect(args).not.toContain('--mode')
    expect(args).not.toContain('--settings')
    const sent = JSON.parse(spawnOpts.stdin!.trim())
    expect(sent.message.content).toBe('<instructions>\nFollow conventions\n</instructions>\n\nImplement feature')
  })

  it('marks headless permission soft-denial with exit code 0 as an error preserving stderr', async () => {
    const denialMsg =
      'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. command(<target>)). Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.'
    vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, onLine, onStderr) => {
      onLine(JSON.stringify({ event: 'init', conversation_id: 'c1' }))
      onLine(JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'c1',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'run_command', display_name: 'Run command' }]
        }
      }))
      onStderr(denialMsg + '\n')
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })

    const events: AgentEvent[] = []
    const res = await geminiAdapter.run({ cwd: '/project', model: 'gemini-4-neon-high', prompt: 'Plan', readOnly: true }, (e) => events.push(e)).result
    expect(res.isError).toBe(true)
    expect(res.errorMessage).toContain('no output produced')
    expect(res.errorMessage).toContain('auto-denied')
    expect(events).toContainEqual({ type: 'result', text: '', isError: true })
  })

  it('marks empty exit with non-empty stderr as an error even on exit code 0 without result event', async () => {
    vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, _onLine, onStderr) => {
      onStderr('jetski: no output produced — auto-denied\n')
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })

    const events: AgentEvent[] = []
    const res = await geminiAdapter.run({ cwd: '/project', model: 'gemini-4-neon-high', prompt: 'Plan', readOnly: true }, (e) => events.push(e)).result
    expect(res.isError).toBe(true)
    expect(res.errorMessage).toContain('auto-denied')
    expect(events.at(-1)).toEqual({ type: 'result', text: '', isError: true })
  })

  it('reports non-zero exit failure and cancellation cleanly', async () => {
    vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, _onLine, onStderr) => {
      onStderr('CLI crashed\n')
      return { exit: Promise.resolve(2), wasKilled: () => false, kill: vi.fn() }
    })
    const failed = await geminiAdapter.run({ cwd: '/project', model: 'gemini-4-neon-high', prompt: 'hi' }, () => {}).result
    expect(failed.isError).toBe(true)
    expect(failed.exitCode).toBe(2)
    expect(failed.errorMessage).toBe('CLI crashed')

    const kill = vi.fn()
    vi.mocked(spawnLines).mockReturnValue({ exit: Promise.resolve(null), wasKilled: () => true, kill })
    const proc = geminiAdapter.run({ cwd: '/project', model: 'gemini-4-neon-high', prompt: 'hi' }, () => {})
    proc.cancel()
    expect(kill).toHaveBeenCalledOnce()
    const cancelled = await proc.result
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.isError).toBe(true)
  })

  it('normalizes sandbox-exec missing agy launch errors so fallback recognizes unavailability', async () => {
    vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, _onLine, onStderr) => {
      onStderr("sandbox-exec: execvp() of 'agy' failed: No such file or directory\n")
      return { exit: Promise.resolve(71), wasKilled: () => false, kill: vi.fn() }
    })

    const res = await geminiAdapter.run({ cwd: '/project', model: 'gemini-4-neon-high', prompt: 'Plan', readOnly: true }, () => {}).result
    expect(res.isError).toBe(true)
    expect(res.exitCode).toBe(71)
    if (process.platform === 'darwin') {
      expect(res.errorMessage).toBe('Failed to start agy: spawn agy ENOENT')
    }
    expect(isUnavailableError(res)).toBe(true)
  })

  it('refuses to resume an OpenRouter session', () => {
    expect(() => geminiAdapter.run({ cwd: '/project', model: 'gemini-4-neon-high', prompt: 'hi', resumeSessionId: 'openrouter:x' }, () => {}))
      .toThrow(/OpenRouter/)
  })

  it('passes --disable-slash-commands for title profile and --add-dir for readablePaths/referenceFiles', async () => {
    await geminiAdapter.run({
      cwd: '/project',
      model: 'gemini-4-neon-high',
      prompt: 'Title',
      readOnly: true,
      profile: 'title',
      readablePaths: ['/tmp/img/a.png'],
      referenceFiles: ['/tmp/ref/review.txt']
    }, () => {}).result
    const [cmd, args] = vi.mocked(spawnLines).mock.calls[0]
    const agyArgs = cmd === 'sandbox-exec' ? args.slice(3) : args
    expect(agyArgs).toContain('--disable-slash-commands')
    expect(agyArgs).toContain('/tmp/img')
    expect(agyArgs).toContain('/tmp/ref')
  })
})
