/** Syntactic policy only. A verified process sandbox is still required. */
export interface GuardContext {
  roots: string[]
  repos: string[]
  forbiddenRoots: string[]
  uncoveredPaths: string[]
  allowGitCommit: boolean
  looseSnapshot: boolean
  /** System temp directories (/tmp, $TMPDIR under /var/folders) writable without checkpoint coverage.
   * Filled by prepareGuard; the roots themselves and their ancestors are never write targets. */
  tempRoots?: string[]
}

/** aIDE keeps private run data (checkpoints, guard contexts, settings, MCP configs) in
 * `aide-*` entries directly below the system temp dirs; only the shared npm cache is agent-writable. */
export const AIDE_TEMP_PREFIX = 'aide-'
export const AIDE_SHARED_TEMP_DIRS: readonly string[] = Object.freeze(['aide-npm-cache'])
export function isAidePrivateTempName(name: string): boolean {
  return name.startsWith(AIDE_TEMP_PREFIX) && !AIDE_SHARED_TEMP_DIRS.includes(name)
}

export type GuardVerdict = { allow: true } | { allow: false; reason: string }
export const REGENERABLE_DIRS: readonly string[] = Object.freeze([
  'node_modules', 'dist', 'build', 'out', '.next', '.turbo', '.cache', 'coverage',
  'target', '.pytest_cache', '__pycache__'
])

const GIT_DENY = ['push', 'merge', 'rebase', 'cherry-pick', 'revert', 'reset', 'clean',
  'checkout', 'restore', 'update-ref', 'reflog', 'gc', 'prune', 'filter-repo', 'filter-branch', 'remote']
const SYSTEM_DENY = ['sudo', 'doas', 'kill', 'pkill', 'killall', 'launchctl', 'systemctl',
  'reboot', 'shutdown', 'halt', 'mount', 'umount', 'mkfs', 'dd', 'diskutil', 'fdisk']
const HIDDEN = ['eval', 'exec', 'source', '.', 'sh', 'bash', 'zsh', 'fish', 'dash',
  'powershell', 'pwsh', 'cmd', 'xargs', 'parallel', 'watch', 'nohup', 'setsid', 'timeout',
  'nice', 'chroot', 'nsenter', 'su', 'osascript', 'envsubst']
const REMOTE = ['ssh', 'scp', 'sftp', 'rsync']
const CLOUD = ['aws', 'gcloud', 'az', 'doctl', 'hcloud', 'heroku']
const DB = ['psql', 'mysql', 'mariadb', 'sqlite3', 'mongosh', 'mongo', 'redis-cli', 'sqlcmd']
const INTERPRETERS = /^(node|nodejs|python[\d.]*|ruby|perl|php|lua|deno|bun)$/
type PmName = 'npm' | 'npx' | 'pnpm' | 'yarn'
interface PmOptionSpec {
  flags: readonly string[]
  safeFlags: readonly string[]
  dirOptions: readonly string[]
  valueOptions: readonly string[]
  enumValues?: Readonly<Record<string, readonly string[]>>
}
const NPM_LOGLEVELS = ['silent', 'error', 'warn', 'notice', 'http', 'info', 'verbose', 'silly'] as const
const PNPM_LOGLEVELS = ['debug', 'info', 'warn', 'error', 'silent', 'notice', 'http', 'timing', 'verbose', 'silly'] as const
const PNPM_REPORTERS = ['default', 'append-only', 'ndjson', 'silent'] as const
const NPM_PM_OPTIONS: PmOptionSpec = {
  flags: ['-s', '--silent', '-q', '--quiet', '--if-present', '--workspaces', '--include-workspace-root', '--offline', '--prefer-offline', '--ignore-scripts'],
  safeFlags: ['-s', '--silent', '-q', '--quiet', '--offline', '--prefer-offline', '--ignore-scripts'],
  dirOptions: ['-C', '--prefix'],
  valueOptions: ['-C', '--prefix', '--loglevel', '-w', '--workspace'],
  enumValues: { '--loglevel': NPM_LOGLEVELS }
}
const PM_OPTIONS: Record<PmName, PmOptionSpec> = {
  npm: NPM_PM_OPTIONS,
  npx: NPM_PM_OPTIONS,
  pnpm: {
    flags: ['-s', '--silent', '-q', '--quiet', '--if-present', '-r', '--recursive', '-w', '--workspace-root',
      '--include-workspace-root', '--stream', '--parallel', '--aggregate-output', '--no-bail', '--sequential',
      '--frozen-lockfile', '--offline', '--prefer-offline', '--ignore-scripts'],
    safeFlags: ['-s', '--silent', '-q', '--quiet', '--frozen-lockfile', '--offline', '--prefer-offline', '--ignore-scripts'],
    dirOptions: ['-C', '--dir', '--prefix'],
    valueOptions: ['-C', '--dir', '--prefix', '--reporter', '--loglevel', '--filter', '-F'],
    enumValues: { '--reporter': PNPM_REPORTERS, '--loglevel': PNPM_LOGLEVELS }
  },
  yarn: {
    flags: ['-s', '--silent', '--frozen-lockfile', '--offline', '--prefer-offline', '--ignore-scripts'],
    safeFlags: ['-s', '--silent', '--frozen-lockfile', '--offline', '--prefer-offline', '--ignore-scripts'],
    dirOptions: ['--cwd'],
    valueOptions: ['--cwd']
  }
}
// Shorthand scripts on pnpm/yarn can fall back to node_modules/.bin or $PATH if missing from package.json.
const PM_SAFE_SHORTHAND = ['test', 't', 'build', 'lint', 'typecheck', 'check', 'dev', 'start', 'stop', 'restart']

