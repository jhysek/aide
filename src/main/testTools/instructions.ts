import { TEST_TOOLS_CONTEXT_ENV, TEST_TOOLS_SERVER } from '@shared/testTools'

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`
}

/** Concise worker instructions when `aide_tests` MCP is attached (Claude, OpenRouter). */
export function testMcpInstructions(): string {
  return [
    `Test runner: use \`${TEST_TOOLS_SERVER}.run_tests\` for project tests, typechecks, linters, and builds (e.g. \`pnpm test\`, \`npm test\`, \`pytest\`).`,
    'Every command must pass the irreversible-command and path rules. Rejected commands require the normal shell approval flow. Passing runs return one concise line per command; failures return only failing details plus a full log path. The timeout is shared by all commands in a call.'
  ].join('\n')
}

/** CLI instructions for Codex's sandboxed shell and providers without per-run MCP. */
export function testCliInstructions(opts: { execPath: string; script: string; contextFile: string }): string {
  const baseCommand = `ELECTRON_RUN_AS_NODE=1 ${TEST_TOOLS_CONTEXT_ENV}=${shellQuote(opts.contextFile)} ${shellQuote(opts.execPath)} ${shellQuote(opts.script)} run -- <command>`
  return [
    'Test runner (CLI fallback; no test MCP server is attached):',
    `Run tests, typechecks, linters, and builds via \`${baseCommand}\` (prefer targeted commands; omitting \`-- <command>\` runs project defaults, usually unnecessary as enabled verification gates run the project checks after your turn; optional \`--cwd <rel>\`, \`--timeout <sec>\` for the whole call) so passing runs return one line and failures return only extracted errors plus a full log path. Commands must pass the irreversible-command and path rules; use the normal shell approval flow for rejected commands.`
  ].join('\n')
}
