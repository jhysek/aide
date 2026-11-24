import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearRubyCache, withProjectRuby, type RubyManager } from '../src/main/toolchain/ruby'

let tmpRoot: string
let homeDir: string
let baseEnv: Record<string, string>

beforeEach(() => {
  clearRubyCache()
  tmpRoot = mkdtempSync(join(tmpdir(), 'aide-ruby-test-'))
  homeDir = join(tmpRoot, 'home')
  mkdirSync(homeDir, { recursive: true })
  baseEnv = {
    HOME: homeDir,
    PATH: '/usr/bin:/bin',
    XDG_DATA_HOME: join(homeDir, '.local', 'share')
  }
})

afterEach(() => {
  clearRubyCache()
  rmSync(tmpRoot, { recursive: true, force: true })
})

function installRuby(manager: RubyManager, entryName: string, opts?: { gemsets?: string[]; skipBin?: boolean }): string {
  let rubyDir: string
  if (manager === 'rvm') {
    rubyDir = join(homeDir, '.rvm', 'rubies', entryName)
    mkdirSync(join(homeDir, '.rvm', 'bin'), { recursive: true })
    const gemDirs = [entryName, `${entryName}@global`, ...(opts?.gemsets ?? []).map((g) => `${entryName}@${g}`)]
    for (const g of gemDirs) mkdirSync(join(homeDir, '.rvm', 'gems', g, 'bin'), { recursive: true })
  } else if (manager === 'rbenv') {
    rubyDir = join(homeDir, '.rbenv', 'versions', entryName)
  } else if (manager === 'asdf') {
    rubyDir = join(homeDir, '.asdf', 'installs', 'ruby', entryName)
  } else if (manager === 'mise') {
    rubyDir = join(homeDir, '.local', 'share', 'mise', 'installs', 'ruby', entryName)
  } else {
    rubyDir = join(homeDir, '.rubies', entryName)
  }
  const binDir = join(rubyDir, 'bin')
  mkdirSync(binDir, { recursive: true })
  if (!opts?.skipBin) {
    const rubyBin = join(binDir, 'ruby')
    writeFileSync(rubyBin, '#!/bin/sh\necho fake\n')
    chmodSync(rubyBin, 0o755)
  }
  return rubyDir
}

function makeProject(rel = 'work/app'): string {
  const dir = join(homeDir, rel)
  mkdirSync(dir, { recursive: true })
  return dir
}

