import type { AgentResult } from './types'

export { AGY_CLAUDE_QUOTA_KEY, isAgyClaudeModel, exhaustionKey, failureExhaustionKey, isExhausted, modelExhaustionKey, quotaExhaustedProviders, fallbackAgent, fallbackChain, type FallbackOptions } from '@shared/fallback'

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

const MODEL_UNAVAILABLE_RE =
  /model (?:\S+ )?(?:was |is )?not found|model [^\n]{0,80}does not exist|(?:not supported|unsupported)[^\n]{0,60}\bmodel\b|model (?:\S+ )?is (?:currently )?(?:not available|unavailable|not supported|unsupported)|model unavailable|do(?:es)? not have access to[^\n]{0,60}\bmodel\b|unknown model|invalid model|model_not_found|switch to an included model/i

/** True when only the requested model is unavailable (unknown, retired or not entitled), so another model may still work. */
export function isModelUnavailableError(
  res: Pick<AgentResult, 'isError' | 'cancelled' | 'errorMessage' | 'finalText'> & { budgetRefused?: boolean }
): boolean {
  if (res.cancelled || !res.isError || res.budgetRefused) return false
  return MODEL_UNAVAILABLE_RE.test(res.errorMessage || res.finalText || '')
}

export type FallbackFailure = { scope: 'provider' | 'model' | 'openrouter'; reason: string }

/** Classifies a failed run as a reason to move down the fallback chain, or null when it is a normal failure. */
export function classifyFallbackFailure(
  res: Parameters<typeof isUsageLimitError>[0] & { budgetRefused?: boolean }
): FallbackFailure | null {
  if (res.cancelled || !res.isError) return null
  if (res.budgetRefused || /aide_budget_exhausted|OpenRouter weekly budget/i.test(res.errorMessage ?? '')) {
    return { scope: 'openrouter', reason: 'OpenRouter budget is exhausted' }
  }
  if (isUsageLimitError(res)) return { scope: 'provider', reason: 'hit its usage limit' }
  if (isUnavailableError(res)) return { scope: 'provider', reason: 'is unavailable' }
  if (isModelUnavailableError(res)) return { scope: 'model', reason: 'model is unavailable' }
  return null
}
