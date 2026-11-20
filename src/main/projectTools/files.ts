import { existsSync, readFileSync } from 'node:fs'

/** Reads a UTF-8 file, or null when it is missing or unreadable. Shared with the stdio server: no Electron imports. */
export function readIfExists(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null
  } catch {
    return null
  }
}
