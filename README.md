# aide

A desktop orchestrator for AI coding agents. Write tasks on a kanban board, and a team of
Claude and ChatGPT agents plans, implements and reviews them, each task in its own git
worktree. Models run through your **subscriptions**, using the official `claude` (Claude Code)
and `codex` (Codex CLI) command-line tools, not API keys.

## Requirements

- macOS, Node 22+ and pnpm
- `claude` logged in to your Claude subscription (`claude` → `/login`)
- `codex` logged in to your ChatGPT subscription (`codex login`)
- git

## Run

```sh
pnpm install   # downloads Electron and builds native modules (better-sqlite3, node-pty)
pnpm dev       # start the app
pnpm test      # parser, routing and git worktree tests
pnpm typecheck
```

## App icon

`resources/icon.svg` is the source of truth. `pnpm icons` regenerates everything else from it:

- `resources/icon.icns` – macOS
- `resources/icon.ico` – Windows (16, 32, 48, 256)
- `resources/icon.png` and `resources/icons/*.png` – Linux / general use
- `src/renderer/public/favicon.png` – renderer favicon

The `.icns`/`.ico` files are for future packaging; the running app uses `icon.png`.

## How it works

| Role | Default | What it does |
|---|---|---|
| Orchestrator | Opus 5.5 | Reads the repo (read-only), writes a plan and picks a complexity tier |
| Workers | Sol 6.1 (hard), Sonnet 5.5 (standard), Terra 6.1 (light), Haiku 5.5 / Luna 6 (trivial) | Implement the task in the task's worktree |
| Reviewer | Opus 5.5 | Reviews the diff; requested changes go back to the same worker session |
| Image generator | Sol 6.1 | Generates bitmap assets requested in the plan before the worker starts |

Each project has its own agent roster (Project settings, `⌘,`). The project's `CLAUDE.md` and
`AGENTS.md` are given to every agent, whichever CLI it runs on.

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

**MCP connections.** Add servers from **MCP servers** in the sidebar using OAuth,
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

The orchestrator is given an overview of every visible repo (branch, origin, manifests, short
description). Repos you hide in the Repos tab are left out and never changed. Each worker and
reviewer is told which repo its worktree belongs to and that it must not touch the others.
When a task needs a codebase that fits no existing repo (a new mobile app, a new service), the
orchestrator can create one: a new folder in the project with a local git repo, one empty
initial commit on `main` and no remote. Add an `origin` before pushing. If it is unclear
whether a new repo is wanted, the orchestrator asks you. A project folder that is itself a git
repo is used directly. Workers in a sub-repo also get the project folder's `AGENTS.md` /
`CLAUDE.md`.

Manual drag & drop is always allowed. Dragging a running task out of In Progress stops its
agents, and dropping a task with unapplied changes into Done asks what to do with them.

Agent permissions: Claude workers run with `--permission-mode auto`, and Codex workers use the
`workspace-write` sandbox. Orchestrator and reviewer are read-only.

## Shortcuts

`⌘K` commands · `⌘N` new task · `⌃`` toggle terminal · `⌘,` project settings · `⌘1–9` switch project

## Layout

```
src/main            Electron main: SQLite (Drizzle), IPC, agent adapters, pipeline, git, PTY
src/main/agents     claude / codex CLI adapters and stream parsers
src/main/orchestration  pipeline, prompts, worker routing, CLAUDE.md/AGENTS.md context
src/preload         typed window.aide bridge
src/renderer        React UI (board, task drawer, terminal, settings)
src/shared          types shared by both sides
```

Dev switches: `AIDE_USER_DATA=<dir>` uses a separate database, and `AIDE_DEBUG_PORT=<port>`
opens a DevTools port.
