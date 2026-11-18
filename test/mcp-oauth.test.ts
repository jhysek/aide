import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDb, getDb } from '../src/main/db'
import { configureMcpStorage, getSecret, saveServer, serverView, getServer, setSecret } from '../src/main/mcp/registry'
import { McpOAuth, pkce } from '../src/main/mcp/oauth'

let dir: string
let id: string
const metadata = { issuer: 'https://auth.example', authorization_endpoint: 'https://auth.example/authorize', token_endpoint: 'https://auth.example/token', registration_endpoint: 'https://auth.example/register', code_challenge_methods_supported: ['S256'] }
const json = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
function mockFetch() {
  return vi.fn<typeof fetch>(async (input) => {
    const url = String(input)
    if (url === 'https://mcp.example/mcp') return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example/resource", scope="tools:read"' } })
    if (url === 'https://mcp.example/resource' || url.includes('oauth-protected-resource')) return json({ resource: 'https://mcp.example/mcp', authorization_servers: ['https://auth.example'] })
    if (url.includes('oauth-authorization-server')) return json(metadata)
    if (url.endsWith('/register')) return json({ client_id: 'dynamic-client', client_secret: 'dynamic-secret' })
    if (url.endsWith('/token')) return json({ access_token: 'ACCESS', refresh_token: 'REFRESH', expires_in: 3600, token_type: 'Bearer' })
    throw Error(`Unexpected request: ${url}`)
  })
}
function oauthServer(auth: { kind: 'oauth'; clientId?: string; scopes?: string } = { kind: 'oauth' }) {
  return saveServer({ id: '', name: 'oauth', transport: 'http', url: 'https://mcp.example/mcp', auth, enabledByDefault: true, allowReadOnlyRoles: false })
}
const authorize = async (url: string) => {
  const parsed = new URL(url)
  const callback = new URL(parsed.searchParams.get('redirect_uri')!)
  callback.searchParams.set('state', parsed.searchParams.get('state')!)
  callback.searchParams.set('code', 'CODE')
  const response = await fetch(callback)
  await response.text()
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-mcp-oauth-'))
  initDb(dir)
  configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() })
  id = oauthServer().id
})
afterEach(() => { getDb().$client.close(); rmSync(dir, { recursive: true, force: true }) })

