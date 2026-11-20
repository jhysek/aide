import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Path of the bundled browser entry (out/main/browserTools.js), or null when it was not built. */
export function browserToolsScript(): string | null {
  // Shared code can land in out/main/chunks/, so also look one level up.
  for (const candidate of [join(__dirname, 'browserTools.js'), join(__dirname, '..', 'browserTools.js')]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}
