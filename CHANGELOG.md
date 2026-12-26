# Changelog

All notable changes to AivoCode (`aivocode` / `aivo`) are documented here.
This project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.7.0] — 2026-12-26

### Added
- Run `doctor --offline --self-test --json` against disposable workspaces. Discover a custom Chromium binary with `AIVO_BROWSER_PATH`.
- Inspect the live catalog and account with `models --json` and `status --json`. Enable an explicit secondary protocol with `--fallback-wire`.
- Validate local schema references, nested and conditional constraints, Unicode lengths and distinct items before accepting structured answers.
- Exercise the packed CLI with `npm run check:package` and 20 scripted end-to-end scenarios.
- Repeatable `--verify <command>` checks for `run`, `-p` and `workflow`, with bounded repairs, JSON and JSONL evidence, and explicit failure exit codes.
- Preview `/undo`, `/redo` and `/rewind` with `--dry-run` or `--diff`. Detect changes made outside the agent before restoring a checkpoint.
- Exercise the compiled CLI with `npm run eval` and a local scripted gateway. Measure session listing separately with `node scripts/bench-sessions.mjs` after building.

### Fixed
- Preserve late token counts and split UTF-8 input. Avoid appending a second answer after visible partial output.
- Protect concurrent sessions and stale transcripts. Reject unsupported schema assertions before contacting the gateway.
- Track language servers during startup, cancel pending initialization on restart, and wait for their pipes to close on shutdown.
- Preserve native process exit codes in Windows AppContainer, keep read-only checkouts under Linux temporary paths visible, and mask private home folders after mounting a workspace.
- Reject ambiguous, incomplete or stale patches. Validate all destinations before applying an edit, roll back earlier writes on failure, and report diffs for every affected file.
- Preserve editor changes and notebook extension data. Reject unsupported cells before rewriting a notebook.
- Reject incomplete tool streams across the three wire formats. Share task limits across delegates, review, schema corrections and verification repairs. Stop repeated identical failures and respect cancellation.
- Keep Git merges out of the primary staging area. Preserve conflicting worktrees, expose their paths and mark the result incomplete.
- Select sessions from the active workspace, preserve redo after read-only prompts, and read message counts from new session headers with a legacy fallback.
- Keep metrics separate from machine-readable stdout. Validate the final workflow stage and accept scalar JSON values.
- Load help and version information without starting the agent runtime. Keep foreground retry timers alive until the next request or cancellation.
- Wait for background job handles on CLI shutdown. Prevent late events from overwriting stopped jobs and preserve unrelated files in the job directory.

## [1.6.1] — 2026-12-15

Accurate Live Model Capabilities, Context Window & Max Output Parsing, Plus Faster 3-OS CI Matrix.

### Fixed
- **Live Model Capabilities, Max Context Window & Pricing Parity (`src/aivokey-client.ts`, `src/agent.ts`, `src/ui/modal-options.ts`, `src/repl.ts`):**
  - Updated `parseModelRow()` to read native AivoKey `/v1/models` fields (`context_window`, `max_output_tokens`, `supports_tools`, `supports_vision`, `supports_reasoning`, `prompt_cache`, `capabilities`, `input_modalities`, and `pricing.input_per_1m_usd` / `cached_input_per_1m_usd` / `output_per_1m_usd` / `cache_write_5m_per_1m_usd`) in addition to OpenRouter/OpenCode fields — fixing models previously falling back to `128K ctx`, `8192 maxOutput`, `$0/$0`, and empty capabilities.
  - Updated `AivoAgent.getActiveModelInfo()` to match case-insensitively and across routing modifier suffixes (`:nitro`, `:floor`, `:free`, `:online`) so TUI context gauges and auto-compaction always use the active model's real context window.
  - Updated `buildModelOptions()` (`Ctrl+K` picker) and `formatModelsTable()` (`/models` & `aivo models`) to display both `vision` badges and `Ctx / Out` limits accurately, and refreshed `DEFAULT_AIVOKEY_CATALOG` with current live AivoKey models.
