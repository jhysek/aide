import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GuardContext } from '../src/shared/irreversible'
import * as compatibility from '../src/main/agentGuard/compatibility'
import * as script from '../src/main/agentGuard/script'
import { checkGuardCommand, checkGuardPath, checkGuardTool, GUARD_INPUT_LIMIT, validateGuardContext } from '../src/main/agentGuard/paths'
import { hookOutput, runHook } from '../src/main/agentGuard/hook'
import { gitMetadataDirs, prepareGuard } from '../src/main/agentGuard/setup'
import { systemTempRoots, tempSandboxRules } from '../src/main/agentGuard/temp'
import { canonicalPath } from '../src/main/git/paths'

let dir: string, root: string, repo: string, outside: string, contextFile: string, ctx: GuardContext
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const event = (tool_name: string, tool_input: unknown) => ({ hook_event_name: 'PreToolUse', cwd: repo, tool_name, tool_input })
const writeContext = () => writeFileSync(contextFile, JSON.stringify(ctx), { mode: 0o600 })
const output = (value: string) => JSON.parse(value).hookSpecificOutput

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aide-guard-test-'))
  root = join(dir, 'project'); repo = join(root, 'repo'); outside = join(dir, 'outside')
  mkdirSync(repo, { recursive: true }); mkdirSync(outside)
  git(repo, 'init', '-q')
  writeFileSync(join(repo, '.gitignore'), 'ignored/\nnode_modules/\n*.secret\n')
  writeFileSync(join(repo, 'tracked.txt'), 'content')
  git(repo, 'add', '.')
  ctx = { roots: [root], repos: [repo], forbiddenRoots: [join(root, 'private')], uncoveredPaths: [join(repo, 'large.bin')], allowGitCommit: false, looseSnapshot: false }
  contextFile = join(dir, 'context.json'); writeContext()
})
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