// Coarse native rules supplement the hook; they do not replace syntax/path checks.
export const CLAUDE_DENY_RULES: readonly string[] = Object.freeze([
  ...GIT_DENY.map((v) => `Bash(git ${v}:*)`),
  ...[...SYSTEM_DENY, ...HIDDEN, ...REMOTE, ...CLOUD].map((v) => `Bash(${v}:*)`),
  'Bash(git stash drop:*)', 'Bash(git stash clear:*)', 'Bash(git branch -D:*)',
  'Bash(git branch -d:*)', 'Bash(git tag -d:*)', 'Bash(npm publish:*)',
  'Bash(pnpm publish:*)', 'Bash(yarn publish:*)', 'Bash(docker push:*)',
  'Bash(kamal deploy:*)', 'Bash(vercel:*)', 'Bash(netlify deploy:*)',
  'Bash(fly deploy:*)', 'Bash(fly destroy:*)', 'Bash(eas submit:*)', 'Bash(eas update:*)',
  'Bash(terraform apply:*)', 'Bash(terraform destroy:*)', 'Bash(terraform import:*)',
  'Bash(pulumi up:*)', 'Bash(pulumi destroy:*)', 'Bash(helm install:*)',
  'Bash(helm upgrade:*)', 'Bash(helm uninstall:*)'
])

export function codexRules(ctx: Pick<GuardContext, 'allowGitCommit'>): string {
  const prefixes = [
    ...GIT_DENY.map((v) => ['git', v]),
    ...[...SYSTEM_DENY, ...HIDDEN, ...REMOTE, ...CLOUD, ...DB].map((v) => [v]),
    ...['npm', 'pnpm', 'yarn'].map((v) => [v, 'publish']),
    ['git', 'stash', ['drop', 'clear']], ['git', 'branch', ['-d', '-D', '-f', '-m', '-M']],
    ['git', 'tag', ['-d', '-f']], ['git', 'worktree', ['remove', 'prune']],
    ['docker', 'push'], ['kamal', 'deploy'], ['vercel'], ['netlify', 'deploy'],
    ['fly', ['deploy', 'destroy']], ['eas', ['submit', 'update']],
    ['terraform', ['apply', 'destroy', 'import']], ['pulumi', ['up', 'destroy']],
    ['helm', ['install', 'upgrade', 'uninstall']]
  ]
  if (!ctx.allowGitCommit) prefixes.push(['git', 'commit'])
  return '# Supplemental deny rules; provider compatibility requires execution tests.\n' +
    prefixes.map((pattern) => `prefix_rule(pattern=${JSON.stringify(pattern)}, decision="forbidden")`).join('\n') + '\n'
}

export const deny = (reason: string): { allow: false; reason: string } => ({
  allow: false, reason: `${reason}. Use aide_agent.request_approval.`
})

interface Token { value: string; operator: boolean }
export interface CommandPath { path: string; cwd: string; kind: 'write' | 'write-directory' | 'delete' | 'read' | 'cwd' }
export type CommandAnalysis = { allow: true; paths: CommandPath[] } | { allow: false; reason: string }

/** Literal shell subset. Expansion, heredocs, functions and nested interpreters fail closed. */
function tokenize(command: string): Token[] {
  if (command.length > 64 * 1024 || /[\0\r]/.test(command)) throw Error('Invalid or oversized command')
  const tokens: Token[] = []
  let value = '', started = false, quote = ''
  const flush = () => { if (started) tokens.push({ value, operator: false }); value = ''; started = false }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote === "'") {
      if (c === "'") quote = ''; else value += c
      continue
    }
    if (c === '\\') {
      const next = command[++i]
      if (next === undefined) throw Error('Incomplete escape')
      if (next !== '\n') {
        // Inside double quotes, backslash only escapes these characters.
        if (quote && !['$', '`', '"', '\\'].includes(next)) value += '\\'
        value += next; started = true
      }
      continue
    }
    if (c === '$' || c === '`') throw Error('Shell expansion cannot be verified')
    if (quote) { if (c === '"') quote = ''; else value += c; continue }
    if (c === "'" || c === '"') { quote = c; started = true; continue }
    if ('(){}!*?[]~'.includes(c)) throw Error('Dynamic shell syntax cannot be verified')
    if (c === '#' && !started) {
      while (i < command.length && command[i] !== '\n') i++
      flush()
      if (i < command.length) tokens.push({ value: '\n', operator: true })
      continue
    }
    if (c === ' ' || c === '\t') { flush(); continue }
    if (';\n&|<>'.includes(c)) {
      // File descriptor prefixes are part of the operator, not a command argument.
      let op = (c === '>' || c === '<') && /^\d+$/.test(value) ? value : ''
      if (op) { value = ''; started = false }
      flush(); op += c
      if (command[i + 1] === c || ((c === '<' || c === '>') && command[i + 1] === '&')) op += command[++i]
      if (op === '&' || op.includes('<<') || op === ';;') throw Error('Unsupported shell control or redirection')
      tokens.push({ value: op, operator: true }); continue
    }
    value += c; started = true
  }
  if (quote) throw Error('Unclosed shell quote')
  flush()
  return tokens
}

