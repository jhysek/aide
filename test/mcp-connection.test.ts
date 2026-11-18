import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { getDb, initDb } from '../src/main/db'
import { configureMcpStorage, saveServer } from '../src/main/mcp/registry'
import { testConnection } from '../src/main/mcp/test'
let dir: string
let id: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-mcp-test-'))
  initDb(dir)
  configureMcpStorage({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() })
  id = saveServer({ id: '', name: 'tools', transport: 'http', url: 'https://example.com/mcp', auth: { kind: 'header', headerName: 'X-Api-Key' }, enabledByDefault: true, allowReadOnlyRoles: false }, 'PRIVATE').id
})
afterEach(() => { getDb().$client.close(); rmSync(dir, { recursive: true, force: true }) })
describe('MCP connection test', () => {
  it.each(['json', 'sse'])('initializes, sends the notification, handles sessions and paginates tools (%s)', async (format) => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      expect((init!.headers as Record<string, string>)['X-Api-Key']).toBe('PRIVATE')
      if (init!.method === 'DELETE') return new Response(null, { status: 204 })
      const body = JSON.parse(init!.body as string)
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }, { headers: { 'Mcp-Session-Id': 'session' } })
      expect((init!.headers as Record<string, string>)['Mcp-Session-Id']).toBe('session')
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      const result = body.params.cursor ? { tools: [{ name: 'second' }] } : { tools: [{ name: 'first' }], nextCursor: 'page2' }
      const payload = { jsonrpc: '2.0', id: body.id, result }
      if (format === 'json') return Response.json(payload)
      const encoded = new TextEncoder().encode(`event: message\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`)
      // Split every byte, including CRLF pairs, as real HTTP chunks may do.
      const stream = new ReadableStream({ start(controller) { for (const byte of encoded) controller.enqueue(new Uint8Array([byte])); controller.close() } })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    expect(await testConnection(id, fetcher)).toEqual({ ok: true, toolCount: 2, toolNames: ['first', 'second'] })
    expect(fetcher).toHaveBeenCalledTimes(5)
  })
  it('does not expose server response bodies or secrets in errors', async () => {
    const result = await testConnection(id, async () => new Response('PRIVATE credential rejected', { status: 401 }))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('HTTP 401')
    expect(result.error).not.toContain('PRIVATE')
  })
})