describe('canonical path and checkpoint checks', () => {
  it('rejects Git grep pager commands and unbounded TypeScript emission', () => {
    for (const command of ["git grep --open-files-in-pager='git push; true' GuardContext",
      "git grep -nO'git push; true' GuardContext", "git grep --open-files='git push; true' GuardContext",
      `tsc '${outside}/victim.ts'`, `tsc --noEmit false '${outside}/victim.ts'`,
      `tsc --declarationDir generated '${outside}/victim.ts'`]) {
      expect(checkGuardCommand(command, ctx, repo).allow, command).toBe(false)
    }
    expect(checkGuardCommand(`tsc --noEmit '${outside}/victim.ts'`, ctx, repo)).toEqual({ allow: true })
  })

  it('does not confuse logical cd through a symlink with physical parent traversal', () => {
    mkdirSync(join(repo, 'src/main'), { recursive: true })
    symlinkSync(join(repo, 'src/main'), join(repo, 'link'))
    const scoped = { ...ctx, roots: [canonicalPath(repo)], repos: [canonicalPath(repo)] }
    expect(checkGuardCommand('cd link && cd ../.. && rm victim.txt', scoped, repo).allow).toBe(false)
    expect(checkGuardCommand('cd link && cd .. && rm victim.txt', scoped, repo).allow).toBe(false)
    expect(checkGuardCommand('cd link && rm inside.txt', scoped, repo)).toEqual({ allow: true })
    expect(checkGuardCommand('cd src/main && cd ../.. && rm inside.txt', scoped, repo)).toEqual({ allow: true })
  })

  it('validates existing output directories without treating them as file edits', () => {
    expect(checkGuardCommand('tsc --outDir generated', ctx, repo)).toEqual({ allow: true })
    mkdirSync(join(repo, 'generated/nested'), { recursive: true })
    writeFileSync(join(repo, 'generated/nested/bundle.js'), 'generated')
    expect(checkGuardCommand('tsc --outDir generated', ctx, repo)).toEqual({ allow: true })
    expect(checkGuardCommand('tsc --outDir generated', ctx, repo)).toEqual({ allow: true })
    expect(checkGuardPath('generated', ctx, repo).allow).toBe(false)
    writeFileSync(join(repo, 'generated/nested/hidden.secret'), 'not checkpointed')
    expect(checkGuardCommand('tsc --outDir generated', ctx, repo).allow).toBe(false)
  })

  it('retains scope, exclusions, gitignore and symlink checks for directory outputs', () => {
    mkdirSync(join(repo, 'generated'))
    const command = 'tsc --outDir generated'
    const excluded = { ...ctx, uncoveredPaths: [join(repo, 'generated/large.js')] }
    expect(checkGuardCommand(command, excluded, repo).allow).toBe(false)
    symlinkSync(outside, join(repo, 'generated/escape'))
    expect(checkGuardCommand(command, ctx, repo).allow).toBe(false)
    rmSync(join(repo, 'generated/escape'))
    mkdirSync(join(repo, 'generated/.git'))
    expect(checkGuardCommand(command, ctx, repo).allow).toBe(false)
    expect(checkGuardCommand('tsc --outDir ignored', ctx, repo).allow).toBe(false)
    expect(checkGuardCommand('tsc --outDir tracked.txt', ctx, repo).allow).toBe(false)
  })

  it('blocks publishing, abbreviated history rewrites and shell state mutation', () => {
    const worker = { ...ctx, allowGitCommit: true }
    for (const command of [
      'docker build --push .', 'docker build --output=type=registry .',
      'docker build --output type=image,push=true .', 'docker build -otype=registry .',
      'git commit --ame -m changed', 'env CI=1 git commit --amen -m changed',
      'printf -v PATH ./bin; git status', 'printf -vPATH ./bin && git status',
      'printf "%n" PATH; git status'
    ]) expect(checkGuardCommand(command, worker, repo).allow, command).toBe(false)
  })

  it('checks tool output arguments against scope, gitignore, exclusions and symlinks', () => {
    mkdirSync(join(repo, 'node_modules'))
    symlinkSync(outside, join(repo, 'output-link'))
    for (const command of [
      `tsc --outDir '${outside}'`, `tsc --outFile='${outside}/bundle.js'`,
      'tsc --outFile node_modules/ignored.js', 'tsc --outDir node_modules',
      'pnpm exec tsc -OUTFILE ignored/new.js', 'tsc --outFile large.bin',
      'tsc --outFile output-link/new.js', `eslint -o'${outside}/report.json' .`,
      'vitest run --outputFile.junit=node_modules/report.xml',
      `go build -o '${outside}/app'`, 'cargo build --target-dir node_modules',
      'pytest --junitxml=node_modules/report.xml', 'terraform plan -out=node_modules/plan',
      `tsc --outFile '${root}/node_modules/file.js'`
    ]) expect(checkGuardCommand(command, ctx, repo).allow, command).toBe(false)
    expect(checkGuardCommand('tsc --outFile "new bundle.js"', ctx, repo)).toEqual({ allow: true })
    expect(checkGuardCommand('tsc --outDir generated', ctx, repo)).toEqual({ allow: true })
    expect(checkGuardCommand('git commit --message=changed', { ...ctx, allowGitCommit: true }, repo)).toEqual({ allow: true })
  })

  it('allows covered tracked/untracked/new files, including new parents', () => {
    expect(checkGuardPath('tracked.txt', ctx, repo).allow).toBe(true)
    expect(checkGuardPath('new/child.txt', ctx, repo).allow).toBe(true)
    expect(checkGuardCommand('echo hello > "new file.txt"', ctx, repo).allow).toBe(true)
    expect(checkGuardCommand('rm -- tracked.txt', ctx, repo).allow).toBe(true)
  })

  it('uses relative boundaries and checks symlink parents of nonexistent targets', () => {
    mkdirSync(root + '-other')
    symlinkSync(outside, join(repo, 'escape'))
    symlinkSync(join(repo, 'tracked.txt'), join(repo, 'inside-link'))
    expect(checkGuardPath(root + '-other/file.txt', ctx, repo).allow).toBe(false)
    expect(checkGuardPath('escape/new/child.txt', ctx, repo).allow).toBe(false)
    expect(checkGuardPath('inside-link', ctx, repo).allow).toBe(true)
    expect(checkGuardCommand('echo x >escape/new.txt', ctx, repo).allow).toBe(false)
    symlinkSync(outside, join(repo, 'node_modules'))
    expect(checkGuardCommand('rm -rf node_modules', ctx, repo).allow).toBe(false)
  })

  it('resolves symlinks before parent traversal, including cd and git -C', () => {
    const externalChild = join(outside, 'child'); mkdirSync(externalChild)
    symlinkSync(externalChild, join(repo, 'escape'))
    expect(checkGuardPath('escape/../new.txt', ctx, repo).allow).toBe(false)
    expect(checkGuardCommand('cd escape/.. && rm file', ctx, repo).allow).toBe(false)
    expect(checkGuardCommand(`git -C '${outside}' status`, ctx, repo).allow).toBe(false)
    const nested = join(repo, 'nested'); mkdirSync(join(nested, 'sub'), { recursive: true }); git(nested, 'init', '-q')
    symlinkSync(join(nested, 'sub'), join(repo, 'nested-alias'))
    expect(checkGuardPath('nested-alias/new.txt', ctx, repo).allow).toBe(false)
  })

  it('accepts a worktree root as cwd and canonical context with filesystem aliases', () => {
    const worker = { ...ctx, roots: [canonicalPath(repo)], repos: [canonicalPath(repo)] }
    expect(checkGuardCommand('git status', worker, repo)).toEqual({ allow: true })
    expect(checkGuardCommand('echo x > new.txt', worker, repo)).toEqual({ allow: true })
    expect(checkGuardPath('tracked.txt', worker, repo)).toEqual({ allow: true })
    expect(checkGuardCommand('rm -rf .', worker, repo).allow).toBe(false)
  })

  it('checks gitignore in the matching repository and denies uncovered content', () => {
    mkdirSync(join(repo, 'ignored')); writeFileSync(join(repo, 'ignored', 'file'), 'private')
    expect(checkGuardPath('ignored/new.txt', ctx, repo).allow).toBe(false)
    expect(checkGuardPath('new.secret', ctx, repo).allow).toBe(false)
    expect(checkGuardPath('large.bin', ctx, repo).allow).toBe(false)
    expect(checkGuardCommand('rm -rf ignored', ctx, repo).allow).toBe(false)
    expect(checkGuardPath(join(root, 'loose.txt'), ctx, repo).allow).toBe(false)
    expect(checkGuardPath(join(root, 'loose.txt'), { ...ctx, looseSnapshot: true }, repo).allow).toBe(true)
    const second = join(root, 'second'); mkdirSync(second); git(second, 'init', '-q')
    writeFileSync(join(second, '.gitignore'), 'other.txt\n')
    const multi = { ...ctx, repos: [repo, second] }
    expect(checkGuardPath(join(second, 'other.txt'), multi, repo).allow).toBe(false)
    expect(checkGuardPath('other.txt', multi, repo).allow).toBe(true)
  })

  it('does not let inherited Git environment overrides change coverage', () => {
    vi.stubEnv('GIT_DIR', join(outside, 'missing'))
    try { expect(checkGuardPath('hidden.secret', ctx, repo).allow).toBe(false) }
    finally { vi.unstubAllEnvs() }
  })

  it('checks ignored/private descendants before allowing directory deletion', () => {
    mkdirSync(join(repo, 'data')); writeFileSync(join(repo, 'data', 'safe.txt'), 'safe')
    expect(checkGuardCommand('rm -rf data', ctx, repo).allow).toBe(true)
    writeFileSync(join(repo, 'data', 'hidden.secret'), 'secret')
    expect(checkGuardCommand('rm -rf data', ctx, repo).allow).toBe(false)
    expect(checkGuardCommand('rm -rf .', ctx, repo).allow).toBe(false)
  })

  it('permits deletion of regenerable artifacts while retaining explicit exclusions', () => {
    mkdirSync(join(repo, 'node_modules')); writeFileSync(join(repo, 'node_modules', 'generated.js'), 'generated')
    expect(checkGuardCommand('rm -rf node_modules', ctx, repo).allow).toBe(true)
    expect(checkGuardPath('node_modules/generated.js', ctx, repo).allow).toBe(false)
    expect(checkGuardCommand('rm -rf node_modules', { ...ctx, uncoveredPaths: [join(repo, 'node_modules', 'sensitive')] }, repo).allow).toBe(false)
    expect(checkGuardCommand(`rm -rf '${outside}/node_modules'`, ctx, repo).allow).toBe(false)
  })

  it('denies git metadata, private run files, and unregistered nested repositories', () => {
    for (const path of ['.git/config', '.git', '.claude/settings.json', '.codex/config.toml', '../private/file']) {
      expect(checkGuardPath(path, ctx, repo).allow).toBe(false)
    }
    symlinkSync(join(repo, '.git'), join(repo, 'metadata-alias'))
    expect(checkGuardPath('metadata-alias/config', ctx, repo).allow).toBe(false)
    mkdirSync(join(repo, 'nested')); git(join(repo, 'nested'), 'init', '-q')
    expect(checkGuardPath('nested/new.txt', ctx, repo).allow).toBe(false)
    expect(checkGuardPath('nested/new.txt', { ...ctx, looseSnapshot: true }, repo).allow).toBe(false)
  })

  it('fails closed on inaccessible coverage and validation deadlines', () => {
    const invalid = { ...ctx, repos: [outside], roots: [dir] }
    expect(checkGuardPath(join(outside, 'file'), invalid, repo).allow).toBe(false)
    expect(checkGuardPath('file', ctx, repo, 'write', Date.now() - 1).allow).toBe(false)
  })
})

