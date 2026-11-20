import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProjectToolsContext } from '../src/shared/projectTools'
import { PROJECT_TOOL_NAMES } from '../src/shared/projectTools'
import type { Task } from '../src/shared/types'
import { WORKSPACE_TARGET } from '../src/shared/types'
import { callTool, listTools, MAX_OUTPUT } from '../src/main/projectTools/handlers'
import { handleLine } from '../src/main/projectTools/rpc'
import { safeOrigin, writeProjectToolsContext } from '../src/main/projectTools/snapshot'
import { toolsInstructions } from '../src/main/orchestration/context'
import { buildChatPrompt } from '../src/main/chat/prompt'
import { WORKSPACE_RULE } from '../src/main/orchestration/workspace'
import {
  dispatchPrompt, humanFeedbackPrompt, orchestratorPrompt, planPrompt, PROJECT_TOOLS_NOTE, reviewerPrompt, workerPrompt
} from '../src/main/orchestration/prompts'

let dir: string
let root: string
let ctx: ProjectToolsContext

const textOf = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('\n')
type Meta = { complete: boolean; omissions: string[]; next: { cursor: string; position: number; line?: number } | null }
const meta = (r: { content: { text: string }[] }): Meta => {
  const m = textOf(r).match(/<paging>([\s\S]*)<\/paging>$/)
  if (!m) throw new Error(`no paging metadata in ${textOf(r).slice(0, 200)}`)
  return JSON.parse(m[1])
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'aide-ptools-test-')))
  root = join(dir, 'workspace')
  mkdirSync(join(root, 'api', '.git'), { recursive: true })
  mkdirSync(join(root, 'web', 'docs'), { recursive: true })
  mkdirSync(join(root, 'secret', '.git'), { recursive: true })
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'AGENTS.md'), 'WORKSPACE AGENTS BODY\n')
  writeFileSync(join(root, 'CLAUDE.md'), 'WORKSPACE CLAUDE BODY\n')
  writeFileSync(join(root, 'docs', 'architecture.md'), '# Architecture\n')
  writeFileSync(join(root, 'api', 'AGENTS.md'), 'API MAIN CHECKOUT AGENTS\n')
  writeFileSync(join(root, 'api', 'CLAUDE.md'), 'API MAIN CHECKOUT CLAUDE\n')
  writeFileSync(join(root, 'api', 'README.md'), '# API\nThe server.\n')
  writeFileSync(join(root, 'api', 'package.json'), JSON.stringify({ name: 'api', description: 'HTTP API', scripts: { test: 'vitest' }, dependencies: { x: '1' } }))
  writeFileSync(join(root, 'api', '.git', 'config'), '[core]\n')
  writeFileSync(join(root, 'web', 'docs', 'guide.txt'), 'web guide\n')
  writeFileSync(join(root, 'secret', 'README.md'), 'TOP SECRET\n')
  // The run's worktree of api, inside the repo like aIDE creates it.
  const wt = join(root, 'api', '.aide', 'worktrees', 't1')
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, 'AGENTS.md'), 'API WORKTREE AGENTS\n')
  writeFileSync(join(wt, 'index.ts'), 'export const x = 1\n')
  mkdirSync(join(root, 'api', '.aide', 'worktrees', 'other'), { recursive: true })
  writeFileSync(join(root, 'api', '.aide', 'worktrees', 'other', 'index.ts'), 'other task\n')
  mkdirSync(join(dir, 'outside'))
  writeFileSync(join(dir, 'outside', 'passwd'), 'outside\n')
  ctx = {
    projectName: 'ws', projectPath: root, isGitRepo: false, kind: 'multi',
    repos: [
      { path: 'api', branch: 'main', origin: 'git@example.com:x/api.git', manifests: ['package.json'], description: 'The API service', hidden: false },
      { path: 'web', branch: 'main', origin: null, manifests: [], description: '', isNew: true, hidden: false }
    ],
    hiddenRepos: ['secret'], currentRepo: 'api', cwd: wt,
    task: { id: 't1', title: 'Add hello', description: 'Add a hello endpoint', attachments: ['/tmp/a.png'], planInstructions: 'Edit index.ts', history: [{ role: 'reviewer', summary: 'Needs a test', verdict: 'changes', comments: ['Add test for /hello'] }] }
  }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('project tools handlers', () => {
  it('lists the six read-only tools', () => {
    const tools = listTools()
    expect(tools.map((t) => t.name)).toEqual([...PROJECT_TOOL_NAMES])
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object')
      expect(t.annotations.readOnlyHint).toBe(true)
    }
    // Shared reference-data guidance lives once in the MCP initialize instructions, not per tool.
    for (const t of tools) expect(t.description.length).toBeLessThan(160)
    expect(tools.map((t) => t.name)).not.toContain('review_changes')
  })

  it('project_overview lists visible repos, descriptions, the current repo and hidden repos by name only', async () => {
    const out = textOf(await callTool('project_overview', {}, ctx))
    expect(out).toContain(WORKSPACE_RULE)
    expect(out).toContain('- api (current) — branch main, origin git@example.com:x/api.git, manifests: package.json')
    expect(out).toContain('The API service')
    expect(out).toContain('- web — branch main, no origin, no commits yet')
    expect(out).toContain('Hidden repositories (do not change, not readable): secret')
    expect(out).not.toContain('TOP SECRET')
  })

  it('project_instructions reads AGENTS.md / CLAUDE.md live from the worktree, the main checkout and the project folder', async () => {
    const all = textOf(await callTool('project_instructions', {}, ctx))
    expect(all).toContain('<project_file path="api/AGENTS.md">\nAPI WORKTREE AGENTS')
    // Missing in the worktree: falls back to the main checkout.
    expect(all).toContain('<project_file path="api/CLAUDE.md">\nAPI MAIN CHECKOUT CLAUDE')
    expect(all).not.toContain('API MAIN CHECKOUT AGENTS')
    expect(all).toContain('<project_file path="AGENTS.md">\nWORKSPACE AGENTS BODY')
    expect(all).toContain('WORKSPACE CLAUDE BODY')
    expect(all).toContain(WORKSPACE_RULE)
    const repoOnly = textOf(await callTool('project_instructions', { scope: 'repo' }, ctx))
    expect(repoOnly).toContain('API WORKTREE AGENTS')
    expect(repoOnly).not.toContain('WORKSPACE AGENTS BODY')
    const wsOnly = textOf(await callTool('project_instructions', { scope: 'workspace' }, ctx))
    expect(wsOnly).toContain('WORKSPACE AGENTS BODY')
    expect(wsOnly).not.toContain('API WORKTREE AGENTS')
    // Live: a change on disk is visible to the next call.
    writeFileSync(join(root, 'AGENTS.md'), 'UPDATED\n')
    expect(textOf(await callTool('project_instructions', { scope: 'workspace' }, ctx))).toContain('UPDATED')
  })

  it('project_instructions in a dispatch run (project folder, no repo) reads only the workspace files', async () => {
    const out = textOf(await callTool('project_instructions', {}, { ...ctx, currentRepo: null, cwd: root }))
    expect(out).toContain('WORKSPACE AGENTS BODY')
    expect(out).toContain('no current repository')
  })

  it('project_instructions in a single-repo project reads the repo root once', async () => {
    const single = { ...ctx, isGitRepo: true, kind: 'single' as const, repos: [], hiddenRepos: [], currentRepo: '.', cwd: join(root, 'api', '.aide', 'worktrees', 't1') }
    const out = textOf(await callTool('project_instructions', {}, { ...single, projectPath: join(root, 'api') }))
    expect(out).toContain('<project_file path="AGENTS.md">\nAPI WORKTREE AGENTS')
    expect(out).not.toContain(WORKSPACE_RULE)
    expect(out.match(/API WORKTREE AGENTS/g)).toHaveLength(1)
  })

  it('repository_info returns description, manifest facts and README; rejects unknown and hidden repos', async () => {
    const out = textOf(await callTool('repository_info', { repo: './web/' }, ctx))
    expect(out).toContain('Repository: web')
    expect(out).toContain('new repository with no commits')
    const api = textOf(await callTool('repository_info', { repo: 'api' }, { ...ctx, currentRepo: null, cwd: root }))
    expect(api).toContain('The API service')
    expect(api).toContain('"description": "HTTP API"')
    expect(api).toContain('"test": "vitest"')
    expect(api).not.toContain('dependencies')
    // README is opt-in.
    expect(api).not.toContain('The server.')
    expect(api).toContain('includeReadme=true')
    const withReadme = textOf(await callTool('repository_info', { repo: 'api', includeReadme: true }, { ...ctx, currentRepo: null, cwd: root }))
    expect(withReadme).toContain('The server.')
    expect(withReadme).toContain('"complete":true')
    expect((await callTool('repository_info', { repo: 'api', includeReadme: 'yes' }, ctx)).isError).toBe(true)
    const hidden = await callTool('repository_info', { repo: 'secret' }, ctx)
    expect(hidden.isError).toBe(true)
    expect(textOf(hidden)).toContain('hidden')
    expect(textOf(hidden)).not.toContain('TOP SECRET')
    const unknown = await callTool('repository_info', { repo: 'nope' }, ctx)
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toContain('api, web')

    // A README symlink pointing outside allowed roots must not be advertised as available.
    symlinkSync(join(dir, 'outside', 'passwd'), join(root, 'web', 'README.md'))
    const webDefault = textOf(await callTool('repository_info', { repo: 'web' }, ctx))
    expect(webDefault).toContain('README.md: (none)')
    expect(webDefault).not.toContain('includeReadme=true')
  })

  it('list_docs lists docs and skips .git, .aide worktrees and hidden repos', async () => {
    const out = textOf(await callTool('list_docs', {}, ctx))
    expect(out).toContain('- AGENTS.md')
    expect(out).toContain('- docs/architecture.md')
    expect(out).toContain('- api/README.md')
    expect(out).toContain('- web/docs/guide.txt')
    expect(out).not.toContain('secret')
    expect(out).not.toContain('.git')
    expect(out).not.toContain('.aide')
    const web = textOf(await callTool('list_docs', { path: 'web' }, ctx))
    expect(web).toContain('web/docs/guide.txt')
    expect(web).not.toContain('architecture')
    expect((await callTool('list_docs', { path: 'secret' }, ctx)).isError).toBe(true)
    expect((await callTool('list_docs', { path: '../outside' }, ctx)).isError).toBe(true)
  })

  it('list_docs caps the number of entries', async () => {
    mkdirSync(join(root, 'many'))
    for (let i = 0; i < 320; i++) writeFileSync(join(root, 'many', `n${String(i).padStart(3, '0')}.md`), 'x')
    const out = textOf(await callTool('list_docs', { path: 'many' }, ctx))
    expect(out.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(300)
    expect(out).toContain('more than 300 entries')
  })

  it('read_file reads project-relative and cwd-relative paths, preferring the worktree for the current repo', async () => {
    expect(textOf(await callTool('read_file', { path: 'docs/architecture.md' }, ctx))).toContain('# Architecture')
    expect(textOf(await callTool('read_file', { path: 'index.ts' }, ctx))).toContain('export const x = 1')
    expect(textOf(await callTool('read_file', { path: 'api/AGENTS.md' }, ctx))).toContain('API WORKTREE AGENTS')
    // Only in the main checkout: still readable.
    expect(textOf(await callTool('read_file', { path: 'api/README.md' }, ctx))).toContain('The server.')
    expect(textOf(await callTool('read_file', { path: join(root, 'web', 'docs', 'guide.txt') }, ctx))).toContain('web guide')
  })

  it.each([
    ['../outside/passwd', 'not found'],
    ['docs/../../outside/passwd', 'not found'],
    ['/etc/passwd', 'outside'],
    ['api/.git/config', '.git'],
    ['secret/README.md', 'hidden'],
    ['api/.aide/worktrees/other/index.ts', 'aIDE task data']
  ])('read_file refuses %s', async (path, reason) => {
    const res = await callTool('read_file', { path }, { ...ctx, currentRepo: null, cwd: root })
    expect(res.isError).toBe(true)
    expect(textOf(res)).not.toMatch(/outside\n|TOP SECRET|\[core\]|other task/)
    if (reason !== 'not found') expect(textOf(res)).toContain(reason)
  })

  it('read_file refuses symlink escapes, links into hidden repos and binary files', async () => {
    symlinkSync(join(dir, 'outside', 'passwd'), join(root, 'docs', 'escape.md'))
    symlinkSync(join(root, 'secret'), join(root, 'docs', 'secret-link'))
    writeFileSync(join(root, 'docs', 'logo.png'), Buffer.from([137, 80, 78, 71, 0, 1, 2]))
    for (const path of ['docs/escape.md', 'docs/secret-link/README.md', 'docs/logo.png']) {
      const res = await callTool('read_file', { path }, ctx)
      expect(res.isError, path).toBe(true)
      expect(textOf(res)).not.toMatch(/outside\n|TOP SECRET/)
    }
    expect(textOf(await callTool('read_file', { path: 'docs/escape.md' }, ctx))).toContain('outside the project')
    expect(textOf(await callTool('read_file', { path: 'docs/logo.png' }, ctx))).toContain('binary')
  })

  it('read_file defaults to 120 lines, keeps offset/limit calls and explicit larger reads', async () => {
    writeFileSync(join(root, 'docs', 'long.md'), Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n'))
    const first = await callTool('read_file', { path: 'docs/long.md' }, ctx)
    expect(textOf(first)).toContain('lines 1-120 of 1000')
    expect(textOf(first)).toContain('line 120\n')
    expect(textOf(first)).not.toContain('line 121\n')
    expect(meta(first)).toMatchObject({ complete: false, next: { line: 121 } })
    const page = await callTool('read_file', { path: 'docs/long.md', offset: 990, limit: 50 }, ctx)
    expect(textOf(page)).toContain('lines 990-1000 of 1000')
    expect(meta(page)).toMatchObject({ complete: true, next: null })
    const large = await callTool('read_file', { path: 'docs/long.md', limit: 400 }, ctx)
    expect(textOf(large)).toContain('lines 1-400 of 1000')
    writeFileSync(join(root, 'docs', 'trailing.md'), 'alpha\nbeta\n')
    const trailing = await callTool('read_file', { path: 'docs/trailing.md' }, ctx)
    expect(textOf(trailing)).toContain('lines 1-2 of 2')
    expect((await callTool('read_file', { path: 'docs/long.md', offset: 5000 }, ctx)).isError).toBe(true)
    expect((await callTool('read_file', { path: 'docs/long.md', limit: 0 }, ctx)).isError).toBe(true)
  })

  it('read_file pages a huge single line losslessly with a validated cursor', async () => {
    const line = Array.from({ length: 30_000 }, (_, i) => `${i},`).join('') + 'END'
    const body = `${line}\nsecond\n`
    writeFileSync(join(root, 'docs', 'wide.md'), body)
    let out = ''
    let cursor: string | undefined
    let pages = 0
    for (; pages < 50; pages++) {
      const res = await callTool('read_file', { path: 'docs/wide.md', limit: 5000, ...(cursor ? { cursor } : {}) }, ctx)
      expect(res.isError).toBeFalsy()
      expect(textOf(res).length).toBeLessThanOrEqual(MAX_OUTPUT)
      const m = meta(res)
      out += (res.structuredContent as { content: string }).content
      if (m.complete) break
      cursor = m.next!.cursor
    }
    expect(pages).toBeGreaterThan(0)
    expect(out).toBe(body)
    const firstPage = await callTool('read_file', { path: 'docs/wide.md' }, ctx)
    expect(textOf(firstPage)).toContain('"withinLine":true')
    // Foreign, tampered or cross-file cursors are rejected.
    writeFileSync(join(root, 'docs', 'other.md'), body)
    const next = meta(firstPage).next!.cursor
    expect((await callTool('read_file', { path: 'docs/other.md', cursor: next }, ctx)).isError).toBe(true)
    expect((await callTool('read_file', { path: 'docs/wide.md', cursor: 'not-a-cursor' }, ctx)).isError).toBe(true)
    // A changed file invalidates old cursors instead of skipping content.
    writeFileSync(join(root, 'docs', 'wide.md'), `changed${body}`)
    expect((await callTool('read_file', { path: 'docs/wide.md', cursor: next }, ctx)).isError).toBe(true)
  })

  it('instruction files stay verbatim and their remainder is retrievable exactly', async () => {
    const big = Array.from({ length: 6000 }, (_, i) => `rule ${i}: keep this verbatim`).join('\n')
    writeFileSync(join(root, 'AGENTS.md'), big)
    let out = ''
    let cursor: string | undefined
    for (let i = 0; i < 20; i++) {
      const res = await callTool('project_instructions', { scope: 'workspace', ...(cursor ? { cursor } : {}) }, ctx)
      expect(textOf(res).length).toBeLessThanOrEqual(MAX_OUTPUT)
      out += (res.structuredContent as { content: string }).content
      const m = meta(res)
      if (m.complete) break
      expect(m.omissions.join(' ')).toContain('continue with cursor')
      cursor = m.next!.cursor
    }
    expect(out).toContain(big)
  })

  it('task_details defaults to identity plus available sections and returns selected sections', async () => {
    const out = textOf(await callTool('task_details', {}, ctx))
    expect(out).toContain('Task t1: Add hello')
    expect(out).toContain('Available sections:')
    expect(out).not.toContain('Add a hello endpoint')
    expect(out).not.toContain('/tmp/a.png')
    expect(out).not.toContain('Edit index.ts')
    const full = textOf(await callTool('task_details', { sections: ['description', 'attachments', 'plan', 'history'] }, ctx))
    expect(full).toContain('Add a hello endpoint')
    expect(full).toContain('/tmp/a.png')
    expect(full).toContain('Edit index.ts')
    expect(full).toContain('reviewer (changes): Needs a test')
    expect(full).toContain('Add test for /hello')
    expect((await callTool('task_details', { sections: ['secrets'] }, ctx)).isError).toBe(true)
    expect(textOf(await callTool('task_details', {}, { ...ctx, task: undefined }))).toContain('This run has no task')
  })

  it('task_details history defaults to the latest three retained entries, chronologically, and reaches the 10-entry window', async () => {
    const history = Array.from({ length: 10 }, (_, i) => ({ role: 'worker', summary: `run ${i}` }))
    const many = { ...ctx, task: { ...ctx.task!, history, totalHistoryCount: 14 } }
    const latest = textOf(await callTool('task_details', { sections: ['history'] }, many))
    expect(latest).toMatch(/run 7[\s\S]*run 8[\s\S]*run 9/)
    expect(latest).not.toContain('run 6')
    expect(latest).toContain('not complete task history')
    expect(latest).toContain('historyOffset=0')
    const all = textOf(await callTool('task_details', { sections: ['history'], historyOffset: 0, historyLimit: 10 }, many))
    for (let i = 0; i < 10; i++) expect(all).toContain(`run ${i}`)
    expect(all).toContain('not complete task history')
    expect((await callTool('task_details', { sections: ['history'], historyLimit: 11 }, many)).isError).toBe(true)
  })

  it('reports unknown tools and a missing context as tool errors', async () => {
    expect((await callTool('nope', {}, ctx)).isError).toBe(true)
    expect((await callTool('project_overview', {}, null)).isError).toBe(true)
  })
})

describe('project tools JSON-RPC', () => {
  it('handles initialize, notifications, ping, tools/list, tools/call and unknown methods', async () => {
    const init = JSON.parse((await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }), ctx))!)
    expect(init.result).toMatchObject({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'aide_project' } })
    const fallback = JSON.parse((await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }), ctx))!)
    expect(fallback.result.protocolVersion).toBe('2025-06-18')
    expect(await handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), ctx)).toBeNull()
    expect(JSON.parse((await handleLine('{"jsonrpc":"2.0","id":"p","method":"ping"}', ctx))!)).toEqual({ jsonrpc: '2.0', id: 'p', result: {} })
    const list = JSON.parse((await handleLine('{"jsonrpc":"2.0","id":2,"method":"tools/list"}', ctx))!)
    expect(list.result.tools).toHaveLength(6)
    const call = JSON.parse((await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'docs/architecture.md' } } }), ctx))!)
    expect(call.result.content[0].text).toContain('# Architecture')
    expect(JSON.parse((await handleLine('{"jsonrpc":"2.0","id":4,"method":"resources/list"}', ctx))!).error.code).toBe(-32601)
    expect(JSON.parse((await handleLine('not json', ctx))!).error.code).toBe(-32700)
    expect(await handleLine('   ', ctx)).toBeNull()
  })

  const built = resolve(__dirname, '..', 'out', 'main', 'projectTools.js')
  it.skipIf(!existsSync(built))('the built stdio server answers initialize → tools/list → tools/call (node)', async () => {
    const { file, cleanup } = writeProjectToolsContext(ctx)
    try {
      expect(statSync(file).mode & 0o777).toBe(0o600)
      const child = spawn(process.execPath, [built], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', AIDE_PROJECT_TOOLS_CONTEXT: file }, stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''
      child.stdout.on('data', (d) => { out += d })
      child.stdin.end([
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_overview', arguments: {} } }
      ].map((m) => JSON.stringify(m)).join('\n') + '\n')
      await new Promise((r) => child.on('close', r))
      const lines = out.trim().split('\n').map((l) => JSON.parse(l))
      expect(lines.map((l) => l.id)).toEqual([1, 2, 3])
      expect(lines[1].result.tools).toHaveLength(6)
      expect(lines[2].result.content[0].text).toContain('The API service')
    } finally { cleanup() }
    expect(existsSync(file)).toBe(false)
  })
})

