import type { PairingResult, RemoteAccessSettings, RemoteAccessStatus, RemotePhone } from '@shared/remoteAccess'
import { lookupDevice, revokeDevice } from '../devices'
import { LOCAL_MCP_DEVICE_ID } from '../../mcpServer/device'
import { purgeNotifications } from '../notifications'
import { activeDevices, allDevices, cleanStalePins, completePin, localRevoke, persistPin, phoneView, renamePhone, revokeAcknowledged } from './store'
import { getSettings, relayUrl, saveSettings, DEFAULT_RELAY_URL } from './settings'
import { IdentityStore } from './identity'
import { createCrypto, type CryptoSuite } from './vendor/crypto'
import { PairingClient } from './pairing'
import { RemoteBridge } from './bridge'
import { RemotePush } from './push'
import { isDesktopUserActive } from './desktopActivity'
import { desktopStatus } from '../desktopStatus'
import type { ClientOptions } from './vendor/client'
import { setRemoteTerminalSender } from '../terminal'

interface Callbacks {
  status: (value: RemoteAccessStatus) => void
  pairing: (value: PairingResult) => void
  devices: (value: RemotePhone[]) => void
}
export class RemoteAccess {
  private client?: PairingClient
  private bridge?: RemoteBridge
  private push?: RemotePush
  private pushRate = { lastSent: -Infinity }
  private crypto?: CryptoSuite
  private settings: RemoteAccessSettings = { enabled: false, terminal: false, relay: 'default', customUrl: null }
  private stopTerminalSender?: () => void
  private status: RemoteAccessStatus = { state: 'disabled', relayUrl: DEFAULT_RELAY_URL }
  private generation = 0
  private suspended = false
  private quitting = false
  private terminalError?: RemoteAccessStatus['errorCode']
  private heartbeat?: ReturnType<typeof setInterval>
  constructor(private identity: IdentityStore, private WebSocket: ClientOptions['WebSocket'], private callbacks: Callbacks,
    private factory = (options: ClientOptions, result: (value: PairingResult, phoneId?: string) => void, cancel: (id: string) => void) => new PairingClient(options, result, cancel)) {}
  getSettings = (): RemoteAccessSettings => ({ ...this.settings })
  getStatus = (): RemoteAccessStatus => ({ ...this.status })
  private publish(state: RemoteAccessStatus['state'], errorCode?: RemoteAccessStatus['errorCode']): void {
    if (errorCode === 'identity_revoked' || errorCode === 'replaced') this.terminalError = errorCode
    this.status = { state, relayUrl: this.status.relayUrl, ...(this.status.lastConnectedAt ? { lastConnectedAt: this.status.lastConnectedAt } : {}), ...(errorCode ? { errorCode } : {}) }
    try { this.callbacks.status(this.getStatus()) } catch { /* Window may have closed. */ }
  }
  listDevices = (): RemotePhone[] => allDevices().filter((d) => d.revokedAt === null && d.pairedAt !== null && !!d.publicKey)
    .map((d) => phoneView(d, this.status.relayUrl, (id) => this.client?.hasSession(id) ?? false))
  private devicesChanged = (): void => { try { this.callbacks.devices(this.listDevices()) } catch { /* Isolated UI delivery. */ } }
  async init(): Promise<void> {
    try { this.settings = getSettings(); await this.restart() } catch { this.publish('error', 'invalid_url') }
  }
  async setSettings(input: unknown): Promise<RemoteAccessSettings> {
    this.settings = saveSettings(input)
    this.terminalError = undefined
    await this.restart()
    return this.getSettings()
  }
  retry = async (): Promise<void> => { this.terminalError = undefined; await this.restart() }
  private stopClient(): void {
    ++this.generation
    clearInterval(this.heartbeat)
    this.push?.stop(); this.push = undefined
    this.stopTerminalSender?.(); this.stopTerminalSender = undefined
    this.bridge?.stop(); this.bridge = undefined
    const client = this.client; this.client = undefined
    try { client?.stop() } catch { /* Shutdown must never block agents or quitting. */ }
    this.devicesChanged()
  }
  private async restart(): Promise<void> {
    this.stopClient()
    const generation = this.generation
    try {
      this.status.relayUrl = relayUrl(this.settings)
      if (!this.settings.enabled || this.suspended || this.quitting) { this.publish('disabled'); return }
      this.publish('connecting')
      const crypto = this.crypto ?? await createCrypto()
      if (generation !== this.generation) return
      this.crypto = crypto
      const identity = this.identity.load(crypto)
      cleanStalePins()
      const url = this.status.relayUrl
      const client = this.factory({ url, identity, crypto, WebSocket: this.WebSocket,
        pinnedPeers: activeDevices(url).map((d) => ({ deviceId: d.id, publicKey: d.publicKey!, role: 'phone' })),
        onPin: (peer) => { if (this.client !== client) throw Error('DISCONNECTED'); persistPin(peer, url) }
      }, (result, phoneId) => {
        try {
          if (result.result === 'paired' && phoneId && lookupDevice(phoneId)?.revokedAt === null) completePin(phoneId)
          const device = phoneId ? this.listDevices().find((d) => d.id === phoneId) : undefined
          this.devicesChanged()
          this.callbacks.pairing({ ...result, ...(device ? { device } : {}) })
        } catch { /* Isolated UI delivery. */ }
      }, (id) => {
        const d = lookupDevice(id)
        if (d?.pairedAt === null) this.removeDevice(id)
      })
      this.client = client
      this.bridge = new RemoteBridge(client, url, this.devicesChanged)
      const bridge = this.bridge
      this.stopTerminalSender = setRemoteTerminalSender({ hasSession: (id) => client.hasSession(id), event: (id, name, data) => bridge.event(id, name, data) })
      this.push = new RemotePush(client, url, this.bridge, this.pushRate, isDesktopUserActive)
      client.on('connected', () => {
        try {
          if (this.client !== client) return
          this.status.lastConnectedAt = Date.now()
          this.publish('connected')
          void this.reconcile(client, url).catch(() => {})
        } catch { this.publish('error', 'unknown') }
      })
      client.on('disconnected', (code) => {
        try {
          if (this.client !== client) return
          if (code === 4003 || code === 4001) this.publish('error', code === 4003 ? 'identity_revoked' : 'replaced')
          else this.publish('reconnecting')
          this.devicesChanged()
        } catch { /* Transport callback isolation. */ }
      })
      client.on('error', (error) => {
        try {
          if (this.client !== client) return
          const code = 'code' in error ? error.code : undefined
          if (code === 'DEVICE_REVOKED' || code === 'CONNECTION_REJECTED') this.publish('error', code === 'DEVICE_REVOKED' ? 'identity_revoked' : 'replaced')
          // Peer validation errors must not interrupt other phones. Invalid relay
          // frames already close the socket in the client and use normal reconnect.
        } catch { this.publish('error', 'unknown') }
      })
      this.heartbeat = setInterval(() => {
        try {
          purgeNotifications()
          cleanStalePins()
          for (const device of activeDevices(url)) if (client.hasSession(device.id)) void this.bridge?.event(device.id, 'desktop.status', desktopStatus(device)).catch(() => {})
          this.devicesChanged()
        } catch { /* Availability checks are independent of agents. */ }
      }, 20_000)
      client.start()
    } catch (error) {
      if (generation !== this.generation) return
      this.stopClient()
      const code = error instanceof Error ? error.message : ''
      this.publish('error', code === 'secure_storage_unavailable' || code === 'invalid_url' ? code : 'unknown')
    }
  }
  startPairing = async () => {
    try {
      if (!this.client?.connected) throw Error()
      return await this.client.startPairing()
    } catch { throw Error('pairing_failed') }
  }
  cancelPairing = (handle: string): void => { this.client?.cancelPairing(handle) }
  renameDevice = (id: string, name: string): void => { renamePhone(id, name); this.devicesChanged() }
  removeDevice = (id: string): void => {
    // Synchronous, durable denial precedes all network activity.
    localRevoke(id)
    this.bridge?.drop(id)
    this.push?.queue.remove(id)
    this.client?.forgetPeer(id)
    this.devicesChanged()
    const device = lookupDevice(id), client = this.client
    if (device?.relayUrl === this.status.relayUrl && client?.connected) void this.relayRevoke(client, id).catch(() => {})
  }
  private async relayRevoke(client: PairingClient, id: string): Promise<void> {
    try { await client.revokeDevice(id); revokeAcknowledged(id) } catch {
      // Keep the tombstone pending until a subsequent successful relay acknowledgement.
    }
  }
  private async reconcile(client: PairingClient, url: string): Promise<void> {
    try {
      for (const d of allDevices()) if (d.relayUrl === url && d.relayRevokePending) await this.relayRevoke(client, d.id)
      const response = await client.listDevices()
      if (this.client !== client || response.type !== 'devices') return
      const present = new Set(response.devices.map((d) => d.deviceId))
      for (const d of activeDevices(url)) if (!present.has(d.id)) {
        localRevoke(d.id); revokeAcknowledged(d.id); this.bridge?.drop(d.id); client.forgetPeer(d.id); this.push?.queue.remove(d.id)
      }
      this.devicesChanged()
    } catch { /* Never revoke on a failed list request. */ }
  }
  async resetIdentity(): Promise<void> {
    this.stopClient()
    try {
      const crypto = this.crypto ?? await createCrypto()
      this.crypto = crypto
      // Persist revocations before replacing the identity, including on another relay.
      for (const device of allDevices()) {
        // The local MCP pseudo-device is not a relay peer; its access is managed in its own settings.
        if (device.id === LOCAL_MCP_DEVICE_ID) continue
        if (device.revokedAt === null) revokeDevice(device.id)
        // A replacement identity cannot revoke relations owned by the old one.
        revokeAcknowledged(device.id)
      }
      this.identity.reset(crypto)
      this.terminalError = undefined
      await this.restart()
    } catch { this.publish('error', 'secure_storage_unavailable') }
  }
  suspend(): void { this.suspended = true; this.stopClient(); this.publish('disabled') }
  wake(): void {
    if (this.quitting || (!this.suspended && this.status.state === 'connected')) return
    this.suspended = false
    if (this.terminalError) { this.publish('error', this.terminalError); return }
    void this.restart().catch(() => {})
  }
  networkRestored(): void { if (!this.suspended && !this.quitting && this.status.state !== 'error') void this.restart().catch(() => {}) }
  shutdown(): void { this.quitting = true; this.stopClient(); this.publish('disabled') }
}