- **GitHub Actions macOS Queue Tuning (`.github/workflows/ci.yml` & `.github/workflows/release.yml`):** Scoped `macos-latest` to Node `22` LTS (while `ubuntu-latest` and `windows-latest` continue verifying Node `20`, `22`, `24`) to avoid GitHub macOS arm64 runner acquisition timeouts during releases.

## [1.6.0] — 2026-12-15

CI/PR Code Review Integration (SARIF 2.1.0 & Idempotent PR Commenter), Session Time-Travel (`/rewind` & `/fork [turn]`), Headless Structured Output (`--output-schema`), IDE Auto-Configurator (`aivo ide setup`), Stage-3 Modularization, and Headless Mock-TTY TUI Integration Tests.

### Added
- **CI/PR Code Review (`aivo review --format sarif --comment`):** Added **SARIF 2.1.0** renderer (`renderReviewSarif`), `--format text|json|sarif`, `--out <path>`, idempotent GitHub Pull Request comment publisher (`--comment`, `--pr <num>`) with embedded HTML marker (`<!-- aivocode-review-comment -->`) supporting GitHub REST API (`GITHUB_TOKEN` + `GITHUB_REPOSITORY`) and shell-less `gh` CLI fallback, plus reusable workflow template `docs/github-action-review.yml`.
- **Session Time-Travel & Turn-Aware Forking (`/rewind`, `/fork [turn]`, `aivo sessions fork`):** Added `CheckpointManager.listTurns()` and `rewindTurns()`, `countUserTurns()`/`sliceMessagesToUserTurn()`/`truncateMessagesByUserTurns()` in `src/session.ts`, `/rewind <n|turnId> [--files-only|--messages-only]` with automatic safety-fork session backup, `/fork [turn]`, enriched `/checkpoints` turn listing, and `aivo sessions fork <id> [--at <turn>] [--json]`.
- **Structured Output CLI (`--output-schema` & `--schema-retries`):** Added zero-dependency recursive JSON Schema validator (`src/schema-validate.ts`) supporting `type`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, numeric/string bounds, `pattern`, `allOf`/`anyOf`/`oneOf`, corrective auto-retry turns, `structuredOutput` embedding in `--json`/`--events-json`, and CI exit code `2` on validation failure.
- **IDE Auto-Configurator (`aivo ide status|setup`):** Added `src/ide-setup.ts` with JSONC-tolerant parsing (preserving URL literals), timestamped `.bak` backups, `--dry-run`, `--workspace`, and zero-secret ACP setup (`aivo acp`) for **Zed**, **VS Code**, **Cursor**, and **JetBrains**.
- **Stage-3 Modularization & Headless Mock-TTY TUI E2E Harness:** Extracted `src/ui/tui/modal-dispatch.ts`, `src/cli/review-cmd.ts`, and `src/cli/sessions-cmd.ts`; added injectable `TuiInputStream`/`TuiOutputStream` (`options.io`) to `startFullScreenTui` in `src/ui/fullscreen.ts`; added 4 new test suites (`test/ci-review-sarif.test.ts`, `test/time-travel-and-schema.test.ts`, `test/ide-setup.test.ts`, `test/tui-headless-e2e.test.ts`).

### Fixed
- **Standalone `Esc` Key Flush in Full-Screen TUI:** Fixed `createStdinInputDecoder()` (`src/ui/keyboard.ts`) and `startFullScreenTui` (`src/ui/fullscreen.ts`) so standalone `Esc` (`\x1b`) presses on non-Kitty terminals are flushed after a 35ms timeout instead of remaining stuck in `pendingEsc` until the next keypress (discovered directly by the new headless mock-TTY E2E test suite).
- **Windows CI Anti-Flake:** Increased subprocess startup wait/test timeouts in `test/v2-fixes.test.ts` and `test/hooks-plugins.test.ts` and hardened Windows temp-dir cleanup against transient `EPERM` lock races on contended CI runners.

## [1.5.0] — 2026-12-14

Project Onboarding (`aivo init`), Structured Code Review & TUI Diff Review Modal (`aivo review` / `/review`), Plugin & MCP Scaffolding, Cross-Platform Browser Fix, Automated Release Pipeline, and Stage-2 Modularization.

