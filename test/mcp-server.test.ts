import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { Project } from '../src/shared/types'

vi.mock('../src/main/orchestration/pipeline', () => ({ startTask: vi.fn(), cancelTask: vi.fn(), isRunning: vi.fn(() => false) }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killTerminal: vi.fn() }))
vi.mock('../src/main/orchestration/titles', () => ({ fallbackTitle: (s: string) => s.slice(0, 50), generateTitle: vi.fn() }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn(), listModels: vi.fn(() => []) }))
vi.mock('../src/main/usage', () => ({ getSubscriptionUsage: vi.fn(async () => ({})) }))
vi.mock('electron', () => ({ powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() } }))

import { getDb, initDb, schema } from '../src/main/db'
import * as repo from '../src/main/repo'
import { initAttachments } from '../src/main/attachments'
import { dispatch } from '../src/main/remote/dispatcher'
import { operations } from '../src/main/remote/operations'
import { lookupDevice, registerDevice } from '../src/main/remote/devices'
import { subscribeRemote } from '../src/main/remote/sync'
import { tasks } from '../src/main/services/tasks'
import { repos } from '../src/main/services/repos'
import { RemoteAccess } from '../src/main/remote/relay/connection'
import { LOCAL_MCP_DEVICE_ID, upsertLocalMcpDevice } from '../src/main/mcpServer/device'
import { createMcpHttpServer, type McpHttpServer } from '../src/main/mcpServer/httpServer'
import { McpTokenStore, tokenHash } from '../src/main/mcpServer/tokenStore'
import { McpAudit } from '../src/main/mcpServer/audit'
import { McpAccess } from '../src/main/mcpServer/manager'
import { RateLimiter, MAX_RESPONSE_BYTES } from '../src/main/mcpServer/limits'
import { TOOL_NAMES } from '../src/main/mcpServer/tools'
import type { McpAuditEntry } from '../src/shared/mcpAccess'

const TOKEN = 'test-token-0123456789abcdefghijklmnopqrstuv'
let dir: string
let project: Project
let other: Project
let server: McpHttpServer
let auditLog: McpAuditEntry[]

