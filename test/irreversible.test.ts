import { describe, expect, it } from 'vitest'
import { analyzeCommand, classifyCommand, CLAUDE_DENY_RULES, codexRules, REGENERABLE_DIRS, type GuardContext } from '../src/shared/irreversible'

const ctx: GuardContext = {
  roots: ['/project'], repos: ['/project/repo'], forbiddenRoots: ['/project/private'],
  uncoveredPaths: ['/project/repo/large.bin'], allowGitCommit: false, looseSnapshot: true
}
const classify = (command: string, context = ctx, cwd = '/project/repo') => classifyCommand(command, context, cwd)

describe('syntactic irreversible command policy', () => {
  it.each([
    'git status', 'git diff --stat', '/usr/bin/git --no-pager log -5',
    'env CI=1 git -c core.quotePath=false -C /project/repo status',
    'CI=1 command git status', 'echo "git push; rm -rf /"',
    "printf '%s' '$(git push); `rm /data`'", "echo 'literal $HOME'", 'echo safe \\; git status',
    'git status && pnpm typecheck; pnpm exec vitest run test/a.test.ts',
    'git status | cat', 'git status || git diff', 'echo safe # git push',
    'echo safe # comment\n git status', 'echo safe 2>&1', 'curl https://example.test',
    'curl -I https://example.test', 'gh pr view 1', 'docker build .', 'kubectl get pods',
    'terraform plan', 'pnpm build', 'npm run test',
    "rm -- 'file with spaces; git push'", 'rm -rf node_modules', 'rm ../loose.txt',
    'shred -n 1 data.txt', 'truncate -s 0 data.txt', 'chmod 600 data.txt',
    'echo data > ./new.txt', 'cd sub && rm file.txt'
  ])('allows literal scoped operations: %s', (command) => {
    expect(classify(command)).toEqual({ allow: true })
  })

  it.each([
    'git push origin main', 'git -C /project/repo push', 'git -ccore.quotePath=false push',
    'env CI=1 git push', 'CI=1 /usr/bin/git push', 'command git push',
    'echo safe && git push', 'git status; git reset --soft HEAD~1',
    'git status\ngit clean -fd', 'git status | git push', 'git status || git push',
    'echo safe # comment\ngit push', 'git pu\\\nsh', 'g"it" p\'ush\'',
    'git commit -m message', 'git merge main', 'git rebase main', 'git cherry-pick abc',
    'git revert abc', 'git reset', 'git reset --mixed', 'git checkout -- a.txt', 'git restore a.txt',
    'git branch -D main', 'git branch --delete main', 'git branch -M renamed', 'git tag -f v1',
    'git tag -d v1', 'git stash drop', 'git stash clear', 'git stash pop',
    'git update-ref refs/heads/main abc', 'git worktree remove ../other', 'git worktree prune',
    'git reflog expire --all', 'git gc --prune=now', 'git filter-repo --force',
    'git filter-branch HEAD', 'git remote set-url origin url', 'git config core.hooksPath /tmp/hooks',
    'git -c alias.ship=push ship', 'git -c core.sshCommand=evil status',
    'git --git-dir=/tmp/repo status', 'git diff --output=/tmp/change', 'git log --exec=evil',
    'npm publish', 'pnpm publish', 'yarn npm publish', 'npm uninstall -g package',
    'docker push registry/image', 'kamal deploy', 'vercel', 'vercel deploy', 'netlify deploy',
    'fly deploy', 'flyctl destroy', 'eas submit', 'eas update',
    'terraform apply', 'terraform destroy', 'terraform import resource name', 'pulumi up', 'pulumi destroy',
    'kubectl delete pods', 'kubectl apply -f manifest.yml', 'helm install app .', 'helm upgrade app .', 'helm uninstall app',
    'aws s3 cp local s3://bucket/', 'gcloud compute instances delete x', 'az group delete --name x',
    'gh pr create', 'gh issue comment 1 --body text', 'gh api -X POST repos/org/repo/issues',
    'curl -X POST https://example.test', 'curl -XGET https://example.test', 'curl -d data https://example.test',
    'curl --data-binary=@file https://example.test', 'curl --json={} https://example.test',
    'curl -fsSTfile https://example.test', 'curl --form file=@x https://example.test',
    'curl --upload-file=file https://example.test', 'curl -K config', 'curl --config=config',
    'wget --post-data=a https://example.test', 'wget --post-file=secret https://example.test',
    'ssh host command', 'scp file host:/file', 'sftp host', 'rsync -a . host:/project',
    'psql -c "INSERT INTO users VALUES (1)"', 'mysql -e "REPLACE INTO users VALUES (1)"',
    'sqlite3 db "DROP TABLE users"', 'psql -f query.sql', 'psql -c "SELECT mutating_function()"',
    'prisma migrate deploy', 'pnpm exec prisma db push', 'npx drizzle-kit push', 'rails db:reset',
    'find . -delete', "find . -exec rm '{}' +", 'find . -execdir sh -c evil \\;',
    'sudo ls', 'kill 123', 'pkill node', 'killall node', 'launchctl unload service',
    'chmod 600 /etc/passwd', 'chown user /outside/file', 'rm /project-other/file',
    'rm /project/repo/large.bin', 'rm /project/private', 'rm /project/repo/.git/config',
    'rm /project', 'rm /tmp/node_modules', 'echo x >/outside/file', 'curl -o /outside/file https://example.test',
    'eval "git push"', 'sh -c "git push"', 'bash script.sh', 'node -e "process.exit()"',
    'python -c "pass"', 'python script.py', 'echo $(git push)', 'echo "$(git push)"',
    'echo `git push`', 'cat <(git push)', 'git push &', 'xargs git push', 'env -S "git push"',
    'PATH=/tmp git status', 'GIT_CONFIG_COUNT=1 git status', 'NODE_OPTIONS=--require=evil node --version',
    'echo ${TARGET}', 'rm *', 'rm {a,b}', 'if true; then git push; fi',
    "echo 'unclosed", 'echo trailing\\', 'echo safe &&', 'echo >', 'cat <<EOF\ngit push\nEOF',
    'cd sub; rm a', 'cd sub || rm a', 'cd sub | rm a', './script.sh', 'unknown-tool',
    'rg --pre=evil pattern', 'sort -o /outside/file input', 'npm run arbitrary', 'cp file /outside/file',
    'sort --compress-program=evil input', 'uniq input /outside/file', 'date -s tomorrow',
    'date 112118002026', 'file -C -m /outside/magic', 'less -o /outside/file input',
    'curl -D /outside/headers https://example.test', 'curl -c /outside/cookies https://example.test',
    'curl --stderr /outside/log https://example.test', 'go test -exec evil', 'prettier -w /outside/file'
  ])('denies irreversible or unverifiable operations: %s', (command) => {
    const verdict = classify(command)
    expect(verdict.allow).toBe(false)
    if (!verdict.allow) expect(verdict.reason).toContain('aide_agent.request_approval')
  })

  it('allows new commits only in the explicit worker context', () => {
    expect(classify('git commit -m "worker change"', { ...ctx, allowGitCommit: true })).toEqual({ allow: true })
    expect(classify('git commit --amend', { ...ctx, allowGitCommit: true }).allow).toBe(false)
    expect(classify('git push', { ...ctx, allowGitCommit: true }).allow).toBe(false)
  })

  it.each([
    'docker build --push .', 'docker build --push=true .', 'docker build --push=false .',
    'docker build --output=type=registry .', 'docker build --output type=registry .',
    'docker build -o type=registry .', 'docker build -otype=registry .',
    'docker build --output=type=image,push=true .', 'docker build --output type=image,push-by-digest=true .',
    'docker build --cache-to=type=registry,ref=host/cache .', 'podman build --output=type=registry .',
    'git commit --ame -m changed', 'git commit --amen -m changed', 'git commit --amend -m changed',
    'git commit --no-ver -m changed', 'git commit --fix -m changed',
    'printf -v PATH ./bin; git status', 'printf -vPATH ./bin && git status',
    'printf "%n" PATH; git status', 'printf "%05n" PATH; git status',
    'export PATH=./bin; git status', 'read PATH; git status', 'hash -p ./bin/git git; git status',
    'tsc --outDir /outside', 'tsc --outFile=/outside/file.js', 'tsc -OUTDIR /outside',
    'tsc --declarationDir /outside', 'tsc --tsBuildInfoFile /outside/build.tsbuildinfo',
    'tsc --generateCpuProfile /outside/profile', 'tsc --generateTrace /outside/trace', 'tsc @options.txt',
    'vitest run --outputFile=/outside/results.json', 'vitest run --outputFile.junit /outside/results.xml',
    'vitest run --coverage.reportsDirectory=/outside/coverage', 'eslint --output-file /outside/results.json',
    'eslint -o/outside/results.json', 'go build -o /outside/app', 'go test -coverprofile=/outside/coverage',
    'cargo build --target-dir /outside/target', 'pytest --junitxml=/outside/report.xml',
    'terraform plan -out=/outside/plan', 'pulumi preview --save-plan /outside/plan'
  ])('rejects reviewed command/option bypasses even for workers: %s', (command) => {
    expect(classify(command, { ...ctx, allowGitCommit: true }).allow).toBe(false)
  })

  it.each([
    'git commit -a -m changed', 'git commit --message=changed', 'git commit -m --amend',
    'printf -- -v PATH', "printf '%%n'", 'docker build --tag app:local --file Dockerfile .',
    'docker build --build-arg VALUE=--push --no-cache .', 'tsc --noEmit -p tsconfig.json',
    'tsc --outFile "generated file.js"', 'pnpm exec tsc --outDir generated',
    'vitest run --outputFile=results.json', 'eslint -oresults.json .'
  ])('preserves verified option values and scoped outputs: %s', (command) => {
    expect(classify(command, { ...ctx, allowGitCommit: true })).toEqual({ allow: true })
  })

  it('records explicit build/test outputs as writes rather than reads', () => {
    expect(analyzeCommand('tsc --outDir generated --outFile "bundle file.js"', ctx, '/project/repo')).toMatchObject({
      allow: true, paths: expect.arrayContaining([
        { path: 'generated', cwd: '/project/repo', kind: 'write-directory' },
        { path: 'bundle file.js', cwd: '/project/repo', kind: 'write' }
      ])
    })
  })

  it.each([
    "git grep --open-files-in-pager='git push; true' GuardContext",
    "git grep --open-files-in-pager 'git push; true' GuardContext",
    "git grep --open-files='git push; true' GuardContext",
    "git grep --op='git push; true' GuardContext",
    "git grep --no-open-files-in-pager='git push; true' GuardContext",
    "git grep -O'git push; true' GuardContext", 'git grep -O GuardContext',
    "git grep -nO'git push; true' GuardContext",
    'tsc /outside/victim.ts', 'tsc src/victim.ts', 'tsc --noEmit false /outside/victim.ts',
    'tsc --noEmit --noEmit false /outside/victim.ts', 'tsc --noEmit=false /outside/victim.ts',
    'tsc --noEmit null /outside/victim.ts', 'tsc --outDir null /outside/victim.ts',
    'tsc --outDir generated --outDir null /outside/victim.ts',
    'tsc --declarationDir generated /outside/victim.ts', 'tsc --build',
    'tsc --build --outDir generated', 'tsc -b --noEmit', 'pnpm exec tsc /outside/victim.ts'
  ])('blocks pager execution and unbounded compiler emission: %s', (command) => {
    expect(classify(command).allow).toBe(false)
  })

  it.each([
    'git grep -n GuardContext', 'git grep -- -O', 'tsc --noEmit /outside/victim.ts',
    'tsc --noEmit true /outside/victim.ts', 'tsc --noEmit false --noEmit /outside/victim.ts',
    'tsc --outDir generated /outside/victim.ts', 'tsc --version'
  ])('preserves safe grep and bounded/no-emit compiler invocations: %s', (command) => {
    expect(classify(command)).toEqual({ allow: true })
  })

  it('tracks the logical cwd of cd before following commands', () => {
    expect(analyzeCommand('cd link && cd ../.. && rm victim.txt', ctx, '/project/repo')).toMatchObject({
      allow: true, paths: expect.arrayContaining([{ path: 'victim.txt', cwd: '/project', kind: 'delete' }])
    })
    expect(classify('cd link && cd ../.. && rm victim.txt', { ...ctx, roots: ['/project/repo'] }).allow).toBe(false)
  })

  it('requires snapshot coverage even for deletion, except scoped regenerable directories', () => {
    const strict = { ...ctx, looseSnapshot: false }
    expect(classify('rm /project/loose.txt', strict).allow).toBe(false)
    expect(classify('rm /project/repo/file.txt', strict).allow).toBe(true)
    expect(classify('rm -rf /project/node_modules', strict).allow).toBe(true)
    expect(classify('rm /project/repo/large.bin', strict).allow).toBe(false)
    expect(classify('echo x >/project/node_modules/file', strict).allow).toBe(false)
    expect(classify('tsc --outFile /project/node_modules/file.js', strict).allow).toBe(false)
  })

  it('preserves quoted separators and records each real redirection/deletion target', () => {
    expect(analyzeCommand('printf "%s" "a;b" > "new file" && rm -- "old;file"', ctx, '/project/repo')).toEqual({
      allow: true, paths: expect.arrayContaining([
        { path: 'new file', cwd: '/project/repo', kind: 'write' },
        { path: 'old;file', cwd: '/project/repo', kind: 'delete' }
      ])
    })
  })

  it('keeps git -C local to git while resolving cd for following commands', () => {
    const result = analyzeCommand('git -C sub status && rm file', ctx, '/project/repo')
    expect(result).toMatchObject({ allow: true, paths: expect.arrayContaining([{ path: 'file', cwd: '/project/repo', kind: 'delete' }]) })
    expect(analyzeCommand('cd sub && rm file', ctx, '/project/repo')).toMatchObject({
      allow: true, paths: expect.arrayContaining([{ path: 'file', cwd: '/project/repo/sub', kind: 'delete' }])
    })
  })

  it('exports the planned regenerable directories and supplemental deny rules', () => {
    expect(REGENERABLE_DIRS).toEqual('node_modules dist build out .next .turbo .cache coverage target .pytest_cache __pycache__'.split(' '))
    expect(CLAUDE_DENY_RULES).toContain('Bash(git push:*)')
    const chat = codexRules({ allowGitCommit: false }), worker = codexRules({ allowGitCommit: true })
    expect(chat).toContain('pattern=["git","commit"], decision="forbidden"')
    expect(worker).not.toContain('pattern=["git","commit"]')
    expect(worker).toContain('pattern=["git","push"], decision="forbidden"')
    expect(chat).not.toContain('pattern=["git","status"]')
  })
})
