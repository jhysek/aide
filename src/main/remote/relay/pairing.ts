import { randomUUID } from 'node:crypto'
import type { PairingOffer, PairingResult } from '@shared/remoteAccess'
import { DesktopRelayClient, type ClientOptions } from './vendor/client'
import { parsePairingQr } from './vendor/crypto'
import type { ServerMessage } from './vendor/protocol'

interface Offer { handle: string; expiresAt: number; phoneId?: string; timer: ReturnType<typeof setTimeout> }
/** Keep cancellation policy outside the unmodified protocol implementation. */
export class PairingClient extends DesktopRelayClient {
  private localOffers = new Map<string, Offer>()
  constructor(options: ClientOptions, private result: (value: PairingResult, phoneId?: string) => void, private cancelPeer: (id: string) => void,
    private renderQr: (text: string) => Promise<string> = async (text) => {
      const { default: QRCode } = await import('qrcode')
      return QRCode.toDataURL(text, { errorCorrectionLevel: 'M', width: 460, margin: 4 })
    }) {
    super(options)
    this.on('paired', (peer) => {
      try {
        for (const [id, offer] of this.localOffers) {
          if (offer.phoneId === peer.deviceId) this.finish(id, 'paired', peer.deviceId)
        }
      } catch { /* UI delivery cannot break the transport. */ }
    })
    this.on('disconnected', () => this.clearOffers())
  }
  forgetPeer(id: string): void { this.pins.delete(id) }
  async startPairing(): Promise<PairingOffer> {
    if (!this.connected) throw Error('connection_lost')
    let pairingId: string | undefined
    try {
      const qrText = await this.createPairingOffer()
      const qr = parsePairingQr(qrText, this.options.crypto)
      pairingId = qr.pairingId
      const handle = randomUUID()
      const timer = setTimeout(() => this.cancelId(qr.pairingId, 'expired'), Math.max(0, qr.expiresAt - Date.now()))
      this.localOffers.set(qr.pairingId, { handle, expiresAt: qr.expiresAt, timer })
      const qrDataUrl = await this.renderQr(qrText)
      if (!this.connected || !this.localOffers.has(qr.pairingId)) throw Error()
      return { handle, qrDataUrl, expiresAt: qr.expiresAt }
    } catch {
      if (pairingId) this.cancelId(pairingId, 'failed')
      throw Error('pairing_failed')
    }
  }
  cancelPairing(handle: string): void {
    for (const [id, offer] of this.localOffers) if (offer.handle === handle) this.cancelId(id, 'cancelled')
  }
  private finish(id: string, result: PairingResult['result'], phoneId?: string): void {
    const offer = this.localOffers.get(id)
    if (!offer) return
    clearTimeout(offer.timer)
    this.localOffers.delete(id)
    try { this.result({ handle: offer.handle, result }, phoneId) } catch { /* Isolated UI callback. */ }
  }
  private cancelId(id: string, result: PairingResult['result']): void {
    const offer = this.localOffers.get(id)
    if (!offer) return
    if (offer.phoneId) {
      this.forgetPeer(offer.phoneId)
      try { this.cancelPeer(offer.phoneId) } catch { /* Access checks still reject incomplete pins. */ }
      void this.request({ type: 'pair_reject', pairingId: id }).catch(() => {})
    }
    this.finish(id, result)
  }
  private clearOffers(): void {
    for (const id of this.localOffers.keys()) this.cancelId(id, 'connection_lost')
  }
  override stop(): void { this.clearOffers(); super.stop() }
  protected override async pairMessage(message: ServerMessage): Promise<void> {
    try {
      if (!('pairingId' in message)) return
      const offer = this.localOffers.get(message.pairingId)
      if (!offer || offer.expiresAt <= Date.now()) {
        if (offer) this.cancelId(message.pairingId, 'expired')
        if (message.type !== 'pair_reject') await this.request({ type: 'pair_reject', pairingId: message.pairingId }).catch(() => {})
        return
      }
      if (message.type === 'pair_forward') offer.phoneId = message.phone.deviceId
      await super.pairMessage(message)
      if (message.type === 'pair_reject') this.cancelId(message.pairingId, 'failed')
    } catch {
      if ('pairingId' in message) this.cancelId(message.pairingId, 'failed')
    }
  }
}
