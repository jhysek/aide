/** Name of the built-in MCP server that runs tests, typechecks, linters and builds quietly for workers. */
export const TEST_TOOLS_SERVER = 'aide_tests'

/** Environment variable holding the path of the run's private JSON context file (TestToolsContext). */
export const TEST_TOOLS_CONTEXT_ENV = 'AIDE_TEST_TOOLS_CONTEXT'

export const TEST_TOOL_NAMES = ['run_tests'] as const

/** Default and maximum total timeout of a `run_tests` call, shared by all commands. */
export const TEST_TOOLS_DEFAULT_TIMEOUT_SEC = 10 * 60
export const TEST_TOOLS_MAX_TIMEOUT_SEC = 30 * 60
/** MCP clients allow extra time after the whole-call budget for process termination and cleanup. */
export const TEST_TOOLS_CALL_TIMEOUT_MS = (TEST_TOOLS_MAX_TIMEOUT_SEC + 120) * 1000

/** Written by the main process for one worker run. Never contains secrets. */
export interface TestToolsContext {
  /** Absolute run worktree / cwd; commands never run outside it. */
  cwd: string
  /** Used when `run_tests` is called without a command. */
  defaultCommands: { command: string; reason?: string }[]
  /** Private directory (outside the repository) for full command logs. */
  logDir: string
  /** Optional main checkout root for worktree runs so missing gitignored node_modules can be linked transparently. */
  repoPath?: string
}
