import { AsyncLocalStorage } from 'node:async_hooks'

let stopping = false
export const operationsStopping = (): boolean => stopping
export function stopNewOperations(): void { stopping = true }

/** Optional request context; desktop calls use the same rules without device auth. */
export const operationContext = new AsyncLocalStorage<{
  authorize?: () => void
  checkpoint?: (result: unknown) => void
}>()
export function checkpointOperation(result: unknown): void {
  operationContext.getStore()?.checkpoint?.(result)
}
export function authorizeOperation(): void {
  if (stopping) throw new Error('Application is shutting down')
  operationContext.getStore()?.authorize?.()
}
