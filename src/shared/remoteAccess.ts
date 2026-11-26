export interface RemoteAccessSettings {
  enabled: boolean
  terminal: boolean
  relay: 'default' | 'custom'
  customUrl: string | null
}
export type RemoteAccessError = 'secure_storage_unavailable' | 'identity_revoked' | 'replaced' | 'invalid_url' | 'unknown'
export interface RemoteAccessStatus {
  state: 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'error'
  errorCode?: RemoteAccessError
  relayUrl: string
  lastConnectedAt?: number
  nextRetryAt?: number
}
export interface RemotePhone {
  id: string
  name: string
  pairedAt: number | null
  lastSeenAt: number | null
  online: boolean
  otherRelay: boolean
}
export interface PairingOffer { handle: string; qrDataUrl: string; expiresAt: number }
export interface PairingResult {
  handle: string
  result: 'paired' | 'expired' | 'cancelled' | 'failed' | 'connection_lost'
  device?: RemotePhone
}
export type NotificationKind = 'review_requested' | 'task_completed' | 'task_failed' | 'input_required'
export interface RemoteAccessApi {
  getSettings(): Promise<RemoteAccessSettings>
  setSettings(settings: RemoteAccessSettings): Promise<RemoteAccessSettings>
  getStatus(): Promise<RemoteAccessStatus>
  retry(): Promise<void>
  startPairing(): Promise<PairingOffer>
  cancelPairing(handle: string): Promise<void>
  listDevices(): Promise<RemotePhone[]>
  renameDevice(id: string, name: string): Promise<void>
  removeDevice(id: string): Promise<void>
  resetIdentity(): Promise<void>
  onStatus(cb: (status: RemoteAccessStatus) => void): () => void
  onPairing(cb: (result: PairingResult) => void): () => void
  onDevices(cb: (devices: RemotePhone[]) => void): () => void
}