### Added
- **Project Onboarding & Smart Scaffolding (`aivo init` & `/init`):** Added `src/init.ts` to auto-detect repository stacks (Node/TS/pnpm/npm/yarn/bun, Python/uv/poetry/pip, Go, Rust, Flutter/Dart, Android/Gradle, Docker, monorepos), build/test/lint commands, recommended team & LSP hints, and generate a tailored `AGENTS.md` plus optional non-secret `.aivokey.json` (`--dry-run`, `--force`, `--with-config`, `--json`).
- **Code Review Engine & Interactive TUI Diff Review (`aivo review` & `/review`):** Added `src/review.ts` for shell-less Git diff collection (`--staged`, `--base <branch>`, working tree), structured JSON findings parser (`critical|high|medium|low|info`), CI gate exit code `2` via `--fail-on <severity>` + `--json`, and an interactive full-screen TUI Diff Review modal (`src/ui/tui/review-modal.ts`) with per-file unified diff previews, AI review/fix, and single-file revert.
- **Ecosystem Scaffolding (`aivo plugins init` & `aivo mcp add/remove/presets`):** Added `src/scaffolding.ts` to scaffold subprocess-isolated `plugin.json` + `index.mjs` templates (`--workspace`, `--capabilities`, `--force`), manage global MCP server entries (`--preset`, `--url`, `--command`, `--args`, `--approval`), and list curated MCP presets (`/mcp presets`).
- **Automated Release Pipeline & Hygiene Linter:** Added `.github/workflows/release.yml` (3-OS matrix verification, tarball packing, `SHA256SUMS.txt`, GitHub Release upload, optional npm publish) and zero-dependency static hygiene linter `scripts/lint.mjs` (`npm run lint`) integrated into `npm run check` and CI.
- **Stage-2 Modularization & Tests:** Extracted `src/tools/web-tools.ts`, `src/ui/tui/review-modal.ts`, and `src/ui/tui/elicitation-modal.ts`; added `test/init-scaffolding.test.ts` and `test/review-workflow.test.ts`.

### Fixed
- **Cross-Platform `browser_navigate` Path Resolution:** Fixed `resolveBrowserUrl()` in `src/browser.ts` so absolute POSIX paths (`/tmp/.../index.html`) are never doubled against `cwd` and Windows drive paths (`C:\...`) are cleanly converted to `file://` URLs. Upgraded GitHub Actions CI matrix to Node `20`, `22`, `24` across Linux, macOS, and Windows with Actions v6/v7 (9/9 green).

## [1.4.0] — 2026-12-13

Browser Device-Flow Login, Full ACP IDE Parity, MCP Interactive Elicitation & Sampling Guardrails, Plugin Manifest & Capability Sandbox, BM25 Smart Memory, Session Search/Export, and Git Workflows.

