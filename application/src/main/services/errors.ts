import type { RemoteErrorCode } from '@shared/remote'

export class ServiceError extends Error {
  constructor(readonly code: RemoteErrorCode, message: string) {
    super(message)
  }
}
