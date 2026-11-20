import type { AgentResult } from './types'

export { exhaustionKey, fallbackAgent, fallbackChain, type FallbackOptions } from '@shared/fallback'

const LIMIT_RE =
  /usage limit|rate[ _-]?limit|hit your (?:usage )?limit|limit reached|limit will reset|out of (?:credits|tokens)|quota|resource[ _-]?exhausted|\b429\b|too many requests/i

/** True when a failed run looks like it hit the provider's usage / rate limit. */
export function isUsageLimitError(
  res: Pick<AgentResult, 'isError' | 'cancelled' | 'errorMessage' | 'finalText'> & { rateLimited?: boolean; budgetRefused?: boolean }
): boolean {
  if (res.cancelled || !res.isError || res.budgetRefused || /aide_budget_exhausted|OpenRouter weekly budget/i.test(res.errorMessage ?? '')) return false
  if (res.rateLimited) return true
  // finalText is the agent's own prose on Codex, so only consult it when there is no error message.
  return LIMIT_RE.test(res.errorMessage || res.finalText || '')
}

const UNAVAILABLE_RE =
  /failed to start .*enoent|\benoent\b|execvp\(\) of '[^']+' failed:\s*no such file or directory|not logged in|not authenticated|authentication required|login required|please log ?in|unauthenticated/i

/** True when a fallback candidate is not installed or not signed in, so fallback can continue to the next provider. */
export function isUnavailableError(
  res: Pick<AgentResult, 'isError' | 'cancelled' | 'errorMessage' | 'finalText'> & { budgetRefused?: boolean }
): boolean {
  if (res.cancelled || !res.isError || res.budgetRefused) return false
  return UNAVAILABLE_RE.test(res.errorMessage || res.finalText || '')
}
