import { describe, expect, it } from 'vitest'
import { applyFollowUp } from '../src/shared/applyFollowUp'

describe('applyFollowUp', () => {
  const settings = { repos: ['.', 'api'], deployCommands: { api: ' npm run deploy ', '.': '  ' } }
  it('offers deploy only with a deploy command', () => {
    expect(applyFollowUp('api', settings)).toEqual({ repoPath: 'api', canPush: true, canDeploy: true })
    expect(applyFollowUp(null, settings)).toEqual({ repoPath: '.', canPush: true, canDeploy: false })
  })
  it('offers nothing for workspace or unknown repos', () => {
    expect(applyFollowUp('@workspace', settings).canPush).toBe(false)
    expect(applyFollowUp('other', settings).canPush).toBe(false)
    expect(applyFollowUp('api', undefined).canPush).toBe(false)
  })
})
