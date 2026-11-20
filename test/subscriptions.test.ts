import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Keychain / CLI calls: `security` fails with `keychainCode` (44 = item not found); `agy` returns `agyUsage`; everything else succeeds.
const exec = vi.hoisted(() => ({
  keychainCode: 44 as number | null,
  agyResult: { error: Object.assign(new Error('authentication required'), { code: 1 }) as Error | null, stdout: '' },
  calls: [] as { cmd: string; args: string[]; env?: Record<string, string | undefined> }[]
}))
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (cmd: string, args: string[], opts: { env?: Record<string, string> }, callback: (error: Error | null, stdout?: string) => void) => {
    exec.calls.push({ cmd, args, env: opts?.env })
    if (cmd === 'security') return callback(Object.assign(new Error('security failed'), { code: exec.keychainCode }))
    if ((cmd === 'agy' || cmd.endsWith('/agy')) && args.includes('/usage')) {
      return callback(exec.agyResult.error, exec.agyResult.stdout)
    }
    callback(null, '')
  }
}))
const reads = vi.hoisted(() => [] as string[])
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn((path: string, ...rest: unknown[]) => { reads.push(String(path)); return (fs.readFile as any)(path, ...rest) }) }
})
const pty = vi.hoisted(() => ({ ensure: [] as { id: string; launch: any }[], killed: [] as string[] }))
vi.mock('../src/main/terminal/ptyManager', () => ({
  ensureTerminal: (id: string, _cwd: string, launch: unknown) => { pty.ensure.push({ id, launch }); return '' },
  killTerminal: (id: string) => { pty.killed.push(id) }
}))

import { initDb, getDb } from '../src/main/db'
import { writeSetting } from '../src/main/appSettings'
import { DEFAULT_ACCOUNT_ID } from '../src/shared/subscriptions'
import { SUBSCRIPTIONS_KEY, accountEnv, accountExists, activeAccountId, configureSubscriptions, createAccount, deleteAccount, isManagedDir, normalizeLabel, renameAccount, setActiveAccount, storedAccounts } from '../src/main/subscriptions/store'
import { agyAccountInfo, claudeAccountInfo, claudeKeychainService, codexAccountInfo, codexIdentity, decodeJwtPayload } from '../src/main/subscriptions/credentials'
import { addAccount, listAccounts, loginAccount, removeAccount } from '../src/main/subscriptions/service'
import { getSubscriptionUsage, invalidateUsageCache } from '../src/main/usage'

const jwt = (payload: unknown) => `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`
const codexAuth = (email: string, plan: string) => JSON.stringify({ tokens: { id_token: jwt({ email, 'https://api.openai.com/auth': { chatgpt_plan_type: plan } }), access_token: 'secret-access', refresh_token: 'secret-refresh' } })

let dir: string
const env = { ...process.env }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-subscriptions-'))
  initDb(join(dir, 'data'))
  configureSubscriptions(join(dir, 'subscriptions'))
  // Isolate the "default" logins from the developer's real ones.
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'default-claude')
  process.env.CODEX_HOME = join(dir, 'default-codex')
  exec.keychainCode = 44
  exec.agyResult = { error: Object.assign(new Error('authentication required'), { code: 1 }), stdout: '' }
  exec.calls.length = 0
  reads.length = 0
  pty.ensure.length = 0
  pty.killed.length = 0
  invalidateUsageCache()
})
afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
  process.env = { ...env }
  vi.unstubAllGlobals()
})

describe('subscription account store', () => {
  it('adds, activates and removes accounts, falling back to the default', () => {
    expect(activeAccountId('claude')).toBe(DEFAULT_ACCOUNT_ID.claude)
    const a = createAccount('claude', '  Work  ')
    const b = createAccount('codex')
    expect(a.label).toBe('Work')
    expect(b.label).toBeNull()
    expect(a.configDir).toBe(join(dir, 'subscriptions', 'claude', a.id))
    expect(isManagedDir(a.configDir)).toBe(true)
    expect(isManagedDir(join(dir, 'subscriptions'))).toBe(false)
    expect(storedAccounts('claude').map((x) => x.id)).toEqual([a.id])

    setActiveAccount('claude', a.id)
    expect(activeAccountId('claude')).toBe(a.id)
    expect(activeAccountId('codex')).toBe(DEFAULT_ACCOUNT_ID.codex)
    expect(() => setActiveAccount('codex', a.id)).toThrow(/no longer exists/)

    expect(deleteAccount(a.id)?.id).toBe(a.id)
    expect(accountExists(a.id)).toBe(false)
    expect(activeAccountId('claude')).toBe(DEFAULT_ACCOUNT_ID.claude)
    setActiveAccount('codex', b.id)
    setActiveAccount('codex', DEFAULT_ACCOUNT_ID.codex)
    expect(activeAccountId('codex')).toBe(DEFAULT_ACCOUNT_ID.codex)
  })

  it('normalizes labels and protects the default account', () => {
    expect(normalizeLabel('  x\n y ')).toBe('x  y')
    expect(normalizeLabel('a'.repeat(80))).toHaveLength(60)
    expect(normalizeLabel('   ')).toBeNull()
    const a = createAccount('codex', 'Old')
    renameAccount(a.id, 'New')
    expect(storedAccounts('codex')[0].label).toBe('New')
    expect(() => renameAccount(DEFAULT_ACCOUNT_ID.codex, 'x')).toThrow()
  })

  it('returns the config env var of the active or pinned account', () => {
    expect(accountEnv('claude')).toEqual({})
    const c = createAccount('claude')
    const x = createAccount('codex')
    setActiveAccount('claude', c.id)
    setActiveAccount('codex', x.id)
    expect(accountEnv('claude')).toEqual({ CLAUDE_CONFIG_DIR: c.configDir })
    expect(accountEnv('codex')).toEqual({ CODEX_HOME: x.configDir })
    // Pinned (session resume): the default stays default even when another account is active.
    expect(accountEnv('claude', DEFAULT_ACCOUNT_ID.claude)).toEqual({})
    // An id of another provider never leaks across.
    expect(accountEnv('codex', c.id)).toEqual({ CODEX_HOME: x.configDir })
    // Antigravity CLI uses the single system login (no config-dir override env var).
    expect(accountEnv('gemini')).toEqual({})
    expect(accountEnv('gemini', DEFAULT_ACCOUNT_ID.gemini)).toEqual({})
  })

  it('loads legacy persisted state that has no active.gemini key', () => {
    writeSetting(SUBSCRIPTIONS_KEY, { accounts: [], active: { claude: null, codex: null } })
    expect(activeAccountId('gemini')).toBe(DEFAULT_ACCOUNT_ID.gemini)
  })
})

