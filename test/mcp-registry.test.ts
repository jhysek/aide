import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDb, getDb, schema } from '../src/main/db'
import { createProject, getProject, updateProject } from '../src/main/repo'
import { configureMcpStorage, deleteServer, getSecret, listServers, listServerViews, saveServer, validateServer } from '../src/main/mcp/registry'
import { enabledServers, resolveMcpForRun } from '../src/main/mcp/inject'

const config = (patch = {}) => ({ id: '', name: 'tools', transport: 'http', url: 'https://example.com/mcp', auth: { kind: 'bearer' }, enabledByDefault: true, allowReadOnlyRoles: false, allowAgent: false, ...patch })
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-mcp-registry-'))
  initDb(dir)
  configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() })
})
afterEach(() => { getDb().$client.close(); rmSync(dir, { recursive: true, force: true }) })

describe('MCP registry', () => {
  it('validates names, URLs, commands and header names', () => {
    const valid = saveServer(config())
    for (const patch of [
      { name: 'bad.name' }, { name: 'x'.repeat(41) }, { url: 'file:///etc/passwd' }, { url: 'https://user:pass@example.com' },
      { transport: 'stdio', command: '' }, { transport: 'stdio', command: 'node', auth: { kind: 'oauth' } },
      { auth: { kind: 'header', headerName: 'X-Key\nInjected' } }, { auth: { kind: 'header', headerName: 'Host' } }
    ]) expect(() => saveServer(config({ name: 'other', ...patch }))).toThrow(/Invalid MCP server/)
    expect(() => saveServer(config({ name: 'TOOLS' }))).toThrow(/already exists/)
    expect(validateServer({ ...valid, name: 'a-b_C123' }).name).toBe('a-b_C123')
  })
  it('encrypts credentials, never returns them, and preserves a blank replacement', () => {
    const saved = saveServer(config(), 'very-private-token')
    expect(saved).toMatchObject({ hasSecret: true, authStatus: 'ok' })
    expect(JSON.stringify(listServerViews())).not.toContain('very-private-token')
    expect(JSON.stringify(getDb().select().from(schema.appSettings).all())).not.toContain('very-private-token')
    saveServer({ ...saved, name: 'renamed' }, '')
    expect(getSecret(saved.id)?.token).toBe('very-private-token')
    saveServer({ ...saved, url: 'https://other.example/mcp' })
    expect(getSecret(saved.id)).toBeNull()
    expect(listServerViews()[0].authStatus).toBe('needs_login')
  })
  it('refuses saving secrets without secure storage and rolls back the config', () => {
    configureMcpStorage({ isEncryptionAvailable: () => false, encryptString: () => { throw Error() }, decryptString: () => '' })
    expect(() => saveServer(config(), 'token')).toThrow(/secure storage is unavailable/)
    expect(listServerViews()).toEqual([])
  })
  it('rejects Linux plaintext fallback storage', () => {
    configureMcpStorage({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text', encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() })
    expect(() => saveServer(config(), 'token')).toThrow(/secure storage is unavailable/)
  })
  it('cleans credentials and project overrides on deletion', () => {
    const server = saveServer(config(), 'token')
    const project = createProject('project', '/project')
    updateProject(project.id, { settings: { ...project.settings, mcpOverrides: { [server.id]: false, unknown: true } } })
    deleteServer(server.id)
    expect(listServerViews()).toEqual([])
    expect(getSecret(server.id)).toBeNull()
    expect(getProject(project.id).settings.mcpOverrides).toEqual({ unknown: true })
  })
  it('applies project overrides and filters read-only roles', async () => {
    const server = saveServer(config(), 'token')
    const project = createProject('project', '/project')
    expect(enabledServers([server], {}, false)).toEqual([server])
    expect(enabledServers([server], {}, true)).toEqual([])
    expect(enabledServers([server], { mcpOverrides: { [server.id]: false } }, false)).toEqual([])
    expect(enabledServers([{ ...server, enabledByDefault: false, allowReadOnlyRoles: true }], { mcpOverrides: { [server.id]: true } }, true)).toHaveLength(1)
    expect((await resolveMcpForRun({ projectId: project.id, readOnly: false, provider: 'claude' })).servers[0].headers).toEqual({ Authorization: 'Bearer token' })
    updateProject(project.id, { settings: { ...project.settings, mcpOverrides: { [server.id]: false } } })
    expect((await resolveMcpForRun({ projectId: project.id, readOnly: false, provider: 'claude' })).servers).toEqual([])
  })
  it.each(['codex', 'openrouter'] as const)('skips missing logins and unsupported SSE with an actionable message (%s)', async (provider) => {
    saveServer(config())
    saveServer(config({ name: 'legacy', transport: 'sse', auth: { kind: 'none' } }))
    const project = createProject('project', '/project')
    const result = await resolveMcpForRun({ projectId: project.id, readOnly: false, provider })
    expect(result.servers).toEqual([])
    expect(result.skipped.join(' ')).toMatch(/login required/)
    expect(result.skipped.join(' ')).toMatch(provider === 'openrouter' ? /OpenRouter API requires Streamable HTTP/ : /Codex requires Streamable HTTP/)
  })
  it('skips per-run MCP servers and built-in projectTools for gemini', async () => {
    saveServer(config(), 'token')
    const project = createProject('project', '/project')
    const result = await resolveMcpForRun({
      projectId: project.id,
      readOnly: false,
      provider: 'gemini',
      projectTools: { file: '/tmp/context.json', script: '/app/out/main/projectTools.js' }
    })
    expect(result.servers).toEqual([])
    expect(result.skipped).toEqual([
      'MCP server "tools" skipped: Antigravity CLI (agy) does not support per-run MCP injection; configure it in agy instead.'
    ])
  })
  it('defaults allowAgent to false when parsing stored configs written before the field existed', () => {
    const legacy = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'legacy_stored',
      transport: 'http',
      url: 'https://legacy.example/mcp',
      auth: { kind: 'none' },
      enabledByDefault: true,
      allowReadOnlyRoles: false
    }
    getDb().insert(schema.appSettings).values({ key: 'mcpServers', value: [legacy] }).run()
    expect(listServers()).toEqual([{ ...legacy, allowAgent: false }])
    expect(listServerViews()[0].allowAgent).toBe(false)
  })
})
