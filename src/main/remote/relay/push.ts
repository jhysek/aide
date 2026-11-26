import { eq } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import type { NotificationKind } from '@shared/remoteAccess'
import type { AideEvent } from '@shared/remote'
import { getDb, schema } from '../../db'
import { subscribe } from '../../events'
import { activeDevices } from './store'
import { allowsProject, lookupDevice } from '../devices'
import { purgeNotifications } from '../notifications'
import { taskWatchers, unwatchTask } from '../watches'
import { isPhoneBackgrounded } from '../presence'
import { isDesktopUserActive } from './desktopActivity'
import type { RemoteBridge } from './bridge'
import type { DesktopRelayClient } from './vendor/client'

/** The relay limit is per desktop, across all phones. Preserve spacing on reconnect. */
export interface PushRate { lastSent: number }
export class PushQueue {
  private pending = new Map<string, string>()
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  constructor(private send: (phone: string, hint: string) => Promise<unknown>, private allowed: (phone: string) => boolean, private rate: PushRate = { lastSent: -Infinity }) {}
  enqueue(phone: string, hint: string): void {
    if (this.stopped) return
    this.pending.set(phone, hint)
    this.schedule()
  }
  private schedule(): void {
    if (this.timer || !this.pending.size || this.stopped) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      try {
        const next = this.pending.entries().next().value
        if (!next || this.stopped) return
        const [phone, hint] = next
        this.pending.delete(phone)
        if (this.allowed(phone)) {
          this.rate.lastSent = Date.now()
          void this.send(phone, hint).catch(() => {})
        }
      } catch { /* A queue failure cannot escape a timer into the main process. */ }
      this.schedule()
    }, Math.max(0, this.rate.lastSent + 5200 - Date.now()))
  }
  remove(phone: string): void { this.pending.delete(phone) }
  stop(): void { this.stopped = true; clearTimeout(this.timer); this.pending.clear() }
}
export class RemotePush {
  private previous = new Map<string, Set<NotificationKind>>()
  private unsubscribe: () => void
  readonly queue: PushQueue
  constructor(private client: Pick<DesktopRelayClient, 'push' | 'hasSession'>, private url: string, private bridge: RemoteBridge, rate?: PushRate, private userActive: () => boolean = isDesktopUserActive) {
    this.queue = new PushQueue((id, hint) => client.push(id, hint), (id) => {
      const d = lookupDevice(id)
      return !!d && d.revokedAt === null && d.pairedAt !== null && d.canRead && d.relayUrl === url
    }, rate)
    for (const task of getDb().select().from(schema.tasks).all()) this.previous.set(task.id, this.kinds(task))
    this.unsubscribe = subscribe((event) => { try { this.event(event) } catch { /* Never affect task execution. */ } })
  }
  private kinds(task: { column: string; runState: string }): Set<NotificationKind> {
    const kinds = new Set<NotificationKind>()
    if (task.column === 'review' && task.runState === 'waiting') kinds.add('review_requested')
    if (task.column === 'done') kinds.add('task_completed')
    if (task.runState === 'failed') kinds.add('task_failed')
    if (task.runState === 'needs_input') kinds.add('input_required')
    return kinds
  }
  private event(event: AideEvent): void {
    if (event.type === 'taskRemoved') { this.previous.delete(event.payload.id); unwatchTask(event.payload.id); return }
    if (event.type !== 'taskChanged' && event.type !== 'runChanged') return
    const taskId = event.type === 'taskChanged' ? event.payload.id : event.payload.taskId
    const task = getDb().select().from(schema.tasks).where(eq(schema.tasks.id, taskId)).get()
    if (!task) return
    const current = this.kinds(task)
    if (event.type === 'runChanged' && event.payload.status === 'failed') current.add('task_failed')
    const previous = this.previous.get(taskId) ?? new Set()
    this.previous.set(taskId, current)
    for (const kind of current) if (!previous.has(kind)) this.notify(taskId, task.projectId, kind)
  }
  private notify(taskId: string, projectId: string, kind: NotificationKind): void {
    purgeNotifications()
    // The user sees this transition on the desktop. The caller has already recorded
    // it, so it is not sent later either.
    if (this.userActive()) return
    const watchers = new Set(taskWatchers(taskId))
    for (const device of activeDevices(this.url)) {
      if (!watchers.has(device.id) || !device.canRead || !allowsProject(device, projectId)) continue
      const hint = randomBytes(16).toString('base64url')
      getDb().insert(schema.remoteNotifications).values({ hint, deviceId: device.id, kind, taskId, projectId, createdAt: Date.now() }).run()
      if (this.client.hasSession(device.id) && !isPhoneBackgrounded(device.id)) void this.bridge.event(device.id, 'notification', { hint, kind, projectId, taskId })
        .then((sent) => { if (!sent) this.queue.enqueue(device.id, hint) }).catch(() => {})
      else this.queue.enqueue(device.id, hint)
    }
  }
  stop(): void { this.unsubscribe(); this.queue.stop(); this.previous.clear() }
}
