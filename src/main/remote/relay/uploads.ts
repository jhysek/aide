import { createHash } from 'node:crypto'
import { IMAGE_MIME_TYPES, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_PROMPT } from '@shared/types'
import { ServiceError } from '../../services/errors'
import { LIMITS } from './vendor/protocol'

const TTL_MS = 5 * 60_000
const MAX_ENTRIES = 2 * MAX_ATTACHMENTS_PER_PROMPT
const MAX_TOTAL_BYTES = 60 * 1024 * 1024
const MAX_WAITERS = 10
const SHA256 = /^[A-Za-z0-9_-]{43}$/

interface Entry { data: Uint8Array; at: number }
interface Waiter { key: string; resolve: (data: Uint8Array) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
const missing = () => new ServiceError('upload_missing', 'Attachment upload did not arrive. Try again.')

/** Per-device store of phone-uploaded images, referenced by SHA-256 from command params. */
export class UploadInbox {
  private entries = new Map<string, Map<string, Entry>>()
  private waiters = new Map<string, Set<Waiter>>()
  constructor(private now: () => number = Date.now) {}

  accept(deviceId: string, mime: string, data: Uint8Array): void {
    const json = mime === 'application/json'
    if (!json && !(IMAGE_MIME_TYPES as readonly string[]).includes(mime)) return
    if (data.byteLength <= 0 || data.byteLength > (json ? LIMITS.transferBytes : MAX_ATTACHMENT_BYTES)) return
    const key = `${json ? 'json:' : ''}${createHash('sha256').update(data).digest('base64url')}`
    const device = this.entries.get(deviceId) ?? new Map<string, Entry>()
    this.entries.set(deviceId, device)
    this.prune(device)
    const stored = new Uint8Array(data)
    device.delete(key)
    device.set(key, { data: stored, at: this.now() })
    let total = 0
    for (const entry of device.values()) total += entry.data.byteLength
    for (const oldest of device.keys()) {
      if (device.size <= MAX_ENTRIES && total <= MAX_TOTAL_BYTES) break
      if (oldest === key) continue
      total -= device.get(oldest)!.data.byteLength
      device.delete(oldest)
    }
    const pending = this.waiters.get(deviceId)
    if (!pending) return
    for (const waiter of [...pending]) {
      if (waiter.key !== key) continue
      pending.delete(waiter)
      clearTimeout(waiter.timer)
      waiter.resolve(stored)
    }
    if (!pending.size && this.waiters.get(deviceId) === pending) this.waiters.delete(deviceId)
  }

  take(deviceId: string, sha256: string, size: number, timeoutMs = 30_000): Promise<Uint8Array> {
    return this.takeUpload(deviceId, sha256, size, timeoutMs)
  }

  private async takeUpload(deviceId: string, sha256: string, size: number, timeoutMs = 30_000, cancels?: (() => void)[]): Promise<Uint8Array> {
    const device = this.entries.get(deviceId)
    if (device) {
      this.prune(device)
      if (!device.size) this.entries.delete(deviceId)
    }
    const found = device?.get(sha256)
    const check = (data: Uint8Array): Uint8Array => {
      if (data.byteLength !== size) throw new ServiceError('invalid_request', 'Attachment size does not match the upload.')
      return new Uint8Array(data)
    }
    if (found) return check(found.data)
    const pending = this.waiters.get(deviceId) ?? new Set<Waiter>()
    if (pending.size >= MAX_WAITERS) throw missing()
    this.waiters.set(deviceId, pending)
    const data = await new Promise<Uint8Array>((resolve, reject) => {
      const waiter: Waiter = {
        key: sha256, resolve, reject,
        timer: setTimeout(() => {
          pending.delete(waiter)
          if (!pending.size && this.waiters.get(deviceId) === pending) this.waiters.delete(deviceId)
          reject(missing())
        }, timeoutMs)
      }
      pending.add(waiter)
      cancels?.push(() => {
        if (!pending.delete(waiter)) return
        clearTimeout(waiter.timer)
        if (!pending.size && this.waiters.get(deviceId) === pending) this.waiters.delete(deviceId)
        reject(missing())
      })
    })
    return check(data)
  }

  async resolveParams(deviceId: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (!isObject(params) || !Array.isArray(params.images) || params.images.length > MAX_ATTACHMENTS_PER_PROMPT) return params
    if (!params.images.some((item) => isObject(item) && isObject(item.upload))) return params
    const refs = params.images.map((item: unknown) => {
      if (!isObject(item) || !isObject(item.upload)) return null
      const { sha256, size } = item.upload
      if (typeof sha256 !== 'string' || !SHA256.test(sha256) || typeof size !== 'number' || !Number.isInteger(size) || size <= 0 || size > MAX_ATTACHMENT_BYTES) {
        throw new ServiceError('invalid_request', 'Invalid attachment upload reference.')
      }
      return { sha256, size }
    })
    const cancels: (() => void)[] = []
    let failed = false
    let firstError: unknown
    const settled = await Promise.allSettled(params.images.map(async (item: unknown, i) => {
      const ref = refs[i]
      if (!ref) return item
      const { upload: _upload, ...rest } = item as Record<string, unknown>
      try { return { ...rest, data: await this.takeUpload(deviceId, ref.sha256, ref.size, timeoutMs, cancels) } } catch (error) {
        if (!failed) { failed = true; firstError = error }
        cancels.forEach((cancel) => cancel())
        throw error
      }
    }))
    if (failed) throw firstError
    const images = settled.map((r) => (r as PromiseFulfilledResult<unknown>).value)
    return { ...params, images }
  }

  async resolveGrillParams(deviceId: string, params: unknown): Promise<unknown> {
    if (isObject(params) && Object.hasOwn(params, 'transferred')) {
      const ref = params.transferred
      if (!isObject(ref) || ref.mime !== 'application/json' || typeof ref.sha256 !== 'string' || !SHA256.test(ref.sha256) || typeof ref.size !== 'number' || !Number.isInteger(ref.size) || ref.size <= 0 || ref.size > LIMITS.transferBytes) {
        throw new ServiceError('invalid_request', 'Invalid request transfer reference.')
      }
      const bytes = await this.takeUpload(deviceId, `json:${ref.sha256}`, ref.size)
      try { params = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch {
        throw new ServiceError('invalid_request', 'Invalid request transfer JSON.')
      }
    }
    return this.resolveParams(deviceId, params)
  }

  clear(deviceId?: string): void {
    for (const id of deviceId === undefined ? [...this.waiters.keys()] : [deviceId]) {
      const pending = this.waiters.get(id)
      this.waiters.delete(id)
      for (const waiter of pending ?? []) { clearTimeout(waiter.timer); waiter.reject(missing()) }
    }
    if (deviceId === undefined) this.entries.clear()
    else this.entries.delete(deviceId)
  }

  private prune(device: Map<string, Entry>): void {
    const cutoff = this.now() - TTL_MS
    for (const [key, entry] of device) if (entry.at <= cutoff) device.delete(key)
  }
}
