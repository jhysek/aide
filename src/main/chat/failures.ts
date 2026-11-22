import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Task } from '@shared/types'
import { getDb, schema } from '../db'
import * as repo from '../repo'
import { ServiceError } from '../services/errors'
import { AgentToolError } from '../agentTools/types'

export function taskFailureKey(task: Task): string | undefined {
  if (task.runState !== 'failed') return
  const run = repo.listRuns(task.id).at(-1)
  const errors = run ? repo.listRunEvents(run.id).flatMap(({ event }) =>
    event.type === 'result' && event.isError ? [event.text] : event.type === 'stderr' ? [event.text] : []) : []
  const signature = errors.join('\n') || task.statusText || 'failed'
  return `${task.id}:${createHash('sha256').update(signature.trim()).digest('hex')}`
}

/** Caller holds the task lock, after validation and immediately before registration. */
export function reserveTaskRepair(task: Task, messageId: string): void {
  const message = repo.getChatMessage(messageId)
  if (!message || message.projectId !== task.projectId || message.role !== 'assistant') throw new ServiceError('forbidden', 'Repair turn does not belong to the project')
  if (message.source === 'user') return // An explicit user turn can authorize another attempt.
  const failureKey = taskFailureKey(task)
  if (!failureKey) return
  getDb().transaction((tx) => {
    const key = `chat:taskRepair:${task.projectId}:${failureKey}`
    if (tx.select().from(schema.appSettings).where(eq(schema.appSettings.key, key)).get()) {
      throw new AgentToolError('limit', 'This failure already received an automatic repair. Ask the user before retrying.')
    }
    tx.insert(schema.appSettings).values({ key, value: { messageId, createdAt: Date.now() } }).run()
    repo.saveChatFailureContext('message', messageId, [...repo.getChatFailureContext(messageId), failureKey], tx)
  }, { behavior: 'immediate' })
}
