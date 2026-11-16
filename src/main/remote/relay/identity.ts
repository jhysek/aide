import { existsSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import type { CryptoSuite, Identity } from './vendor/crypto'

export interface SecureStorage {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}
export class IdentityStore {
  constructor(private directory: string, private storage: SecureStorage) {}
  private check(): void {
    if (!this.storage.isEncryptionAvailable() || this.storage.getSelectedStorageBackend?.() === 'basic_text') throw Error('secure_storage_unavailable')
  }
  load(crypto: CryptoSuite): Identity {
    this.check()
    try {
      const file = join(this.directory, 'remote-identity.enc')
      return existsSync(file) ? crypto.restoreIdentity(this.storage.decryptString(readFileSync(file))) : this.reset(crypto)
    } catch { throw Error('secure_storage_unavailable') }
  }
  reset(crypto: CryptoSuite): Identity {
    this.check()
    try {
      const identity = crypto.identity()
      const file = join(this.directory, 'remote-identity.enc')
      const temporary = `${file}.tmp`
      writeFileSync(temporary, this.storage.encryptString(crypto.serializeIdentity(identity)), { mode: 0o600 })
      chmodSync(temporary, 0o600)
      renameSync(temporary, file)
      return identity
    } catch { throw Error('secure_storage_unavailable') }
  }
}
