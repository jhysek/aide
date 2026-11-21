import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkGuardTool, GUARD_INPUT_LIMIT, validateGuardContext } from './paths'
import { deny, type GuardVerdict } from '../../shared/irreversible'

export function hookOutput(verdict: GuardVerdict): string {
  return verdict.allow ? '' : JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason
  } }) + '\n'
}

/** Never import Electron, the database, or application startup code in this entry. */
export function runHook(contextFile: string | undefined, input: string): string {
  let fd: number | undefined
  try {
    if (!contextFile || Buffer.byteLength(input) > GUARD_INPUT_LIMIT) throw Error('Missing context or oversized hook input')
    fd = openSync(contextFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > GUARD_INPUT_LIMIT || (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid())) throw Error('Invalid or non-private guard context file')
    const data = Buffer.alloc(GUARD_INPUT_LIMIT + 1)
    let size = 0, count: number
    do {
      count = readSync(fd, data, size, data.length - size, null)
      size += count
      if (size > GUARD_INPUT_LIMIT) throw Error('Guard context limit exceeded')
    } while (count > 0)
    const ctx = validateGuardContext(JSON.parse(data.toString('utf8', 0, size)))
    // Protect the context even if it was not prepared by setup.ts.
    ctx.forbiddenRoots = [...ctx.forbiddenRoots, resolve(contextFile)]
    return hookOutput(checkGuardTool(JSON.parse(input), ctx))
  } catch { return hookOutput(deny('Guard context or hook input validation failed')) }
  finally { if (fd !== undefined) closeSync(fd) }
}

export function main(): void {
  let input = '', bytes = 0, finished = false
  const finish = (output: string) => {
    if (finished) return
    finished = true; clearTimeout(timer)
    process.stdin.pause()
    process.stdout.write(output, () => process.exit(0))
  }
  const timer = setTimeout(() => finish(hookOutput(deny('Agent guard timed out'))), 4_000)
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk: string) => {
    bytes += Buffer.byteLength(chunk)
    if (bytes > GUARD_INPUT_LIMIT) finish(hookOutput(deny('Agent guard input limit exceeded')))
    else input += chunk
  })
  process.stdin.on('error', () => finish(hookOutput(deny('Cannot read hook input'))))
  process.stdin.on('end', () => finish(runHook(process.argv[2], input)))
}

// Both source imports in tests and the bundled standalone entry use this module.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
