import { describe, expect, it } from 'vitest'
import { getDeployCommand } from '../src/shared/deployCommands'

describe('deploy commands', () => {
  it('only configures the root when an unconfigured repository is named constructor', () => {
    const repos = ['.', 'constructor']
    const commands = { '.': 'pwd' }
    expect(repos.map((path) => !!getDeployCommand(commands, path).trim())).toEqual([true, false])
    expect(getDeployCommand(commands, 'constructor')).toBe('')
    expect(getDeployCommand(commands, 'toString')).toBe('')
    expect(getDeployCommand(commands, '__proto__')).toBe('')
  })

  it('accepts explicitly configured special names and rejects non-string values', () => {
    const commands = JSON.parse('{"constructor":"deploy constructor","toString":"deploy string","__proto__":"deploy proto","bad":42}') as Record<string, string>
    expect(getDeployCommand(commands, 'constructor')).toBe('deploy constructor')
    expect(getDeployCommand(commands, 'toString')).toBe('deploy string')
    expect(getDeployCommand(commands, '__proto__')).toBe('deploy proto')
    expect(getDeployCommand(commands, 'bad')).toBe('')
    expect(getDeployCommand(undefined, '.')).toBe('')
  })
})
