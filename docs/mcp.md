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

Native CLI configuration references: [Claude Code MCP](https://code.claude.com/docs/en/mcp),
[Codex MCP](https://developers.openai.com/codex/mcp). OAuth discovery and PKCE follow
the [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).
