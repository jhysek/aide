import type { AideApi } from '../shared/api'

declare global {
  interface Window {
    aide: AideApi
  }
}

export {}
