import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Path of the bundled stdio server (out/main/projectTools.js), or null when it was not built. */
export function projectToolsScript(): string | null {
  // Shared code can land in out/main/chunks/, so also look one level up.
  for (const candidate of [join(__dirname, 'projectTools.js'), join(__dirname, '..', 'projectTools.js')]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}