describe('MCP OAuth', () => {
  it('creates an S256 PKCE challenge', () => {
    const { verifier, challenge } = pkce()
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/)
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'))
  })
  it('discovers metadata advertised by WWW-Authenticate', async () => {
    const fetcher = mockFetch()
    const oauth = new McpOAuth({ fetch: fetcher, openExternal: vi.fn() })
    expect(await oauth.discover('https://mcp.example/mcp')).toMatchObject({ metadata, resource: 'https://mcp.example/mcp', scopes: 'tools:read' })
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['https://mcp.example/mcp', 'https://mcp.example/resource', 'https://auth.example/.well-known/oauth-authorization-server'])
  })
  it('falls back to well-known resource metadata and OpenID discovery', async () => {
    const fetcher = mockFetch()
    const fallback = fetcher.getMockImplementation()!
    fetcher.mockImplementation(async (url, init) => {
      if (String(url) === 'https://mcp.example/mcp') return new Response(null, { status: 405 })
      if (String(url).endsWith('oauth-protected-resource/mcp') || String(url).includes('oauth-authorization-server')) return new Response(null, { status: 404 })
      if (String(url).endsWith('openid-configuration')) return json(metadata)
      return fallback(url, init)
    })
    const oauth = new McpOAuth({ fetch: fetcher, openExternal: vi.fn() })
    expect((await oauth.discover('https://mcp.example/mcp')).metadata).toEqual(metadata)
    expect(fetcher.mock.calls.map(([url]) => url)).toContain('https://mcp.example/.well-known/oauth-protected-resource')
  })
  it('registers a client, opens the browser with PKCE and exchanges the authorization code', async () => {
    const fetcher = mockFetch()
    let authorization: URL | undefined
    const oauth = new McpOAuth({ fetch: fetcher, openExternal: async (url) => { authorization = new URL(url); await authorize(url) } })
    await oauth.login(id)
    const registration = fetcher.mock.calls.find(([url]) => String(url).endsWith('/register'))![1]!
    expect(JSON.parse(registration.body as string)).toMatchObject({ client_name: 'aIDE', token_endpoint_auth_method: 'none', redirect_uris: [authorization!.searchParams.get('redirect_uri')] })
    expect(authorization!.searchParams.get('resource')).toBe('https://mcp.example/mcp')
    expect(authorization!.searchParams.get('scope')).toBe('tools:read')
    expect(authorization!.searchParams.get('client_id')).toBe('dynamic-client')
    const tokenCall = fetcher.mock.calls.find(([url]) => String(url).endsWith('/token'))![1]!
    const form = new URLSearchParams(tokenCall.body as string)
    expect(form.get('code')).toBe('CODE')
    expect(form.get('resource')).toBe('https://mcp.example/mcp')
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(authorization!.searchParams.get('code_challenge'))
    expect(getSecret(id)).toMatchObject({ accessToken: 'ACCESS', refreshToken: 'REFRESH', clientId: 'dynamic-client', clientSecret: 'dynamic-secret' })
    expect(serverView(getServer(id)).authStatus).toBe('ok')
    await expect(fetch(authorization!.searchParams.get('redirect_uri')!)).rejects.toThrow()
  })
  it('rejects a callback from a different issuer', async () => {
    const oauth = new McpOAuth({ fetch: mockFetch(), openExternal: async (url) => {
      const auth = new URL(url)
      const callback = new URL(auth.searchParams.get('redirect_uri')!)
      callback.searchParams.set('state', auth.searchParams.get('state')!)
      callback.searchParams.set('code', 'CODE')
      callback.searchParams.set('iss', 'https://wrong.example')
      await (await fetch(callback)).text()
    } })
    await expect(oauth.login(id)).rejects.toThrow(/issuer did not match/)
    expect(getSecret(id)).toBeNull()
  })
  it('uses a configured client ID and scopes without registering', async () => {
    saveServer({ ...getServer(id), auth: { kind: 'oauth', clientId: 'provided', scopes: 'custom' } })
    const fetcher = mockFetch()
    const oauth = new McpOAuth({ fetch: fetcher, openExternal: async (url) => {
      const auth = new URL(url)
      expect(auth.searchParams.get('client_id')).toBe('provided')
      expect(auth.searchParams.get('scope')).toBe('custom')
      await authorize(url)
    } })
    await oauth.login(id)
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/register'))).toBe(false)
  })
  it('rejects a mismatched state and always closes the listener', async () => {
    let callback: URL | undefined
    const fetcher = mockFetch()
    const oauth = new McpOAuth({ fetch: fetcher, openExternal: async (url) => {
      callback = new URL(new URL(url).searchParams.get('redirect_uri')!)
      callback.searchParams.set('state', 'WRONG')
      callback.searchParams.set('code', 'CODE')
      const response = await fetch(callback)
      expect(response.status).toBe(400)
      await response.text()
    } })
    await expect(oauth.login(id)).rejects.toThrow(/state did not match/)
    expect(getSecret(id)).toBeNull()
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/token'))).toBe(false)
    await expect(fetch(callback!)).rejects.toThrow()
  })
  it.each(['cancel', 'timeout'])('closes the callback when login is stopped (%s)', async (mode) => {
    let callback = ''
    const oauth = new McpOAuth({ fetch: mockFetch(), timeoutMs: mode === 'timeout' ? 30 : 5000, openExternal: async (url) => {
      callback = new URL(url).searchParams.get('redirect_uri')!
      if (mode === 'cancel') oauth.cancel(id)
    } })
    await expect(oauth.login(id)).rejects.toThrow(/cancelled or timed out/)
    expect(getSecret(id)).toBeNull()
    await expect(fetch(callback)).rejects.toThrow()
  })
  it('cancels even if opening the browser never settles', async () => {
    let callback = ''
    const oauth = new McpOAuth({ fetch: mockFetch(), openExternal: (url) => {
      callback = new URL(url).searchParams.get('redirect_uri')!
      oauth.cancel(id)
      return new Promise(() => {})
    } })
    await expect(oauth.login(id)).rejects.toThrow(/cancelled or timed out/)
    await expect(fetch(callback)).rejects.toThrow()
  })
  it('refreshes near expiry once for concurrent runs and preserves a non-rotated refresh token', async () => {
    setSecret(id, { accessToken: 'old', refreshToken: 'refresh', clientId: 'client', tokenEndpoint: metadata.token_endpoint, expiresAt: Date.now() + 60_000 })
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const form = new URLSearchParams(init!.body as string)
      expect(form.get('grant_type')).toBe('refresh_token')
      expect(form.get('resource')).toBe('https://mcp.example/mcp')
      return json({ access_token: 'new', token_type: 'Bearer', expires_in: 3600 })
    })
    const oauth = new McpOAuth({ fetch: fetcher, openExternal: vi.fn() })
    expect(await Promise.all([oauth.getValidAccessToken(id), oauth.getValidAccessToken(id)])).toEqual(['new', 'new'])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(getSecret(id)).toMatchObject({ accessToken: 'new', refreshToken: 'refresh' })
    expect(await oauth.getValidAccessToken(id)).toBe('new')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('marks refresh failures as needing login without crashing the run', async () => {
    setSecret(id, { accessToken: 'old', refreshToken: 'bad', clientId: 'client', tokenEndpoint: metadata.token_endpoint, expiresAt: Date.now() + 1000 })
    const fetcher = vi.fn<typeof fetch>(async () => json({ error: 'invalid_grant', secret: 'DO_NOT_EXPOSE' }, 400))
    const oauth = new McpOAuth({ fetch: fetcher, openExternal: vi.fn() })
    expect(await oauth.getValidAccessToken(id)).toBeNull()
    expect(serverView(getServer(id)).authStatus).toBe('needs_login')
    expect(await oauth.getValidAccessToken(id)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('does not resurrect credentials after logout during refresh', async () => {
    setSecret(id, { accessToken: 'old', refreshToken: 'refresh', clientId: 'client', tokenEndpoint: metadata.token_endpoint, expiresAt: Date.now() + 1000 })
    const oauth = new McpOAuth({ fetch: async () => { setSecret(id, null); return json({ access_token: 'new', token_type: 'Bearer' }) }, openExternal: vi.fn() })
    expect(await oauth.getValidAccessToken(id)).toBeNull()
    expect(getSecret(id)).toBeNull()
  })
  it('rejects metadata describing a different resource', async () => {
    const fetcher = mockFetch()
    const impl = fetcher.getMockImplementation()!
    fetcher.mockImplementation(async (url, init) => String(url).endsWith('/resource') ? json({ resource: 'https://other.example', authorization_servers: ['https://auth.example'] }) : impl(url, init))
    await expect(new McpOAuth({ fetch: fetcher, openExternal: vi.fn() }).discover('https://mcp.example/mcp')).rejects.toThrow(/does not match/)
  })
})
