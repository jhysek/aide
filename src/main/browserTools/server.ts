import { ensureBrowserExecutable, runMcpServer, runScreenshotCli } from './runtime'

/**
 * Entry point of the built-in `aide_browser` MCP server and `agy` Playwright CLI fallback
 * (out/main/browserTools.js). Run as `<electron> browserTools.js` with ELECTRON_RUN_AS_NODE=1.
 * In MCP mode, stdout carries only JSON-RPC messages; diagnostics go to stderr.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const scriptPath = process.argv[1]
  const subcommand = args[0]

  if (subcommand === 'screenshot') {
    const result = await runScreenshotCli(args.slice(1), { scriptPath })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }

  if (subcommand === 'install-browser') {
    const skipLock = args.includes('--locked')
    const exe = await ensureBrowserExecutable({ forceInstall: true, skipLock, scriptPath })
    process.stdout.write(`${JSON.stringify({ ok: true, ...exe })}\n`)
    return
  }

  await runMcpServer(args, { scriptPath })
}

main().catch((error) => {
  process.stderr.write(`aide_browser: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
