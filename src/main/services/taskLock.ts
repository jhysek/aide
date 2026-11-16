import { canonicalPath } from '../git/paths'

const queues = new Map<string, Promise<unknown>>()

/** Release on success and failure; a rejected command must not poison the queue. */
async function withLock<T>(key: string, fn: () => T): Promise<Awaited<T>> {
  const previous = queues.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(fn)
  queues.set(key, next)
  try {
    return await next
  } finally {
    if (queues.get(key) === next) queues.delete(key)
  }
}

export function withTaskLock<T>(id: string, fn: () => T): Promise<Awaited<T>> {
  return withLock(`task:${id}`, fn)
}

/** Different tasks (or projects pointing at the same checkout) share main. */
export function withRepositoryLock<T>(path: string, fn: () => T): Promise<Awaited<T>> {
  const canonical = canonicalPath(path)
  return withLock(`repo:${canonical}`, fn)
}
