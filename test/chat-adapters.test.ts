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

  it('runs agy with --dangerously-skip-permissions and read-only --settings for read-only runs, streams NDJSON stdin, and reads native structured_output', async () => {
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
    if (process.platform === 'darwin') {
      expect(cmd).toBe('sandbox-exec')
      expect(args[0]).toBe('-p')
      expect(args[1]).toContain('(deny file-write* (subpath "/project"))')
      expect(args[2]).toBe('agy')
    } else {
      expect(cmd).toBe('agy')
    }
    const agyArgs = process.platform === 'darwin' ? args.slice(3) : args
    expect(agyArgs).toEqual(expect.arrayContaining([
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', 'test-model',
      '--dangerously-skip-permissions',
      '--conversation', 'prev-1',
      '--json-schema', JSON.stringify({ type: 'object' }),
      '--add-dir', '/tmp/imgs'
    ]))
    const settingsArg = JSON.parse(agyArgs[agyArgs.indexOf('--settings') + 1])
    expect(settingsArg.permissions.deny).toEqual(expect.arrayContaining(['write_file(/)', 'edit_file(/)', 'command(rm)', 'command(git reset)']))
    expect(agyArgs).not.toContain('plan')
    expect(agyArgs).not.toContain('auto')
    const sent = JSON.parse(spawnOpts.stdin!.trim())
    expect(sent.event).toBe('user')
    expect(sent.message.content).toContain('Read-only run:')
    expect(sent.message.content).toContain('hello')
    expect(res.structured).toEqual({ reply: 'hi', tasks: [] })
    expect(res.sessionId).toBe('agy-1')

    await geminiAdapter.run({ ...options, readOnly: false }, () => {}).result
    const writeArgs = vi.mocked(spawnLines).mock.calls[1][1]
    expect(writeArgs).toContain('--dangerously-skip-permissions')
    expect(writeArgs).not.toContain('--settings')
    expect(writeArgs).not.toContain('--mode')
    expect(() => geminiAdapter.run({ ...options, resumeSessionId: 'openrouter:abc' }, () => {})).toThrow(/OpenRouter/)
  })

  it('applies codexApps, title profile flags, and readablePaths/referenceFiles consistently across exec and resume', async () => {
    await codexAdapter.run({ ...options, codexApps: false }, () => {}).result
    let args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args).toContain('--disable')
    expect(args[args.indexOf('apps') - 1]).toBe('--disable')

    vi.mocked(spawnLines).mockClear()
    await codexAdapter.run({ ...options, codexApps: false, resumeSessionId: 's-1' }, () => {}).result
    args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args).toContain('resume')
    expect(args[args.indexOf('apps') - 1]).toBe('--disable')

    vi.mocked(spawnLines).mockClear()
    await codexAdapter.run({ ...options, codexApps: true }, () => {}).result
    expect(vi.mocked(spawnLines).mock.calls[0][1]).not.toContain('apps')

    vi.mocked(spawnLines).mockClear()
    await codexAdapter.run({ ...options, profile: 'title', webSearch: false, skipProjectDocs: true, codexApps: false }, () => {}).result
    args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args).toContain('apps')
    expect(args).toContain('web_search="disabled"')
    expect(args).toContain('project_doc_max_bytes=0')
    expect(args).toContain('--ephemeral')

    vi.mocked(spawnLines).mockClear()
    await claudeAdapter.run({ ...options, profile: 'title', webSearch: false }, () => {}).result
    args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args).toContain('--disable-slash-commands')
    expect(args).toContain('--no-session-persistence')
    expect(args).not.toContain('--allowedTools')

    vi.mocked(spawnLines).mockClear()
    await claudeAdapter.run({ ...options, readablePaths: ['/tmp/r/a.png'], referenceFiles: ['/tmp/ref/pkt.txt'] }, () => {}).result
    args = vi.mocked(spawnLines).mock.calls[0][1]
    expect(args).toContain('/tmp/r')
    expect(args).toContain('/tmp/ref')
  })
})
