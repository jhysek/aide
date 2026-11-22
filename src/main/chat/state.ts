import { eq } from 'drizzle-orm'
import { getDb, schema } from '../db'

/** Internal durable runtime evidence; independent of chat history and checkpoints. */
export function readChatState<T>(key: string): T | undefined {
  return getDb().select().from(schema.appSettings).where(eq(schema.appSettings.key, `chat:${key}`)).get()?.value as T | undefined
}

export function writeChatState(key: string, value: unknown): void {
  getDb().insert(schema.appSettings).values({ key: `chat:${key}`, value })
    .onConflictDoUpdate({ target: schema.appSettings.key, set: { value } }).run()
}

export function removeChatState(key: string): void {
  getDb().delete(schema.appSettings).where(eq(schema.appSettings.key, `chat:${key}`)).run()
}
