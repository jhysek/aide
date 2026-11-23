import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { lookup as dnsLookup } from 'node:dns/promises'
import { connect as netConnect, isIP, type AddressInfo, type Socket } from 'node:net'
import { once } from 'node:events'

const DEFAULT_ALLOW_HOSTS = ['registry.npmjs.org']
const DEFAULT_ALLOW_PORTS = [443]

function isDisallowedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (a === 10) return true // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true // 192.168.0.0/16 private
  if (a >= 224) return true // multicast / reserved
  return false
}

function parseIpv6Groups(raw: string): number[] | null {
  const clean = raw.split('%')[0].toLowerCase()
  const halves = clean.split('::')
  if (halves.length > 2) return null
  const expandSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = tok.split('.').map(Number)
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(parseInt(tok, 16))
      }
    }
    return out
  }
  const left = expandSide(halves[0])
  const right = halves.length === 2 ? expandSide(halves[1]) : []
  if (!left || !right) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

/** True for loopback, unspecified, private, link-local, multicast, or IPv4-mapped private IPv6 addresses. */
export function isDisallowedIp(address: string): boolean {
  const ip = address.split('%')[0].trim()
  const kind = isIP(ip)
  if (kind === 4) return isDisallowedIpv4(ip)
  if (kind === 6) {
    const groups = parseIpv6Groups(ip)
    if (!groups) return true
    const allZero = groups.every((g) => g === 0)
    if (allZero) return true // ::
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
    if (isLoopback) return true // ::1
    if ((groups[0] & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
    if ((groups[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((groups[0] & 0xff00) === 0xff00) return true // ff00::/8 multicast
    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
      return isDisallowedIpv4(v4)
    }
    // 64:ff9b::/96 NAT64 well-known prefix
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
      const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
      return isDisallowedIpv4(v4)
    }
    return false
  }
  return true
}

function parseAuthority(raw: string): { host: string; port: number } | null {
  if (!raw || raw.length > 512) return null
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end < 0 || raw[end + 1] !== ':') return null
    const host = raw.slice(1, end)
    const port = Number(raw.slice(end + 2))
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : null
  }
  const colon = raw.lastIndexOf(':')
  if (colon <= 0) return null
  const host = raw.slice(0, colon)
  const port = Number(raw.slice(colon + 1))
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : null
}

function hostLabelFromUrl(rawUrl: string | undefined, hostHeader: string | undefined): string {
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl)
      return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
    } catch { /* fallback to header */ }
  }
  return (hostHeader ?? 'unknown').replace(/[\r\n]/g, '').slice(0, 128)
}

export interface SandboxProxyOptions {
  /** Exact allowed lowercase hostnames. Production always defaults to ['registry.npmjs.org']. */
  allowHosts?: string[]
  /** Exact allowed ports. Production always defaults to [443]. */
  allowPorts?: number[]
  /** Test-only flag permitting resolved private/loopback targets for offline tunnel tests. */
  allowPrivateTargetsForTest?: boolean
  /** Injectable DNS resolver for unit tests. */
  lookup?: (hostname: string, opts: { all: true; verbatim: true }) => Promise<{ address: string; family: number }[]>
}

/**
 * Per-run loopback HTTP/CONNECT proxy enforcing a strict hostname/port allowlist and rejecting
 * loopback, private, link-local, IP-literal, and DNS-rebound destinations.
 */
export class SandboxProxy {
  private server?: Server
  private sockets = new Set<Socket>()
  private _port = 0
  private readonly allowHosts: Set<string>
  private readonly allowPorts: Set<number>
  private readonly allowPrivateTargetsForTest: boolean
  private readonly lookup: NonNullable<SandboxProxyOptions['lookup']>

  constructor(opts: SandboxProxyOptions = {}) {
    this.allowHosts = new Set((opts.allowHosts ?? DEFAULT_ALLOW_HOSTS).map((h) => h.trim().toLowerCase()))
    this.allowPorts = new Set(opts.allowPorts ?? DEFAULT_ALLOW_PORTS)
    this.allowPrivateTargetsForTest = opts.allowPrivateTargetsForTest === true
    this.lookup = opts.lookup ?? ((hostname, o) => dnsLookup(hostname, o))
  }