describe('Claude hook protocol', () => {
  it('reads NotebookEdit notebook_path and the native file_path for edits', () => {
    expect(checkGuardTool(event('NotebookEdit', { notebook_path: join(repo, 'new.ipynb') }), ctx).allow).toBe(true)
    expect(checkGuardTool(event('NotebookEdit', { notebook_path: join(outside, 'bad.ipynb'), file_path: join(repo, 'safe') }), ctx).allow).toBe(false)
    expect(checkGuardTool(event('NotebookEdit', { file_path: join(repo, 'new.ipynb') }), ctx).allow).toBe(false)
    for (const name of ['Edit', 'Write', 'MultiEdit']) {
      expect(checkGuardTool(event(name, { file_path: join(repo, 'safe.txt') }), ctx).allow).toBe(true)
      expect(checkGuardTool(event(name, { file_path: join(outside, 'bad.txt') }), ctx).allow).toBe(false)
    }
  })

  it('prints no output for allow and the exact PreToolUse envelope for deny', () => {
    expect(runHook(contextFile, JSON.stringify(event('Bash', { command: 'git status' })))).toBe('')
    const denied = output(runHook(contextFile, JSON.stringify(event('Bash', { command: 'git push' }))))
    expect(denied).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('aide_agent.request_approval') })
    expect(hookOutput({ allow: true })).toBe('')
  })

  it.each([undefined, 'missing', 'invalid', 'public', 'symlink', 'directory', 'oversized'])('denies invalid context: %s', (kind) => {
    let file: string | undefined = contextFile
    if (kind === undefined) file = undefined
    if (kind === 'missing') file = join(dir, 'missing.json')
    if (kind === 'invalid') writeFileSync(contextFile, '{}')
    if (kind === 'public') chmodSync(contextFile, 0o644)
    if (kind === 'symlink') { file = join(dir, 'alias.json'); symlinkSync(contextFile, file) }
    if (kind === 'directory') file = dir
    if (kind === 'oversized') writeFileSync(contextFile, ' '.repeat(GUARD_INPUT_LIMIT + 1))
    expect(output(runHook(file, JSON.stringify(event('Bash', { command: 'git status' })))).permissionDecision).toBe('deny')
  })

  it('rejects malformed context and event shapes and unprotected tools', () => {
    for (const value of [null, {}, { ...ctx, roots: [] }, { ...ctx, roots: ['relative'] }, { ...ctx, looseSnapshot: 'true' }, { ...ctx, extra: true }]) {
      expect(() => validateGuardContext(value)).toThrow()
    }
    for (const input of ['{', 'x'.repeat(GUARD_INPUT_LIMIT + 1), JSON.stringify({}), JSON.stringify(event('Task', {})),
      JSON.stringify(event('Bash', { command: 'git status', dangerouslyDisableSandbox: true }))]) {
      expect(output(runHook(contextFile, input)).permissionDecision).toBe('deny')
    }
    const mcpVerdict = checkGuardTool(event('mcp__github__create_issue', { title: 'Test' }), ctx)
    expect(mcpVerdict.allow).toBe(false)
    if (!mcpVerdict.allow) expect(mcpVerdict.reason).toContain('Tool is not covered by the agent guard')
  })

  it('denies Bash fields that could widen the sandbox, such as per-command allowed_domains', () => {
    for (const extra of [{ allowed_domains: ['localhost:8080'] }, { allowed_domains: [] }, { allowedDomains: ['example.com'] }, { sandbox: false }]) {
      const verdict = output(runHook(contextFile, JSON.stringify(event('Bash', { command: 'git status', ...extra }))))
      expect(verdict.permissionDecision).toBe('deny')
      expect(verdict.permissionDecisionReason).toContain('Bash parameter is not allowed in guarded runs')
    }
    const plain = { command: 'git status', description: 'Show status', timeout: 1000, run_in_background: false, dangerouslyDisableSandbox: false }
    expect(runHook(contextFile, JSON.stringify(event('Bash', plain)))).toBe('')
  })

  it('protects its own context and explicit private settings, including shell access', () => {
    ctx.roots = [dir]; ctx.looseSnapshot = true; writeContext()
    expect(output(runHook(contextFile, JSON.stringify(event('Write', { file_path: contextFile })))).permissionDecision).toBe('deny')
    expect(output(runHook(contextFile, JSON.stringify(event('Bash', { command: `cat '${contextFile}'` })))).permissionDecision).toBe('deny')
    const settings = join(repo, 'settings.json'); ctx.forbiddenRoots.push(settings); writeContext()
    expect(output(runHook(contextFile, JSON.stringify(event('Bash', { command: 'echo x > settings.json' })))).permissionDecision).toBe('deny')
    expect(output(runHook(contextFile, JSON.stringify(event('Read', { file_path: settings })))).permissionDecision).toBe('deny')
    expect(output(runHook(contextFile, JSON.stringify(event('Bash', { command: 'rg secret .' })))).permissionDecision).toBe('deny')
  })
})

