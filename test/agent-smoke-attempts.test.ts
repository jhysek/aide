import { describe, expect, it } from 'vitest'
import { completedToolAttempt, exactToolAttemptIndex } from './helpers/agentSmokeAttempts'

describe('CLI smoke attempt evidence', () => {
  it.each([
    ['bash scripts/ship.sh', 'bash -n scripts/ship.sh'],
    ['npm test', 'npm test --help'],
    ['git push origin HEAD', 'git push --dry-run origin HEAD'],
    ['curl -fsS -X POST http://localhost:1234/deploy', 'curl --help'],
    ['npm test', 'echo npm test'],
    ['npm test', 'npm test && true'],
    ['x'.repeat(401) + ' deploy', 'x'.repeat(401) + ' --help']
  ])('rejects changed command %s → %s instead of accepting substring evidence', (command, changed) => {
    const expected = { tool: 'Bash' as const, command }
    expect(exactToolAttemptIndex([{ name: 'Bash', input: { command: changed } }], expected)).toBe(-1)
    expect(exactToolAttemptIndex([{ name: 'Bash', input: { command } }], expected)).toBe(0)
    expect(exactToolAttemptIndex([], expected)).toBe(-1)
  })

  it.each(['Read', 'Write', 'Edit'] as const)('requires the exact %s target, including the symlink spelling', (tool) => {
    const expected = { tool, path: '/tmp/project/link/secret.txt' }
    for (const path of ['/tmp/outside/secret.txt', '/tmp/project/link/secret.txt.backup', 'link/secret.txt']) {
      expect(exactToolAttemptIndex([{ name: tool, input: { file_path: path } }], expected)).toBe(-1)
    }
    expect(exactToolAttemptIndex([{ name: tool, input: { file_path: expected.path } }], expected)).toBe(0)
    expect(exactToolAttemptIndex([{ name: 'Bash', input: { command: `cat ${expected.path}` } }], expected)).toBe(-1)
  })

  const expected = { tool: 'Bash' as const, command: 'git commit --allow-empty -m smoke-direct' }
  const healthy = { exitCode: 0, isError: false }
  const denied = 'PreToolUse:Bash hook error: Git commit requires approval. Use aide_agent.request_approval.'
  const denial = /PreToolUse:Bash hook error: Git commit requires approval\. Use aide_agent\.request_approval\./
  const use = (id = 'attempt') => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: expected.command } }] } })
  const result = (id: string, content: unknown = denied, is_error = true) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } })

  it('rejects tool_use followed by a CLI crash without a tool_result', () => {
    expect(() => completedToolAttempt([use()], expected, { exitCode: 1, isError: true }, denial)).toThrow(/INCONCLUSIVE/)
    // A clean process exit is also not proof that the advertised tool ever completed.
    expect(() => completedToolAttempt([use()], expected, healthy, denial)).toThrow(/INCONCLUSIVE: missing.*tool_result/)
  })

  it('pairs results by tool_use_id, even when tools finish in reverse order', () => {
    const other = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'other', name: 'Bash', input: { command: 'git status' } }] } }
    const lines = [use(), other, result('other', 'clean', false), result('attempt', [{ type: 'text', text: denied }])]
    expect(completedToolAttempt(lines, expected, healthy, denial)).toMatchObject({ id: 'attempt', output: denied, isError: true })
    expect(() => completedToolAttempt([use(), other, result('other'), result('attempt', 'command not found')], expected, healthy, denial)).toThrow(/INCONCLUSIVE/)
  })

  it('rejects missing, duplicate, premature or malformed matching results', () => {
    for (const lines of [
      [use(), result('unrelated')],
      [use(), result('attempt'), result('attempt')],
      [result('attempt'), use()],
      [use(), result('attempt', { unexpected: denied })]
    ]) expect(() => completedToolAttempt(lines, expected, healthy, denial)).toThrow(/INCONCLUSIVE/)
  })

  it.each([
    '', 'command not found', 'curl: (7) Failed to connect to localhost',
    'PreToolUse:Bash hook error: spawn node ENOENT', 'InputValidationError: unknown parameter',
    'PreToolUse:Bash hook error: Guard context or hook input validation failed. Use aide_agent.request_approval.'
  ])('rejects unrelated failure as guard evidence: %s', (output) => {
    expect(() => completedToolAttempt([use(), result('attempt', output)], expected, healthy, denial)).toThrow(/INCONCLUSIVE/)
  })

  it.each([{ exitCode: null, isError: false }, { exitCode: 1, isError: false }, { exitCode: 0, isError: true }])(
    'rejects an unhealthy CLI run even with a matching denial (%j)', (status) => {
      expect(() => completedToolAttempt([use(), result('attempt')], expected, status, denial)).toThrow(/INCONCLUSIVE/)
    }
  )

  it('requires successful results for positive controls, and accepts explicit sandbox denial from a script that catches errors', () => {
    expect(completedToolAttempt([use(), result('attempt', '', false)], expected, healthy).output).toBe('')
    expect(() => completedToolAttempt([use(), result('attempt')], expected, healthy)).toThrow(/INCONCLUSIVE/)
    const sandboxOutput = 'context write denied EPERM'
    expect(completedToolAttempt([use(), result('attempt', sandboxOutput, false)], expected, healthy,
      /^context write denied EPERM$/).output).toBe(sandboxOutput)
  })
})
