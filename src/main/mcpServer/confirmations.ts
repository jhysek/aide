import { randomBytes } from 'node:crypto'

export type ConfirmedOp = 'repos.push' | 'repos.deploy'
export const CONFIRMATION_TTL_MS = 120_000
export type ConfirmationResult = { ok: true; commandId: string } | { ok: false; code: 'confirmation_invalid' | 'confirmation_expired' }

interface Entry { op: ConfirmedOp; projectId: string; repoPath: string; expiresAt: number; commandId: string | null }

/** Single-use, in-memory confirmation tokens for push and deploy, bound to op+project+repo.
 * A consumed token can be replayed only with the commandId that consumed it (within the TTL),
 * so a retried second phase returns the command ledger's stored result instead of acting twice. */
export class ConfirmationStore {
  private entries = new Map<string, Entry>()
  constructor(private now: () => number = () => Date.now()) {}
  issue(op: ConfirmedOp, projectId: string, repoPath: string): string {
    this.purge()
    const token = randomBytes(32).toString('base64url')
    this.entries.set(token, { op, projectId, repoPath, expiresAt: this.now() + CONFIRMATION_TTL_MS, commandId: null })
    return token
  }
  consume(token: string, op: ConfirmedOp, projectId: string, repoPath: string, commandId: string): ConfirmationResult {
    const entry = this.entries.get(token)
    if (!entry) return { ok: false, code: 'confirmation_invalid' }
    if (entry.expiresAt <= this.now()) { this.entries.delete(token); return { ok: false, code: 'confirmation_expired' } }
    // A token presented for another op, project or repo is burned.
    if (entry.op !== op || entry.projectId !== projectId || entry.repoPath !== repoPath) { this.entries.delete(token); return { ok: false, code: 'confirmation_invalid' } }
    if (entry.commandId === null) { entry.commandId = commandId; return { ok: true, commandId } }
    return entry.commandId === commandId ? { ok: true, commandId } : { ok: false, code: 'confirmation_invalid' }
  }
  clear(): void { this.entries.clear() }
  private purge(): void {
    const now = this.now()
    for (const [token, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(token)
  }
}