describe('withProjectRuby version discovery & precedence', () => {
  it('enforces file precedence: .ruby-version > .tool-versions > mise.toml > .mise.toml > Gemfile', () => {
    installRuby('rbenv', '3.4.1')
    installRuby('rbenv', '3.4.2')
    installRuby('rbenv', '3.4.3')
    installRuby('rbenv', '3.4.4')
    installRuby('rbenv', '3.4.5')
    const dir = makeProject()

    writeFileSync(join(dir, 'Gemfile'), 'source "https://rubygems.org"\nruby "3.4.5"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.4.5', source: 'Gemfile' })

    writeFileSync(join(dir, '.mise.toml'), '[tools]\nruby = "3.4.4"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.4.4', source: '.mise.toml' })

    writeFileSync(join(dir, 'mise.toml'), '[tools]\nruby = "3.4.3"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.4.3', source: 'mise.toml' })

    writeFileSync(join(dir, '.tool-versions'), 'nodejs 22.0.0\nruby 3.4.2\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.4.2', source: '.tool-versions' })

    writeFileSync(join(dir, '.ruby-version'), '# pinned\n3.4.1 # inline comment\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.4.1', source: '.ruby-version' })
  })

  it('walks up from subdirectories and stops before $HOME', () => {
    installRuby('rbenv', '3.4.10')
    installRuby('rbenv', '3.2.8')
    writeFileSync(join(homeDir, '.tool-versions'), 'ruby 3.2.8\n')
    writeFileSync(join(homeDir, '.ruby-version'), '3.2.8\n')

    const unpinnedSubdir = makeProject('unpinned/nested/deep')
    const unpinned = withProjectRuby(unpinnedSubdir, baseEnv, { systemRubyDirs: [] })
    expect(unpinned.ruby).toBeUndefined()
    expect(unpinned.note).toBeUndefined()
    expect(unpinned.env).toBe(baseEnv)

    const root = makeProject('pinned')
    const nested = join(root, 'packages', 'api')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(root, '.ruby-version'), '3.4.10\n')
    const res = withProjectRuby(nested, baseEnv, { systemRubyDirs: [] })
    expect(res.ruby).toMatchObject({ version: '3.4.10', source: '.ruby-version', manager: 'rbenv' })
  })

  it('parses .tool-versions, mise.toml variants, Gemfile directives, and rejects unsafe inputs', () => {
    installRuby('asdf', '3.4.10')
    installRuby('mise', '3.3.6')
    const dir = makeProject()

    writeFileSync(join(dir, '.tool-versions'), '# comment\nruby system\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, '.tool-versions'), 'ruby ref:v3_4_10\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, '.tool-versions'), 'ruby path:/custom/ruby\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, '.tool-versions'), 'ruby ruby-3.4.10 # comment\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.4.10', manager: 'asdf' })
    rmSync(join(dir, '.tool-versions'))

    writeFileSync(join(dir, 'mise.toml'), '[env]\nruby = "3.4.10"\n[tools]\nnode = "22"\nruby = [\n  "3.3.6",\n  "3.4.10"\n]\n[tasks]\nruby = "3.4.10"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.3.6', manager: 'mise' })

    writeFileSync(join(dir, 'mise.toml'), '[tools]\nnode = "22"\n[[tasks]]\nruby = "3.4.10"\nversion = "3.4.10"\n[[env]]\nruby = "3.4.10"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, 'mise.toml'), '[tools]\nruby = [\n  "3.3.6",\n[[tasks]]\nruby = "3.4.10"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, 'mise.toml'), '[tools]\nruby = { version = "ruby-3.4.10" }\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.4.10', manager: 'asdf' })

    writeFileSync(join(dir, 'mise.toml'), '[tools.ruby]\nversion = "3.3.6"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.3.6', manager: 'mise' })
    rmSync(join(dir, 'mise.toml'))

    writeFileSync(join(dir, 'Gemfile'), '# ruby "3.4.10"\nruby "~> 3.4.0"\nruby ">= 3.3"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, 'Gemfile'), 'ruby "3.3.6", engine: "jruby", engine_version: "9.4.8.0"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, 'Gemfile'), 'ruby("3.3.6", :engine => :truffleruby)\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(join(dir, 'config', 'ruby-ver'), '3.3.6\n')
    writeFileSync(join(dir, 'Gemfile'), 'ruby file: "../outside"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, 'Gemfile'), 'ruby file: "config/missing"\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, 'Gemfile'), 'ruby(file: "config/ruby-ver")\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.3.6', source: 'Gemfile' })

    writeFileSync(join(dir, 'Gemfile'), 'ruby("3.4.10", engine: "ruby", engine_version: "3.4.10")\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ version: '3.4.10', source: 'Gemfile' })
    rmSync(join(dir, 'Gemfile'))

    writeFileSync(join(dir, '.ruby-version'), 'jruby-9.4.0.0\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()

    writeFileSync(join(dir, '.ruby-version'), 'ruby-3.4.10@../evil\n')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toBeUndefined()
  })
})

