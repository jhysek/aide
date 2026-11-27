import { quotaExhaustedProviders } from '@shared/fallback'
import { getSubscriptionUsage } from '../usage'

/**
 * Exhaustion keys of subscription quota pools whose cached usage shows a full, not yet reset window.
 * Never blocks long and never throws: on timeout or error nothing is reported.
 */
export async function cachedQuotaExhausted(timeoutMs = 1500): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined
  try {
    const usage = await Promise.race([
      getSubscriptionUsage(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) })
    ])
    return quotaExhaustedProviders(usage, Date.now())
  } catch {
    return []
  } finally {
    if (timer) clearTimeout(timer)
  }
}
