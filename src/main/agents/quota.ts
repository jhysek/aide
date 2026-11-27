import { quotaExhaustedProviders, quotaResetAt } from '@shared/fallback'
import { getSubscriptionUsage } from '../usage'

/**
 * Exhaustion keys of subscription quota pools whose cached usage shows a full, not yet reset window.
 * Never blocks long and never throws: on timeout or error nothing is reported.
 */
export async function cachedQuotaExhausted(timeoutMs = 1500): Promise<string[]> {
  return quotaExhaustedProviders(await cachedUsage(timeoutMs), Date.now())
}

/** Earliest known reset among the given quota pools, or null. Never blocks long and never throws. */
export async function cachedQuotaResetAt(keys: string[], timeoutMs = 1500): Promise<number | null> {
  return quotaResetAt(await cachedUsage(timeoutMs), keys, Date.now())
}

async function cachedUsage(timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      getSubscriptionUsage(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) })
    ])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}
