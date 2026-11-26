import { BrowserWindow, powerMonitor } from 'electron'

const IDLE_THRESHOLD_SECONDS = 180

/** True only while the user is looking at aIDE: a window is focused and on screen,
 * and the system is neither idle nor locked. Any failure counts as away. */
export function isDesktopUserActive(): boolean {
  try {
    return BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isFocused() && win.isVisible() && !win.isMinimized()) &&
      powerMonitor.getSystemIdleState(IDLE_THRESHOLD_SECONDS) === 'active'
  } catch { return false }
}
