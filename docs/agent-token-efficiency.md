# Agent Context and Token Efficiency

## 1. Normalized Usage Semantics & Unknown Coverage

`src/shared/agentUsage.ts` and `src/main/agents/parsers.ts` normalize terminal provider usage while retaining existing `inputTokens`, `outputTokens`, `costUsd`, and `costKind` fields:

- **Terminal-only accounting:** Only terminal result / `turn.completed` payloads are counted. Intermediate assistant/step usage events and duplicate Claude `modelUsage` maps are never summed into terminal totals.
- **Verified provider mappings:**
  - **Claude:** `totalInputTokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`; `uncachedInputTokens = input_tokens`; `cacheWriteTokens = cache_creation_input_tokens`; `cacheReadTokens = cache_read_input_tokens`; `reasoningTokens = output_tokens_details.thinking_tokens`. Verified fixture: `4 + 12,568 + 28,165 = 40,737` total input, `206` output, `65` reasoning detail.
  - **Codex:** `totalInputTokens = input_tokens`; `cacheReadTokens = cached_input_tokens`; `uncachedInputTokens = input_tokens - cached_input_tokens` (when `input_tokens >= cached_input_tokens`); `cacheWriteTokens = cache_write_input_tokens`; `reasoningTokens = reasoning_output_tokens`. Verified fixture: `35,529` total input, `25,472` cache read, `10,057` uncached input.
  - **Antigravity (`agy`):** Preserves reported `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, and `reasoningTokens`, leaving derived `totalInputTokens` / `uncachedInputTokens` unknown (`undefined`) until provider semantics are verified across CLI versions.
- **Missing vs zero & reasoning detail:** Only finite nonnegative numbers are accepted. `0` is preserved distinctly from `undefined` (missing). `reasoningTokens` is reported as reasoning detail and is **never** added to `outputTokens`.
- **Historical events & aggregation:** Historical `usage` events without normalized fields remain readable without fabricated totals. `aggregateUsage()` reports per-counter `{ value, known, total, complete }` coverage and keeps OpenRouter `costUsd` (`costKind: 'billed'`, often cost-only) separate from CLI token counts and API-equivalent estimates (`costKind: 'estimate'`).

## 2. Attempt Metrics & Privacy

Each pipeline attempt persists exactly one finalized `attempt_metrics` event via `repo.addRunEvent` into existing `run_events.event` JSON (no SQLite migration or external telemetry service). Fallback attempts are measured as separate runs/events, and outcomes distinguish `succeeded`, `failed`, `cancelled`, `preparation_failed`, and `process_failed`.

- **Measured character counts (never labeled tokens):** `promptChars`, `systemAppendChars`, `outputSchemaChars`, and `projectToolSchemaChars` (when `aide_project` is active) use JavaScript string length measured at the adapter boundary.
- **Privacy:** Only counts, identifiers, SHA-256 `contextDigest` / `stateDigest`, `deliveryConfirmed`, and `{ id, fingerprint }` image descriptors are persisted. Prompt bodies, tool-result bodies, credentials, file paths, and image/base64 contents are never stored in `attempt_metrics`.
- **UI isolation:** `Timeline.tsx` ignores `attempt_metrics` (`default: return null`) so metrics never pollute normal timeline prose.
- **Explicit unknown overhead:** aIDE cannot measure inherited CLI system prompts, user-configured global skills/plugins, or external MCP tool schemas. `toolEventCount` is an operational proxy from adapter streams, not an exact upstream model request count.

## 3. Effective-Context Preparation & Fallback

`src/main/orchestration/runContext.ts` (`prepareEffectiveContext`, `resolveLaunchPolicy`) prepares every attempt (including chat and every pipeline fallback) in strict order:

1. Resolve provider, model, subscription account, and resumable session.
2. Determine adapter capabilities (`adapterCapabilities()`).
3. Prepare built-in `aide_project` snapshot (when supported and enabled).
4. Resolve injectable MCP servers (`resolveMcpForRun`).
5. Select effective context strategy (`project-tools` vs `inline`) and launch policy (`skipProjectDocs`, `codexApps`, `webSearch`, `profile`).
6. Render role-specific prompt (`orchestrator`, `dispatcher`, `planner`, `worker`, `reviewer`, `imageGenerator`), `systemAppend`, schema, and attachments/reference paths.
7. Launch and record `attempt_metrics`.

If snapshot creation fails, `projectToolsScript()` is unavailable, or the provider does not support per-run MCP injection (`gemini`), preparation selects `inline`, restores `skipProjectDocs: undefined` and `projectInstructions(...)` in `systemAppend`, and omits `aide_project` tool instructions. `switchedProviderPrompt` is replaced by role-correct `freshPromptFor` builders so planners, dispatchers, and reviewers keep their exact contracts after cold starts or provider fallback.

## 4. Selective & Bounded Project Tools

All six core tools remain available in `aide_project` (`project_overview`, `project_instructions`, `repository_info`, `list_docs`, `read_file`, `task_details`) with shortened definitions and shared reference guidance consolidated in `PROJECT_CONTEXT_CONTRACT` and MCP `initialize` instructions:

- **`repository_info`:** `README.md` is omitted by default (checked safely against allowed roots) and opt-in via `includeReadme: true` with optional `readmeOffset` / `readmeLimit` and cursor paging.
- **`task_details`:** Defaults to task identity and available section metadata (`summary`, `description`, `attachments`, `parent`, `plan`, `history`). Explicit `history` requests default to the latest 3 entries (chronological) within the retained 10-run window (`historyOffset` / `historyLimit`) and never claim to represent complete task history.
- **`read_file`:** Default reduced from 400 to 120 lines while preserving explicit `offset` / `limit` and adding validated resource-scoped `cursor` continuation for oversized single lines without gaps or lost characters.
- **Instruction files & security:** `project_instructions` stays verbatim and fully accessible via lossless cursors. Hidden-repo, symlink/realpath, `.git`, `.aide`, binary-file, and file-size protections remain intact, and `out/main/projectTools.js` contains no Electron, SQLite/Drizzle, or native-binding imports.

## 5. Complete Review Delivery & Workspace Reports

- **Fail-closed review validation:** `parseReview()` strictly requires `verdict` (`'approve' | 'changes'`), string `summary`, and `string[]` `comments` (nonempty actionable comments required for `'changes'`), rejecting malformed/missing output visibly without auto-retry and preserving worker commits/worktrees.
- **Immutable ranges & non-mutating Git:** `captureReviewContext()` captures immutable commit SHAs (`reviewRange`, `reviewManifest`, `reviewGit*`) using NUL-delimited `--raw`/`--numstat`, `--no-ext-diff`, `--no-textconv`, and `--` separation without staging or modifying the index/worktree. `validateReviewContext()` rejects stale bases, changed HEADs, or dirty worktrees before accepting a verdict.
- **Reviewer-only `review_changes` & 12,000-char inline threshold:** Diffs up to 12,000 characters inline directly; larger diffs deliver the complete manifest and every file patch via `review_changes` (authorized only for `role === 'reviewer'` with a valid captured context; arbitrary paths/revisions/Git args rejected), removing the 150,000-character unconditional clip.
- **Private native review packets:** When `aide_project` is unavailable, `nativeReviewPacket()` streams a complete `0600` temporary packet for verified runtimes (`NATIVE_REVIEW_VERIFIED`) and cleans it on success, failure, cancellation, and fallback. Unverified runtimes fail visibly rather than approving with incomplete context.
- **Workspace reports:** `@workspace` workers handle `<needs_input>` first and end completed-work reports with `<changed_files>["..."]</changed_files>`. `workspaceChangedFiles()` validates every path against workspace roots, visible/hidden repositories, nested `.git` ancestors, `.aide`, and symlinks; reviewers inspect those files directly without Git.

## 6. Worker Continuation, Images, Launch Profiles & `codexApps`

- **Compatible worker continuation:** `contextDigest` tracks stable task/repo/role/provider/model/account/mode/instructions-on-disk; `stateDigest` tracks mutable turn state. Compatible resumed workers receive only fix findings, ordered steering messages, or follow-up deltas; disk edits to `AGENTS.md`/`CLAUDE.md`, legacy sessions without metrics, unconfirmed delivery (`deliveryConfirmed: false`), or account/provider/model changes trigger complete cold-start bootstrapping.
- **Per-session image deduplication:** `imageFingerprints()` hashes attachment bytes and records `confirmedImages: [{ id, fingerprint }]` only on `deliveryConfirmed: true`. Compatible resumed workers receive only new or byte-changed images in `opts.images` (avoiding repeated Codex `--image` inputs) while keeping prior images in `opts.readablePaths`; fresh reviewers always receive full relevant images independently.
- **Launch profiles & `codexApps`:** Profiles (`worker`, `read-only`, `chat`, `title`, `image`) apply supported restrictions consistently across `exec` and `resume`. `ProjectSettings.codexApps?: boolean` is stored explicitly as `false` in `createProject()` for new projects while remaining absent in `DEFAULT_SETTINGS` so existing projects keep prior behavior. OpenRouter always forces `--disable apps`, `web_search="disabled"`, and `--disable image_generation`.
- **Chat & titles:** Chat restores inline/native `projectInstructions` and clears `skipProjectDocs` whenever `prepared.useTools` is false, while preserving history budgeting and `{reply, tasks}` authorization. Title generation uses `profile: 'title'`, `readOnly: true`, `webSearch: false`, `skipProjectDocs: true`, `codexApps: false`, and no `mcpServers`.

## 7. Runtime Capabilities & Installed-Runtime Check Outcomes (2026-11-20)

| Provider / CLI | Per-run MCP | `skipProjectDocs` | `webSearch` off | `codexApps` off | Title `noTools` / `ephemeral` | Native ref (`NATIVE_REVIEW_VERIFIED`) | Installed check result |
|---|---|---|---|---|---|---|---|
| `claude` (Claude Code 2.1.328) | Yes | Unsupported | `--tools` omits WebSearch/WebFetch | Unsupported | `--tools ""`, `--disable-slash-commands`, `--no-session-persistence` | `false` | Hit `429 usage_limit_reached` (5-hour limit) during live read probe; cannot mark verified |
| `codex` (codex-cli 0.169.0) | Yes | `-c project_doc_max_bytes=0` | `-c web_search="disabled"` | `--disable apps` (exec & resume) | `--ephemeral` (no zero-tools flag) | `false` | Live `codex exec` returned `"Your workspace is out of credits"`; cannot mark verified |
| `openrouter` (via Codex CLI) | Yes | `-c project_doc_max_bytes=0` | Forced off | Forced off | `--ephemeral` | `false` | `AIDE_CODEX_SMOKE=1` mocked-upstream smoke passed; shares Codex runtime (`false`) |
| `gemini` (Antigravity `agy` 1.5.13) | No (native MCP only) | Unsupported | Unsupported | Unsupported | `--disable-slash-commands` (no `noTools`/`ephemeral`) | `true` | Passed `sandbox-exec` + `READ_ONLY_SETTINGS` + `--add-dir` reading `0600` temp file; `--disable-slash-commands` passed |

## 8. Baseline vs Final Measurements & Reviewer-Reuse Gate

### Deterministic prompt/boilerplate fixtures (`test/fixtures/prompt-baseline.json` vs `test/prompt-efficiency.test.ts`)

| Artifact | Baseline (chars) | Final (chars) | Boilerplate reduction | Notes |
|---|---:|---:|---:|---|
| `orchestrator` prompt | 2,679 (2,459 boilerplate) | 1,635 (1,415 boilerplate) | **-42.5%** | Retains full `<task>`, roster indexes/tiers, image & `"question"` contracts |
| `worker` prompt | 2,254 (1,888 boilerplate) | 1,248 (882 boilerplate) | **-53.3%** | Retains full `<task>`, `<plan>`, `<needs_input>` |
| `reviewer` prompt | 2,019 (1,718 boilerplate) | 1,302 (1,001 boilerplate) | **-41.7%** | Retains full `<task>`, worker summary, diff/retrieval contract, strict JSON |
| `dispatcher` prompt | 5,115 (4,895 boilerplate) | 2,401 (2,181 boilerplate) | **-55.4%** | Retains independent assignments, identical shared contracts, `@workspace` |
| `planner` prompt | 2,300 (2,080 boilerplate) | 1,463 (1,243 boilerplate) | **-40.2%** | Retains detailed Markdown sections, `<needs_input>` |
| **Total role boilerplate** | **13,040** | **6,722** | **-48.5%** | Exceeds >=25% target with semantic assertions |
| `systemAppend` (`toolsInstructions`) | 530 | 234 (workspace) / 0 (git repo) | **-55.8% / -100%** | `includeContract: false` when prompt carries `PROJECT_CONTEXT_CONTRACT` |
| `ORCHESTRATOR_SCHEMA` | 1,032 | 603 | **-41.6%** | Duplicate prose descriptions removed |
| `dispatchSchema()` | 1,797 | 874 | **-51.4%** | Duplicate prose descriptions removed |
| `REVIEW_SCHEMA` | 244 | 244 | 0.0% | Minimal contract preserved |
| `chat` / `title` prompts | 1,117 / 495 | 1,133 / 495 | — | Chat & title contracts preserved |

### Live-model evaluation & reviewer-reuse decision

- **Limitation:** Repeated authenticated live-model A/B comparisons across the 10 representative scenarios (trivial edit, feature/bug, cross-repo contract, >150,000-char diff with seeded defect, multiple fix rounds, image-led steering/follow-up, provider fallback, tools-disabled/snapshot failure, detailed planning, chat & title generation) could **not** be completed in this environment because installed `codex` reported out-of-credits and installed `claude` hit its 5-hour usage limit.
- **Character counts vs tokens:** Character reductions above verify prompt/boilerplate efficiency only and are **not** claimed as total token savings. Inherited CLI context, external tools, and conversation history dominate total provider usage.
- **Reviewer-reuse gate (T12):** Because actual repeated normalized input/uncached input, cost, and defect-detection parity could not be measured on live runtimes, **`REVIEWER_REUSE_ENABLED` remains `false`** and every entry of **`REVIEWER_REUSE_BY_PROVIDER` remains `false`**.