describe('credentials', () => {
  it('derives the Claude keychain service like Claude Code', () => {
    const configDir = '/Users/me/Library/Application Support/aide/subscriptions/claude/abc'
    const hash = createHash('sha256').update(configDir).digest('hex').slice(0, 8)
    expect(claudeKeychainService(configDir)).toBe(`Claude Code-credentials-${hash}`)
    delete process.env.CLAUDE_CONFIG_DIR
    expect(claudeKeychainService(null)).toBe('Claude Code-credentials')
  })

  it('decodes the Codex id_token email and plan without verifying it', () => {
    expect(codexIdentity(JSON.parse(codexAuth('me@example.com', 'plus')))).toEqual({ email: 'me@example.com', plan: 'plus' })
    expect(decodeJwtPayload('not-a-jwt')).toBeNull()
    expect(codexIdentity({ tokens: { id_token: 'a.!!!.c' } })).toEqual({})
  })

  it('reports Codex and Claude account status from the config dir', async () => {
    const home = join(dir, 'codex-home')
    expect(await codexAccountInfo(home)).toEqual({ status: 'logged-out' })
    mkdirSync(home)
    writeFileSync(join(home, 'auth.json'), codexAuth('c@example.com', 'pro'))
    expect(await codexAccountInfo(home)).toEqual({ status: 'ok', email: 'c@example.com', plan: 'pro' })

    const claude = join(dir, 'claude-home')
    mkdirSync(claude)
    expect((await claudeAccountInfo(claude)).status).toBe('logged-out')
    writeFileSync(join(claude, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 't', refreshToken: 'r', expiresAt: 1, subscriptionType: 'max' } }))
    writeFileSync(join(claude, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com' } }))
    expect(await claudeAccountInfo(claude)).toEqual({ status: 'ok', email: 'a@example.com', plan: 'max' })
    writeFileSync(join(claude, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 't', expiresAt: 1 } }))
    expect((await claudeAccountInfo(claude)).status).toBe('expired')

    expect(await agyAccountInfo()).toEqual({ status: 'logged-out' })
    exec.agyResult = { error: null, stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }) }
    expect(await agyAccountInfo()).toEqual({ status: 'ok' })
  })

  it.runIf(process.platform === 'darwin')('reports unknown when the keychain cannot be read', async () => {
    exec.keychainCode = 51
    expect((await claudeAccountInfo(join(dir, 'missing'))).status).toBe('unknown')
  })
})

