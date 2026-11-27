import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Path of the bundled test runner entry (out/main/testTools.js), or null when it was not built. */
export function testToolsScript(): string | null {
  // Shared code can land in out/main/chunks/, so also look one level up.
  for (const candidate of [join(__dirname, 'testTools.js'), join(__dirname, '..', 'testTools.js')]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}
