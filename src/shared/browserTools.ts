/** Name of the built-in MCP server that gives workers headless browser access. */
export const BROWSER_TOOLS_SERVER = 'aide_browser'

/** Environment variable holding the private per-run directory for browser artifacts. */
export const BROWSER_TOOLS_OUTPUT_DIR_ENV = 'AIDE_BROWSER_OUTPUT_DIR'

/** Optional environment override pointing to a Chromium-family executable. */
export const BROWSER_TOOLS_EXECUTABLE_ENV = 'AIDE_BROWSER_EXECUTABLE_PATH'

export const BROWSER_DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const
