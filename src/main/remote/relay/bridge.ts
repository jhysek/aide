import { createHash } from 'node:crypto'
import type { RemoteResponse } from '@shared/remote'
import { dispatch } from '../dispatcher'
import { lookupDevice, requireDevice } from '../devices'
import { scopeEpoch, subscribeRemote } from '../sync'
import { desktopStatus } from '../desktopStatus'
import { nextEventSeq, touchDevice } from './store'
import type { AppMessage } from './vendor/protocol'
import type { DesktopRelayClient } from './vendor/client'
import { discardRemoteTerminalOutput } from '../terminal'
import { remoteError } from '../errors'
import { UploadInbox } from './uploads'
import { clearPhonePresence } from '../presence'

export type BridgeClient = Pick<DesktopRelayClient, 'on' | 'sendApp' | 'sendTransfer' | 'hasSession'>
export class RemoteBridge {
  private subscriptions = new Map<string, () => void>()
  private disposers: (() => void)[]
  private stopped = false
  private uploads = new UploadInbox()
  constructor(private client: BridgeClient, private relayUrl: string, private changed: () => void, private execute = dispatch) {
    this.disposers = [
      client.on('session', (id) => { try { this.session(id) } catch { this.drop(id) } }),
      client.on('message', ({ from, message }) => { void this.message(from, message).catch(() => {}) }),
      client.on('transfer', ({ from, mime, data }) => { if (this.allowed(from)) this.uploads.accept(from, mime, data) }),
      client.on('disconnected', () => this.disconnect())
    ]
  }
  private allowed(id: string): boolean {
    const d = lookupDevice(id)
    return !this.stopped && !!d && d.revokedAt === null && d.pairedAt !== null && d.relayUrl === this.relayUrl
  }
  private session(id: string): void {
    this.drop(id)
    if (!this.allowed(id)) return
    touchDevice(id)
    this.subscriptions.set(id, subscribeRemote(id, (event) => {
      try { void this.event(id, event.type, { epoch: scopeEpoch(requireDevice(id, 'read')), event }).catch(() => {}) } catch { /* Isolate event bus. */ }
    }))
    this.changed()
  }
  async event(id: string, name: string, data: unknown): Promise<boolean> {
    try {
      if (!this.allowed(id) || !this.client.hasSession(id)) return false
      requireDevice(id, name === 'terminal.output' || name === 'terminal.exit' ? 'control' : 'read')
      const seq = nextEventSeq(id)
      await this.client.sendApp(id, { kind: 'event', seq, name, data: JSON.parse(JSON.stringify(data)) } as AppMessage)
      return true
    } catch { this.drop(id); this.changed(); return false }
  }
  private async message(from: string, message: AppMessage): Promise<void> {
    try {
      if (!this.allowed(from)) return
      touchDevice(from)
      if (message.kind === 'resume') {
        await this.event(from, 'desktop.status', desktopStatus(requireDevice(from, 'read')))
      } else if (message.kind === 'command') {
        let params: unknown
        try { params = await (message.method === 'grill.next' ? this.uploads.resolveGrillParams(from, message.params) : this.uploads.resolveParams(from, message.params)) } catch (error) {
          if (this.allowed(from)) await this.response(from, message.requestId, { ok: false, error: remoteError(error) })
          return
        }
        if (!this.allowed(from)) return
        const result = await this.execute({ deviceId: from, requestId: message.requestId, commandId: message.requestId, op: message.method, params })
        if (this.allowed(from)) await this.response(from, message.requestId, result)
      }
    } catch { /* A phone retries its durable requestId after a failed send. */ }
  }
  private async response(to: string, requestId: string, response: RemoteResponse): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(response))
    let result: unknown
    if (bytes.length > 25 * 1024 * 1024) {
      result = { ok: false, error: { code: 'busy', message: 'Response too large.' } }
    } else if (bytes.length > 150 * 1024) {
      await this.client.sendTransfer(to, bytes, 'application/json')
      result = { transferred: { sha256: createHash('sha256').update(bytes).digest('base64url'), size: bytes.length, mime: 'application/json' } }
    } else result = JSON.parse(bytes.toString())
    if (this.allowed(to)) await this.client.sendApp(to, { kind: 'response', requestId, result } as AppMessage)
  }
  drop(id: string): void { clearPhonePresence(id); this.subscriptions.get(id)?.(); this.subscriptions.delete(id); discardRemoteTerminalOutput(id); this.uploads.clear(id) }
  disconnect(): void {
    clearPhonePresence()
    discardRemoteTerminalOutput()
    this.uploads.clear()
    for (const id of this.subscriptions.keys()) this.drop(id)
    try { this.changed() } catch { /* Isolated UI callback. */ }
  }
  stop(): void { this.stopped = true; this.disconnect(); this.disposers.forEach((off) => off()) }
}