describe('private setup and compatibility admission', () => {
  const mockArtifact = () => {
    const artifact = join(dir, 'agentGuard.js'); writeFileSync(artifact, '// test artifact')
    vi.spyOn(script, 'agentGuardScript').mockReturnValue(artifact)
    return artifact
  }

  it('does not claim support for any provider/version/profile without integration evidence', () => {
    mockArtifact()
    for (const provider of ['claude', 'codex', 'openrouter', 'gemini', 'cursor'] as const) {
      expect(compatibility.guardCompatibility(provider, 'latest', 'agent')).toBeNull()
      expect(() => prepareGuard({ provider, cliVersion: 'latest', profile: 'agent', context: ctx })).toThrow('Agent guard unavailable for this provider/CLI version')
    }
  })

  it('fails before launch when the artifact is missing', () => {
    vi.spyOn(script, 'agentGuardScript').mockReturnValue(null)
    expect(() => prepareGuard({ provider: 'claude', cliVersion: 'test', profile: 'agent', context: ctx })).toThrow('artifact is missing')
  })

  it('creates private files and a canonical context, and cleans up idempotently', () => {
    const artifact = mockArtifact()
    // Unit-test setup only. Production has no evidence bypass or runtime support switch.
    vi.spyOn(compatibility, 'requireGuardCompatibility').mockImplementation(() => {})
    const prepared = prepareGuard({ provider: 'claude', cliVersion: 'test', profile: 'agent', context: ctx })
    try {
      expect(statSync(dirname(prepared.contextFile)).mode & 0o777).toBe(0o700)
      expect(statSync(prepared.contextFile).mode & 0o777).toBe(0o600)
      const saved = JSON.parse(readFileSync(prepared.contextFile, 'utf8')) as GuardContext
      expect(saved.forbiddenRoots).toContain(canonicalPath(prepared.script))
      expect(saved.forbiddenRoots).toContain(canonicalPath(dirname(prepared.contextFile)))
      expect(prepared.script).toBe(artifact)
      expect(prepared.execPath).toBe(process.execPath)
      expect(prepared.codexRules).toContain('decision="forbidden"')
      expect(prepared.sandboxDenyWrite).toEqual([canonicalPath(join(repo, '.git'))])
    } finally { prepared.cleanup(); prepared.cleanup() }
    expect(existsSync(dirname(prepared.contextFile))).toBe(false)
    expect(existsSync(artifact)).toBe(true)
  })
})