describe('subscription service', () => {
  const fakeCli = () => {
    const bin = join(dir, 'bin')
    mkdirSync(bin, { recursive: true })
    for (const name of ['claude', 'codex', 'agy']) { writeFileSync(join(bin, name), '#!/bin/sh\n'); chmodSync(join(bin, name), 0o755) }
    process.env.PATH = bin
  }

  it('fails clearly when the CLI is not installed', async () => {
    process.env.PATH = join(dir, 'empty')
    await expect(addAccount('codex')).rejects.toThrow(/Codex CLI \(`codex`\) was not found/)
    expect(storedAccounts()).toEqual([])
  })

  it('lists defaults, creates isolated dirs, logs in with the env var and removes accounts', async () => {
    fakeCli()
    mkdirSync(process.env.CODEX_HOME!)
    writeFileSync(join(process.env.CODEX_HOME!, 'config.toml'), 'model = "x"\n')
    const initial = await listAccounts()
    expect(initial.claude).toMatchObject([{ id: DEFAULT_ACCOUNT_ID.claude, isDefault: true, active: true, status: 'logged-out', configDir: null }])
    expect(initial.codex).toHaveLength(1)

    const { account, login } = await addAccount('codex')
    expect(account).toMatchObject({ provider: 'codex', label: 'Account 2', status: 'logged-out', active: false, isDefault: false })
    expect(login.terminalId).toBe(`subscription-login-${account.id}`)
    expect(readFileSync(join(account.configDir!, 'config.toml'), 'utf8')).toContain('model')
    expect(pty.ensure[0].launch).toMatchObject({ command: join(dir, 'bin', 'codex'), args: ['login'], env: { CODEX_HOME: account.configDir } })

    writeFileSync(join(account.configDir!, 'auth.json'), codexAuth('two@example.com', 'plus'))
    await (await import('../src/main/subscriptions/service')).setActiveAccount('codex', account.id)
    const listed = (await listAccounts()).codex.find((a) => a.id === account.id)!
    expect(listed).toMatchObject({ label: 'two@example.com', email: 'two@example.com', plan: 'plus', status: 'ok', active: true })
    expect(JSON.stringify(await listAccounts())).not.toContain('secret-')

    loginAccount(DEFAULT_ACCOUNT_ID.claude)
    expect(pty.ensure[1].launch).toMatchObject({ command: join(dir, 'bin', 'claude'), args: ['auth', 'login', '--claudeai'], env: {} })

    const after = await removeAccount(account.id)
    expect(after.codex.map((a) => a.id)).toEqual([DEFAULT_ACCOUNT_ID.codex])
    expect(after.codex[0].active).toBe(true)
    expect(existsSync(account.configDir!)).toBe(false)
    expect(exec.calls.find((c) => c.cmd.endsWith('codex'))).toMatchObject({ args: ['logout'], env: expect.objectContaining({ CODEX_HOME: account.configDir }) })
    expect(pty.killed).toContain(`subscription-login-${account.id}`)
  })

  it('signs the default account out without removing it', async () => {
    fakeCli()
    const after = await removeAccount(DEFAULT_ACCOUNT_ID.claude)
    expect(after.claude.map((a) => a.id)).toEqual([DEFAULT_ACCOUNT_ID.claude])
    const call = exec.calls.find((c) => c.cmd.endsWith('claude'))!
    expect(call.args).toEqual(['auth', 'logout'])
    expect(call.env?.CLAUDE_CONFIG_DIR).toBe(process.env.CLAUDE_CONFIG_DIR)
  })

  it('uses a single system login for Antigravity CLI (agy) and signs out via /logout', async () => {
    fakeCli()
    await expect(addAccount('gemini')).rejects.toThrow(/single system login/)
    loginAccount(DEFAULT_ACCOUNT_ID.gemini)
    expect(pty.ensure.at(-1)?.launch).toMatchObject({ command: join(dir, 'bin', 'agy'), args: [], env: {} })

    const after = await removeAccount(DEFAULT_ACCOUNT_ID.gemini)
    expect(after.gemini.map((a) => a.id)).toEqual([DEFAULT_ACCOUNT_ID.gemini])
    expect(exec.calls.find((c) => c.cmd.endsWith('agy') && c.args.includes('/logout'))).toMatchObject({ args: ['-p', '/logout'] })
  })
})

describe('usage follows the active account', () => {
  it('reads credentials from the active account dir and refreshes when it changes', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true, status: 200,
      json: async () => url.includes('anthropic') ? { five_hour: { utilization: 10 } } : { rate_limit: { primary_window: { used_percent: 20 } } }
    }))
    vi.stubGlobal('fetch', fetchMock)
    const claude = createAccount('claude', 'Claude work')
    const codex = createAccount('codex', 'Codex work')
    mkdirSync(claude.configDir, { recursive: true })
    mkdirSync(codex.configDir, { recursive: true })
    writeFileSync(join(claude.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'claude-token' } }))
    writeFileSync(join(codex.configDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'codex-token' } }))

    const before = await getSubscriptionUsage()
    expect(before.claude.message).toMatch(/Settings → Subscriptions/)
    expect(before.claude.accountLabel).toBeUndefined()

    setActiveAccount('claude', claude.id)
    setActiveAccount('codex', codex.id)
    expect(await getSubscriptionUsage()).toBe(before) // cached until invalidated
    invalidateUsageCache()
    reads.length = 0
    const after = await getSubscriptionUsage()
    expect(reads).toContain(join(claude.configDir, '.credentials.json'))
    expect(reads).toContain(join(codex.configDir, 'auth.json'))
    expect(after.claude).toMatchObject({ status: 'ok', accountLabel: 'Claude work' })
    expect(after.codex).toMatchObject({ status: 'ok', accountLabel: 'Codex work' })
    expect(after.gemini).toMatchObject({ provider: 'gemini', status: 'unavailable', fiveHour: null, weekly: null, message: expect.stringMatching(/Settings → Subscriptions/) })
    const auth = fetchMock.mock.calls.map((c) => (c as any)[1].headers.Authorization)
    expect(auth).toEqual(expect.arrayContaining(['Bearer claude-token', 'Bearer codex-token']))
  })
})
