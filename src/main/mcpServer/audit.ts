import { appendFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { McpAuditEntry } from '@shared/mcpAccess'

const MAX_FILE_BYTES = 1024 * 1024
const RING_SIZE = 200
export const AUDIT_FILE = 'mcp-audit.jsonl'

/** Append-only record of MCP tool calls. Entries carry tool, project, task and outcome,
 * never parameters, prompts, comments or tokens. */
export class McpAudit {
  private ring: McpAuditEntry[] = []
  constructor(private directory: string | null) {}
  record(entry: McpAuditEntry): void {
    const clean: McpAuditEntry = { ts: entry.ts, tool: entry.tool, ok: entry.ok,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}) }
    this.ring.push(clean)
    if (this.ring.length > RING_SIZE) this.ring.splice(0, this.ring.length - RING_SIZE)
    if (!this.directory) return
    const file = join(this.directory, AUDIT_FILE)
    try {
      try {
        if (statSync(file).size >= MAX_FILE_BYTES) {
          rmSync(`${file}.1`, { force: true })
          renameSync(file, `${file}.1`)
        }
      } catch { /* No file yet. */ }
      appendFileSync(file, JSON.stringify(clean) + '\n', { mode: 0o600 })
    } catch { /* Auditing must never fail a tool call. */ }
  }
  /** Newest first. */
  recent(limit = 100): McpAuditEntry[] { return this.ring.slice(-limit).reverse() }
}