// POSIX lexical resolution deliberately has no filesystem dependency.
export function lexicalPath(path: string, cwd: string): string {
  const parts: string[] = []
  for (const part of (path.startsWith('/') ? path : `${cwd}/${path}`).split('/')) {
    if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part)
  }
  return '/' + parts.join('/')
}
const within = (root: string, path: string) => path === root || path.startsWith(root === '/' ? '/' : root + '/')

/** First path segment directly below a temp root, or '' when the path is not strictly inside it. */
const tempEntry = (root: string, path: string) =>
  path !== root && within(root, path) ? path.slice(root === '/' ? 1 : root.length + 1).split('/')[0] : ''

/** Outside the project, only scratch paths strictly inside a system temp root may change. */
function lexicalTempCheck(path: string, target: CommandPath, ctx: GuardContext): void {
  const temps = (ctx.tempRoots ?? []).map((r) => lexicalPath(r, target.cwd))
  // A working directory may be a temp root itself; every target below it is checked separately.
  const inTemp = temps.some((r) => target.kind === 'cwd' ? within(r, path) : path !== r && within(r, path))
  if (!inTemp) throw Error('Write outside guarded roots')
  if (target.kind !== 'cwd') {
    if (temps.some((r) => within(path, r))) throw Error('Cannot replace a system temp directory')
    if ([...ctx.roots, ...ctx.repos].some((r) => within(path, lexicalPath(r, target.cwd)))) throw Error('Cannot replace a guarded root')
  }
  if (temps.some((r) => isAidePrivateTempName(tempEntry(r, path)))) throw Error('aIDE private temp data')
}

function lexicalCheck(target: CommandPath, ctx: GuardContext): void {
  const path = lexicalPath(target.path, target.cwd)
  if (target.kind === 'read') {
    if (ctx.forbiddenRoots.some((r) => within(lexicalPath(r, target.cwd), path))) throw Error('Private run path')
    return
  }
  const inProject = ctx.roots.some((r) => within(lexicalPath(r, target.cwd), path))
  if (!inProject) lexicalTempCheck(path, target, ctx)
  if (path.split('/').includes('.git')) throw Error('Git metadata is private')
  if ([...ctx.forbiddenRoots, ...ctx.uncoveredPaths].some((r) => {
    const boundary = lexicalPath(r, target.cwd)
    return within(boundary, path) || (target.kind !== 'cwd' && within(path, boundary))
  })) throw Error('Private or uncovered write path')
  if (target.kind === 'cwd') return
  // System temp files are scratch data: no checkpoint coverage exists or is needed.
  if (!inProject) return
  const regenerable = target.kind === 'delete' && path.split('/').some((p) => REGENERABLE_DIRS.includes(p))
  if (!regenerable && !ctx.looseSnapshot && !ctx.repos.some((r) => within(lexicalPath(r, target.cwd), path))) {
    throw Error('Path has no snapshot coverage')
  }
}

function unwrap(words: string[]): string[] {
  let i = 0
  if (words[0] === 'env' || words[0] === '/usr/bin/env') {
    i++
    if (words[i] === '-i' || words[i] === '--ignore-environment') i++
    if (words[i] === '--') i++
  }
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? '')) {
    if (/^(PATH|[A-Z_]*PATH|GIT_[A-Z_]+|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|NODE_OPTIONS|LD_[A-Z_]+|DYLD_[A-Z_]+|PERL[A-Z_]*|RUBY[A-Z_]*)=/.test(words[i]) ||
        /^(?:npm_config_|pnpm_|yarn_)/i.test(words[i])) {
      throw Error('Execution-changing environment prefix')
    }
    i++
  }
  if (words[i] === 'command') { i++; if (words[i] === '--') i++ }
  if (!words[i] || words[i].startsWith('-')) throw Error('Unverifiable command prefix')
  return words.slice(i)
}

