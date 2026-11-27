import { quotaExhaustedUntil, quotaResetAt, type QuotaExhaustion } from '@shared/fallback'
import { getSubscriptionUsage } from '../usage'

/**
 * Subscription quota pools (exhaustion keys) whose cached usage shows a full, not yet reset window, each with
 * the time it resets (null = unknown). Never blocks long and never throws: on timeout or error nothing is reported.
 */
export async function cachedQuotaExhausted(timeoutMs = 1500): Promise<QuotaExhaustion[]> {
  return quotaExhaustedUntil(await cachedUsage(timeoutMs), Date.now())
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
