# MCP servers

Open **Settings → MCP servers** (menu button at the top right of the title bar, or the command palette), then **Add MCP server**. For a typical remote
connection, paste its Streamable HTTP URL, keep OAuth selected, give it a short
unique name, and choose **Save and log in**. aIDE opens your browser and stores the
resulting credentials in system-encrypted storage. If the service does not support
automatic client registration, enter a client ID registered for a native app with a
loopback callback (`http://127.0.0.1:<random port>/callback`). Optional scopes are
space separated. Logins time out after five minutes and can be cancelled in aIDE;
closing MCP settings also cancels an in-progress login.

For token-based services, choose **Bearer token** or **Custom header**, then paste
the token/header value. Leave the password field blank when editing to keep the
saved value. **Clear token** removes it. OAuth connections have **Log in** and
**Log out** actions. Changing a URL or authentication settings clears the old
credentials. Unlock your keychain if aIDE reports that secure storage is unavailable;
aIDE does not fall back to storing credentials in plain text.

**Test** initializes a Streamable HTTP session and lists its tools, including
servers that return SSE response bodies. Local stdio servers are configured with a
command, one argument per line, and an optional JSON environment object. These
arguments and environment values are configuration, so use only non-secret values.
Stdio servers are launched by the agent CLI; test them in an agent run. Legacy SSE
servers work with Claude Code. Codex supports Streamable HTTP and stdio;
legacy SSE is skipped with a message suggesting the server's HTTP endpoint. Antigravity CLI (`agy`) does not support per-run MCP injection and uses its own configured MCP servers instead (see below).

Servers can be enabled for all projects by default. **Project settings → MCP
servers** overrides those defaults for that project; **Use global defaults** removes
the overrides. By default, connections are available to workers and image generators.
Explicitly enable **Allow chat, orchestrator and reviewer** for a server to give
those roles access too. MCP tools can change external services even during a run
that cannot edit local files.

## Agent mode access

Agent-mode chat turns and guarded tasks (`task.agentGuard`) do not receive user MCP
servers by default. Enable **Allow in Agent mode** (`allowAgent`) on a server in
**Settings → MCP servers** to opt it in; the server must also be enabled for the
project (via global default or per-project `mcpOverrides`) and satisfy transport,
reserved-name, and credential checks.

> **Warning:** MCP tools can read and write external services without aIDE approval.
> Only enable **Allow in Agent mode** for servers you trust in Agent mode.

When an agent run receives user servers, activity logs both the supplied server list
and an explicit `Agent-allowed MCP servers: … (tools act without aIDE approval).` note.
Per-provider behavior in guarded runs:

- **Claude Code:** keeps `--strict-mcp-config` and `--setting-sources ''` so only
  aIDE's resolved config is loaded. Guarded read-only runs (`dontAsk`) allowlist
  `mcp__<name>` for every supplied server (built-ins plus agent-allowed user servers).
  Guarded auto-mode runs (Agent chat and guarded workers) keep only built-in servers
  in `--allowedTools` and leave user MCP servers to Claude's auto-mode classifier.
  The Agent Guard `PreToolUse` hook matches only native file/shell tools and never
  covers `mcp__*` tools.
- **Codex:** keeps `--disable apps` in the `agent` profile and guarded runs while
  injecting resolved agent-allowed user servers via `-c mcp_servers.<name>=...`.
- **OpenRouter:** guarded runs filter MCP connections to `aide_project`, `aide_agent`,
  and only the explicitly resolved `agentAllowed` user server names (never `aide_browser`
  or `aide_tests`).
- **Gemini (`agy`) and Cursor (`cursor-agent`):** unchanged; neither supports per-run
  MCP injection, so enabled aIDE servers continue to be logged as skipped.

## Agent-requested MCP connections

In Agent mode, `aide_agent` exposes:

- `list_mcp_servers` (read-only): returns each configured server's id, name,
  transport, endpoint (`url` or `command` + `argCount`), auth kind/status,
  `enabledForProject`, and `allowAgent`. Never exposes `env` values, raw `args`,
  tokens, headers, `hasSecret`, or OAuth client secrets. A URL query (which may
  carry a key when the server was added in Settings) is shown as `?<redacted>`,
  here and in `mcp_enable` approval previews.
