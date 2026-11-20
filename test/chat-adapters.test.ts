import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import { claudeAdapter } from '../src/main/agents/claudeAdapter'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { geminiAdapter } from '../src/main/agents/geminiAdapter'

beforeEach(() => {
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
})
const options = { cwd: '/project', model: 'test-model', prompt: 'hello', readOnly: true, webSearch: true }

describe('read-only chat CLI arguments', () => {
  it('allows only reading and web tools in Claude, with noninteractive tool allowances', async () => {
    await claudeAdapter.run(options, () => {}).result
    const args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,WebSearch,WebFetch')
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob,WebSearch,WebFetch')
    expect(args).toContain('dontAsk')
    expect(args.join(' ')).not.toMatch(/Bash|Write|Edit|bypassPermissions/)
  })

  it.each([undefined, 'previous-session'])('overrides Codex exec/resume web search to live (%s) while retaining read-only sandbox', async (resumeSessionId) => {
    await codexAdapter.run({ ...options, resumeSessionId }, () => {}).result
    const args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args.slice(0, 3)).toEqual(['-a', 'never', 'exec'])
    expect(args).not.toContain('--search')
    expect(args[args.indexOf('web_search="live"') - 1]).toBe('-c')
    expect(args.indexOf('web_search="live"')).toBeGreaterThan(args.indexOf('exec'))
    expect(args).toContain('--skip-git-repo-check')
    if (resumeSessionId) expect(args).toContain('sandbox_mode="read-only"')
    else expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only')
    expect(args).not.toContain('workspace-write')
  })

  it('keeps existing orchestrator/reviewer restrictions and worker permissions unchanged', async () => {
    await claudeAdapter.run({ ...options, webSearch: false }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[0][1]).toContain('Read,Grep,Glob')
    expect(vi.mocked(spawnLines).mock.calls[0][1]).not.toContain('--allowedTools')
    await claudeAdapter.run({ ...options, readOnly: false }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[1][1]).toContain('auto')
    expect(vi.mocked(spawnLines).mock.calls[1][1]).not.toContain('--tools')
    await codexAdapter.run({ ...options, webSearch: false }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[2][1]).not.toContain('--search')
    expect(vi.mocked(spawnLines).mock.calls[2][1]).not.toContain('web_search="live"')
    await codexAdapter.run({ ...options, readOnly: false, webSearch: false }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[3][1]).toContain('workspace-write')
    expect(vi.mocked(spawnLines).mock.calls[3][1]).not.toContain('--search')
    expect(vi.mocked(spawnLines).mock.calls[3][1]).not.toContain('web_search="live"')
  })

  it.each([
    { exitCode: 0, cancelled: false, failed: false, isError: false },
    { exitCode: 1, cancelled: false, failed: false, isError: true },
    { exitCode: 0, cancelled: true, failed: false, isError: true },
    { exitCode: 0, cancelled: false, failed: true, isError: true }
  ])('handles reconnect recovery without losing terminal process/turn failures: %j', async ({ exitCode, cancelled, failed, isError }) => {
    vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, onLine) => {
      const response = { reply: 'Recovered reply', tasks: [] }
      onLine(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }))
      onLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(response) } }))
      if (failed) onLine(JSON.stringify({ type: 'turn.failed', error: { message: 'Connection lost' } }))
      else onLine(JSON.stringify({ type: 'turn.completed' }))
      return { exit: Promise.resolve(exitCode), wasKilled: () => cancelled, kill: vi.fn() }
    })
    const result = await codexAdapter.run({ ...options, jsonSchema: { type: 'object' } }, () => {}).result
    expect(result.isError).toBe(isError)
    expect(result.cancelled).toBe(cancelled)
    expect(result.structured).toEqual({ reply: 'Recovered reply', tasks: [] })
    if (!isError) expect(result.errorMessage).toBeUndefined()
    if (failed) expect(result.errorMessage).toBe('Connection lost')
  })

  it('runs agy in read-only plan mode or auto write mode, streams NDJSON stdin, and reads native structured_output', async () => {
    vi.mocked(spawnLines).mockImplementation((_cmd, _args, _opts, onLine) => {
      onLine(JSON.stringify({ event: 'init', conversation_id: 'agy-1', init: { model: 'test-model' } }))
      onLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '{"reply":"hi","tasks":[]}' } }))
      onLine(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-1', status: 'SUCCESS', response: '{"reply":"hi","tasks":[]}', structured_output: { reply: 'hi', tasks: [] }, usage: { input_tokens: 10, output_tokens: 5 } } }))
      return { exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() }
    })
    const res = await geminiAdapter.run({
      ...options,
      jsonSchema: { type: 'object' },
      images: ['/tmp/imgs/a.png'],
      resumeSessionId: 'prev-1'
    }, () => {}).result
    const [cmd, args, spawnOpts] = vi.mocked(spawnLines).mock.calls[0]
    expect(cmd).toBe('agy')
    expect(args).toEqual(expect.arrayContaining([
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', 'test-model',
      '--mode', 'plan',
      '--conversation', 'prev-1',
      '--json-schema', JSON.stringify({ type: 'object' }),
      '--add-dir', '/tmp/imgs'
    ]))
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(JSON.parse(spawnOpts.stdin!.trim())).toEqual({ event: 'user', message: { content: 'hello' } })
    expect(res.structured).toEqual({ reply: 'hi', tasks: [] })
    expect(res.sessionId).toBe('agy-1')

    await geminiAdapter.run({ ...options, readOnly: false }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[1][1]).toEqual(expect.arrayContaining(['--mode', 'auto', '--dangerously-skip-permissions']))
    expect(() => geminiAdapter.run({ ...options, resumeSessionId: 'openrouter:abc' }, () => {})).toThrow(/OpenRouter/)
  })
})
