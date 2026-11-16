import { createHash } from 'node:crypto'
import type { AideEvent, RemoteSnapshot, EventReplay } from './protocol'
import { currentSeq, epoch, eventsSince, subscribe } from '../events'
import * as repo from '../repo'
import { chatHistory } from '../chat/service'
import { allowsProject, deviceScope, requireDevice, requireProject, type Device } from './devices'

function visible(device: Device, event: AideEvent): boolean {
  return !event.localOnly && event.type !== 'terminalData' && event.type !== 'terminalExit' && !!event.projectId && allowsProject(device, event.projectId)
}

// A cursor from an old permission scope cannot resume a previously loaded
// snapshot: otherwise removed projects would remain on the reconnecting client.
export function scopeEpoch(device: Device): string {
  return `${epoch}_${createHash('sha256').update(deviceScope(device)).digest('hex').slice(0, 32)}`
}

/** No await: seq and all DB/chat reads share one JavaScript turn. */
export function snapshot(device: Device, projectId?: string): RemoteSnapshot {
  device = requireDevice(device.id, 'read')
  if (projectId) requireProject(device, projectId)
  const seq = currentSeq()
  const projects = repo.listProjects().filter((p) => allowsProject(device, p.id) && (!projectId || p.id === projectId))
  return { epoch: scopeEpoch(device), seq, projects, tasks: Object.fromEntries(projects.map((p) => [p.id, repo.listTasks(p.id)])), chat: Object.fromEntries(projects.map((p) => [p.id, chatHistory(p.id)])) }
}
export function resume(device: Device, sessionId: string, sinceSeq: number): EventReplay {
  device = requireDevice(device.id, 'read')
  const currentEpoch = scopeEpoch(device)
  if (sessionId !== currentEpoch) return { epoch: currentEpoch, seq: currentSeq(), gap: true }
  const replay = eventsSince(sinceSeq)
  return replay.gap ? { ...replay, epoch: currentEpoch } : { ...replay, epoch: currentEpoch, events: replay.events.filter((event) => visible(device, event)) }
}

/** Subscribe/buffer first, then snapshot/resume, then flush only seq > response.seq.
 * Sequence is global (filtered streams have intentional holes); retain response.seq
 * as the high-water mark. On gap, restart with a snapshot. Reauthorize each event.
 */
export function subscribeRemote(deviceId: string, listener: (event: AideEvent) => void): () => void {
  requireDevice(deviceId, 'read')
  return subscribe((event) => {
    if (event.localOnly || !event.projectId) return
    let device: Device
    try { device = requireDevice(deviceId, 'read') } catch { return }
    if (visible(device, event)) listener(event)
  })
}