function inspect(words: string[], cwd: string, ctx: GuardContext, paths: CommandPath[]): string {
  words = unwrap(words)
  const initialCwd = cwd, executable = words[0]
  if (executable.includes('/') && !/^\/(usr\/bin|bin)\/[^/]+$/.test(executable)) throw Error('Unverified executable path')
  const name = executable.slice(executable.lastIndexOf('/') + 1)
  const args = words.slice(1), lower = args.map((a) => a.toLowerCase())
  const has = (...values: string[]) => lower.some((a) => values.includes(a))
  const add = (path: string, kind: CommandPath['kind'] = 'write') => {
    if (!path || path === '-') throw Error('Unverifiable write target')
    paths.push({ path, cwd, kind })
  }
  if (SYSTEM_DENY.includes(name) || HIDDEN.includes(name) || REMOTE.includes(name) || CLOUD.includes(name)) throw Error('System, remote or hidden execution')
  if (INTERPRETERS.test(name) && !(args.length === 1 && ['--version', '-v', '-V'].includes(args[0]))) throw Error('Interpreter execution cannot be verified')
  if (name === 'cd') {
    if (args.length !== 1 || args[0].startsWith('-')) throw Error('Unverifiable working directory')
    add(args[0], 'cwd'); return lexicalPath(args[0], cwd)
  }
  if (name === 'printf') {
    const format = args[0] === '--' ? args[1] : args[0]
    if (format === undefined || (args[0] !== '--' && format.startsWith('-'))) throw Error('Unverified printf option or shell variable assignment')
    // %n also assigns a shell variable. Accept only output conversions, preserving %% literals.
    for (let i = 0; i < format.length; i++) {
      if (format[i] !== '%') continue
      const conversion = /^%(?:%|[-+ #0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?[sbcdiouxXfeEgGaAq])/.exec(format.slice(i))
      if (!conversion) throw Error('Unverified or state-changing printf conversion')
      i += conversion[0].length - 1
    }
  }
  if (name === 'git') {
    let i = 0
    for (; i < args.length && args[i].startsWith('-'); i++) {
      const option = args[i]
      if (option === '-C') { if (!args[++i]) throw Error('Missing git directory'); cwd = args[i].startsWith('/') ? args[i] : `${cwd}/${args[i]}`; add(cwd, 'cwd') }
      else if (option === '-c' || option.startsWith('-c')) {
        const config = option === '-c' ? args[++i] : option.slice(2)
        if (!/^(color\.[\w.-]+|core\.quotepath)=(true|false|always|never|auto)$/i.test(config ?? '')) throw Error('Unverified git configuration')
      } else if (!['--no-pager', '--no-optional-locks', '--literal-pathspecs'].includes(option)) throw Error('Unverified git prefix')
    }
    const sub = args[i], rest = args.slice(i + 1)
    if (GIT_DENY.includes(sub)) throw Error('Git history or remote mutation')
    if (sub === 'commit') {
      if (!ctx.allowGitCommit) throw Error('Git commit requires approval')
      // Git abbreviates long options. Unknown spellings must not become --amend, --no-verify, etc.
      for (let j = 0; j < rest.length; j++) {
        const arg = rest[j]
        if (arg === '--') { rest.slice(j + 1).forEach((p) => add(p, 'read')); break }
        if (['-m', '--message', '-F', '--file'].includes(arg)) {
          const value = rest[++j]
          if (value === undefined) throw Error('Missing git commit option value')
          if (arg === '-F' || arg === '--file') add(value, 'read')
        } else if (/^--message=/.test(arg) || /^-m.+/.test(arg)) continue
        else if (arg.startsWith('--file=')) add(arg.slice(7), 'read')
        else if (['-a', '--all', '-s', '--signoff', '-q', '--quiet', '-v', '--verbose',
          '--allow-empty', '--allow-empty-message', '--no-edit', '--dry-run', '--no-gpg-sign'].includes(arg)) continue
        else if (arg.startsWith('-')) throw Error('Unverified git commit option requires approval')
        else add(arg, 'read')
      }
    } else if (sub === 'branch' || sub === 'tag') {
      if (rest.length && !rest.every((a) => ['--list', '-l', '-a', '-r', '--show-current', '--contains', '--merged', '--no-merged', '--no-contains'].includes(a))) throw Error('Branch or tag mutation')
    } else if (sub === 'stash' || sub === 'worktree') {
      if (!['list', 'show'].includes(rest[0])) throw Error('Stash or worktree mutation')
    } else if (sub === 'config') {
      if (!['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(rest[0])) throw Error('Git configuration mutation')
    } else if (!['status', 'diff', 'log', 'show', 'ls-files', 'ls-tree', 'rev-parse', 'grep', 'check-ignore', 'describe', 'shortlog', 'blame'].includes(sub)) {
      throw Error('Unverified git subcommand or alias')
    }
    if (rest.some((a) => /^--(output|ext-diff|textconv|exec|upload-pack|receive-pack)(=|$)/.test(a))) throw Error('Git output or execution override')
    if (sub === 'grep') {
      for (const arg of rest) {
        if (arg === '--') break
        const option = arg.split('=', 1)[0].replace(/^--no-/, '--')
        if (/^-[^-]*O/.test(arg) || (option.length > 2 && '--open-files-in-pager'.startsWith(option))) {
          throw Error('Git grep pager can execute a shell command')
        }
      }
    }
    for (const arg of rest) if (arg.startsWith('/') || arg.startsWith('./') || arg.startsWith('../')) add(arg, 'read')
    return initialCwd
  }
  // Any package.json script may run via explicit `npm run` / `pnpm run`. Bodies are not inspected (this guard
  // is lexical), so they rely on the process sandbox; shorthand commands that can fall back to binaries on PATH or
  // node_modules/.bin are restricted to a small safe allowlist, and remote/irreversible names require approval.
  if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'npx') {
    const pm = PM_OPTIONS[name]
    const ddIndex = args.indexOf('--')
    const beforeDd = ddIndex < 0 ? args : args.slice(0, ddIndex)
    if (has('publish', 'unpublish', 'deploy', 'release', 'remove', 'uninstall') ||
        beforeDd.some((a) => /^-[^-]*g/.test(a) || /^--(?:global|location)(?:=|$)/i.test(a))) {
      throw Error('Package publication or global/system mutation')
    }
    let i = 0, directory = cwd, retargeted = false, dirChanged = false
    const workspaceTargets: string[] = []
    const parseOption = (index: number, allowExecNo = false): number => {
      const arg = args[index], equals = arg.indexOf('='), option = equals < 0 ? arg : arg.slice(0, equals)
      const takesValue = pm.valueOptions.includes(option)
      if (equals < 0 && !takesValue && (pm.flags.includes(option) || (allowExecNo && option === '--no'))) {
        if (!pm.safeFlags.includes(option) && !(allowExecNo && option === '--no')) retargeted = true
        return index + 1
      }
      if (!takesValue || (equals >= 0 && !option.startsWith('--'))) throw Error('Unverified package manager option')
      const value = equals < 0 ? args[index + 1] : arg.slice(equals + 1)
      if (!value || value.startsWith('-')) throw Error('Missing package manager option value')
      const allowedValues = pm.enumValues?.[option]
      if (allowedValues && !allowedValues.includes(value)) throw Error('Unverified package manager option value')
      if (pm.dirOptions.includes(option)) {
        add(value, 'cwd'); directory = lexicalPath(value, cwd); dirChanged = true
      } else if (!allowedValues) {
        if (option === '-w' || option === '--workspace') workspaceTargets.push(value)
        retargeted = true
      }
      return equals < 0 ? index + 2 : index + 1
    }
    const skipOptions = (allowExecNo = false) => {
      while (args[i]?.startsWith('-') && args[i] !== '--') i = parseOption(i, allowExecNo)
    }
    const inspectExec = (isNpmExec: boolean, allowDirChange: boolean) => {
      if (isNpmExec) skipOptions(true)
      // Workspace selectors and non-cwd-changing directory flags cannot be verified lexically for exec/dlx.
      if (retargeted || (dirChanged && !allowDirChange)) throw Error('Unverified package execution directory')
      const sawSeparator = args[i] === '--'
      if (sawSeparator) i++
      const nested = args.slice(i)
      // Without a leading `--`, npm parses flags (including abbreviated/single-dash spellings) and strips any later `--`.
      if (isNpmExec && !sawSeparator && nested.some((a) => a.startsWith('-'))) {
        throw Error('Unverified package execution option')
      }
      inspect(nested, allowDirChange ? directory : cwd, ctx, paths)
      return cwd
    }
    if (name === 'npx') return inspectExec(true, false)
    if (!(args.length === 1 && ['--version', '-v'].includes(args[0]))) {
      skipOptions()
      let script = args[i]
      if (script === 'exec' || (name !== 'npm' && script === 'dlx')) {
        i++
        return inspectExec(name === 'npm', name === 'pnpm' && script === 'exec')
      }
      const explicit = script === 'run' || script === 'run-script'
      if (explicit) { i++; skipOptions(); script = args[i] }
      const listsScripts = explicit && script === undefined
      const bareInstall = name === 'yarn' && script === undefined
      const isInstall = !explicit && (name === 'yarn' ? script === 'install' : ['install', 'i', 'ci'].includes(script))
      if (isInstall) {
        for (let j = i + 1; j < args.length; ) {
          if (!args[j].startsWith('-') || args[j] === '--') throw Error('Package installation cannot accept positional arguments')
          j = parseOption(j)
        }
      } else if (!listsScripts && !bareInstall) {
        if (!/^[A-Za-z0-9][\w:.@/+-]*$/.test(script ?? '')) throw Error('Unverified package script')
        // Only `npm run` and `pnpm run` never fall back to binaries on PATH or node_modules/.bin.
        const allowArbitraryScript = explicit && name !== 'yarn'
        const allowedShorthand = name === 'npm' ? ['test', 't', 'start', 'stop', 'restart'].includes(script) : PM_SAFE_SHORTHAND.includes(script)
        if (!allowArbitraryScript && !allowedShorthand) throw Error('Unverified package script')
        if (/(deploy|publish|release|upload|submit|push|destroy|migrat|seed|rollback|ship)/i.test(script)) {
          throw Error('Package script may deploy, publish or mutate remote state')
        }
        // npm and yarn parse global flags anywhere before `--`; pnpm parses flags after `restart`.
        if (name === 'npm' || name === 'yarn' || (name === 'pnpm' && !explicit && script === 'restart')) {
          for (let j = i + 1; j < args.length && args[j] !== '--'; ) {
            if (args[j].startsWith('-')) j = parseOption(j)
            else j++
          }
        }
      }
      for (const ws of workspaceTargets) {
        add(ws, 'cwd')
        if (directory !== cwd) paths.push({ path: ws, cwd: directory, kind: 'cwd' })
      }
    }
  }
  if (['vercel', 'kamal', 'netlify', 'fly', 'flyctl', 'eas', 'terraform', 'pulumi', 'helm', 'kubectl', 'docker', 'podman'].includes(name)) {
    const readOnly: Record<string, string[]> = {
      vercel: [], kamal: [], netlify: [], fly: ['status', 'logs'], flyctl: ['status', 'logs'], eas: [],
      terraform: ['version', 'validate', 'fmt', 'plan'], pulumi: ['version', 'preview'],
      helm: ['list', 'status', 'get', 'show', 'version'], kubectl: ['get', 'describe', 'logs', 'version'],
      docker: ['ps', 'images', 'inspect', 'logs', 'version', 'build'], podman: ['ps', 'images', 'inspect', 'logs', 'version', 'build']
    }
    if (!readOnly[name].includes(args[0])) throw Error('Deployment or infrastructure mutation')
    if ((name === 'docker' || name === 'podman') && args[0] === 'build') {
      // Export/cache exporters can publish to registries or select hidden local write targets.
      // Keep only verified local build options; this also rejects -o, --push and --cache-to.
      for (let i = 1; i < args.length; i++) {
        const arg = args[i], option = arg.split('=', 1)[0]
        if (arg === '--') break
        if (!arg.startsWith('-')) continue
        if (['--no-cache', '--pull', '--quiet'].includes(option)) {
          if (arg.includes('=') && !['true', 'false'].includes(arg.slice(arg.indexOf('=') + 1))) throw Error('Invalid build flag value')
        } else if (arg === '-q' || /^-[tf].+/.test(arg)) {
          if (arg.startsWith('-f')) add(arg.slice(2), 'read')
        } else if (['-t', '--tag', '-f', '--file', '--build-arg', '--target', '--platform', '--progress', '--label'].includes(option)) {
          const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++i]
          if (!value || value.startsWith('-')) throw Error('Missing or unverified build option value')
          if (option === '-f' || option === '--file') add(value, 'read')
        } else throw Error('Build publication, export or unverified option requires approval')
      }
    }
  }
  if (name === 'gh') {
    if (!['pr', 'issue', 'repo', 'run', 'release'].includes(args[0]) || !['view', 'list', 'status', 'diff', 'checks'].includes(args[1])) throw Error('External service mutation')
  }
  if (name === 'curl') {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-o' || args[i] === '--output') add(args[++i])
      else if (args[i].startsWith('--output=')) add(args[i].slice(9))
      else if (/^-[qsSfLIiv]+$/.test(args[i]) || ['--disable', '--silent', '--show-error', '--fail', '--location', '--head', '--include', '--verbose'].includes(args[i])) continue
      else if (['--max-time', '--connect-timeout', '--retry'].includes(args[i])) {
        if (!/^\d+(\.\d+)?$/.test(args[++i] ?? '')) throw Error('Invalid curl option value')
      } else if (!/^https?:\/\//.test(args[i])) throw Error('HTTP mutation or unverified curl option/output')
    }
  }
  if (name === 'wget') {
    if (args.some((a) => /^--(post|method|body|config|execute|use-askpass)/.test(a) || /^-[^-]*[ei]/.test(a))) throw Error('HTTP mutation or unverified wget configuration')
    // wget writes by default, with a target inferred from the response.
    throw Error('Unverified wget output; use curl with an explicit output path')
  }
  if (DB.includes(name)) {
    // SQL clients have includes, shell escapes, startup files and stored procedures.
    if (!(args.length === 1 && ['--version', '-V'].includes(args[0]))) throw Error('SQL execution, including INSERT, requires approval')
  }
  if (['prisma', 'drizzle-kit', 'knex', 'sequelize', 'alembic', 'diesel', 'rails', 'rake', 'flyway', 'liquibase'].includes(name)) throw Error('Database migration or script execution')
  if (name === 'find' && args.some((a) => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls'].includes(a))) throw Error('Find mutation or hidden execution')
  if (['sed', 'awk', 'gawk', 'make', 'just', 'task'].includes(name)) throw Error('Script execution or output cannot be verified')
  if (['rm', 'rmdir', 'unlink', 'shred', 'trash', 'truncate', 'chmod', 'chown', 'chgrp', 'touch', 'mkdir', 'tee'].includes(name)) {
    const targets: string[] = []
    let literal = false, modeSeen = !['chmod', 'chown', 'chgrp'].includes(name)
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (!literal && arg === '--') { literal = true; continue }
      if (!literal && arg.startsWith('-')) {
        if ((name === 'truncate' && ['-s', '--size'].includes(arg)) || (name === 'shred' && ['-n', '--iterations', '-s', '--size'].includes(arg))) {
          if (!args[++i] || !/^[+\-]?\d+[a-zA-Z]*$/.test(args[i])) throw Error('Invalid destructive option value')
        } else if (!/^-[rfRvfpvuzac]+$/.test(arg) && !['--recursive', '--force', '--verbose', '--dir', '--parents', '--append'].includes(arg) &&
          !(name === 'truncate' && /^--size=[+\-]?\d+[a-zA-Z]*$/.test(arg))) throw Error('Unverified file mutation option')
        continue
      }
      if (!modeSeen) { modeSeen = true; continue }
      targets.push(arg)
    }
    if (!targets.length) throw Error('Missing deletion target')
    targets.forEach((p) => add(p, ['rm', 'rmdir', 'unlink', 'shred', 'trash'].includes(name) ? 'delete' : 'write'))
  }
  if (['cp', 'mv', 'ln', 'install', 'patch', 'apply_patch'].includes(name)) {
    // These commands have many ways to select implicit/secondary targets. Use guarded Write/Edit.
    throw Error('Use guarded Write/Edit for file mutations')
  }
  if (name === 'uniq') {
    const files: string[] = []
    for (const arg of args) {
      if (/^-[cdui]+$/.test(arg)) continue
      if (arg.startsWith('-') && arg !== '-') throw Error('Unverified uniq option')
      files.push(arg)
    }
    if (files.length > 2) throw Error('Unverified uniq arguments')
    if (files[1] && files[1] !== '-') add(files[1])
  }
  if (name === 'date' && args.some((a) => !['-u', '--utc', '--iso-8601', '--rfc-3339=seconds'].includes(a) && !a.startsWith('+'))) throw Error('System clock mutation or unverified date option')
  if (name === 'file' && args.some((a) => a.startsWith('-') && !['-b', '--brief', '-i', '--mime', '--mime-type', '--mime-encoding', '-L', '--dereference', '--'].includes(a))) throw Error('Unverified magic compilation or file option')
  // These explicit outputs must pass the same canonical/snapshot checks as Write/Edit.
  // Complex config/response-file overrides are opaque and require approval instead.
  const outputOptions: Record<string, readonly string[]> = {
    tsc: ['--out', '--outdir', '--outfile', '--declarationdir', '--tsbuildinfofile', '--generatecpuprofile', '--generatetrace'],
    vitest: ['--outputFile', '--coverage.reportsDirectory'],
    eslint: ['-o', '--output-file'],
    go: ['-o', '-coverprofile', '-cpuprofile', '-memprofile', '-blockprofile', '-mutexprofile', '-trace', '-outputdir', '-testlogfile'],
    cargo: ['--target-dir', '--artifact-dir', '--out-dir', '--build-dir'],
    pytest: ['--junitxml', '--junit-xml', '--log-file', '--basetemp'],
    terraform: ['-out'], pulumi: ['--save-plan']
  }
  const directoryOptions: Record<string, readonly string[]> = {
    tsc: ['--outdir', '--declarationdir', '--generatetrace'], vitest: ['--coverage.reportsDirectory'],
    go: ['-outputdir'], cargo: ['--target-dir', '--artifact-dir', '--out-dir', '--build-dir'], pytest: ['--basetemp']
  }
  if (outputOptions[name]) {
    let noEmit = false, boundedEmit = false
    for (let i = 0; i < args.length; i++) {
      const arg = args[i], equals = arg.indexOf('=')
      let option = equals < 0 ? arg : arg.slice(0, equals)
      if (name === 'tsc') {
        // TypeScript accepts case-insensitive long names with either one or two dashes.
        option = option.replace(/^-{1,2}/, '--').toLowerCase()
        if (arg.startsWith('@') || ['--clean', '--build', '--b'].includes(option)) throw Error('Unverified TypeScript response file, project build or cleanup')
        if (option === '--init') add('tsconfig.json')
        if (option === '--noemit') {
          const value = equals < 0 ? args[i + 1] : arg.slice(equals + 1)
          if (value === 'null') throw Error('Unverified TypeScript noEmit reset')
          if (equals >= 0 && !['true', 'false'].includes(value)) throw Error('Invalid noEmit option value')
          noEmit = value !== 'false'
          if (equals < 0 && ['true', 'false'].includes(value)) i++
        }
        if (['--out', '--outdir', '--outfile'].includes(option)) boundedEmit = true
      }
      if ((name === 'cargo' && (option === '--config' || arg.startsWith('-Z'))) ||
          (name === 'pytest' && (arg.startsWith('-o') || ['--override-ini', '--cov-report', '--debug'].includes(option))) ||
          (name === 'go' && ['-args', '--', '-exec'].includes(option)) ||
          (['go', 'cargo', 'terraform'].includes(name) && args[0] === 'fmt')) throw Error('Unverified build/test output or execution override')
      if (outputOptions[name].includes(option) || (name === 'vitest' && option.startsWith('--outputFile.'))) {
        const value = equals < 0 ? args[++i] : arg.slice(equals + 1)
        if (!value || value.startsWith('-') || value.startsWith('@')) throw Error('Missing or unverified output target')
        if (name === 'tsc' && value === 'null') throw Error('Unverified TypeScript output reset')
        add(value, directoryOptions[name]?.includes(option) ? 'write-directory' : 'write')
      } else if (['eslint', 'go'].includes(name) && /^-o.+/.test(arg)) {
        const value = arg.slice(2)
        if (value.startsWith('=') || value.startsWith('-')) throw Error('Unverified output option')
        add(value)
      }
    }
    const infoOnly = args.length === 1 && ['--version', '-v', '--help', '-h', '--init'].includes(args[0].toLowerCase())
    if (name === 'tsc' && !noEmit && !boundedEmit && !infoOnly) throw Error('TypeScript emission requires an explicit output target or --noEmit')
  }
  if (!['git', 'cd', 'npm', 'pnpm', 'yarn', 'npx', 'curl', 'wget', 'gh', 'find', 'rm', 'rmdir', 'unlink', 'trash', 'shred', 'truncate', 'chmod', 'chown', 'chgrp', 'touch', 'mkdir', 'tee',
    'cat', 'head', 'tail', 'wc', 'ls', 'pwd', 'echo', 'printf', 'true', 'false', 'test',
    'rg', 'grep', 'sort', 'uniq', 'cut', 'diff', 'file', 'stat', 'du', 'df', 'date', 'which',
    'vitest', 'tsc', 'eslint', 'prettier', 'cargo', 'go', 'pytest',
    ...DB, 'node', 'python', 'python3', 'ruby', 'perl', 'php', 'deno', 'bun',
    'vercel', 'kamal', 'netlify', 'fly', 'flyctl', 'eas', 'terraform', 'pulumi', 'helm', 'kubectl', 'docker', 'podman'].includes(name)) throw Error('Unknown command cannot be verified')
  // Tools with arbitrary executable/output flags are not implicitly read-only.
  if ((name === 'rg' && args.some((a) => /^--(pre|hostname-bin)(=|$)/.test(a))) ||
      (name === 'sort' && args.some((a) => /^-[^-]*[oT]/.test(a) || /^--(output|compress-program|temporary-directory)/.test(a))) ||
      (name === 'diff' && args.some((a) => a.startsWith('--output'))) ||
      (name === 'prettier' && has('--write', '-w')) || (name === 'eslint' && has('--fix')) ||
      (name === 'go' && args.some((a) => a === '-exec' || a.startsWith('-exec='))) ||
      (name === 'go' && !['test', 'build', 'version', 'vet', 'fmt'].includes(args[0])) ||
      (name === 'cargo' && !['test', 'build', 'check', 'clippy', 'fmt', '--version'].includes(args[0]))) throw Error('Unverified execution or output option')
  // Catch explicit path arguments, including read access to private per-run files.
  for (const arg of args) {
    const candidate = arg.startsWith('--') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg
    if (candidate && !candidate.startsWith('-') && !candidate.includes('://')) add(candidate, 'read')
  }
  return cwd
}

export function analyzeCommand(command: string, ctx: GuardContext, cwd: string): CommandAnalysis {
  try {
    if (!command.trim() || !cwd.startsWith('/')) throw Error('Missing command or absolute cwd')
    const tokens = tokenize(command), paths: CommandPath[] = []
    let words: string[] = [], currentCwd = cwd, ended = false, changedDirectory = false
    const finish = () => {
      if (!words.length) throw Error('Empty shell command')
      const next = inspect(words, currentCwd, ctx, paths)
      changedDirectory = next !== currentCwd
      currentCwd = next; words = []; ended = true
    }
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (!token.operator) { words.push(token.value); ended = false; continue }
      if (/^\d*[<>]/.test(token.value)) {
        const target = tokens[++i]
        if (!target || target.operator) throw Error('Missing redirection target')
        if (/^\d*>&$/.test(token.value)) {
          if (!/^\d+$/.test(target.value)) throw Error('Unverified file descriptor redirection')
        } else paths.push({ path: target.value, cwd: currentCwd, kind: token.value.includes('>') ? 'write' : 'read' })
        continue
      }
      finish()
      if (changedDirectory && token.value !== '&&') throw Error('Conditional working directory cannot be verified')
      if (token.value === '||' || token.value === '|') {
        // A later command can run in a different directory after conditional failures/pipelines.
        if (tokens.some((t) => !t.operator && (t.value === 'cd' || t.value === '-C'))) throw Error('Ambiguous working directory')
      }
    }
    if (words.length) finish()
    else if (!ended || (tokens.at(-1)?.operator && ![';', '\n'].includes(tokens.at(-1)!.value))) throw Error('Incomplete shell command')
    return { allow: true, paths }
  } catch (error) { return deny(error instanceof Error ? error.message : 'Command validation failed') }
}

export function classifyCommand(command: string, ctx: GuardContext, cwd: string): GuardVerdict {
  const result = analyzeCommand(command, ctx, cwd)
  if (!result.allow) return result
  try { result.paths.forEach((p) => lexicalCheck(p, ctx)); return { allow: true } }
  catch (error) { return deny(error instanceof Error ? error.message : 'Command path validation failed') }
}
