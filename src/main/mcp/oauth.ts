import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { z } from 'zod'
import { getServer, getSecret, setSecret, requireSecureStorage, type McpSecret } from './registry'

class OAuthError extends Error {}

const remoteUrl = z.string().refine((value) => {
  try {
    const url = new URL(value)
    return !url.username && !url.password && !url.hash && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  } catch { return false }
})
const metadataSchema = z.object({
  issuer: remoteUrl,
  authorization_endpoint: remoteUrl,
  token_endpoint: remoteUrl,
  registration_endpoint: remoteUrl.optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  scopes_supported: z.array(z.string()).optional()
})
const tokenSchema = z.object({
  access_token: z.string().min(1).refine((v) => !/[\r\n\0]/.test(v)),
  token_type: z.string().refine((s) => s.toLowerCase() === 'bearer'),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional()
})
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}
export class McpOAuth {
  private pending = new Map<string, AbortController>()
  private refreshing = new Map<string, Promise<string | null>>()
  constructor(private options: { fetch: typeof fetch; openExternal: (url: string) => Promise<unknown>; timeoutMs?: number }) {}

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    remoteUrl.parse(url)
    return this.options.fetch(url, { ...init, redirect: 'error', signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) })
  }
  private async json(url: string, init?: RequestInit): Promise<unknown> {
    const response = await this.request(url, init)
    if (!response.ok) throw new OAuthError('OAuth server request failed. Check the server settings and try logging in again.')
    return response.json()
  }
  async discover(url: string, signal?: AbortSignal): Promise<{ metadata: z.infer<typeof metadataSchema>; resource: string; scopes?: string }> {
    const resource = new URL(url)
    resource.hash = ''
    const probe = await this.request(url, { signal, headers: { Accept: 'application/json, text/event-stream' } })
    const challenge = probe.status === 401 ? probe.headers.get('www-authenticate') ?? '' : ''
    await probe.body?.cancel()
    const advertised = /resource_metadata\s*=\s*"([^"]+)"/i.exec(challenge)?.[1]
    const resourceUrls = advertised ? [advertised] : [...new Set([
      `${resource.origin}/.well-known/oauth-protected-resource${resource.pathname === '/' ? '' : resource.pathname}`,
      `${resource.origin}/.well-known/oauth-protected-resource`
    ])]
    let protectedResource: { authorization_servers: string[]; resource?: string; scopes_supported?: string[] } | undefined
    for (const candidate of resourceUrls) {
      try {
        protectedResource = z.object({ authorization_servers: z.array(remoteUrl).min(1), resource: remoteUrl.optional(), scopes_supported: z.array(z.string()).optional() }).parse(await this.json(candidate, { signal }))
        break
      } catch { signal?.throwIfAborted() }
    }
    if (!protectedResource) throw new OAuthError('Could not discover OAuth metadata for this MCP server.')
    // Resource metadata must describe the requested server, not a different token audience.
    if (protectedResource.resource && protectedResource.resource.replace(/\/$/, '') !== resource.href.replace(/\/$/, '')) throw new OAuthError('OAuth resource metadata does not match the MCP URL.')
    const issuer = new URL(protectedResource.authorization_servers[0])
    const path = issuer.pathname.replace(/\/$/, '')
    const candidates = [...new Set([
      `${issuer.origin}/.well-known/oauth-authorization-server${path}`,
      `${issuer.origin}/.well-known/openid-configuration${path}`,
      `${issuer.href.replace(/\/$/, '')}/.well-known/openid-configuration`
    ])]
    for (const candidate of candidates) {
      try {
        const metadata = metadataSchema.parse(await this.json(candidate, { signal }))
        if (metadata.issuer !== protectedResource.authorization_servers[0]) continue
        if (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes('S256')) throw Error('PKCE S256 is required.')
        const scopes = /(?:^|[\s,])scope\s*=\s*"([^"]+)"/i.exec(challenge)?.[1] ?? protectedResource.scopes_supported?.join(' ')
        return { metadata, resource: protectedResource.resource ?? resource.href, scopes }
      } catch { signal?.throwIfAborted() }
    }
    throw new OAuthError('Could not discover an OAuth authorization server supporting PKCE S256.')
  }
  cancel(id: string): void { this.pending.get(id)?.abort(); this.pending.delete(id) }
  cancelAll(): void { for (const id of this.pending.keys()) this.cancel(id) }
  async login(id: string): Promise<void> {
    const server = getServer(id)
    if (server.auth.kind !== 'oauth' || !server.url) throw Error('This MCP server does not use OAuth.')
    requireSecureStorage()
    this.cancel(id)
    const controller = new AbortController()
    this.pending.set(id, controller)
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 300_000)
    const { signal } = controller
    const state = randomBytes(32).toString('base64url')
    let expectedIssuer: string | undefined
    let complete!: (code: string) => void
    let fail!: (error: Error) => void
    const callback = new Promise<string>((resolve, reject) => { complete = resolve; fail = reject })
    // Discovery/browser failures can happen before the code promise is awaited.
    void callback.catch(() => {})
    const listener = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/callback') { res.writeHead(404).end(); return }
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Security-Policy', "default-src 'none'")
      if (url.searchParams.get('state') !== state) {
        res.writeHead(400).end('Invalid OAuth state. Return to aIDE and retry.')
        fail(new OAuthError('OAuth state did not match. Please retry.'))
      } else if (url.searchParams.has('iss') && url.searchParams.get('iss') !== expectedIssuer) {
        res.writeHead(400).end('Invalid OAuth issuer. Return to aIDE and retry.')
        fail(new OAuthError('OAuth issuer did not match. Please retry.'))
      } else if (url.searchParams.get('error') || !url.searchParams.get('code')) {
        res.writeHead(400).end('Authorization was declined. You may close this tab.')
        fail(new OAuthError('OAuth authorization was declined.'))
      } else {
        res.end('Connected to aIDE. You may close this tab.')
        complete(url.searchParams.get('code')!)
      }
    })
    const abort = () => fail(Error('OAuth login cancelled or timed out.'))
    signal.addEventListener('abort', abort, { once: true })
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject)
        listener.listen(0, '127.0.0.1', resolve)
      })
      signal.throwIfAborted()
      const address = listener.address()
      if (!address || typeof address === 'string') throw Error('Could not start OAuth callback.')
      const redirectUri = `http://127.0.0.1:${address.port}/callback`
      const { metadata, resource, scopes } = await this.discover(server.url, signal)
      expectedIssuer = metadata.issuer
      let clientId = server.auth.clientId
      let clientSecret: string | undefined
      if (!clientId) {
        if (!metadata.registration_endpoint) throw new OAuthError('This server requires a client ID. Add one in the MCP server settings.')
        const client = z.object({ client_id: z.string().min(1), client_secret: z.string().optional() }).parse(await this.json(metadata.registration_endpoint, {
          method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_name: 'aIDE', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' })
        }))
        clientId = client.client_id
        clientSecret = client.client_secret
      }
      const { verifier, challenge } = pkce()
      const authorization = new URL(metadata.authorization_endpoint)
      for (const [key, value] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256', resource })) authorization.searchParams.set(key, value)
      if (server.auth.scopes || scopes) authorization.searchParams.set('scope', server.auth.scopes || scopes!)
      signal.throwIfAborted()
      const code = await Promise.race([callback, this.options.openExternal(authorization.href).then(() => callback)])
      signal.throwIfAborted()
      const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource })
      if (clientSecret) form.set('client_secret', clientSecret)
      const tokens = tokenSchema.parse(await this.json(metadata.token_endpoint, { method: 'POST', signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() }))
      signal.throwIfAborted()
      if (JSON.stringify(getServer(id)) !== JSON.stringify(server)) throw new OAuthError('MCP settings changed during login. Please retry.')
      setSecret(id, { clientId, clientSecret, redirectUri, tokenEndpoint: metadata.token_endpoint, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined })
    } catch (error) {
      if (signal.aborted) throw Error('OAuth login cancelled or timed out.')
      // Never expose response bodies, authorization codes or tokens via IPC errors.
      if (error instanceof OAuthError) throw error
      throw Error('OAuth login failed. Check the server settings and try again.')
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      listener.close()
      listener.closeAllConnections()
      if (this.pending.get(id) === controller) this.pending.delete(id)
    }
  }
  getValidAccessToken(id: string): Promise<string | null> {
    const running = this.refreshing.get(id)
    if (running) return running
    const promise = this.validToken(id).finally(() => this.refreshing.delete(id))
    this.refreshing.set(id, promise)
    return promise
  }
  private async validToken(id: string): Promise<string | null> {
    const secret = getSecret(id)
    if (!secret?.accessToken || secret.needsLogin) return null
    if (!secret.expiresAt || secret.expiresAt > Date.now() + 300_000) return secret.accessToken
    const snapshot = JSON.stringify(secret)
    const current = () => {
      try { return JSON.stringify(getSecret(id)) === snapshot && getServer(id).auth.kind === 'oauth' } catch { return false }
    }
    try {
      if (!secret.refreshToken || !secret.tokenEndpoint || !secret.clientId) throw Error('Login required')
      const server = getServer(id)
      const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: secret.refreshToken, client_id: secret.clientId, resource: server.url! })
      if (secret.clientSecret) form.set('client_secret', secret.clientSecret)
      const tokens = tokenSchema.parse(await this.json(secret.tokenEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() }))
      if (!current()) return null
      setSecret(id, this.refreshed(secret, tokens))
      return tokens.access_token
    } catch {
      if (current()) {
        try { setSecret(id, { ...secret, accessToken: undefined, needsLogin: true }) } catch { /* Secure storage may be locked. Skip this run. */ }
      }
      return null
    }
  }
  private refreshed(secret: McpSecret, tokens: z.infer<typeof tokenSchema>): McpSecret {
    return { ...secret, accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? secret.refreshToken, expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined, needsLogin: false }
  }
}
let oauth = new McpOAuth({ fetch: (...args) => fetch(...args), openExternal: async () => { throw Error('OAuth is not initialized.') } })
export function configureMcpOAuth(options: ConstructorParameters<typeof McpOAuth>[0]): void { oauth.cancelAll(); oauth = new McpOAuth(options) }
export const getMcpOAuth = (): McpOAuth => oauth