  get port(): number { return this._port }

  async start(): Promise<number> {
    if (this.server) return this._port
    const server = createServer((req, res) => this.handleHttp(req, res))
    server.on('connection', (socket) => this.track(socket))
    server.on('connect', (req, clientSocket, head) => { void this.handleConnect(req, clientSocket as Socket, head) })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    server.unref()
    this.server = server
    this._port = (server.address() as AddressInfo).port
    return this._port
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      try { socket.destroy() } catch { /* best effort */ }
    }
    this.sockets.clear()
    if (this.server?.listening) {
      this.server.closeAllConnections()
      await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    }
    this.server = undefined
    this._port = 0
  }

  private track(socket: Socket): void {
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
  }

  private rejectSocket(socket: Socket, hostLabel: string, status = 403, statusText = 'Forbidden'): void {
    const safeHost = hostLabel.replace(/[\r\n]/g, '').slice(0, 128)
    const body = `Connection to ${safeHost} not allowed by sandbox allowlist\n`
    if (!socket.destroyed) {
      socket.end(
        `HTTP/1.1 ${status} ${statusText}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
      )
    }
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    // Plain HTTP proxy requests (including http://127.0.0.1 and http://localhost deploys) are always denied.
    const hostLabel = hostLabelFromUrl(req.url, req.headers.host)
    const body = `Connection to ${hostLabel} not allowed by sandbox allowlist\n`
    res.writeHead(403, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body), Connection: 'close' })
    res.end(body)
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
    this.track(clientSocket)
    clientSocket.on('error', () => { clientSocket.destroy() })

    const authority = parseAuthority(req.url ?? '')
    if (!authority) {
      this.rejectSocket(clientSocket, req.url ?? 'invalid', 400, 'Bad Request')
      return
    }
    const { host, port } = authority
    const lower = host.toLowerCase()
    const hostLabel = `${host}:${port}`

    // Reject IP literals, localhost, wildcards, malformed hostnames, non-allowlisted hosts, and disallowed ports.
    if (
      isIP(lower) !== 0 ||
      lower === 'localhost' ||
      lower.endsWith('.localhost') ||
      !/^[a-z0-9.-]+$/.test(lower) ||
      lower.endsWith('.') ||
      !this.allowHosts.has(lower) ||
      !this.allowPorts.has(port)
    ) {
      this.rejectSocket(clientSocket, hostLabel)
      return
    }

    let addresses: { address: string; family: number }[]
    try {
      addresses = await this.lookup(lower, { all: true, verbatim: true })
    } catch {
      this.rejectSocket(clientSocket, hostLabel, 502, 'Bad Gateway')
      return
    }
    if (!addresses.length) {
      this.rejectSocket(clientSocket, hostLabel, 502, 'Bad Gateway')
      return
    }
    if (!this.allowPrivateTargetsForTest && addresses.some((entry) => isDisallowedIp(entry.address))) {
      this.rejectSocket(clientSocket, hostLabel)
      return
    }
    if (clientSocket.destroyed) return

    const chosen = addresses[0]
    const upstream = netConnect({ host: chosen.address, port, family: chosen.family === 6 ? 6 : 4 })
    this.track(upstream)
    let established = false
    upstream.once('connect', () => {
      if (clientSocket.destroyed) { upstream.destroy(); return }
      established = true
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => {
      if (clientSocket.destroyed) return
      if (!established && !clientSocket.writableEnded) {
        this.rejectSocket(clientSocket, hostLabel, 502, 'Bad Gateway')
      } else {
        clientSocket.destroy()
      }
    })
    clientSocket.on('close', () => { if (!upstream.destroyed) upstream.destroy() })
    upstream.on('close', (hadError) => {
      if (clientSocket.destroyed) return
      if (hadError) {
        if (established || !clientSocket.writableEnded) clientSocket.destroy()
      } else if (established && !clientSocket.writableEnded) {
        clientSocket.end()
      }
    })
  }
}
