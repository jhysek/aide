import { eq } from 'drizzle-orm'
import { getDb, schema } from './db'

/** Reads a JSON value from the app_settings table. */
export function setting<T>(key: string, fallback: T): T {
  return (getDb().select().from(schema.appSettings).where(eq(schema.appSettings.key, key)).get()?.value as T | undefined) ?? fallback
}

export function writeSetting(key: string, value: unknown): void {
  getDb().$client.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
}