### Added
- **Browser Device-Flow Login (`aivo login --browser` & `/login --browser`):** Added RFC 8628-style device authorization client (`src/browser-auth.ts`) pairing with AivoKey Developer Console (`/console/cli-auth`), safe shell-less OS browser launch (`--no-open` and `--auth-url` supported), interactive `aivo login` Browser vs Manual chooser, `avk-...` key format validation & redaction, and strict global-only credential persistence.
- **Full ACP IDE Parity (`HostCapabilitiesBridge`):** `AcpServer` now bridges client-advertised `fs/read_text_file`, `fs/write_text_file`, and `terminal/create|wait_for_exit|output|kill|release` capabilities into `read_file`, `write_file`, `edit_file`, `apply_patch`, and foreground `run_shell` (preserving permission checks, checkpoints, env scrubbing, and automatic fallback on `-32601`).
- **MCP Interactive Elicitation Forms & Sampling Cost Guardrails:** Added zero-dependency JSON Schema form parser/validator (`src/mcp-elicitation.ts`), interactive `"mcp_elicitation"` form modal in full-screen TUI Studio (`src/ui/fullscreen.ts`), field-by-field readline form prompt in mini REPL (`src/repl.ts`), and pre-flight `BudgetTracker` cost enforcement + actual cost notices for MCP `sampling/createMessage`.
- **Plugin Manifest (`plugin.json`) & Subprocess Capability Sandbox:** Added manifest plugin discovery (`<dir>/<name>/plugin.json`), explicit capabilities (`tools`, `hooks`, `env`, `network`), automatic tool namespacing (`plugin_<name>_<tool>`), isolated Node.js subprocess worker (`src/plugin-worker.ts`) with scrubbed env, network `fetch` blocking, and 30s timeout, global-only opt-in policy (`plugins.enabled`/`disabled` in `~/.aivokey/config.json`), and `aivo plugins [list|enable|disable|inspect]` / `/plugins`.
- **Smart Memory (BM25 + Locking), Session Search/Export & Git Workflows:** Upgraded `SelfLearningMemory` (`src/memory.ts`) to Okapi BM25 (`k1=1.2`, `b=0.75`) over weighted fields with recency decay, strict zero-match filtering, cross-process `.lock` synchronization, `edit()`, `prune()`, and `/memory edit|prune`. Added `SessionStore.searchSessions()` (`aivo sessions search` / `/sessions search`), Markdown & XSS-safe standalone HTML session exporter (`src/session-export.ts`, `aivo sessions export` / `/export`), and Git workflow helpers (`src/git-workflow.ts`, `/commit`, `/pr`).
- **Tests:** Added `test/browser-auth.test.ts`, `test/acp-ide-and-mcp-forms.test.ts`, `test/plugin-sandbox.test.ts`, and `test/memory-session-git-v14.test.ts`.

## [1.3.0] — 2026-12-11

SHA-256 verified auto-updates, cost & turn budget guardrails, live OTLP/HTTP trace export, and TUI Ergonomics v2.

### Added
- **SHA-256 Verified Auto-Update & Async TUI Badge:** `aivo update` now downloads the release tarball into a private temp directory, verifies SHA-256 (`timingSafeEqual`) and byte size before running `npm install -g --force` on the verified local archive (without `shell: true` on Windows, eliminating `DEP0190`), supports `--dry-run` and `--allow-unverified`, and checks for newer releases asynchronously after TUI startup with a persistent header pill (`↑ vX.Y.Z`) and `/update`.
- **Cost & Turn Budget Guardrails:** Added `src/budget.ts`, `--max-cost-usd` (`AIVO_MAX_COST_USD`), `--max-turns` (`AIVO_MAX_TURNS`), `budgets` config (strictly bounded against workspace loosening), `/budget` slash command, sidebar budget gauge, interactive budget-exceeded modal in TUI (`Continue`, `Stop`, `Remove cap`), and exit code `2` + `budget_warning`/`budget_exceeded` events in `--events-json` headless runs.
- **Live OTLP/HTTP Trace Exporter:** Added zero-dependency `OtlpHttpExporter` in `src/telemetry.ts` supporting `--otlp-endpoint` (`OTEL_EXPORTER_OTLP_ENDPOINT`), `OTEL_EXPORTER_OTLP_HEADERS`, automatic `/v1/traces` normalization, batched POST with retry on 429/5xx, secret redaction, Workspace Trust gating (`telemetry.otlpHeaders` global/env-only), and graceful `tracer.flush()` on exit.
- **TUI Ergonomics v2:**
  - **Follow-Up Prompt Queue (`src/ui/tui/prompt-queue.ts`):** Submit follow-up instructions with `Enter` while the agent is busy (`Queued (N)` header badge, auto-drain after turn completion, `Esc` restores the next queued prompt to the composer so typed text is never lost, plus `/queue [list|clear]`).
  - **Live Transcript Search (`src/ui/tui/search.ts`):** `Ctrl+F` / `/find` inline search strip with ANSI-safe match highlighting, centered scroll jump, and `Enter`/`Shift+Enter` navigation (available both idle and busy).
  - **Quick Copy Shortcuts:** Added `Alt+C` to copy the last code block immediately (idle & busy) and `/copy diff` to copy the current git diff to clipboard.
  - **Interactive Worktree Conflict Resolution Modal:** When `mergeWorktree()` encounters conflicts, TUI now presents `[Ask Agent to Resolve]`, `[Inspect Diff]` (scrollable unified diff preview), `[Keep Worktree (Manual)]`, and `[Discard Worktree]`.
  - **Live Multi-Agent Progress Panel:** Enriched `SubagentRunRecord` with live elapsed timers, active tool names, tool call counts, cumulative cost, and `[CONFLICT]` badges in both the right sidebar and the live-refreshing `Alt+U` modal.
