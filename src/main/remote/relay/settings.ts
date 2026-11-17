import { eq } from 'drizzle-orm'
import type { RemoteAccessSettings } from '@shared/remoteAccess'
import { getDb, schema } from '../../db'
import { killRemoteTerminals } from '../terminal'

export const DEFAULT_RELAY_URL = 'wss://relay.sidepreneur.dev/v1/ws'
export function validateRelayUrl(value: unknown): string {
  try {
    if (typeof value !== 'string' || value.length > 2048 || value !== value.trim()) throw Error()
    const url = new URL(value)
    if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw Error()
    if (url.pathname !== '/v1/ws' || url.username || url.password || url.search || url.hash || value.includes('?') || value.includes('#')) throw Error()
    return url.href
  } catch { throw new Error('invalid_url') }
}
export function validateSettings(value: unknown): RemoteAccessSettings {
  const s = value as RemoteAccessSettings
  if (!s || typeof s.enabled !== 'boolean' || !['default', 'custom'].includes(s.relay) || (s.customUrl !== null && typeof s.customUrl !== 'string')) throw Error('invalid_url')
  const settings = { enabled: s.enabled, terminal: typeof s.terminal === 'boolean' ? s.terminal : false, relay: s.relay, customUrl: s.customUrl ? validateRelayUrl(s.customUrl) : null }
  relayUrl(settings)
  return settings
}
export function relayUrl(settings: RemoteAccessSettings): string {
  return validateRelayUrl(settings.relay === 'custom' ? settings.customUrl : process.env.AIDE_RELAY_URL ?? DEFAULT_RELAY_URL)
}
export function getSettings(): RemoteAccessSettings {
  const row = getDb().select().from(schema.appSettings).where(eq(schema.appSettings.key, 'remoteAccess')).get()
  return row ? validateSettings(row.value) : { enabled: false, terminal: false, relay: 'default', customUrl: null }
}
export function saveSettings(input: unknown): RemoteAccessSettings {
  const value = validateSettings(input)
  getDb().insert(schema.appSettings).values({ key: 'remoteAccess', value }).onConflictDoUpdate({ target: schema.appSettings.key, set: { value } }).run()
  if (!value.enabled || !value.terminal) killRemoteTerminals()
  return value
}