- `request_approval` actions `mcp_add`, `mcp_enable`, and `mcp_disable`:
  - `mcp_add` proposes a new server (`name`, `transport`, `url` or `command`/`args`/`env`,
    `auth`, `enableForProject`, `allowAgent`). Validation rejects reserved names,
    duplicate names, non-http(s) or credentialed URLs, secret-looking query parameters,
    env keys/values, and credential CLI flags/values in `args` (including
    `Authorization:` headers and connection strings with a password). These checks
    are heuristics, so review the command and arguments before approving.
  - `mcp_enable` sets the project override to enabled and updates the server's `allowAgent`.
    `allowAgent` is a server setting that applies to all projects, and it defaults to
    `false`, so omitting it revokes existing Agent mode access.
  - `mcp_disable` sets the project override to disabled without deleting the server.

The agent never sees or sends secrets:

- For `bearer` or `header` auth on `mcp_add`, the desktop approval card requires the
  user to enter the token before approving. The token is kept only in memory during
  approval execution, encrypted directly into `app_settings.mcpSecrets`, and never
  persisted in approval rows, previews, results, events, or follow-up prompts.
- For `oauth` on `mcp_add`, approving saves the server, applies the project override if
  requested, and launches the browser OAuth flow (`McpOAuth.login`). If login fails or
  is cancelled, the saved server and override are kept and the approval settles as
  `failed` with a note directing the user to finish login from **Settings → MCP**.
- Because MCP servers are snapshotted at the start of each run, a newly added or
  enabled server becomes usable starting from the **next** agent turn (keep
  `continueAfter: true` or use `schedule_follow_up`).

Each new run (including resumed workers) gets a snapshot of its enabled servers.
Existing CLI MCP configurations continue to work; aIDE's same-named entries take
precedence for that run. Title generation does not receive aIDE's MCP servers.
Activity shows which connections were supplied or skipped. OAuth tokens refresh
when they expire within five minutes; failed refreshes skip the server and require
another login. Long-running agent sessions keep the credentials they started with;
start a new run if a token expires during a session.

Configurations are stored in `app_settings.mcpServers`, with encrypted credential
records in `app_settings.mcpSecrets`. Credentials are kept in the main process and
passed to agent subprocesses using environment variables, never command-line
arguments. Claude receives an additional private temporary config file containing
environment references; it is removed on exit or cancellation. Antigravity CLI (`agy`) does
not support per-run MCP injection and uses its own configured MCP servers
(`~/.gemini/config/mcp_config.json` / `.agents/mcp_config.json`) instead; any enabled aIDE
MCP servers are logged as skipped for `agy` runs. Deleting a server also removes its
credentials and project overrides.

aIDE also adds its own read-only `aide_project` server to Claude Code and Codex runs (see
the README, "Project context on demand"). It runs as `<aIDE binary> out/main/projectTools.js`
with `ELECTRON_RUN_AS_NODE=1` and reads only the run's snapshot file and project files. The
name is reserved: a configured server named `aide_project` is skipped while the built-in
tools are on. Gemini (`agy`) runs receive inline project instructions and repository
descriptions instead.

For `worker` runs only (including resumed sessions and provider fallbacks), aIDE also
attaches a built-in headless Playwright browser server named `aide_browser` to Claude Code,
Codex, and OpenRouter runs via the bundled `@playwright/mcp` runtime (`out/main/browserTools.js`,
run with `ELECTRON_RUN_AS_NODE=1`). Each worker run gets an isolated headless browser context
and a private temporary artifact directory outside the repository, deleted when the run ends;
`aide_browser` is reserved and any same-named user MCP server is skipped during worker runs.
Text-only OpenRouter workers run `aide_browser` with `--image-responses omit` so screenshots
save to disk without attaching image payloads that the model does not accept.
Availability is independent of `projectTools` and the MCP settings UI. Read-only roles
(orchestrator, reviewer, planner), chat, title generation, and image generation do not receive
`aide_browser`. Because Antigravity CLI (`agy`) does not support per-run MCP injection, `agy`
workers instead receive a CLI screenshot fallback command backed by the same `out/main/browserTools.js`
runtime. On first browser use, aIDE uses an installed Chromium-family executable or performs
a controlled installation of Playwright's matching headless Chromium binary.

