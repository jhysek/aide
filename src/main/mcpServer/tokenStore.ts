import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { SecureStorage } from '../remote/relay/identity'

export const TOKEN_FILE = 'mcp-token.enc'
export const tokenHash = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest()

/** The bearer token lives only encrypted on disk; memory keeps just its sha256. */
export class McpTokenStore {
  private hash: Buffer | null | undefined
  constructor(private directory: string, private storage: SecureStorage) {}
  private get file(): string { return join(this.directory, TOKEN_FILE) }
  available(): boolean {
    try { return this.storage.isEncryptionAvailable() && this.storage.getSelectedStorageBackend?.() !== 'basic_text' } catch { return false }
  }
  private check(): void { if (!this.available()) throw Error('secure_storage_unavailable') }
  /** sha256 of the current token, or null when no token was generated yet. */
  getHash(): Buffer | null {
    this.check()
    if (this.hash !== undefined) return this.hash
    try {
      this.hash = existsSync(this.file) ? tokenHash(this.storage.decryptString(readFileSync(this.file))) : null
    } catch { throw Error('secure_storage_unavailable') }
    return this.hash
  }
  hasToken(): boolean {
    try { return this.getHash() !== null } catch { return false }
  }
  /** Generates a new token (32 random bytes, base64url) and returns it once. */
  rotate(): string {
    this.check()
    const token = randomBytes(32).toString('base64url')
    try {
      const temporary = `${this.file}.tmp`
      writeFileSync(temporary, this.storage.encryptString(token), { mode: 0o600 })
      chmodSync(temporary, 0o600)
      renameSync(temporary, this.file)
    } catch { throw Error('secure_storage_unavailable') }
    this.hash = tokenHash(token)
    return token
  }
}
