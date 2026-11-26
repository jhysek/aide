/** In-memory app state reported by phones through notifications.presence. Unknown
 * means foreground: older phones never report and keep receiving live events. */
const presence = new Map<string, boolean>()

export function setPhoneForeground(deviceId: string, foreground: boolean): { foreground: boolean } {
  presence.set(deviceId, foreground)
  return { foreground }
}
export function isPhoneBackgrounded(deviceId: string): boolean {
  return presence.get(deviceId) === false
}
/** Forgets one phone, or every phone when the transport goes away. */
export function clearPhonePresence(deviceId?: string): void {
  if (deviceId === undefined) presence.clear()
  else presence.delete(deviceId)
}
