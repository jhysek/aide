import { lstatSync } from 'node:fs'
import { join } from 'node:path'

/** A standalone Node entry point, whether the caller was bundled in main/ or main/chunks/. */
export function agentGuardScript(): string | null {
  for (const file of [join(__dirname, 'agentGuard.js'), join(__dirname, '..', 'agentGuard.js')]) {
    try { const stat = lstatSync(file); if (stat.isFile() && stat.size > 0) return file } catch { /* not built */ }
  }
  return null
}