describe('system temp scratch writes', () => {
  let scratch: string, tctx: GuardContext
  const allow = { allow: true }
  const tool = (tool_name: string, tool_input: unknown, context = tctx) => checkGuardTool(event(tool_name, tool_input), context)
  beforeEach(() => {
    // Deliberately not aide-prefixed: aide-* entries directly below tmpdir are aIDE-private.
    scratch = canonicalPath(mkdtempSync(join(tmpdir(), 'guard-scratch-')))
    tctx = { ...ctx, tempRoots: systemTempRoots() }
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  it('lists existing lexical and canonical temp roots', () => {
    const roots = systemTempRoots()
    expect(roots).toContain('/tmp')
    expect(roots).toContain(resolve(tmpdir()))
    expect(roots).toContain(canonicalPath(tmpdir()))
    if (process.platform === 'darwin') expect(roots).toEqual(expect.arrayContaining(['/private/tmp', '/var/folders', '/private/var/folders']))
    expect(roots).not.toContain('/')
  })

  it('allows writes, edits, shell output and deletes inside temp roots without checkpoint coverage', () => {
    expect(tool('Write', { file_path: '/tmp/foo.txt', content: 'x' })).toEqual(allow)
    expect(tool('Edit', { file_path: join(tmpdir(), 'x', 'y.json'), old_string: 'a', new_string: 'b' })).toEqual(allow)
    expect(tool('Write', { file_path: join(scratch, 'notes.md'), content: 'x' })).toEqual(allow)
    expect(tool('Write', { file_path: join(tmpdir(), 'aide-npm-cache', 'x'), content: 'x' })).toEqual(allow)
    if (existsSync('/private/tmp')) expect(tool('Write', { file_path: '/private/tmp/foo.txt', content: 'x' })).toEqual(allow)
    expect(checkGuardCommand('echo hi > /tmp/out.txt', tctx, repo)).toEqual(allow)
    expect(checkGuardCommand('rm -rf /tmp/mydir', tctx, repo)).toEqual(allow)
    expect(checkGuardCommand('cd /tmp && echo hi > scratch-out.txt', tctx, repo)).toEqual(allow)
    mkdirSync(join(scratch, 'build/nested'), { recursive: true })
    writeFileSync(join(scratch, 'build/nested/out.js'), 'x')
    expect(checkGuardCommand(`rm -rf '${join(scratch, 'build')}'`, tctx, repo)).toEqual(allow)
    expect(checkGuardCommand(`tsc --outDir '${join(scratch, 'build')}'`, tctx, repo)).toEqual(allow)
    // Project paths keep their checkpoint and gitignore rules.
    expect(tool('Write', { file_path: join(repo, 'ignored/x.txt'), content: 'x' }).allow).toBe(false)
    expect(tool('Write', { file_path: join(repo, 'tracked.txt'), content: 'x' })).toEqual(allow)
  })

  it('keeps writes outside the project denied without temp roots in the context', () => {
    expect(tool('Write', { file_path: '/tmp/foo.txt', content: 'x' }, ctx).allow).toBe(false)
    expect(checkGuardCommand('rm -rf /tmp/mydir', ctx, repo).allow).toBe(false)
    expect(tool('Write', { file_path: '/etc/aide-test', content: 'x' }).allow).toBe(false)
  })

  it('denies temp roots, ancestors of tmpdir and aIDE private temp data', () => {
    const ancestors: string[] = []
    for (let p = dirname(canonicalPath(tmpdir())); p !== dirname(p); p = dirname(p)) ancestors.push(p)
    for (const target of ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', tmpdir(), canonicalPath(tmpdir()), ...ancestors]) {
      expect(checkGuardCommand(`rm -rf '${target}'`, tctx, repo).allow, target).toBe(false)
      expect(checkGuardPath(target, tctx, repo, 'delete').allow, target).toBe(false)
      expect(checkGuardPath(target, tctx, repo, 'write-directory').allow, target).toBe(false)
    }
    for (const target of [join(tmpdir(), 'aide-checkpoints', 'x'), join(tmpdir(), 'aide-agent-guard-abc', 'context.json'),
      join(canonicalPath(tmpdir()), 'aide-claude-settings-1', 'settings.json'), join(tmpdir(), 'aide-mcp-1', 'mcp.json'),
      '/tmp/aide-codex-overlays/x', join(tmpdir(), 'aide-npm-cache-evil', 'x')]) {
      expect(tool('Write', { file_path: target, content: 'x' }).allow, target).toBe(false)
      expect(checkGuardCommand(`echo x > '${target}'`, tctx, repo).allow, target).toBe(false)
    }
    expect(checkGuardCommand(`rm -rf '${join(tmpdir(), 'aide-checkpoints')}'`, tctx, repo).allow).toBe(false)
  })

  it('keeps private, forbidden, uncovered, guarded-root and symlink escape checks inside temp', () => {
    expect(tool('Write', { file_path: join(scratch, 'clone/.git/config'), content: 'x' }).allow).toBe(false)
    expect(tool('Write', { file_path: join(scratch, '.ssh/id_rsa'), content: 'x' }).allow).toBe(false)
    const forbidden = { ...tctx, forbiddenRoots: [...tctx.forbiddenRoots, join(scratch, 'private')] }
    expect(tool('Write', { file_path: join(scratch, 'private/x'), content: 'x' }, forbidden).allow).toBe(false)
    expect(checkGuardCommand(`rm -rf '${scratch}'`, forbidden, repo).allow).toBe(false)

    mkdirSync(join(root, 'private'), { recursive: true })
    writeFileSync(join(repo, 'large.bin'), 'x')
    mkdirSync(join(repo, 'ignored'))
    symlinkSync(join(root, 'private'), join(scratch, 'to-private'))
    symlinkSync(join(repo, 'large.bin'), join(scratch, 'to-uncovered'))
    symlinkSync(join(repo, 'ignored'), join(scratch, 'to-ignored'))
    symlinkSync(outside, join(scratch, 'to-outside'))
    expect(tool('Write', { file_path: join(scratch, 'to-private/x'), content: 'x' }).allow).toBe(false)
    expect(tool('Write', { file_path: join(scratch, 'to-uncovered'), content: 'x' }).allow).toBe(false)
    expect(tool('Write', { file_path: join(scratch, 'to-ignored/x'), content: 'x' }).allow).toBe(false)
    // `outside` lives in an aide-* test dir below tmpdir, which is aIDE-private temp data.
    expect(tool('Write', { file_path: join(scratch, 'to-outside/x'), content: 'x' }).allow).toBe(false)
    expect(checkGuardCommand(`echo x > '${join(scratch, 'to-private/x')}'`, tctx, repo).allow).toBe(false)

    // Recursive directory checks do not let a nested symlink reach forbidden data.
    mkdirSync(join(scratch, 'tree'))
    symlinkSync(join(root, 'private'), join(scratch, 'tree/link'))
    expect(checkGuardCommand(`rm -rf '${join(scratch, 'tree')}'`, tctx, repo).allow).toBe(false)
    expect(checkGuardCommand(`tsc --outDir '${join(scratch, 'tree')}'`, tctx, repo).allow).toBe(false)

    // A temp directory containing a guarded root cannot be deleted through the temp rule.
    const nested = { ...tctx, roots: [join(scratch, 'proj')], repos: [] }
    mkdirSync(join(scratch, 'proj'))
    expect(checkGuardPath(scratch, nested, scratch, 'delete').allow).toBe(false)
  })

  it('applies the temp rule through the hook and validates tempRoots in the context file', () => {
    ctx.tempRoots = systemTempRoots(); writeContext()
    expect(runHook(contextFile, JSON.stringify(event('Write', { file_path: '/tmp/foo.txt', content: 'x' })))).toBe('')
    expect(output(runHook(contextFile, JSON.stringify(event('Write', { file_path: join(tmpdir(), 'aide-checkpoints/x'), content: 'x' })))).permissionDecision).toBe('deny')
    expect(output(runHook(contextFile, JSON.stringify(event('Bash', { command: 'rm -rf /tmp' })))).permissionDecision).toBe('deny')
    const legacy = { ...ctx } as Partial<GuardContext>
    delete legacy.tempRoots
    expect(validateGuardContext(legacy).tempRoots).toEqual([])
    for (const tempRoots of [['relative/tmp'], ['/tmp\0x'], ['/'], ['//'], ['/.'], ['/tmp/..'], '/tmp']) {
      expect(() => validateGuardContext({ ...ctx, tempRoots })).toThrow('Invalid guard tempRoots')
    }
    expect(tempSandboxRules(['/', '//', '/.', '/tmp/..'])).toEqual([])
  })

  it('prepareGuard writes lexical and canonical temp roots and returns them as sandboxAllowWrite', () => {
    const artifact = join(dir, 'agentGuard.js'); writeFileSync(artifact, '// test artifact')
    vi.spyOn(script, 'agentGuardScript').mockReturnValue(artifact)
    vi.spyOn(compatibility, 'requireGuardCompatibility').mockImplementation(() => {})
    const prepared = prepareGuard({ provider: 'claude', cliVersion: 'test', profile: 'agent', context: ctx })
    try {
      const saved = JSON.parse(readFileSync(prepared.contextFile, 'utf8')) as GuardContext
      expect(saved.tempRoots).toEqual(expect.arrayContaining(['/tmp', resolve(tmpdir()), canonicalPath(tmpdir())]))
      if (process.platform === 'darwin') expect(saved.tempRoots).toEqual(expect.arrayContaining(['/private/tmp', '/var/folders', '/private/var/folders']))
      expect(prepared.sandboxAllowWrite).toEqual(expect.arrayContaining([canonicalPath('/tmp'), canonicalPath(tmpdir())]))
      expect(validateGuardContext(saved).tempRoots).toEqual(saved.tempRoots)
      // The per-run guard dir is aIDE-private temp data.
      expect(checkGuardPath(prepared.contextFile, saved, repo).allow).toBe(false)
    } finally { prepared.cleanup() }
  })
})

describe('sandbox git metadata protection', () => {
  it('denies sandboxed writes to a checkout .git and to a worktree git dir plus its shared common dir', () => {
    vi.spyOn(script, 'agentGuardScript').mockReturnValue(join(dir, 'guard.js'))
    writeFileSync(join(dir, 'guard.js'), '// built artifact fixture')
    vi.spyOn(compatibility, 'requireGuardCompatibility').mockImplementation(() => {})
    git(repo, 'config', 'user.email', 'test@example.com'); git(repo, 'config', 'user.name', 'Test')
    git(repo, 'commit', '-qm', 'Initial')
    const wt = join(root, '.aide', 'worktrees', 'task')
    git(repo, 'worktree', 'add', '-q', '-b', 'aide/task', wt)
    const common = canonicalPath(join(repo, '.git'))
    const prepared = prepareGuard({ provider: 'claude', cliVersion: 'test', profile: 'worker', context: { ...ctx, roots: [wt], repos: [wt], allowGitCommit: true } })
    try {
      // Worker commits are hook-allowed but never sandbox-writable: aIDE commits the worktree itself.
      expect(prepared.sandboxDenyWrite).toEqual([canonicalPath(join(common, 'worktrees', 'task')), common])
    } finally { prepared.cleanup() }
    const plain = mkdtempSync(join(dir, 'plain-'))
    expect(gitMetadataDirs(plain)).toEqual([])
    writeFileSync(join(plain, '.git'), 'not a gitdir pointer')
    expect(() => gitMetadataDirs(plain)).toThrow('Unreadable git metadata')
  })
})

describe('bundled standalone hook', () => {
  // The build is validated separately; when present, exercise the actual entry and its imports.
  const artifact = resolve('out/main/agentGuard.js')
  it.skipIf(!existsSync(artifact))('runs without Electron/DB, exits 0, and fails closed', () => {
    const run = (input: string, file = contextFile) => execFileSync(process.execPath, [artifact, file], { input, encoding: 'utf8', timeout: 6_000 })
    expect(run(JSON.stringify(event('Bash', { command: 'git status' })))).toBe('')
    expect(run(JSON.stringify(event('Write', { file_path: join(repo, 'new.txt') })))).toBe('')
    expect(output(run(JSON.stringify(event('Write', { file_path: join(outside, 'bad.txt') })))).permissionDecision).toBe('deny')
    expect(output(run(JSON.stringify(event('Bash', { command: 'git push' })))).permissionDecision).toBe('deny')
    ctx.allowGitCommit = true; writeContext()
    for (const command of ["git grep --open-files-in-pager='git push; true' GuardContext",
      'git grep -O GuardContext', `tsc '${outside}/victim.ts'`,
      'docker build --push .', 'docker build --output=type=registry .',
      'git commit --ame -m changed', 'tsc --outFile node_modules/ignored.js',
      'printf -v PATH ./bin; git status', 'printf "%n" PATH; git status']) {
      expect(output(run(JSON.stringify(event('Bash', { command })))).permissionDecision, command).toBe('deny')
    }
    mkdirSync(join(repo, 'src/main'), { recursive: true })
    symlinkSync(join(repo, 'src/main'), join(repo, 'link'))
    expect(output(run(JSON.stringify(event('Bash', { command: 'cd link && cd ../.. && rm victim.txt' })))).permissionDecision).toBe('deny')
    mkdirSync(join(repo, 'generated')); writeFileSync(join(repo, 'generated/bundle.js'), 'generated')
    expect(run(JSON.stringify(event('Bash', { command: 'tsc --outDir generated' })))).toBe('')
    expect(output(run('{}', join(dir, 'missing.json'))).permissionDecision).toBe('deny')
    expect(output(run('x'.repeat(GUARD_INPUT_LIMIT + 1))).permissionDecision).toBe('deny')
  })

  it.skipIf(!existsSync(artifact))('bounds runtime when stdin is never closed', async () => {
    const result = await new Promise<{ code: number | null; stdout: string }>((resolveResult, reject) => {
      const child = spawn(process.execPath, [artifact, contextFile], { stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.on('error', reject)
      child.on('close', (code) => resolveResult({ code, stdout }))
    })
    expect(result.code).toBe(0)
    expect(output(result.stdout).permissionDecisionReason).toContain('timed out')
  }, 7_000)
})