describe('project tools snapshot', () => {
  it('strips credentials from origins', () => {
    expect(safeOrigin('https://user:ghp_TOKEN@github.com/x/y.git')).toBe('https://github.com/x/y.git')
    expect(safeOrigin('git@github.com:x/y.git')).toBe('git@github.com:x/y.git')
    expect(safeOrigin(null)).toBeNull()
  })
})

describe('prompts with and without project tools', () => {
  const task = { id: 't', projectId: 'p', title: 'Do it', description: 'Change things', attachments: [] } as unknown as Task
  const workers = [{ provider: 'claude' as const, model: 'm', tier: 'standard' as const }]
  const desc = { repo: 'api', text: 'REPO DESCRIPTION TEXT' }
  const repoCtx = { repo: 'api', branch: 'aide/x', others: ['web'] }
  const plan = { tier: 'standard' as const, workerIndex: 0, summary: 's', instructions: 'PLAN STEPS', images: [], question: '' }
  const overview = [
    { path: 'api', branch: 'main', origin: 'git@example.com:x/api.git', hasCommits: true, manifests: ['package.json'], description: 'pkg desc' },
    { path: 'fresh', branch: 'main', origin: null, hasCommits: false, manifests: [], description: null }
  ]
  const build = (tools: boolean) => [
    orchestratorPrompt(task, workers, undefined, undefined, desc, undefined, { tools }),
    workerPrompt(task, plan, undefined, undefined, repoCtx, desc, { tools }),
    reviewerPrompt(task, 'DIFF', 'summary', undefined, false, undefined, repoCtx, desc, { tools }),
    humanFeedbackPrompt(task, 'more', { applied: false, resumed: true }, undefined, repoCtx, desc, plan, { tools }),
    planPrompt(task, { repos: ['api'], repoDescriptions: { api: 'REPO DESCRIPTION TEXT' }, tools }),
    dispatchPrompt(task, overview, workers, undefined, undefined, { api: 'REPO DESCRIPTION TEXT' }, { tools })
  ]

  it('with tools: no inline descriptions, the shared note, task and role contract kept', () => {
    for (const prompt of build(true)) {
      expect(prompt).toContain(PROJECT_TOOLS_NOTE)
      expect(prompt).not.toContain('REPO DESCRIPTION TEXT')
      expect(prompt).not.toContain('<repository_description')
      expect(prompt).toContain('<task>\nTitle: Do it')
    }
    const [, worker, reviewer, , , dispatch] = build(true)
    expect(worker).toContain('PLAN STEPS')
    expect(worker).toContain('<repository>')
    expect(reviewer).toContain('DIFF')
    expect(dispatch).toContain('<repositories>\n- api\n- fresh (no commits yet)\n</repositories>')
    expect(dispatch).not.toContain('origin git@example.com')
    expect(dispatch).not.toContain('manifests:')
    expect(dispatch).toContain('project_overview, project_instructions and selective repository_info')
    expect(dispatch).not.toContain('repository descriptions, project instructions, README')
    expect(dispatch).toContain(WORKSPACE_TARGET)
  })

  it('without tools: unchanged inline descriptions and no tools note', () => {
    for (const prompt of build(false)) {
      expect(prompt).not.toContain(PROJECT_TOOLS_NOTE)
      expect(prompt).toContain('REPO DESCRIPTION TEXT')
    }
    const dispatch = build(false)[5]
    expect(dispatch).toContain('- api — branch main, origin git@example.com:x/api.git, manifests: package.json — "pkg desc"')
    expect(dispatch).toContain('repository descriptions, project instructions, README')
    // The default (no mode) is the same as tools off.
    expect(workerPrompt(task, plan, undefined, undefined, repoCtx, desc)).toBe(build(false)[1])
  })

  it('chat mentions the aide_project tools only when they are attached', () => {
    const project = { id: 'p', name: 'P', path: '/p' } as never
    expect(buildChatPrompt(project, [], [], [], { tools: true })).toContain('`aide_project` MCP tools')
    expect(buildChatPrompt(project, [], [])).not.toContain('aide_project')
  })

  it('the tools system append holds only the workspace rule and a short note', () => {
    expect(toolsInstructions(false)).toContain(WORKSPACE_RULE)
    expect(toolsInstructions(true)).not.toContain(WORKSPACE_RULE)
    expect(toolsInstructions(false)).toContain('aide_project')
    expect(toolsInstructions(false).length).toBeLessThan(800)
  })
})

describe('worktree git metadata sanity', () => {
  it('a real worktree .git file is refused by read_file', async () => {
    const repoDir = join(dir, 'real')
    mkdirSync(repoDir)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    const res = await callTool('read_file', { path: '.git/HEAD' }, { ...ctx, projectPath: repoDir, cwd: repoDir, isGitRepo: true, kind: 'single', currentRepo: '.', hiddenRepos: [] })
    expect(res.isError).toBe(true)
    expect(readFileSync(join(repoDir, '.git', 'HEAD'), 'utf8')).toContain('main')
  })
})
