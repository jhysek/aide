import { spawn } from 'node:child_process'
import { agentEnv } from '../env'
import { withProjectRuby } from '../toolchain/ruby'

export interface SpawnedLines {
  /** Resolves with the exit code (null when killed by a signal). */
  exit: Promise<number | null>
  kill(): void
  wasKilled(): boolean
}

/**
 * Spawns a CLI in its own process group, writes `stdin` and reports stdout line by line.
 * Killing the group also stops any shells or tools the agent started.
 */
export function spawnLines(
  cmd: string,
  args: string[],
  opts: { cwd: string; stdin?: string; env?: Record<string, string> },
  onLine: (line: string) => void,
  onStderr: (text: string) => void
): SpawnedLines {
  const { env: baseEnv } = withProjectRuby(opts.cwd, agentEnv())
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: { ...baseEnv, ...opts.env },
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let killed = false
  let buf = ''

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buf += chunk
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) onLine(line)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => onStderr(chunk))

  child.stdin.on('error', () => {})
  child.stdin.end(opts.stdin ?? '')

  const exit = new Promise<number | null>((resolve) => {
    child.on('error', (err) => {
      onStderr(`Failed to start ${cmd}: ${err.message}`)
      resolve(127)
    })
    child.on('close', (code) => {
      if (buf.trim()) onLine(buf.trim())
      resolve(code)
    })
  })

  return {
    exit,
    wasKilled: () => killed,
    kill() {
      if (killed || child.exitCode !== null || !child.pid) return
      killed = true
      const pid = child.pid
      try {
        process.kill(-pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
      setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL')
        } catch {
          // already gone
        }
      }, 3000).unref()
    }
  }
}
