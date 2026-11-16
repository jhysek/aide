import { AsyncLocalStorage } from 'node:async_hooks'

/** Optional request context; desktop calls use the same rules without device auth. */
export const operationContext = new AsyncLocalStorage<{
  authorize?: () => void
  checkpoint?: (result: unknown) => void
}>()
export function checkpointOperation(result: unknown): void {
  operationContext.getStore()?.checkpoint?.(result)
}
export function authorizeOperation(): void {
  operationContext.getStore()?.authorize?.()
}