- **Tests:** Added `test/budget-and-otlp.test.ts` and `test/tui-ergonomics-v13.test.ts`, and expanded `test/update.test.ts` (45 test files / 326 tests).

## [1.2.0] — 2026-12-11

Security hardening, runtime stability, protocol/TUI correctness, and modularization release.

### Added
- **Workspace Trust Gate:** Untrusted workspaces now default-deny project `baseUrl`, `hooks`, `mcpServers`, `lspServers`, `plugins`, `commands`, `skills`, and `mode`/`sandbox`/`permissions` relaxations until explicitly trusted via `aivo trust`, `/trust`, `--trust-workspace`, or the interactive startup prompt. Added `aivo trust list` and `aivo trust revoke`.
- **Memory & Telemetry Lifecycle:** Added `memory_forget` tool and `/memory delete <id>`, persistent metrics snapshots at `~/.aivokey/metrics.json` for `aivo metrics`, parallel `subagent` batching, and `worktree.abort()` for failed/cancelled subagent runs.
- **Regression Coverage:** Added `test/security-hardening.test.ts` and `test/stability-fixes.test.ts` covering Workspace Trust, credential isolation, SSRF, OAuth CSRF/XSS, Linux sandbox args, TUI infinite-loop guards, telemetry, checkpoints, worktrees, `fs-util`, and `shell-util` (43 test files / 304 tests).

### Security
- **Credential Isolation:** `apiKey`, `setupCompleted`, and `trustedWorkspaces` are never written to or read from project `.aivokey.json`; `writeFileAtomic` no longer `chmod 0700`s workspace roots; auto-hydration in `context.ts` honors `PermissionEngine` read deny rules (blocking `.env`).
- **PermissionEngine & Path Hardening:** Fixed multi-level symlink traversal in `policyRealPath`, `..env` false rejection in `isPathInside`, path-traversal/basename/defaults bypasses, and multi-line shell injection (`dotAll` regex).
- **Env & Secret Scrubbing:** Expanded secret env scrubbing (`PGPASSWORD`, `MYSQL_PWD`, `*_PAT`, `*_DSN`, `*_URI`, proxy credentials), blocked `${SECRET}` expansion in MCP/LSP configs, and applied `buildChildEnv` in `shell-util` and `computer-use`. Built-in slash commands always take precedence over custom commands (preventing `/login` hijacking).
- **SSRF, OAuth, Sandbox, Computer-Use & Updater:** Fixed IPv4-mapped IPv6 hex & CGNAT detection while unblocking public `fdic.gov`/`fcbarcelona.com` domains; fixed OAuth CSRF missing-state bypass, XSS error escaping, and issuer verification; removed shell interpolation in `computer-use`; prevented writable host cache mounts in Linux `bwrap` `read-only` mode; required HTTPS and safe arg execution in `aivo update`; enforced fail-closed CLI flag validation.

### Fixed
- **Runtime & Lifecycle:** Prevented child subagents from disposing parent `McpManager`/`LspManager` (`ownsSharedResources`); fixed `streamTurn` abort/timeout wiring; preserved worktrees on merge conflict and included committed changes (`baseCommit..HEAD`); cleared stale `redo.json` on `beginTurn()` and stopped empty turns from evicting undo checkpoints; fixed Windows `cmd.exe` verbatim quoting in `shell-util.ts` and PS 5.1 short-circuit `&&`/`||` normalization.
- **Protocols & Tools:** Fixed MCP incremental SSE streaming, same-origin checks, and shared auth store; LSP in-flight init lock & `SymbolInformation[]`; ACP parallel tool calls & `allow-always`; `htmlToMarkdown` preserving `<T>` generics; `apply_patch` `---`/`+++` & blank lines; `anti_slop_audit` `empty_catch` rule; `Tracer.enabled` no-op & secret redaction.
- **TUI & Input Fidelity:** Fixed 100% CPU infinite loop on non-SGR CSI sequences in `sliceToWidth`/`wrapTranscriptLines`; added signal/EOF terminal alt-screen restoration, busy Enter re-entrancy guard, FIFO confirm modal queue, stateful UTF-8/escape/bracketed-paste stdin decoder, grapheme-aware cursor/selection, tab expansion, BMP emoji widths, and consistent `F2`/history/custom-command handling.

