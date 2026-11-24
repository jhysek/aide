import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import { isUnavailableError } from '../src/main/agents/fallback'
import { cursorAdapter } from '../src/main/agents/cursorAdapter'

type LineCb = (line: string) => void
type ErrCb = (text: string) => void

function mockSpawn(opts: { exit?: number; lines?: string[]; stderr?: string } = {}) {
  vi.mocked(spawnLines).mockReset().mockImplementation(((_c: string, _a: string[], _o: unknown, onLine: LineCb, onErr: ErrCb) => {
    for (const l of opts.lines ?? []) onLine(l)
    if (opts.stderr) onErr(opts.stderr)
    return { exit: Promise.resolve(opts.exit ?? 0), wasKilled: () => false, kill: vi.fn() }
  }) as never)
}

beforeEach(() => mockSpawn())

const base = { cwd: '/project', model: 'auto', prompt: 'Do it' }
const darwin = process.platform === 'darwin'

describe('cursorAdapter', () => {
  it('writable run uses exact args with --force and no sandbox', async () => {
    await cursorAdapter.run({ ...base }, () => {}).result
    const [cmd, args, o] = vi.mocked(spawnLines).mock.calls[0]
    expect(cmd).toBe('cursor-agent')
    expect(args).toEqual(['-p', '--output-format', 'stream-json', '--stream-partial-output', '--trust', '--workspace', '/project', '--model', 'auto', '--force'])
    expect(args).not.toContain('--mode')
    expect((o as { stdin: string }).stdin).toBe('Do it')
  })

  it('read-only run uses --mode ask, no --force, sandbox on darwin, and guardrail first', async () => {
    await cursorAdapter.run({ ...base, readOnly: true, systemAppend: 'Extra note', jsonSchema: { type: 'object' } }, () => {}).result
    const [cmd, args, o] = vi.mocked(spawnLines).mock.calls[0]
    if (darwin) {
      expect(cmd).toBe('sandbox-exec')
      expect(args[0]).toBe('-p')
      expect(args[1]).toContain('(deny file-write* (subpath "/project"))')
      expect(args[2]).toBe('cursor-agent')
    } else {
      expect(cmd).toBe('cursor-agent')
    }
    const a = darwin ? args.slice(3) : args
    expect(a).toContain('--mode')
    expect(a[a.indexOf('--mode') + 1]).toBe('ask')
    expect(a).not.toContain('--force')
    const stdin = (o as { stdin: string }).stdin
    expect(stdin).toContain('Read-only run: do NOT modify, create, or delete files')
    expect(stdin.indexOf('Read-only run')).toBeLessThan(stdin.indexOf('Extra note'))
    expect(stdin.indexOf('Extra note')).toBeLessThan(stdin.indexOf('JSON Schema'))
  })

  it('writable run has no guardrail', async () => {
    await cursorAdapter.run({ ...base, systemAppend: 'note' }, () => {}).result
    expect((vi.mocked(spawnLines).mock.calls[0][2] as { stdin: string }).stdin).not.toContain('Read-only run')
  })

  it('adds --resume', async () => {
    await cursorAdapter.run({ ...base, resumeSessionId: 'sess-1' }, () => {}).result
    const args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args[args.indexOf('--resume') + 1]).toBe('sess-1')
  })

  it('puts the schema hint in stdin and parses JSON final text into structured', async () => {
    mockSpawn({ lines: [JSON.stringify({ type: 'result', subtype: 'success', result: '{"a":1}' })] })
    const res = await cursorAdapter.run({ ...base, jsonSchema: { type: 'object' } }, () => {}).result
    expect((vi.mocked(spawnLines).mock.calls[0][2] as { stdin: string }).stdin).toContain('JSON Schema')
    expect(res.structured).toEqual({ a: 1 })
  })

  it('throws on a guard spec and openrouter resume, but runs an unguarded writing Agent turn', async () => {
    expect(() => cursorAdapter.run({ ...base, guard: {} as never }, () => {})).toThrow()
    expect(() => cursorAdapter.run({ ...base, resumeSessionId: 'openrouter:x' }, () => {})).toThrow(/OpenRouter/)
    expect(spawnLines).not.toHaveBeenCalled()
    await cursorAdapter.run({ ...base, profile: 'agent' }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[0][1]).toContain('--force')
  })

  it('reports non-zero exit with stderr as error', async () => {
    mockSpawn({ exit: 1, stderr: 'boom failure' })
    const res = await cursorAdapter.run({ ...base }, () => {}).result
    expect(res.isError).toBe(true)
    expect(res.errorMessage).toContain('boom failure')
  })

  it.runIf(darwin)('maps sandbox-exec execvp ENOENT to an unavailable error', async () => {
    mockSpawn({ exit: 71, stderr: "sandbox-exec: execvp() of 'cursor-agent' failed: No such file or directory" })
    const res = await cursorAdapter.run({ ...base, readOnly: true }, () => {}).result
    expect(res.isError).toBe(true)
    expect(isUnavailableError(res)).toBe(true)
  })
})