interface HttpResult { status: number; body: string; json: any }
function http(port: number, body: unknown, headers: Record<string, string> = {}, path = '/mcp', method = 'POST'): Promise<HttpResult> {
  const data = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers: {
      host: `127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'content-length': Buffer.byteLength(data), ...headers
    } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json: unknown = null
        try { json = JSON.parse(text) } catch { /* Not JSON. */ }
        resolve({ status: res.statusCode ?? 0, body: text, json })
      })
    })
    req.on('error', reject)
    req.end(data)
  })
}
let rpcId = 0
const rpc = (method: string, params: unknown = {}, port = server.port) => http(port, { jsonrpc: '2.0', id: ++rpcId, method, params })
async function tool(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: any }> {
  const response = await rpc('tools/call', { name, arguments: args })
  expect(response.status).toBe(200)
  const result = response.json.result
  return { isError: result.isError === true, data: JSON.parse(result.content[0].text) }
}
async function start(limiter = new RateLimiter(10_000, 10_000)): Promise<McpHttpServer> {
  return createMcpHttpServer({
    port: 0, deviceId: LOCAL_MCP_DEVICE_ID, getTokenHash: () => tokenHash(TOKEN), dispatch,
    subscribe: (listener) => subscribeRemote(LOCAL_MCP_DEVICE_ID, listener),
    audit: (entry) => { auditLog.push(entry) }, rateLimiter: limiter
  })
}
const tick = () => new Promise<void>((r) => setImmediate(r))
const storage = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (value: string) => Buffer.from(`enc:${value}`),
  decryptString: (value: Buffer) => value.toString().slice(4)
})

beforeEach(async () => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-mcp-'))
  initDb(dir)
  initAttachments(join(dir, 'attachments'))
  project = repo.createProject('Alpha', join(dir, 'alpha'))
  other = repo.createProject('Other', join(dir, 'other'))
  mkdirSync(project.path)
  repo.updateProject(project.id, { settings: { ...project.settings, repos: ['.'] } })
  upsertLocalMcpDevice([project.id])
  auditLog = []
  server = await start()
})
afterEach(async () => {
  vi.useRealTimers()
  await server.close()
  await tick()
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('MCP HTTP transport checks', () => {
  it('rejects a missing or wrong bearer token with 401', async () => {
    expect((await http(server.port, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: '' })).status).toBe(401)
    expect((await http(server.port, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await http(server.port, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: `Basic ${TOKEN}` })).status).toBe(401)
    expect((await rpc('tools/list')).status).toBe(200)
  })
  it('rejects a foreign Host and any Origin with 403', async () => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
    expect((await http(server.port, body, { host: `evil.example:${server.port}` })).status).toBe(403)
    expect((await http(server.port, body, { host: '127.0.0.1:1' })).status).toBe(403)
    expect((await http(server.port, body, { origin: 'http://127.0.0.1' })).status).toBe(403)
    expect((await http(server.port, body, { origin: 'null' })).status).toBe(403)
    expect((await http(server.port, body, { host: `localhost:${server.port}` })).status).toBe(200)
  })
  it('rate limits with 429, rejects other paths with 404 and large bodies with 413', async () => {
    await server.close()
    server = await start(new RateLimiter(0, 2))
    expect((await rpc('tools/list')).status).toBe(200)
    expect((await http(server.port, {}, {}, '/other')).status).toBe(404)
    expect((await rpc('tools/list')).status).toBe(429)
    await server.close()
    server = await start()
    expect((await http(server.port, 'x'.repeat(1024 * 1024 + 10))).status).toBe(413)
  })
  it('rejects every request while no token exists', async () => {
    const tokenless = await createMcpHttpServer({ port: 0, deviceId: LOCAL_MCP_DEVICE_ID, getTokenHash: () => null, dispatch, subscribe: () => () => {}, audit: () => {} })
    try { expect((await rpc('tools/list', {}, tokenless.port)).status).toBe(401) } finally { await tokenless.close() }
  })
})

describe('MCP tools', () => {
  it('lists exactly the 26 contract tools and no forbidden operation', async () => {
    const response = await rpc('tools/list')
    const names: string[] = response.json.result.tools.map((t: { name: string }) => t.name)
    expect(names.sort()).toEqual([...TOOL_NAMES].sort())
    expect(names).toHaveLength(26)
    for (const forbidden of ['terminal', 'settings', 'discard', 'move', 'attachment', 'image', 'stage', 'keep', 'delete', 'clear']) {
      expect(names.some((n) => n.includes(forbidden))).toBe(false)
    }
    const schemas = JSON.stringify(response.json.result.tools.map((t: { inputSchema: unknown }) => t.inputSchema))
    expect(schemas).not.toContain('images')
    for (const t of response.json.result.tools) expect(t.description).toContain('nedůvěryhodná data')
  })
  it('returns forbidden for a project outside the allowlist and audits without params', async () => {
    const result = await tool('list_tasks', { project_id: other.id })
    expect(result).toEqual({ isError: true, data: { code: 'forbidden', message: expect.any(String) } })
    expect(auditLog.at(-1)).toEqual({ ts: expect.any(Number), tool: 'list_tasks', projectId: other.id, ok: false, errorCode: 'forbidden' })
  })
  it('lists only allowed projects without paths', async () => {
    const result = await tool('list_projects')
    expect(result).toEqual({ isError: false, data: [{ id: project.id, name: 'Alpha' }] })
  })
  it('creates a task once for a repeated command_id and creates no task watches', async () => {
    const args = { project_id: project.id, title: 'Do it', description: 'Secret prompt', command_id: 'cmd-1' }
    const first = await tool('create_task', args)
    const second = await tool('create_task', args)
    expect(first.isError).toBe(false)
    expect(second.data).toEqual(first.data)
    expect(repo.listTasks(project.id)).toHaveLength(1)
    expect(getDb().select().from(schema.remoteTaskWatches).all()).toEqual([])
    expect(JSON.stringify(auditLog)).not.toContain('Secret prompt')
    expect((await tool('create_task', { ...args, title: 'Other' })).data.code).toBe('conflict')
    const listed = await tool('list_tasks', { project_id: project.id })
    expect(listed.data).toEqual([{ id: first.data.task_id, title: 'Do it', column: 'backlog', run_state: expect.any(String) }])
  })
  it('creates no watch for start/request_changes as local-mcp', async () => {
    const task = await tasks.create({ projectId: project.id, title: 'T', description: '' })
    expect((await tool('start_task', { project_id: project.id, task_id: task.id })).isError).toBe(false)
    expect(getDb().select().from(schema.remoteTaskWatches).all()).toEqual([])
  })
  it('forbids terminal operations for local-mcp even when dispatched directly', async () => {
    const response = await dispatch({ deviceId: LOCAL_MCP_DEVICE_ID, op: 'terminal.open', params: { projectId: project.id, cols: 80, rows: 24 } })
    expect(response).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(operations['terminal.open']).toBeDefined()
  })
  it('truncates a large diff and masks absolute paths', async () => {
    const task = await tasks.create({ projectId: project.id, title: 'T', description: '' })
    const big = `${project.path}/file.ts\n` + 'x'.repeat(MAX_RESPONSE_BYTES * 2)
    vi.spyOn(tasks, 'diff').mockResolvedValue(big)
    const result = await tool('get_task_diff', { project_id: project.id, task_id: task.id, summary_only: false })
    expect(result.isError).toBe(false)
    expect(result.data.truncated).toBe(true)
    expect(result.data.diff.startsWith('./file.ts')).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThanOrEqual(MAX_RESPONSE_BYTES)
  })
})

describe('MCP two-phase push and deploy', () => {
  beforeEach(() => {
    execFileSync('git', ['init', '-q'], { cwd: project.path })
    repo.updateProject(project.id, { settings: { ...repo.getProject(project.id).settings, deployCommands: { '.': 'echo SECRET_DEPLOY' } } })
    vi.spyOn(repos, 'push').mockResolvedValue({ ok: true, message: 'pushed' })
    vi.spyOn(repos, 'deploy').mockResolvedValue({ ok: true, message: 'deployed' })
  })
  it.each([['repo_push', 'push'], ['repo_deploy', 'deploy']] as const)('%s needs a single-use confirmation token', async (name, method) => {
    const args = { project_id: project.id, repo_path: '.' }
    const first = await tool(name, args)
    expect(first.data).toMatchObject({ confirmation_required: true, confirmation_token: expect.any(String), expires_in_s: 120, summary: { repo_path: '.' } })
    expect(JSON.stringify(first.data)).not.toContain('SECRET_DEPLOY')
    if (name === 'repo_deploy') expect(first.data.summary.has_deploy).toBe(true)
    expect(repos[method]).not.toHaveBeenCalled()
    const confirmed = await tool(name, { ...args, confirmation_token: first.data.confirmation_token, command_id: 'c1' })
    expect(confirmed).toEqual({ isError: false, data: { ok: true, message: method === 'push' ? 'pushed' : 'deployed' } })
    // Retrying with the same command_id replays the ledger; a new one is rejected.
    expect((await tool(name, { ...args, confirmation_token: first.data.confirmation_token, command_id: 'c1' })).isError).toBe(false)
    expect(repos[method]).toHaveBeenCalledTimes(1)
    expect((await tool(name, { ...args, confirmation_token: first.data.confirmation_token, command_id: 'c2' })).data.code).toBe('confirmation_invalid')
    expect((await tool(name, { ...args, confirmation_token: 'unknown' })).data.code).toBe('confirmation_invalid')
  })
  it('rejects foreign and expired tokens', async () => {
    const args = { project_id: project.id, repo_path: '.' }
    const push = await tool('repo_push', args)
    // Bound to the op: a push token cannot deploy.
    expect((await tool('repo_deploy', { ...args, confirmation_token: push.data.confirmation_token })).data.code).toBe('confirmation_invalid')
    const another = await tool('repo_push', args)
    upsertLocalMcpDevice([project.id, other.id])
    expect((await tool('repo_push', { project_id: other.id, repo_path: '.', confirmation_token: another.data.confirmation_token })).data.code).toBe('confirmation_invalid')
    vi.useFakeTimers({ toFake: ['Date'] })
    const late = await tool('repo_push', args)
    vi.setSystemTime(Date.now() + 121_000)
    const expired = await tool('repo_push', { ...args, confirmation_token: late.data.confirmation_token })
    expect(expired.data.code).toBe('confirmation_expired')
    expect(repos.push).not.toHaveBeenCalled()
  })
})

describe('MCP get_changes', () => {
  it('returns a resync snapshot without a cursor and compact events on resume', async () => {
    const task = await tasks.create({ projectId: project.id, title: 'Secret title', description: '' })
    const snap = await tool('get_changes')
    expect(snap.data).toMatchObject({ resync: true, epoch: expect.any(String), seq: expect.any(Number), projects: [{ id: project.id, name: 'Alpha' }] })
    expect(snap.data.tasks).toEqual([{ project_id: project.id, task_id: task.id, column: 'backlog', run_state: expect.any(String), kinds: [] }])
    expect(JSON.stringify(snap.data)).not.toContain('Secret title')
    repo.updateTask(task.id, { column: 'review', runState: 'waiting' })
    const changes = await tool('get_changes', { epoch: snap.data.epoch, since_seq: snap.data.seq })
    expect(changes.data.resync).toBe(false)
    expect(changes.data.events).toContainEqual({ seq: expect.any(Number), type: 'taskChanged', project_id: project.id, task_id: task.id, kind: 'review' })
    expect(JSON.stringify(changes.data)).not.toContain('Secret title')
  })
  it('resyncs on an epoch mismatch', async () => {
    const result = await tool('get_changes', { epoch: 'stale', since_seq: 0 })
    expect(result.data.resync).toBe(true)
  })
  it('long-polls until an event arrives', async () => {
    const snap = await tool('get_changes')
    const task = await tasks.create({ projectId: project.id, title: 'T', description: '' })
    const cursor = (await tool('get_changes', { epoch: snap.data.epoch, since_seq: snap.data.seq })).data
    const started = Date.now()
    const pending = tool('get_changes', { epoch: cursor.epoch, since_seq: cursor.seq, timeout_s: 10 })
    await new Promise((r) => setTimeout(r, 50))
    repo.updateTask(task.id, { runState: 'failed' })
    const result = await pending
    expect(Date.now() - started).toBeLessThan(5000)
    expect(result.data.events).toContainEqual(expect.objectContaining({ task_id: task.id, kind: 'failed' }))
  })
})

describe('MCP access lifecycle', () => {
  it('starts only with a token and secure storage, and disabling closes the socket and revokes local-mcp', async () => {
    const statuses: string[] = []
    const make = (available: boolean) => new McpAccess({ tokens: new McpTokenStore(dir, storage(available)), audit: new McpAudit(dir), onStatus: (s) => statuses.push(`${s.state}:${s.errorCode ?? ''}`), serverDeps: { port: 0 } })
    const unavailable = make(false)
    await unavailable.setSettings({ enabled: true, port: 8766, projectIds: [project.id] })
    expect(unavailable.getStatus()).toMatchObject({ state: 'error', errorCode: 'secure_storage_unavailable' })
    await unavailable.shutdown()

    const access = make(true)
    await access.setSettings({ enabled: true, port: 8766, projectIds: [project.id] })
    expect(access.getStatus()).toMatchObject({ state: 'error', errorCode: 'no_token' })
    const token = await access.rotateToken()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(readFileSync(join(dir, 'mcp-token.enc'), 'utf8')).toBe(`enc:${token}`)
    expect(access.getStatus()).toMatchObject({ state: 'running', hasToken: true })
    expect(lookupDevice(LOCAL_MCP_DEVICE_ID)).toMatchObject({ revokedAt: null, projectIds: [project.id], pairedAt: null, publicKey: null })
    const port = access.boundPort!
    const ok = await http(port, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: `Bearer ${token}` })
    expect(ok.status).toBe(200)

    await access.setSettings({ enabled: false, port: 8766, projectIds: [project.id] })
    expect(access.getStatus().state).toBe('disabled')
    expect(lookupDevice(LOCAL_MCP_DEVICE_ID)?.revokedAt).not.toBeNull()
    await expect(new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => { socket.destroy(); resolve('connected') })
      socket.on('error', reject)
    })).rejects.toThrow()
    expect(statuses).toContain('disabled:')
    await access.shutdown()
  })
  it('rotation ends pending long-polls', async () => {
    const access = new McpAccess({ tokens: new McpTokenStore(dir, storage()), audit: new McpAudit(dir), serverDeps: { port: 0 } })
    const first = await access.rotateToken()
    await access.setSettings({ enabled: true, port: 8766, projectIds: [project.id] })
    const port = access.boundPort!
    const snap = await http(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_changes', arguments: {} } }, { authorization: `Bearer ${first}` })
    const cursor = JSON.parse(snap.json.result.content[0].text)
    const poll = http(port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_changes', arguments: { epoch: cursor.epoch, since_seq: cursor.seq, timeout_s: 20 } } }, { authorization: `Bearer ${first}` })
      .then(() => 'answered', () => 'closed')
    await new Promise((r) => setTimeout(r, 50))
    const started = Date.now()
    const second = await access.rotateToken()
    expect(await poll).toBe('closed')
    expect(Date.now() - started).toBeLessThan(2000)
    expect((await http(port, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { authorization: `Bearer ${first}` })).status).toBe(401)
    expect((await http(port, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, { authorization: `Bearer ${second}` })).status).toBe(200)
    await access.shutdown()
  })
  it('writes an audit log without parameters', async () => {
    const audit = new McpAudit(dir)
    audit.record({ ts: 1, tool: 'create_task', projectId: 'p', ok: true, ...({ title: 'secret' } as object) })
    expect(readFileSync(join(dir, 'mcp-audit.jsonl'), 'utf8')).toBe('{"ts":1,"tool":"create_task","ok":true,"projectId":"p"}\n')
    expect(audit.recent()).toEqual([{ ts: 1, tool: 'create_task', ok: true, projectId: 'p' }])
  })
  it('keeps local-mcp active when the relay identity is reset', async () => {
    registerDevice({ id: 'phone', name: 'Phone', canRead: true, canControl: true, projectIds: [project.id] })
    const identity = { reset: vi.fn(), load: vi.fn(() => { throw Error('secure_storage_unavailable') }) }
    const access = new RemoteAccess(identity as never, class {} as never, { status: vi.fn(), pairing: vi.fn(), devices: vi.fn() })
    ;(access as unknown as { crypto: object }).crypto = {}
    await access.resetIdentity()
    expect(lookupDevice('phone')?.revokedAt).not.toBeNull()
    expect(lookupDevice(LOCAL_MCP_DEVICE_ID)?.revokedAt).toBeNull()
    expect(existsSync(join(dir, 'mcp-token.enc'))).toBe(false)
  })
})
