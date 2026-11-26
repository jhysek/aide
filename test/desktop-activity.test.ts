import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  windows: [] as { isDestroyed(): boolean; isFocused(): boolean; isVisible(): boolean; isMinimized(): boolean }[],
  idleState: 'active' as 'active' | 'idle' | 'locked' | 'unknown',
  throws: false
}))

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => {
      if (state.throws) throw new Error('electron unavailable')
      return state.windows
    }
  },
  powerMonitor: {
    getSystemIdleState: vi.fn((_threshold: number) => state.idleState)
  }
}))

import { powerMonitor } from 'electron'
import { isDesktopUserActive } from '../src/main/remote/relay/desktopActivity'

function win(overrides: Partial<Record<'destroyed' | 'focused' | 'visible' | 'minimized', boolean>> = {}) {
  return {
    isDestroyed: () => overrides.destroyed ?? false,
    isFocused: () => overrides.focused ?? true,
    isVisible: () => overrides.visible ?? true,
    isMinimized: () => overrides.minimized ?? false
  }
}

describe('isDesktopUserActive', () => {
  beforeEach(() => {
    state.windows = []
    state.idleState = 'active'
    state.throws = false
    vi.mocked(powerMonitor.getSystemIdleState).mockClear()
  })

  it('returns true only when a visible, non-minimized, non-destroyed window is focused and system is active', () => {
    state.windows = [win()]
    expect(isDesktopUserActive()).toBe(true)
    expect(powerMonitor.getSystemIdleState).toHaveBeenCalledWith(180)
  })

  it('returns false when no window is focused, visible, non-minimized, and alive', () => {
    state.windows = [win({ focused: false }), win({ visible: false }), win({ minimized: true }), win({ destroyed: true })]
    expect(isDesktopUserActive()).toBe(false)
  })

  it.each(['idle', 'locked', 'unknown'] as const)('returns false when system idle state is %s', (idleState) => {
    state.windows = [win()]
    state.idleState = idleState
    expect(isDesktopUserActive()).toBe(false)
  })

  it('returns false when electron APIs throw', () => {
    state.throws = true
    expect(isDesktopUserActive()).toBe(false)
  })
})