### Changed
- Extracted shared primitives (`src/shared/process-tree.ts`, `src/shared/spill-store.ts`), modularized `src/tools/*` and `src/ui/tui/*`, enabled `noUnusedLocals` & `noUnusedParameters`, cleaned `dist/` before builds, removed tracked `aivocode-1.0.0.tgz`, and updated CI to `pnpm --frozen-lockfile` + `macos-latest`.

## [1.1.2] — 2026-11-10

Patch release: the TUI now measures terminal cells instead of string length,
keeps its layout math in one place, and has a testable keyboard.

### Fixed

**Columns were counted in UTF-16 units, not terminal cells**
- `visibleLength` used `String.length`, so every CJK ideograph or emoji was
  measured as one cell while the terminal painted two. Borders, the sidebar
  divider, and the composer caret drifted by one column per wide character.
- New `src/ui/width.ts` implements East Asian Width (W/F = 2 cells), zero-width
  combining marks and joiners, and grapheme clustering via `Intl.Segmenter`, so a
  ZWJ emoji family paints as one two-cell glyph. `padEndVisible`,
  `truncateVisible`, `fitLineToWidth`, `truncateLineToWidth` and the new
  `sliceToWidth` / `sliceTailToWidth` all work in cells and cut only on grapheme
  boundaries.

**Terminal smaller than the viewport emitted more rows than existed**
- `renderFullScreenViewport` forced `cols >= 60` and `rows >= 16`, so an 80x12
  terminal still got 16 rows. That scrolls the alternate screen and corrupts
  every later frame.
- The real size is now used as-is. Below 40x10 the frame is a single notice plus
  blank rows, and it always fills exactly `rows` lines so no stale content
  survives a resize.

**Renderer and mouse hit-testing duplicated the composer layout**
- The row math for the input box lived twice: once in `renderFullScreenViewport`
  and once in `getComposerLineLayout` for clicks. They could drift apart.
- New `src/ui/layout.ts` owns `viewportGeometry`, `computeComposerLayout`,
  `visibleInputWindow` and `scrollWindow`; both paths call it.

**Composer overflowed and misplaced the caret on wide-character input**
- The input line was sliced with `slice(rawLine.length - maxChars)`, so a line of
  Japanese text overflowed the box and the caret sat several columns off.
- New `src/ui/input-line.ts` windows the line in display cells, budgets one cell
  for the caret and one per ellipsis, and maps clicks back to cluster
  boundaries (`charIndexAtCell`).

**Transcript wrap split words**
- `wrapTranscriptLines` hard-broke at the column, mid-word. It now backtracks to
  the last space, indents continuation lines, and reopens the active SGR style;
  only a single word wider than the pane is hard-broken.

**Transcript grew without bound**
- Every tool card, diff hunk and streamed paragraph appended a line, so a long
  session reached tens of megabytes.
- Capped at `MAX_TRANSCRIPT_LINES` (5000), trimmed from the top in `render()`,
  with the streaming assistant/reasoning/tool-progress indices shifted by the
  same amount so in-flight blocks keep splicing correctly. `scrollOffset` is
  clamped after trimming.

**Esc had three different meanings**
- It cleared the selection, then cleared the buffer, and also reset scroll, so
  the viewport could jump unexpectedly. It now does one thing per state in a
  fixed order (close overlay, clear selection, clear buffer) and never scrolls.

**`Ctrl+U` meant two different things**
- It opened the subagent inspector in the full-screen TUI but cleared the line in
  the inline composer.
