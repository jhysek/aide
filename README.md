# aide

A desktop orchestrator for AI coding agents. Write tasks on a kanban board, and a team of
Claude, ChatGPT and Gemini agents plans, implements and reviews them, each task in its own git
worktree. Models run through your **subscriptions**, using the official `claude` (Claude Code),
`codex` (Codex CLI) and `agy` (Antigravity CLI) command-line tools by default. Optional OpenRouter models use your own API key through the Codex coding runtime.

For more details, see the [aIDE website](https://aide.sidepreneur.dev)


## Requirements

- macOS, Node 22+ and pnpm
- `claude` (optional but you'd need at least one subscription) logged in to your Claude subscription (`claude` → `/login`)
- `codex` (optional) logged in to your ChatGPT subscription (`codex login`)
- `agy` (optional) Antigravity CLI signed in with your Google account (`agy`)
- `cursor` (optional) Cursor CLI
- `OpenRouter API key` (optional) if you'd like to use API instead of subscriptions
- git

## Run

```sh
pnpm install   # downloads Electron and builds native modules (better-sqlite3, node-pty)
pnpm dev       # start the app
pnpm test      # parser, routing and git worktree tests
pnpm typecheck
```

## Local macOS DMG

`pnpm build:dmg` builds a **local, ad-hoc-signed** `aIDE.app` and a drag-to-Applications
DMG. It never publishes, notarizes, looks up signing identities/credentials, or uses a
Developer ID. This is **not a distribution-ready release**: ad-hoc signing is not trusted
by Gatekeeper, and a downloaded/quarantined copy may be blocked. For a trusted local
build, use macOS's explicit Open Anyway workflow if offered; do not disable Gatekeeper
globally. Distribution to other users needs a separate Developer ID signing/notarization process.

Prerequisites:

- macOS, Node **22.12+**, pnpm (lockfile v9 compatible; pnpm 10 recommended), and Xcode
  Command Line Tools (`xcode-select --install`, including the compiler, SDK, Python 3 and
  `make` needed by node-gyp). The script also checks the macOS `ditto`, `hdiutil`, `lipo`,
  `codesign` and `PlistBuddy` utilities.
- A normal, matching-architecture development install: `pnpm install --frozen-lockfile`.
  This downloads Electron and builds the checkout's development native modules. Do this
  explicitly before packaging, not as an implicit step of the DMG script.
- The pnpm store must already contain the locked production packages. Staging uses
  `--offline --prod --frozen-lockfile --ignore-scripts` and fails rather than downloading
  missing packages or changing the lockfile. The subsequent forced native **source**
  rebuild may fetch Electron headers/node-gyp tooling if not already cached; provision
  those caches separately for an offline build. There is no new packaging dependency.

From this repository:

```sh
pnpm build:dmg                 # executing Node's host architecture (arm64 or x64)
pnpm build:dmg --arch arm64    # optional; must match the executing Node architecture
pnpm test:dmg                  # isolated mock tests; no install, build, signing or network
# equivalent test command: node --test scripts/build-dmg.test.mjs
```

The script runs `pnpm build`, then copies **all of `out/`**, including the six main
entries (`index`, `projectTools`, `browserTools`, `testTools`, `agentTools`, `agentGuard`), shared
chunks, preload, renderer and assets. `Contents/Resources/app/` is intentionally
unpacked: existing resource paths, dynamic Playwright resolution, and tool scripts run
with `ELECTRON_RUN_AS_NODE=1` keep working. Electron's RunAsNode fuse is left enabled.
Only the icon resources used at runtime are added; no source, repository metadata, user
caches/data, browsers, credentials, or external agent CLIs are copied.

A separate frozen production install in staging resolves pnpm's full transitive runtime
closure (including `@playwright/mcp` and `playwright-core`), using file copies from the
store and internal symlinks only. It does not prune/rebuild checkout dependencies.
`better-sqlite3` and `node-pty` are forcibly rebuilt from source **in staging** for the
installed Electron version and target architecture. Native architecture, node-pty's
executable `spawn-helper`, signature validity, SQLite in-memory access, PTY startup and
dynamic Playwright imports are checked before creating the image. This is not a full
GUI smoke test. The app uses bundle ID `dev.aide.desktop`, the package version, and
`resources/icon.icns`.

Default output: **`dist/dmg/aIDE-<package-version>-<arch>.dmg`** (currently, for example,
`dist/dmg/aIDE-0.1.1-arm64.dmg`). Open it and copy `aIDE.app` to Applications. The owned
staging directory `dist/dmg/.build-dmg/` is removed on success/failure; the selected
version/architecture's old DMG is removed when a build starts so failure cannot leave a
stale success. Other `dist/` files and other DMG versions are preserved. Symlinked
output/staging paths are rejected. A pre-existing staging directory blocks a second
build; after an interrupted/killed process, inspect it and remove **only**
`dist/dmg/.build-dmg/` once you know no build is active.

Only same-host **arm64/x64** builds are supported, not cross-compilation or universal
images. Under Rosetta, x64 Node means an x64 build; use an x64 Electron install/toolchain
too. For native Apple Silicon output, run arm64 Node/pnpm with matching arm64 Electron.
The script checks the actual installed Electron architecture/version and rejects a
mismatch before building. It uses that installed Electron version for native rebuilding;
keep the development install synchronized with `pnpm-lock.yaml`.

On the destination Mac, git and the configured agent CLIs still need to be installed and
authenticated as described above. Browser tools need an installed Chromium-family browser
(or `AIDE_BROWSER_EXECUTABLE_PATH` pointing to one); the app's existing browser setup may
also provision Playwright's browser cache at runtime. Browser downloads/caches are not
bundled. The packaging process does not authenticate or run an agent/browser.

The tests import the script without launching it and inject subprocesses plus in-memory
build/install/native fixtures. Focused filesystem fixtures live only under
`scripts/.dmg-test-*` and are cleaned afterward, never in OS temp or real
`node_modules/`, `out/` or `dist/`. Passing these tests does **not** establish that a real
DMG was built or that the packaged GUI works.

## OpenRouter and weekly spending

Open **Settings → OpenRouter & spending** (menu button at the top right of the title bar, or the command palette). Save an OpenRouter inference key (use **Change key** later to replace it), then use **Add models from OpenRouter** to pick models. Use
**Test connection** (a free `GET /api/v1/key` request). The key is encrypted with Electron
safeStorage; saving is refused if the OS keychain is unavailable or offers plaintext storage.
The key is app-wide and available to every project. Choose an exact OpenRouter catalog model
in Project settings (or the chat model picker). Existing Claude/Codex defaults and subscription
quotas are unchanged. OpenRouter needs an installed **Codex CLI**, even for non-OpenAI models;
a ChatGPT subscription is not required for this route. No changes are made to `~/.codex` config
or your shell profile. See [OpenRouter's Codex support](https://openrouter.ai/docs/cookbook/coding-agents/codex-cli).

The optional local weekly USD limit applies to all OpenRouter requests made by aide, including
orchestrators, workers, reviewers, chat, background titles, follow-ups, fix rounds and retries
across all projects. Blank (`null`) is unlimited; `0` blocks all requests. Limits accept cents
up to $1,000,000. Weeks start **Monday at 00:00 UTC**; settings show the next reset, billed USD,
reserved USD and remaining allowance. Subscription quota percentages and Claude API-equivalent
estimates are separate. Spending outside aide is outside this local cap. You can configure an
additional [key-side limit in OpenRouter](https://openrouter.ai/settings/keys); aide does not
attempt to update it, since [key updates require a management key](https://openrouter.ai/docs/api/api-reference/api-keys/update-an-api-key).

Each request must reserve its maximum charge in SQLite before the loopback gateway forwards it.
Reservations compete atomically with other requests. The bound uses the model's full context
window (including instructions, tool schemas and image tokens), enforced output/reasoning limits,
request/image fees and matching [provider price ceilings](https://openrouter.ai/docs/guides/routing/provider-selection).
This is conservative: a request may need more remaining allowance than its eventual bill.
Premium explicit caching and priority tiers are disabled. Unknown pricing, unbounded reasoning
or cache charges are refused before spending. Models need tool calling and Responses support;
planning, review, titles and chat also require structured output. Image input requires model
support and bounded pricing; native image generation, audio/video/file modalities, remote image
URLs and paid server tools (including native web search) are unsupported. Requested generated
images follow the existing missing-image behavior. Read-only/workspace permissions and MCP
restrictions remain in force; legacy SSE MCP servers are Claude-only.

[Terminal usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting)
replaces each reservation with billed cost once. Failed, incomplete and cancelled requests can
also be charged. Requests OpenRouter rejects before generating (rate limit, invalid key, insufficient
credits, validation) carry no generation identity and are recorded as $0. Missing costs after a
disconnect or crash remain reserved until a generation lookup confirms them. Some requests never supply an identity or final cost; their reservations
remain held rather than silently becoming free. Restarting, changing a key/limit or deleting a
project never resets spending. Rollover keeps late charges attributed to the original week.
Encrypted old keys are kept only when needed for pending reconciliation; **Remove key** deletes
all retained keys and revokes active gateway access, while preserving the ledger. Without the
original key, an unresolved charge may remain reserved. Credentials and budget management stay
on desktop-local IPC and never enter mobile/relay payloads. Subprocesses receive only a temporary,
revocable loopback credential; real OpenRouter keys stay in the main process.

Tests mock all OpenRouter HTTP traffic. `AIDE_CODEX_SMOKE=1 pnpm test` additionally drives the
installed Codex CLI through the adapter and gateway against a mocked upstream (no paid calls).

## Backup and restore

**Settings → Backup & restore** saves the app data to one `aide-backup-YYYYMMDD-HHmm.tar.gz` file
(mode 0600, because it contains credentials). The file holds `manifest.json`, a consistent snapshot
of `aide.db` made with SQLite's online backup API, `attachments/`, `subscriptions/` and
`remote-identity.enc`. Chat undo checkpoints, codex overlays and Chromium caches are left out.

To restore, aIDE extracts the archive into `<userData>/.restore-staging-*` and validates it. It
rejects path traversal, absolute paths, links and special files, unknown items, a bad manifest and a
database that fails `integrity_check`. You then see a summary to confirm. Confirming restarts aIDE.
At startup, before the database opens, the current data moves to `<userData>/pre-restore-<time>/`
(aIDE keeps only the newest one) and the staged data takes its place. If that swap fails, aIDE moves
the original data back. On another computer the relay identity can't be decrypted, so it's dropped
and paired devices are removed. Absolute attachment and subscription paths are rewritten to the new
data folder.

## App icon

`resources/icon-source.png` is the source of truth. It is a copy of the mobile app's
`mobile-react/assets/icon/icon.png`, so every product shares one icon. `pnpm icons` applies the
macOS rounded-square mask and regenerates:

- `resources/icon.icns` – macOS
- `resources/icon.ico` – Windows (16, 32, 48, 256)
- `resources/icon.png` and `resources/icons/*.png` – Linux / general use
- `src/renderer/public/favicon.png` – renderer favicon

The local macOS DMG uses `.icns` for the application bundle; `.ico` is reserved for future
Windows packaging. The running app uses `icon.png`.

## How it works

| Role | Default | What it does |
|---|---|---|
| Orchestrator | Opus 5.5 | Reads the repo (read-only), writes a plan and picks a complexity tier |
| Workers | Sol 6.1 (hard), Sonnet 5.5 (standard), Terra 6.1 (light), Haiku 5.5 / Luna 6 (trivial) | Implement the task in the task's worktree |
| Reviewer | Opus 5.5 | Reviews the diff; requested changes go back to the same worker session |
| Image generator | Sol 6.1 | Generates bitmap assets requested in the plan before the worker starts |

Each project can override its Orchestrator, Reviewer and Image generator in Project settings (`⌘,`), and copy current global defaults with **Use global defaults**. App-wide Orchestrator/Reviewer defaults (applied to new projects), complexity-tier worker rosters and OpenRouter fallback placement live in **Settings → Models & tiers**: when a primary model hits its usage limit (or its provider or model is unavailable or not logged in), aide skips it and falls back through any remaining models in the matching tier (`Hard` for Orchestrator, model-inferred tier or `Standard` for Reviewer, task tier for Workers), the same tier on the remaining subscription providers, a top-tier model from the first available subscription, and finally enabled OpenRouter fallback models.

**Project context on demand.** Agent prompts stay short: they carry the task and the role's
contract, not the project's instructions. Claude Code and Codex runs (and project chat) receive
aIDE's built-in, read-only `aide_project` MCP server and load only what they need on demand:
`project_overview`, `project_instructions` (verbatim `AGENTS.md` / `CLAUDE.md`, paged losslessly if needed),
`repository_info` (README omitted by default unless `includeReadme: true`), `list_docs`, `read_file`
(default 120 lines with lossless cursor continuation), `task_details` (identity and available sections
by default; history capped at the latest 10 retained runs, defaulting to 3 when requested), and—for
git reviewers with a captured review context—`review_changes` (bounded manifest and patch paging for
diffs above 12,000 characters). Each run gets a private snapshot file (no credentials) that is
deleted when the run ends. Antigravity (`agy`) does not support per-run MCP injection and receives
inline project instructions and repository descriptions (plus private temporary native review packets
when needed) instead. Turn off **Project settings → Project context → Built-in project tools** to
inline `CLAUDE.md` / `AGENTS.md` and repository descriptions into every prompt.

**Codex app integrations and usage accounting.** New projects save `codexApps: false` so bundled
subscription Codex app integrations stay suppressed unless enabled in **Project settings → Agents →
Bundled Codex apps**; existing saved projects without the setting preserve prior behavior, and
OpenRouter always disables bundled apps. Task timelines display normalized terminal usage (total
input, uncached input, cache reads/writes, output, and reasoning detail) separately from billed USD
and API-equivalent estimates. See [Agent context and token efficiency](docs/agent-token-efficiency.md).

**Grill me.** Before work starts (in the new task dialog, or on a task that has not been worked
on yet) **Grill me** has the Orchestrator interview you, read-only and without the CLI's own MCP
servers (Claude, Codex or OpenRouter models), in rounds of questions with recommended answers. The resulting title and description are saved only when you confirm them.

When you revise a plan you can ask the planner to create tasks or split the plan into several
tasks; they appear in Backlog, linked to the plan.

**Image generation.** The orchestrator can request up to eight PNG, JPG or WebP assets with
worktree-relative paths and detailed visual prompts. The image generator creates them before
the worker starts; the worker uses the saved files. Repository assets are committed and reviewed
with the task; workspace assets stay outside repositories and are not committed. Existing files
are reused on retries, and follow-ups do not rerun image generation. Failures and missing assets
appear in Activity and are passed to the worker without stopping the task. Codex runs with
`--enable image_generation` (verified with CLI 0.169.0). Claude Code has no native bitmap tool;
if no generation tool is available, it reports the missing assets instead of faking them.

The **Chat** tab keeps one saved conversation per project. Choose a model in the chat header;
the selection is saved for that project. Until you choose one, chat uses its orchestrator model.
The agent can read project files and search the web, including in folders without a
root git repository. Ask it to create tasks to add real Backlog cards, then open them from
the reply. Chat does not edit project files or start task runs. Drafts survive tab switches;
running replies continue in the background and can be stopped with **Stop**.

**Browser verification for workers.** Worker runs (including resumed fix rounds and provider
fallbacks) receive headless browser access via the built-in `aide_browser` Playwright MCP
server (`out/main/browserTools.js`, isolated context and private temporary output directory
per run, independent of `projectTools` and MCP UI visibility). `agy` workers receive a CLI
screenshot fallback command over the same bundled Playwright runtime. Read-only roles, chat,
title generation and image generation do not receive browser access.

**Quiet test runner for workers.** Unguarded worker runs also receive the built-in `aide_tests`
MCP server (`out/main/testTools.js`, tool `run_tests`) for Claude Code and OpenRouter, and a
CLI fallback over the same entry for Codex, `agy` and `cursor`. Codex invokes the CLI through its
sandboxed shell so test code retains the workspace-write restrictions. Passing commands return only a short
`PASSED` line; failing commands return only extracted test/compiler error details and a path to the
full log in a private temporary directory removed when the run ends. Read-only roles, chat, title
generation, image generation and guarded (`agentGuard`) tasks never receive `aide_tests`.
Every command must pass the irreversible-command and path rules before execution. Calls share one
timeout budget across commands; cancellation kills test processes and removes temporary dependency links.

**MCP connections.** (The MCP settings UI is temporarily hidden behind `SHOW_MCP_SETTINGS` in `src/renderer/src/lib/features.ts`.) Add servers from **Settings → MCP servers** (menu button at the top right of the title bar, or the command palette) using OAuth,
a bearer token, a custom authentication header, or a local stdio command. Choose
connections per project in Project settings. Credentials use system-encrypted
storage and are supplied to Claude Code and Codex for new runs. See [MCP setup and
transport support](docs/mcp.md).

Task lifecycle:

1. **Backlog**: drag a card to **In Progress** (or press Run) to start.
2. aide creates `.aide/worktrees/<task>` on a new `aide/<slug>` branch. `.aide/` is added to
   `.git/info/exclude`.
3. Orchestrator → image generator (when requested) → worker → reviewer, with up to *N* fix rounds. Everything streams into the task's
   Activity timeline.
4. The card moves to **Review** and waits for you. You can request changes, or press
   **Apply to main**: a squash (or merge) commit on your current branch. The worktree and
   branch are removed afterwards.
5. Conflicts never touch your main checkout: main is merged into the worktree instead, and
   either the worker or you (in a worktree terminal) resolves them.

**Folders of several repos.** A project folder does not have to be a git repository. If it
holds several repos (say `api/`, `web/`, `mobile/`, found 1 level deep by default; the search depth can be set in Project settings → Repositories), a new task
starts with the orchestrator, which reads the folder's `AGENTS.md` / `CLAUDE.md` (or the repos
themselves) to work out which repos need changes:

- One repo (an existing one, or a newly created one): the task continues in that repo as usual.
- Several: aide creates one task per repo, each with its own worktree and the worker the
  orchestrator picked, and starts them side by side. The original card moves to Done as their
  parent. Shared contracts (endpoints, payloads) are written into every repo task that needs
  them, and each repo task is reviewed and applied on its own.

The orchestrator sees the list of visible repos and reads their details (branch, origin,
manifests, your descriptions) with the project tools (inline when they are turned off). Repos you hide in the Repos tab are left out and never changed. Each worker and
reviewer is told which repo its worktree belongs to and that it must not touch the others.
When a task needs a codebase that fits no existing repo (a new mobile app, a new service), the
orchestrator can create one: a new folder in the project with a local git repo, one empty
initial commit on `main` and no remote. Add an `origin` before pushing. If it is unclear
whether a new repo is wanted, the orchestrator asks you. A project folder that is itself a git
repo is used directly. Workers in a sub-repo also get the project folder's `AGENTS.md` /
`CLAUDE.md`.

Manual drag & drop is always allowed. Dragging a running task out of In Progress stops its
agents, and dropping a task with unapplied changes into Done asks what to do with them.

Agent permissions: Claude workers run with `--permission-mode auto`, Codex workers use the
`workspace-write` sandbox, and Gemini (`agy`) workers run with `--dangerously-skip-permissions`.
Orchestrator, reviewer, planner and chat are read-only (`agy` runs under a macOS `sandbox-exec`
profile blocking filesystem writes in the workspace/worktree, session `--settings` denying
`write_file(/)`, `edit_file(/)`, and mutating shell/git commands, and read-only instructions).
Antigravity CLI uses a single system login and reports 5-hour and weekly Gemini quota via `agy -p /usage`.
`agy` also serves Claude models (listed under Gemini in the model picker). They have their own 5-hour and
weekly quota, shown as **Claude (agy)** under Gemini in the usage box, and running out of one pool does not
block the other during fallback.

## Shortcuts

`⌘K` commands · `⌘N` new task · `⌃`` toggle terminal · `⌘,` project settings · `⌘1–9` switch project

## Layout

```
src/main            Electron main: SQLite (Drizzle), IPC, agent adapters, pipeline, git, PTY
src/main/agents     claude / codex CLI adapters and stream parsers
src/main/orchestration  pipeline, prompts, worker routing, CLAUDE.md/AGENTS.md context
src/main/projectTools   built-in aide_project MCP server (stdio, out/main/projectTools.js)
src/main/browserTools   built-in aide_browser Playwright MCP & agy CLI (out/main/browserTools.js)
src/main/testTools      built-in aide_tests quiet test runner MCP & CLI (out/main/testTools.js)
src/preload         typed window.aide bridge
src/renderer        React UI (board, task drawer, terminal, settings)
src/shared          types shared by both sides
```

Dev switches: `AIDE_USER_DATA=<dir>` uses a separate database, and `AIDE_DEBUG_PORT=<port>`
opens a DevTools port.
