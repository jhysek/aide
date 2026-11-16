import { hostname } from 'node:os'
import { version } from '../../../package.json'
import { currentSeq } from '../events'
import { scopeEpoch } from './sync'
import type { Device } from './devices'

export function desktopStatus(device: Device) {
  return { online: true, desktopName: hostname(), appVersion: version, epoch: scopeEpoch(device), seq: currentSeq() }
}