- `Ctrl+U` now clears the input line in both (readline convention); subagent
  inspection moved to `Alt+U`. README, footer, welcome banner and `/help` updated.

**Dead and duplicated input decoding**
- `parseSgrMouseEvent` and the streaming splitter had separate button-bit
  decoders that could disagree. Both now share `decodeSgrMouse` in
  `src/ui/keyboard.ts`, which also owns CSI-u / modifyOtherKeys translation and
  paste normalization. `fullscreen.ts` re-exports the helpers for compatibility.

**Two input editors had two newline rules**
- `isNewlineKey()` in `src/ui/keymap.ts` is now the single rule for
  Shift+Enter, Alt+Enter, Ctrl+Enter, Ctrl+J and CSI-u modified Enter; the
  composer and the full-screen TUI both call it.

### Changed

- The hotkey contract is a pure function: `resolveHotkey(key, ctx)` with an
  explicit priority of modal, then streaming, then editor. While a turn streams
  only interrupt (`Esc`, `Ctrl+C`), monitoring (`Alt+U`, `Alt+J`, `Ctrl+B`) and
  `Ctrl+U` (clear input) are active.
- Modal filtering, selection wrapping, list windowing and the row builders moved
  to `src/ui/modal-nav.ts` and `src/ui/modal-options.ts`, so they are testable
  without a TTY.
- `fullscreen.ts` keeps only the imperative shell (render loop, agent callbacks,
  command execution) and documents the module split at the top of the file.

### Tests
- New `ui-width-layout.test.ts` (26) covers cell widths, padding/truncation,
  viewport geometry, input windowing, row integrity at 40x10 through 200x50, and
  word wrap for ASCII, CJK and long words.
- New `keymap.test.ts` (12) pins every hotkey and the modal/streaming priority.
- New `modal-nav.test.ts` (6) and `modal-options.test.ts` (7).
- Suite is 41 files / 281 tests, up from 39 / 268.

## [1.1.1] — 2026-11-11

Patch release: the TUI now exposes every command and can switch sessions.

### Fixed

**Slash palette was incomplete and truncated**
- `SLASH_COMMANDS` listed 41 of the 55 commands `handleSlashCommand` handles, so
  `/sessions`, `/new`, `/agents`, `/bg`, `/ps`, `/logs`, `/kill`, `/inspect`,
  `/key`, `/usage`, `/web`, `/settings`, `/quit`, `/subagent-model` and
  `/fast-model` never appeared in the `/` dropdown, the `Ctrl+P` palette, or
  `/help`.
- `computeComposerSuggestions` sliced matches to 8, hiding the rest of the list.
  It now returns every match, and the dropdown scrolls with `↑/↓ N more` and a
  `26-35/54` position indicator instead of clipping.
- Prefix matches rank first, so `/mo` surfaces `/mode` before `/model` and
  `/memory`.

**Sessions could not be switched or resumed from the TUI**
- The `sessions` modal id existed in the type union but nothing ever opened it,
  and the TUI called `handleSlashCommand` with `interactive: false`, so
  `/sessions` only printed a list.
- New Session Switcher on `Ctrl+R` or `/sessions`: 50 recent sessions with
  model, message count, cost and timestamp. `Enter` resumes in place and the
  transcript replays from history; `Del` deletes a saved session (the active one
  is protected). `/new`, `/clear` and `/fork` use the same path.
- Starting with `-c` / `-s <id>` now replays the conversation into the
  transcript instead of opening an empty screen.

**Resuming leaked session-scoped state**
- Only `agent.session` was swapped, so `/undo` kept reading the previous
  session's checkpoint directory and `/jobs` the previous job directory.
- New `AivoAgent.switchSession()` rebuilds the `CheckpointManager` and
  `BackgroundJobManager` for the new session id, resets todos and subagent runs,
  and syncs model and wire.

**CLI**
- `aivo sessions` prints the resume hint (`-c`, `-s <id>`, `Ctrl+R`) and
  supports `--json`.

### Tests
- New `slash-command-coverage.test.ts` fails when a command is handled but
  unlisted, or listed but unhandled, and pins the untruncated palette.
