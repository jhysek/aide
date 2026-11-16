import type { RemoteError } from './protocol'
import { ServiceError } from '../services/errors'

export function remoteError(error: unknown): RemoteError {
  if (error instanceof ServiceError) return { code: error.code, message: error.message }
  if (error instanceof Error && /^(Project|Task) .+ not found$/.test(error.message)) return { code: 'not_found', message: error.message }
  // Do not leak shell errors, local paths or database details to a remote peer.
  return { code: 'internal', message: 'The operation failed. Refresh the state before retrying.' }
}