describe('withProjectRuby manager resolution, partial versions & env building', () => {
  it('resolves ruby- prefix and partial versions using numeric semver order without false prefix matches', () => {
    installRuby('rbenv', '3.4.2')
    installRuby('rbenv', '3.4.10-rc1')
    installRuby('rbenv', '3.4.10')
    installRuby('rbenv', '3.40.0')
    const dir = makeProject()

    writeFileSync(join(dir, '.ruby-version'), 'ruby-3.4\n')
    const res = withProjectRuby(dir, baseEnv, { systemRubyDirs: [] })
    expect(res.ruby).toMatchObject({ version: '3.4.10', requested: '3.4', manager: 'rbenv' })
    expect(res.env.PATH.split(delimiter)[0]).toBe(join(homeDir, '.rbenv', 'versions', '3.4.10', 'bin'))
  })

  it('ignores mise intra-directory alias symlinks so partial versions pick the highest semver and honor manager priority', () => {
    installRuby('mise', '3.4.2')
    const mise3410 = installRuby('mise', '3.4.10')
    const miseInstalls = join(homeDir, '.local', 'share', 'mise', 'installs', 'ruby')
    symlinkSync(join(miseInstalls, '3.4.2'), join(miseInstalls, '3.4'))

    const dir = makeProject()
    writeFileSync(join(dir, '.ruby-version'), '3.4\n')

    const miseRes = withProjectRuby(dir, baseEnv, { systemRubyDirs: [] })
    expect(miseRes.ruby).toMatchObject({ version: '3.4.10', requested: '3.4', manager: 'mise', path: mise3410 })

    const rvm3410 = installRuby('rvm', 'ruby-3.4.10')
    const rvmRes = withProjectRuby(dir, baseEnv, { systemRubyDirs: [] })
    expect(rvmRes.ruby).toMatchObject({ version: '3.4.10', requested: '3.4', manager: 'rvm', path: rvm3410 })
  })

  it('supports chruby installs and prioritizes managers consistently', () => {
    const chrubyPath = installRuby('chruby', 'ruby-3.4.10')
    const dir = makeProject()
    writeFileSync(join(dir, '.ruby-version'), '3.4.10\n')

    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({
      version: '3.4.10',
      manager: 'chruby',
      path: chrubyPath
    })

    const misePath = installRuby('mise', '3.4.10')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ manager: 'mise', path: misePath })

    const asdfPath = installRuby('asdf', '3.4.10')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ manager: 'asdf', path: asdfPath })

    const rbenvPath = installRuby('rbenv', '3.4.10')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ manager: 'rbenv', path: rbenvPath })

    const rvmPath = installRuby('rvm', 'ruby-3.4.10')
    expect(withProjectRuby(dir, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({ manager: 'rvm', path: rvmPath })
  })

  it('sets rvm PATH, gemset, @global, GEM_HOME, GEM_PATH, MY_RUBY_HOME, RUBY_VERSION and strips competing rvm entries', () => {
    installRuby('rvm', 'ruby-3.2.8')
    const ruby34 = installRuby('rvm', 'ruby-3.4.10', { gemsets: ['app', 'inline'] })
    const dir = makeProject()
    writeFileSync(join(dir, '.ruby-version'), 'ruby-3.4.10@inline\n')
    writeFileSync(join(dir, '.ruby-gemset'), 'app\n')

    const rvmBin = join(homeDir, '.rvm', 'bin')
    const envWithDefaultRvm: Record<string, string> = {
      ...baseEnv,
      PATH: [
        join(homeDir, '.rvm', 'gems', 'ruby-3.2.8', 'bin'),
        join(homeDir, '.rvm', 'gems', 'ruby-3.2.8@global', 'bin'),
        join(homeDir, '.rvm', 'rubies', 'ruby-3.2.8', 'bin'),
        rvmBin,
        '/usr/bin'
      ].join(delimiter),
      GEM_HOME: join(homeDir, '.rvm', 'gems', 'ruby-3.2.8'),
      GEM_PATH: `${join(homeDir, '.rvm', 'gems', 'ruby-3.2.8')}:${join(homeDir, '.rvm', 'gems', 'ruby-3.2.8@global')}`,
      MY_RUBY_HOME: join(homeDir, '.rvm', 'rubies', 'ruby-3.2.8'),
      RUBY_VERSION: 'ruby-3.2.8'
    }

    const res = withProjectRuby(dir, envWithDefaultRvm, { systemRubyDirs: [] })
    expect(res.ruby).toMatchObject({ version: '3.4.10', gemset: 'app', manager: 'rvm', path: ruby34 })

    const expectedGemHome = join(homeDir, '.rvm', 'gems', 'ruby-3.4.10@app')
    const expectedGlobal = join(homeDir, '.rvm', 'gems', 'ruby-3.4.10@global')
    expect(res.env.GEM_HOME).toBe(expectedGemHome)
    expect(res.env.GEM_PATH).toBe(`${expectedGemHome}:${expectedGlobal}`)
    expect(res.env.MY_RUBY_HOME).toBe(ruby34)
    expect(res.env.RUBY_VERSION).toBe('ruby-3.4.10')

    const parts = res.env.PATH.split(delimiter)
    expect(parts).toEqual([
      join(expectedGemHome, 'bin'),
      join(expectedGlobal, 'bin'),
      join(ruby34, 'bin'),
      rvmBin,
      '/usr/bin'
    ])
    expect(parts.some((p) => p.includes('3.2.8'))).toBe(false)
    // Original env object was not mutated.
    expect(envWithDefaultRvm.RUBY_VERSION).toBe('ruby-3.2.8')
  })

  it('drops inherited rvm PATH/GEM_* when selecting a non-rvm manager while keeping non-rvm gems and omits gemset', () => {
    installRuby('rvm', 'ruby-3.2.8')
    const rbenv34 = installRuby('rbenv', '3.4.10')
    const dir = makeProject()
    writeFileSync(join(dir, '.ruby-version'), '3.4.10\n')
    writeFileSync(join(dir, '.ruby-gemset'), 'app\n')

    const envWithRvm: Record<string, string> = {
      ...baseEnv,
      PATH: [
        join(homeDir, '.rvm', 'gems', 'ruby-3.2.8', 'bin'),
        join(homeDir, '.rvm', 'rubies', 'ruby-3.2.8', 'bin'),
        join(homeDir, '.rvm', 'bin'),
        '/usr/bin'
      ].join(delimiter),
      GEM_HOME: join(homeDir, '.rvm', 'gems', 'ruby-3.2.8'),
      GEM_PATH: `${join(homeDir, '.rvm', 'gems', 'ruby-3.2.8')}:/custom/gems`,
      MY_RUBY_HOME: join(homeDir, '.rvm', 'rubies', 'ruby-3.2.8'),
      RUBY_VERSION: 'ruby-3.2.8'
    }

    const res = withProjectRuby(dir, envWithRvm, { systemRubyDirs: [] })
    expect(res.ruby).toMatchObject({ version: '3.4.10', manager: 'rbenv', path: rbenv34 })
    expect(res.ruby?.gemset).toBeUndefined()
    expect(res.env.PATH.split(delimiter)).toEqual([
      join(rbenv34, 'bin'),
      join(homeDir, '.rvm', 'bin'),
      '/usr/bin'
    ])
    expect(res.env.GEM_HOME).toBeUndefined()
    expect(res.env.GEM_PATH).toBe('/custom/gems')
    expect(res.env.MY_RUBY_HOME).toBeUndefined()
    expect(res.env.RUBY_VERSION).toBeUndefined()
  })

  it('returns an actionable note and leaves env unchanged when requested Ruby is not installed', () => {
    mkdirSync(join(homeDir, '.rvm', 'rubies'), { recursive: true })
    const dir = makeProject()
    writeFileSync(join(dir, '.ruby-version'), '3.4.10\n')

    const res = withProjectRuby(dir, baseEnv, { systemRubyDirs: [] })
    expect(res.ruby).toBeUndefined()
    expect(res.env).toBe(baseEnv)
    expect(res.note).toBe('Ruby 3.4.10 requested by .ruby-version is not installed (e.g. `rvm install 3.4.10`)')
  })

  it('returns env unchanged without errors for non-Ruby or missing directories', () => {
    const dir = makeProject('js-app')
    writeFileSync(join(dir, 'package.json'), '{}')
    const plain = withProjectRuby(dir, baseEnv, { systemRubyDirs: [] })
    expect(plain.env).toBe(baseEnv)
    expect(plain.ruby).toBeUndefined()
    expect(plain.note).toBeUndefined()

    const missing = withProjectRuby(join(tmpRoot, 'does-not-exist'), baseEnv, { systemRubyDirs: [] })
    expect(missing.env).toBe(baseEnv)
    expect(missing.ruby).toBeUndefined()
    expect(missing.note).toBeUndefined()

    const loopDir = makeProject('eloop')
    const loopFile = join(loopDir, '.ruby-version')
    symlinkSync(loopFile, loopFile)
    const loopRes = withProjectRuby(loopDir, baseEnv, { systemRubyDirs: [] })
    expect(loopRes.env).toBe(baseEnv)
    expect(loopRes.ruby).toBeUndefined()
    expect(loopRes.note).toBeUndefined()

    const nullRes = withProjectRuby(`${dir}\0bad`, baseEnv, { systemRubyDirs: [] })
    expect(nullRes.env).toBe(baseEnv)
    expect(nullRes.ruby).toBeUndefined()
  })

  it('caches resolution and invalidates automatically on version file edits, gemset additions, or new installs', () => {
    installRuby('rbenv', '3.2.8')
    const dir = makeProject()
    const versionFile = join(dir, '.ruby-version')
    writeFileSync(versionFile, '3.2.8\n')

    const first = withProjectRuby(dir, baseEnv, { systemRubyDirs: [] })
    expect(first.ruby?.version).toBe('3.2.8')

    // Cache hit with different incoming PATH returns transformed PATH.
    const second = withProjectRuby(dir, { ...baseEnv, PATH: '/custom/bin' }, { systemRubyDirs: [] })
    expect(second.ruby?.version).toBe('3.2.8')
    expect(second.env.PATH.split(delimiter)).toEqual([
      join(homeDir, '.rbenv', 'versions', '3.2.8', 'bin'),
      '/custom/bin'
    ])

    // Edit .ruby-version to an uninstalled version (bump mtime explicitly for coarse filesystems).
    writeFileSync(versionFile, '3.4.10\n')
    const bump = new Date(Date.now() + 2000)
    utimesSync(versionFile, bump, bump)

    const third = withProjectRuby(dir, baseEnv, { systemRubyDirs: [] })
    expect(third.ruby).toBeUndefined()
    expect(third.note).toContain('3.4.10')

    // Install 3.4.10 and confirm cache invalidates and picks it up.
    installRuby('rbenv', '3.4.10')
    const fourth = withProjectRuby(dir, baseEnv, { systemRubyDirs: [] })
    expect(fourth.ruby?.version).toBe('3.4.10')
  })

  it('does not match installed prerelease when a 3-part version is pinned', () => {
    installRuby('rbenv', '3.4.10-rc1')
    installRuby('rbenv', '3.4.10-preview1')
    const dir = makeProject()
    writeFileSync(join(dir, '.ruby-version'), '3.4.10\n')

    const res = withProjectRuby(dir, baseEnv, { systemRubyDirs: [] })
    expect(res.ruby).toBeUndefined()
    expect(res.env).toBe(baseEnv)
    expect(res.note).toBe('Ruby 3.4.10 requested by .ruby-version is not installed (e.g. `rbenv install 3.4.10`)')
  })

  it('stops discovery on explicit unsupported or system pin and does not fall back to parent directory', () => {
    installRuby('rbenv', '3.4.10')
    const root = makeProject('root-repo')
    writeFileSync(join(root, '.ruby-version'), '3.4.10\n')

    // Child with .ruby-version = system
    const child1 = join(root, 'child1')
    mkdirSync(child1, { recursive: true })
    writeFileSync(join(child1, '.ruby-version'), 'system\n')
    const res1 = withProjectRuby(child1, baseEnv, { systemRubyDirs: [] })
    expect(res1.ruby).toBeUndefined()
    expect(res1.note).toBeUndefined()
    expect(res1.env).toBe(baseEnv)

    // Child with .ruby-version = jruby-9.4.8.0
    const child2 = join(root, 'child2')
    mkdirSync(child2, { recursive: true })
    writeFileSync(join(child2, '.ruby-version'), 'jruby-9.4.8.0\n')
    const res2 = withProjectRuby(child2, baseEnv, { systemRubyDirs: [] })
    expect(res2.ruby).toBeUndefined()
    expect(res2.note).toBeUndefined()
    expect(res2.env).toBe(baseEnv)

    // Child with .tool-versions = ruby system
    const child3 = join(root, 'child3')
    mkdirSync(child3, { recursive: true })
    writeFileSync(join(child3, '.tool-versions'), 'ruby system\n')
    const res3 = withProjectRuby(child3, baseEnv, { systemRubyDirs: [] })
    expect(res3.ruby).toBeUndefined()
    expect(res3.note).toBeUndefined()
    expect(res3.env).toBe(baseEnv)

    // Child with Gemfile = engine: "jruby"
    const child4 = join(root, 'child4')
    mkdirSync(child4, { recursive: true })
    writeFileSync(join(child4, 'Gemfile'), 'ruby "3.4.10", engine: "jruby", engine_version: "9.4.8.0"\n')
    const res4 = withProjectRuby(child4, baseEnv, { systemRubyDirs: [] })
    expect(res4.ruby).toBeUndefined()
    expect(res4.note).toBeUndefined()
    expect(res4.env).toBe(baseEnv)

    // Child with .ruby-version = system and child Gemfile = ruby "3.4.10"
    const child5 = join(root, 'child5')
    mkdirSync(child5, { recursive: true })
    writeFileSync(join(child5, '.ruby-version'), 'system\n')
    writeFileSync(join(child5, 'Gemfile'), 'ruby "3.4.10"\n')
    const res5 = withProjectRuby(child5, baseEnv, { systemRubyDirs: [] })
    expect(res5.ruby).toBeUndefined()
    expect(res5.note).toBeUndefined()
    expect(res5.env).toBe(baseEnv)

    // Child with Gemfile `ruby file:` pointing to an in-dir file containing `system` halts and watches target
    const child6 = join(root, 'child6')
    mkdirSync(join(child6, 'config'), { recursive: true })
    const inDirTarget = join(child6, 'config', 'ruby-ver')
    writeFileSync(inDirTarget, 'system\n')
    writeFileSync(join(child6, 'Gemfile'), 'ruby file: "config/ruby-ver"\n')
    const res6 = withProjectRuby(child6, baseEnv, { systemRubyDirs: [] })
    expect(res6.ruby).toBeUndefined()
    expect(res6.note).toBeUndefined()
    expect(res6.env).toBe(baseEnv)

    // Editing the watched in-dir target file invalidates the cache and selects the updated Ruby
    writeFileSync(inDirTarget, '3.4.10\n')
    const bump = new Date(Date.now() + 2000)
    utimesSync(inDirTarget, bump, bump)
    const res6Updated = withProjectRuby(child6, baseEnv, { systemRubyDirs: [] })
    expect(res6Updated.ruby).toMatchObject({ version: '3.4.10', source: 'Gemfile', manager: 'rbenv' })
  })

  it('continues parent-directory traversal when child Gemfile uses unresolved ruby file:, range constraints, or dynamic expressions', () => {
    installRuby('rbenv', '3.4.10')
    const root = makeProject('monorepo')
    writeFileSync(join(root, '.ruby-version'), '3.4.10\n')

    const childFileParent = join(root, 'pkg-file-parent')
    mkdirSync(childFileParent, { recursive: true })
    writeFileSync(join(childFileParent, 'Gemfile'), 'ruby file: "../.ruby-version"\n')
    expect(withProjectRuby(childFileParent, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({
      version: '3.4.10',
      source: '.ruby-version',
      manager: 'rbenv'
    })

    const childRange = join(root, 'pkg-range')
    mkdirSync(childRange, { recursive: true })
    writeFileSync(join(childRange, 'Gemfile'), 'ruby ">= 3.2"\n')
    expect(withProjectRuby(childRange, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({
      version: '3.4.10',
      source: '.ruby-version',
      manager: 'rbenv'
    })

    const childPessimistic = join(root, 'pkg-pessimistic')
    mkdirSync(childPessimistic, { recursive: true })
    writeFileSync(join(childPessimistic, 'Gemfile'), 'ruby "~> 3.4.0"\n')
    expect(withProjectRuby(childPessimistic, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({
      version: '3.4.10',
      source: '.ruby-version',
      manager: 'rbenv'
    })

    const childMissingFile = join(root, 'pkg-missing-file')
    mkdirSync(childMissingFile, { recursive: true })
    writeFileSync(join(childMissingFile, 'Gemfile'), 'ruby file: "config/missing-ruby-version"\n')
    expect(withProjectRuby(childMissingFile, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({
      version: '3.4.10',
      source: '.ruby-version',
      manager: 'rbenv'
    })

    const childDynamic = join(root, 'pkg-dynamic')
    mkdirSync(childDynamic, { recursive: true })
    writeFileSync(join(childDynamic, 'Gemfile'), 'ruby File.read(".ruby-version").strip\n')
    expect(withProjectRuby(childDynamic, baseEnv, { systemRubyDirs: [] }).ruby).toMatchObject({
      version: '3.4.10',
      source: '.ruby-version',
      manager: 'rbenv'
    })
  })
})