- Added TUI render tests for a 54-item dropdown and the session modal, plus a
  `switchSession` isolation test.
- Fixed two Windows teardown races in the LSP and MCP suites.

## [1.1.0] — 2026-11-10

Feature release: closes the remaining capability gaps against other coding-agent
harnesses, plus the security and reliability fixes found while building them.

### Added

**MCP**
- Streamable HTTP, legacy SSE, and stdio transports with resources, prompts,
  pagination, and per-server `sandbox` / `network` / `approval` policy.
- OAuth 2.1 for remote servers: RFC 9728 discovery, Dynamic Client
  Registration, Authorization Code + PKCE, persisted tokens, and refresh.
- `aivo mcp auth [server]` for the interactive authorization flow.
- Sampling (`sampling/createMessage`), elicitation (`elicitation/create`), and
  server notifications (`notifications/message`, `notifications/progress`),
  advertised only when a handler is wired.

**Code intelligence**
- LSP client and `lsp_*` tools: diagnostics, hover, definitions, references,
  document symbols, and workspace symbols. Diagnostics are appended after edits.
- `aivo lsp [--json|restart [server]]`.

**Editor and headless integration**
- ACP v1 server (`aivo acp`) for Zed, Neovim, and VS Code bridges.
- Versioned JSONL event stream: `aivo run "<prompt>" --events-json`.

**Automation**
- Browser automation over the Chrome DevTools Protocol: `browser_navigate`,
  `browser_snapshot`, `browser_interact`, `browser_screenshot`.
- Jupyter notebook editing: `notebook_read`, `notebook_edit`.

**Durability**
- Persistent `/undo` checkpoints per session (`~/.aivokey/checkpoints/<id>`).
- Persistent background jobs (`~/.aivokey/jobs/<id>`) with lost-job detection
  and `/jobs restart <id>`.

**Extensibility**
- Lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`,
  `PostToolUse`, `Stop`, `SessionEnd`) with JSON payloads and exit-code
  semantics.
- Custom slash commands from `.aivokey/commands/*.md`.
- In-process plugin runtime with tools and hooks.

**Observability**
- Span trees for turns, model calls, tools, workflow stages, and subagents.
- Prometheus/JSON metrics, Chrome Trace and OTLP export, `aivo trace`,
  `aivo metrics`.

**Security**
- `permissions.ts`: per-kind allow/ask/deny glob rules, plan-mode enforcement,
  and symlink-aware workspace containment.
- OS sandboxing: bubblewrap (Linux), `sandbox-exec` (macOS), and a native
  AppContainer + Job Object helper (Windows), with an advisory fallback.
- Child processes no longer inherit secrets: `run_shell`, background jobs,
  hooks, and MCP stdio get a scrubbed environment, and `AIVOKEY_API_KEY` is
  always denied.

### Fixed
- Plugin tools bypassed the permission gate entirely; mutating plugin tools now
  require approval and are hidden in plan/read-only mode.
- OAuth bearer tokens were written into the user's config object and could be
  printed or re-saved; they now live in private transport state.
- `web_fetch` SSRF guard did not recognize IPv4-mapped IPv6 literals such as
  `::ffff:127.0.0.1`.
- Browser automation leaked a `Page.loadEventFired` listener on every timeout
  or failed navigation, and never removed its screenshot temp directory.
- MCP servers answering `401`/`403` never recovered; the client now forces a
  token refresh and reconnects once.
- Worktree merge did not detect renames/copies and reported every changed file
  as newly added.
- Subagents that mutate files now run in isolated git worktrees and merge back,
  with a safe fallback when the workspace is not a git repo.

### Changed
- Subagent worktree isolation can be disabled with `worktreeIsolation: false`,
  `--no-worktrees`, or `AIVO_DISABLE_WORKTREES=1`.
- Tracing is opt-in; metrics are always available through `MetricsRegistry`.
- `AIVO_DISABLE_OS_SANDBOX=1` disables the OS shell sandbox (used by tests/CI)
  while path policy stays active.

## [1.0.2] — previous release

- In-place updates: `aivo update`, daily version notice.
