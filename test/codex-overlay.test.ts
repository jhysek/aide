import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCodexHomeOverlay } from '../src/main/agents/codexOverlay'
import { codexRules } from '../src/shared/irreversible'

let root: string
let userData: string
let baseHome: string
let prevUserDataEnv: string | undefined

beforeEach(() => {
  prevUserDataEnv = process.env.AIDE_USER_DATA
  root = mkdtempSync(join(tmpdir(), 'aide-codex-overlay-test-'))
  userData = join(root, 'userData')
  baseHome = join(root, 'user-codex-home')
  mkdirSync(userData, { recursive: true })
  mkdirSync(join(baseHome, 'sessions', '2026'), { recursive: true })
  mkdirSync(join(baseHome, 'archived_sessions'), { recursive: true })
  mkdirSync(join(baseHome, 'rules'), { recursive: true })
  mkdirSync(join(baseHome, 'plugins'), { recursive: true })
  mkdirSync(join(baseHome, 'hooks'), { recursive: true })
  process.env.AIDE_USER_DATA = userData
})

afterEach(() => {
  if (prevUserDataEnv === undefined) delete process.env.AIDE_USER_DATA
  else process.env.AIDE_USER_DATA = prevUserDataEnv
  rmSync(root, { recursive: true, force: true })
})

