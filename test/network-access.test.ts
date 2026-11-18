import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/agents/process', () => ({ spawnLines: vi.fn() }))
import { spawnLines } from '../src/main/agents/process'
import { codexAdapter } from '../src/main/agents/codexAdapter'
import { classifyLine, refineErrorMessage } from '../src/main/agents/diagnostics'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentEnv, stripPackageManagerEnv, withWritableNpmCache } from '../src/main/env'

const NET = 'sandbox_workspace_write.network_access=true'
const base = { cwd: '/project', model: 'm', prompt: 'hi' }
const lastArgs = (): string[] => vi.mocked(spawnLines).mock.calls.at(-1)![1]

beforeEach(() => {
  vi.mocked(spawnLines).mockReset().mockReturnValue({ exit: Promise.resolve(0), wasKilled: () => false, kill: vi.fn() })
})

describe('codex network access', () => {
  it('enables network for new worker runs', async () => {
    await codexAdapter.run({ ...base, readOnly: false }, () => {}).result
    const a = lastArgs()
    expect(a[a.indexOf('--sandbox') + 1]).toBe('workspace-write')
    expect(a[a.indexOf(NET) - 1]).toBe('-c')
  })
  it('enables network for resumed worker runs', async () => {
    await codexAdapter.run({ ...base, readOnly: false, resumeSessionId: 'abc' }, () => {}).result
    const a = lastArgs()
    expect(a.slice(a.indexOf('resume'), a.indexOf('resume') + 2)).toEqual(['resume', 'abc'])
    expect(a).toContain('sandbox_mode="workspace-write"')
    expect(a[a.indexOf(NET) - 1]).toBe('-c')
    expect(a.indexOf(NET)).toBeGreaterThan(a.indexOf('resume'))
  })
  it.each([undefined, 'abc'])('does not enable network for read-only runs (resume=%s)', async (resumeSessionId) => {
    await codexAdapter.run({ ...base, readOnly: true, resumeSessionId }, () => {}).result
    expect(lastArgs()).not.toContain(NET)
    expect(lastArgs().join(' ')).toContain('read-only')
  })
  it.each([true, false])('never uses unrestricted execution (readOnly=%s)', async (readOnly) => {
    await codexAdapter.run({ ...base, readOnly }, () => {}).result
    expect(lastArgs().join(' ')).not.toMatch(/danger-full-access|dangerously|full-auto/)
  })
})

describe('codex image generation', () => {
  it.each([undefined, false, true])('only enables the image tool when requested (%s)', async (imageGeneration) => {
    await codexAdapter.run({ ...base, imageGeneration }, () => {}).result
    if (imageGeneration) expect(lastArgs()).toEqual(expect.arrayContaining(['--enable', 'image_generation']))
    else expect(lastArgs()).not.toContain('image_generation')
    expect(lastArgs()).toContain('sandbox_workspace_write.network_access=true')
    expect(lastArgs()).toContain('workspace-write')
  })
})

describe('stripPackageManagerEnv', () => {
  it('removes pnpm-only and lifecycle vars but keeps registry, auth, proxy and cert settings', () => {
    const env = stripPackageManagerEnv({
      'npm_config_verify_deps_before_run': 'false',
      'npm_config__jsr_registry': 'x',
      'npm_config_frozen-lockfile': '',
      NPM_CONFIG_NODE_LINKER: 'hoisted',
      npm_lifecycle_event: 'dev',
      npm_package_name: 'aide',
      npm_execpath: '/pnpm',
      npm_command: 'run-script',
      PNPM_SCRIPT_SRC_DIR: '/x',
      npm_config_registry: 'https://r.example/',
      'npm_config_@scope:registry': 'https://s.example/',
      'npm_config_//registry.npmjs.org/:_authToken': 't',
      npm_config__auth: 'a',
      npm_config_https_proxy: 'http://p',
      npm_config_noproxy: 'localhost',
      npm_config_cafile: '/ca.pem',
      npm_config_strict_ssl: 'false',
      HTTPS_PROXY: 'http://p',
      NODE_EXTRA_CA_CERTS: '/ca.pem',
      PATH: '/bin'
    })
    expect(Object.keys(env).sort()).toEqual(
      [
        'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'PATH', 'npm_config_//registry.npmjs.org/:_authToken',
        'npm_config_@scope:registry', 'npm_config__auth', 'npm_config_cafile', 'npm_config_https_proxy',
        'npm_config_noproxy', 'npm_config_registry', 'npm_config_strict_ssl'
      ].sort()
    )
  })
})

describe('diagnostics', () => {
  it('classifies lines', () => {
    expect(classifyLine('npm error code ENOTFOUND registry.npmjs.org')).toBe('network')
    expect(classifyLine('npm warn Unknown env config "verify-deps-before-run". This will stop working')).toBe('pm-config-warning')
    expect(classifyLine('something else')).toBeNull()
  })
  it('drops config warnings and adds a hint for network failures without hiding errors', () => {
    const msg = refineErrorMessage('npm warn Unknown env config "x"\nnpm error code ENOTFOUND registry.npmjs.org')
    expect(msg).toContain('ENOTFOUND')
    expect(msg).not.toContain('Unknown env config')
    expect(msg).toContain('sandbox may be blocking network')
    expect(refineErrorMessage('npm warn Unknown env config "x"')).toContain('Unknown env config')
  })
})

describe('npm cache default', () => {
  it('defaults to a tmpdir cache', () => {
    expect(withWritableNpmCache({}).npm_config_cache).toBe(join(tmpdir(), 'aide-npm-cache'))
  })
  it.each(['npm_config_cache', 'NPM_CONFIG_CACHE'])('keeps a user-set %s', (key) => {
    const env = withWritableNpmCache({ [key]: '/my/cache' })
    expect(env[key]).toBe('/my/cache')
    expect(Object.keys(env)).toHaveLength(1)
  })
})

describe('network wording', () => {
  it('does not flag text that merely mentions network access', () => {
    expect(classifyLine('-c sandbox_workspace_write.network_access=true')).toBeNull()
    expect(classifyLine('network access is enabled')).toBeNull()
    expect(classifyLine('network access is denied')).toBe('network')
  })
})


describe('subscription environment isolation', () => {
  it('strips OpenRouter credentials and API routing overrides from normal agents', () => {
    const keys = ['OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'AIDE_OPENROUTER_GATEWAY_TOKEN']
    const old = { ...process.env }
    try {
      for (const key of keys) process.env[key] = 'secret-or-override'
      const env = agentEnv()
      for (const key of keys) expect(env[key]).toBeUndefined()
      expect(env.PATH).toBe(old.PATH)
    } finally { process.env = old }
  })
})
