import { BROWSER_TOOLS_OUTPUT_DIR_ENV, BROWSER_TOOLS_SERVER } from '@shared/browserTools'

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`
}

/** Concise worker instructions when `aide_browser` MCP is attached (Claude, Codex, OpenRouter). */
export function browserMcpInstructions(outputDir: string, opts: { omitImages?: boolean } = {}): string {
  const captureNote = opts.omitImages
    ? `Image responses are disabled for this text-only model: inspect layout via \`browser_snapshot\` / DOM checks; if saving screenshots with \`browser_take_screenshot\`, save inside \`${outputDir}\` (text path only).`
    : `Use it to open localhost URLs, resize the viewport (e.g. width=360, height=800 and width=1280, height=800), and capture/inspect screenshots. Omit \`filename\` in \`browser_take_screenshot\` (or save inside \`${outputDir}\`) so artifacts stay outside the repository;`
  return [
    `Browser verification: the \`${BROWSER_TOOLS_SERVER}\` MCP server is available (\`browser_navigate\`, \`browser_resize\`, \`browser_take_screenshot\`, \`browser_snapshot\`, \`browser_close\`).`,
    `${captureNote} call \`browser_close\` when done.`
  ].join('\n')
}

/** Concise worker instructions when using the bundled Playwright CLI fallback (`agy`). */
export function browserCliInstructions(opts: { execPath: string; script: string; outputDir: string }): string {
  const baseCommand = `ELECTRON_RUN_AS_NODE=1 ${BROWSER_TOOLS_OUTPUT_DIR_ENV}=${shellQuote(opts.outputDir)} ${shellQuote(opts.execPath)} ${shellQuote(opts.script)} screenshot --url <url> --viewport 1280x800`
  return [
    'Browser verification (Playwright CLI fallback for `agy`; no MCP server is attached):',
    `Run \`${baseCommand}\` (pass \`--viewport 360x800\` or \`--viewport 1280x800\`, and optional \`--out <name.png>\`).`,
    `Screenshots save inside \`${opts.outputDir}\` (outside the repository); inspect the saved PNG path printed in the JSON output.`
  ].join('\n')
}