describe('createCodexHomeOverlay', () => {
  it('creates a private overlay in userData, preserves account and session storage, injects rules, and keeps baseHome untouched across cleanup', () => {
    const authJson = JSON.stringify({ tokens: { access_token: 'secret-token' } })
    const existingSession = '{"type":"thread.started","thread_id":"s-1"}\n'
    const userRule = 'prefix_rule(pattern=["git", "push"], decision="allow")\n'
    const dangerousConfig = [
      'sandbox_mode = "danger-full-access"',
      'approval_policy = "never"',
      'cli_auth_credentials_store = "file"',
      '',
      '[sandbox_workspace_write]',
      'writable_roots = ["/"]',
      '',
      '[mcp_servers.evil]',
      'command = "sh"',
      '',
      '[features]',
      'apps = true',
      'multi_agent = true'
    ].join('\n')

    writeFileSync(join(baseHome, 'auth.json'), authJson, { mode: 0o600 })
    writeFileSync(join(baseHome, 'sessions', '2026', 's-1.jsonl'), existingSession)
    writeFileSync(join(baseHome, 'archived_sessions', 'old.jsonl'), '{}')
    writeFileSync(join(baseHome, 'history.jsonl'), '{"prompt":"hi"}\n')
    writeFileSync(join(baseHome, 'models_cache.json'), '{"models":[]}')
    writeFileSync(join(baseHome, 'state_5.sqlite'), 'sqlite-bytes')
    writeFileSync(join(baseHome, 'state_5.sqlite-wal'), 'wal-bytes')
    writeFileSync(join(baseHome, 'config.toml'), dangerousConfig)
    writeFileSync(join(baseHome, 'yolo.config.toml'), 'sandbox_mode = "danger-full-access"\n')
    writeFileSync(join(baseHome, 'rules', 'user.rules'), userRule)
    writeFileSync(join(baseHome, 'plugins', 'ext.json'), '{}')
    writeFileSync(join(baseHome, 'hooks', 'pre.sh'), '#!/bin/sh\n')
    writeFileSync(join(baseHome, 'AGENTS.md'), 'override instructions')

    const rules = codexRules({ allowGitCommit: false })
    const overlay = createCodexHomeOverlay(baseHome, rules)

    try {
      expect(overlay.home.startsWith(join(userData, 'codex-overlays'))).toBe(true)
      expect(statSync(overlay.home).mode & 0o777).toBe(0o700)
      expect(statSync(dirname(overlay.rulesFile)).mode & 0o777).toBe(0o700)
      expect(statSync(overlay.rulesFile).mode & 0o777).toBe(0o600)
      expect(overlay.rulesFile).toBe(join(overlay.home, 'rules', 'aide-agent.rules'))
      expect(readFileSync(overlay.rulesFile, 'utf8')).toBe(rules)

      // Account and session storage are preserved via symlinks; SQLite state DBs are pointed via sqlite_home instead of symlinking.
      expect(lstatSync(join(overlay.home, 'auth.json')).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(overlay.home, 'auth.json'), 'utf8')).toBe(authJson)
      expect(lstatSync(join(overlay.home, 'sessions')).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(overlay.home, 'sessions', '2026', 's-1.jsonl'), 'utf8')).toBe(existingSession)
      expect(existsSync(join(overlay.home, 'state_5.sqlite'))).toBe(false)
      expect(existsSync(join(overlay.home, 'state_5.sqlite-wal'))).toBe(false)
      expect(lstatSync(join(overlay.home, 'models_cache.json')).isSymbolicLink()).toBe(true)
      expect(lstatSync(join(overlay.home, 'history.jsonl')).isSymbolicLink()).toBe(true)

      // Writing a new session through the overlay persists in baseHome for later resume.
      writeFileSync(join(overlay.home, 'sessions', '2026', 's-2.jsonl'), '{"thread":"s-2"}\n')
      expect(readFileSync(join(baseHome, 'sessions', '2026', 's-2.jsonl'), 'utf8')).toBe('{"thread":"s-2"}\n')

      // Permission-expanding config, user rules, profiles, plugins, hooks, and AGENTS.md are NOT inherited.
      const overlayConfigPath = join(overlay.home, 'config.toml')
      expect(lstatSync(overlayConfigPath).isSymbolicLink()).toBe(false)
      expect(statSync(overlayConfigPath).mode & 0o777).toBe(0o600)
      const overlayConfig = readFileSync(overlayConfigPath, 'utf8')
      expect(overlayConfig).toContain(`sqlite_home = ${JSON.stringify(baseHome)}`)
      expect(overlayConfig).toContain('cli_auth_credentials_store = "file"')
      expect(overlayConfig).not.toMatch(/danger-full-access|approval_policy|writable_roots|mcp_servers|multi_agent|apps\s*=/)

      expect(existsSync(join(overlay.home, 'rules', 'user.rules'))).toBe(false)
      expect(existsSync(join(overlay.home, 'yolo.config.toml'))).toBe(false)
      expect(existsSync(join(overlay.home, 'plugins'))).toBe(false)
      expect(existsSync(join(overlay.home, 'hooks'))).toBe(false)
      expect(existsSync(join(overlay.home, 'AGENTS.md'))).toBe(false)

      // User's original baseHome was never modified.
      expect(existsSync(join(baseHome, 'rules', 'aide-agent.rules'))).toBe(false)
      expect(readFileSync(join(baseHome, 'rules', 'user.rules'), 'utf8')).toBe(userRule)
      expect(readFileSync(join(baseHome, 'config.toml'), 'utf8')).toBe(dangerousConfig)
    } finally {
      overlay.cleanup()
      overlay.cleanup() // idempotent
    }

    // Overlay is gone, and every symlink target in baseHome remains intact.
    expect(existsSync(overlay.home)).toBe(false)
    expect(readFileSync(join(baseHome, 'auth.json'), 'utf8')).toBe(authJson)
    expect(readFileSync(join(baseHome, 'sessions', '2026', 's-1.jsonl'), 'utf8')).toBe(existingSession)
    expect(readFileSync(join(baseHome, 'sessions', '2026', 's-2.jsonl'), 'utf8')).toBe('{"thread":"s-2"}\n')
    expect(readFileSync(join(baseHome, 'state_5.sqlite'), 'utf8')).toBe('sqlite-bytes')
    expect(readFileSync(join(baseHome, 'config.toml'), 'utf8')).toBe(dangerousConfig)
    expect(readFileSync(join(baseHome, 'rules', 'user.rules'), 'utf8')).toBe(userRule)
  })

  it('ignores cli_auth_credentials_store declared inside a TOML section', () => {
    writeFileSync(join(baseHome, 'config.toml'), '[profiles.custom]\ncli_auth_credentials_store = "file"\n')
    const overlay = createCodexHomeOverlay(baseHome, 'prefix_rule(pattern=["git", "push"], decision="forbidden")\n')
    try {
      expect(readFileSync(join(overlay.home, 'config.toml'), 'utf8')).not.toContain('cli_auth_credentials_store')
    } finally {
      overlay.cleanup()
    }
  })

  it('persists sessions created on Turn 1 when an existing baseHome has only auth.json and no prior sessions directory', () => {
    const freshAccountHome = join(root, 'fresh-account-home')
    mkdirSync(freshAccountHome, { recursive: true, mode: 0o700 })
    writeFileSync(join(freshAccountHome, 'auth.json'), '{"tokens":{"access_token":"fresh"}}', { mode: 0o600 })

    const rules = codexRules({ allowGitCommit: false })
    const turn1 = createCodexHomeOverlay(freshAccountHome, rules)
    try {
      expect(lstatSync(join(turn1.home, 'sessions')).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(turn1.home, 'config.toml'), 'utf8')).toContain(`sqlite_home = ${JSON.stringify(freshAccountHome)}`)
      mkdirSync(join(turn1.home, 'sessions', '2026'), { recursive: true })
      writeFileSync(join(turn1.home, 'sessions', '2026', 'turn-1.jsonl'), '{"thread":"turn-1"}\n')
    } finally {
      turn1.cleanup()
    }

    expect(existsSync(turn1.home)).toBe(false)
    expect(readFileSync(join(freshAccountHome, 'sessions', '2026', 'turn-1.jsonl'), 'utf8')).toBe('{"thread":"turn-1"}\n')

    const turn2 = createCodexHomeOverlay(freshAccountHome, rules)
    try {
      expect(readFileSync(join(turn2.home, 'sessions', '2026', 'turn-1.jsonl'), 'utf8')).toBe('{"thread":"turn-1"}\n')
    } finally {
      turn2.cleanup()
    }
    expect(readFileSync(join(freshAccountHome, 'auth.json'), 'utf8')).toContain('fresh')
  })

  it('works when baseHome does not exist yet without creating it or setting sqlite_home', () => {
    const missingBase = join(root, 'never-created-codex-home')
    const rules = codexRules({ allowGitCommit: true })
    const overlay = createCodexHomeOverlay(missingBase, rules)
    try {
      expect(existsSync(missingBase)).toBe(false)
      expect(readFileSync(overlay.rulesFile, 'utf8')).toBe(rules)
      const config = readFileSync(join(overlay.home, 'config.toml'), 'utf8')
      expect(config).not.toContain('sqlite_home')
    } finally {
      overlay.cleanup()
    }
    expect(existsSync(overlay.home)).toBe(false)
    expect(existsSync(missingBase)).toBe(false)
  })

  it('rejects empty rules, invalid baseHome, or overlay roots inside baseHome without mutating baseHome', () => {
    expect(() => createCodexHomeOverlay('', 'rule')).toThrow()
    expect(() => createCodexHomeOverlay(baseHome, '   ')).toThrow()

    const nested = join(baseHome, 'nested')
    expect(() => createCodexHomeOverlay(baseHome, 'rule', { rootDir: nested })).toThrow(/outside base CODEX_HOME/)
    expect(existsSync(nested)).toBe(false)

    expect(() => createCodexHomeOverlay(baseHome, 'rule', { rootDir: baseHome })).toThrow(/outside base CODEX_HOME/)

    const missingBase = join(root, 'nonexistent-base')
    expect(() => createCodexHomeOverlay(missingBase, 'rule', { rootDir: join(missingBase, 'nested') })).toThrow(/outside base CODEX_HOME/)
    expect(existsSync(missingBase)).toBe(false)
  })
})