## Quiet test runner (`aide_tests`)

For unguarded `worker` runs only (including resumed sessions and provider fallbacks), aIDE attaches
a built-in quiet test runner MCP server named `aide_tests` (`out/main/testTools.js`, run with
`ELECTRON_RUN_AS_NODE=1`) to Claude Code and OpenRouter workers. It exposes a single tool,
`run_tests`, designed to keep verbose passing test output out of the LLM context for project
verification commands (`pnpm test`, `npm test`, `pytest`, `go test`, `cargo test`, etc.):

- **Command policy:** Before starting any process, every command (including configured, detected,
  and planned defaults) must pass the shared irreversible-command rules. Deployment, publication,
  history mutation, hidden interpreter execution, unknown commands, and explicit writes or directory
  changes outside the run root are rejected; write targets are also checked through symlinks.
  Rejected commands require the normal shell approval flow. This is syntactic validation, not a
  process sandbox: project scripts and test code remain trusted executable code. Guarded workers
  never receive this tool.
- **Passing runs** return only a single concise `PASSED: <command> (<seconds>s)` line (plus a count
  summary when recognized), with no raw test output.
- **Failing runs** return `FAILED: <command> (exit <code>, <seconds>s)`, only the extracted
  failure details (failing test names, assertion/error messages, and project stack frames for
  Vitest/Jest, pytest, `go test`, `cargo test`, RSpec/Minitest, `tsc`, and ESLint, capped around
  6000 chars and ANSI-free), plus a `Full log: <path>` pointer to the complete output file.
  Passing commands are omitted from a failed run so they cannot crowd out error details.
- **Worktree & toolchain ergonomics:** `run_tests` applies the project's pinned Ruby toolchain
  (`withProjectRuby`), cleans Electron/package-manager lifecycle variables, and temporarily links
  missing gitignored `node_modules` entries from the main checkout when running in a fresh worktree.
  `cwd` is restricted strictly inside the run directory (absolute paths, `..`, and symlink escapes
  are rejected). `timeoutSec` is one budget for the entire call, shared by all default commands;
  no further commands start after it expires. Timeouts and cancellations kill the entire process
  group. MCP request cancellation stops the corresponding active or queued call. On SIGTERM,
  SIGINT, SIGHUP, or stdin close, the server aborts all calls and waits for process termination
  and dependency-link cleanup before exiting. CLI mode handles the same shutdown signals.
  After timeout or cancellation, pipe draining is limited to one additional second. The runner
  then destroys its stdout/stderr streams and completes from the command's exit status, even if
  a detached helper in another session holds the pipes open. Such helpers are outside the killed
  process group; closing the pipes does not terminate them.
- **Scope & lifecycle:** `run_tests` is **never** attached to read-only roles
  (orchestrator, reviewer, planner), chat, title generation, image generation, or guarded
  (`agentGuard`) tasks. `aide_tests` is a reserved server
  name and any same-named user MCP server is skipped. Each run gets a private temporary directory
  (`aide-tests-*`, outside the repository, context file mode `0600` with no secrets, full logs in a
  readable `logs/` subdirectory) that is deleted when the run ends.
- **CLI fallback (Codex, `agy` and `cursor`):** These workers receive a single
  CLI fallback command (`ELECTRON_RUN_AS_NODE=1 AIDE_TEST_TOOLS_CONTEXT=<file> <electron> testTools.js run -- <command>`)
  backed by the same entry point. For Codex, this runs through its sandboxed shell so test code
  inherits workspace-write restrictions. `aide_tests` is excluded from Codex MCP resolution,
  adapter launches, and configuration generation, even when explicitly supplied by a caller.

Native CLI configuration references: [Claude Code MCP](https://code.claude.com/docs/en/mcp),
[Codex MCP](https://developers.openai.com/codex/mcp). OAuth discovery and PKCE follow
the [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).
