import { emitKeypressEvents } from "node:readline";
import { PassThrough } from "node:stream";
import { stdin, stdout } from "node:process";
import { execShellCapture } from "../shell-util.js";
import type { AivoWire, ExecutionStrategy, PermissionMode, ReasoningEffort } from "../config.js";
import { saveConfigForWorkspace } from "../config.js";
import type {
  PermissionAction,
  PermissionKind,
  PermissionsConfig,
} from "../permissions.js";
import { AIVO_CLIENT_VERSION } from "../client-identity.js";
import { AGENT_TEAMS, getAgentTeam, type TeamId } from "../teams.js";
import { SLASH_COMMANDS } from "./select.js";
import {
  DEFAULT_AIVOKEY_CATALOG,
  filterEligibleModelsForAccount,
  formatMicroUsd,
  type KeyInspectStatus,
} from "../aivokey-client.js";
import { walkWorkspaceFiles } from "../tools/index.js";
import { buildSystemPrompt, estimateConversationTokens } from "../context.js";
import type {
  AivoAgent,
  WorktreeConflictContext,
  WorktreeConflictResolution,
} from "../agent.js";
import type { BudgetExceededInfo } from "../budget.js";
import {
  coerceAndValidateElicitation,
  initialElicitationValues,
  type McpElicitationFormRequest,
  type McpElicitationFormResult,
} from "../mcp-elicitation.js";
import {
  c,
  getGitBranchLabel,
  renderTodoBoard,
  renderToolCallCard,
  sanitizeTerminalText,
} from "./theme.js";
import { graphemes, textWidth } from "./width.js";
import { renderTerminalMarkdown, renderUnifiedDiff } from "./markdown.js";
import { charIndexAtCell, windowInputLine } from "./input-line.js";
import { isNewlineKey, resolveHotkey } from "./keymap.js";
import {
  buildModelOptions,
  buildSessionOptions,
  buildSubagentOptions,
  modelForRole,
} from "./modal-options.js";
import {
  appendFilterChar,
  backspaceFilter,
  filterModalItems,
  moveSelection,
} from "./modal-nav.js";
import {
  createStdinInputDecoder,
  parseSgrMouseEvent,
  splitMouseAndKeyboardBytes,
  stripMouseEscapeGarbage,
  type SgrMouseEvent,
} from "./keyboard.js";
import type { ChatMessage } from "../protocol.js";
import { applyComposerHotkeys, computeComposerSuggestions } from "./composer.js";
import { computeComposerLayout, viewportGeometry } from "./layout.js";
import { handleSlashCommand } from "../repl.js";
import { fitLineToWidth, truncateLineToWidth, wrapTranscriptLines } from "./tui/wrap.js";
import { isImmediateOnlyCommand, PromptQueue } from "./tui/prompt-queue.js";
import {
  findTranscriptMatches,
  highlightSearchRow,
  scrollOffsetForLine,
  type TranscriptSearchMatch,
} from "./tui/search.js";
import {
  copyTextToSystemClipboard,
  extractLastCodeBlock,
  extractPaneScopedSelection,
  extractSelectedInputText,
  type InputSelectionRange,
  type PaneSelectionRange,
} from "./tui/clipboard.js";
import {
  formatSessionExitBanner,
  renderFullScreenAnsiBuffer,
  renderFullScreenViewport,
  type FullScreenModalState,
  type FullScreenTuiState,
  type ModalOption,
  type SessionExitBannerOptions,
} from "./tui/viewport.js";
import {
  buildElicitationModalItems,
  syncElicitationModalState,
  type PendingElicitationState,
} from "./tui/elicitation-modal.js";
import {
  buildReviewFileDetailOptions,
  buildReviewFileOptions,
  type ReviewModalState,
} from "./tui/review-modal.js";
import {
  buildStructuredReviewPrompt,
  collectReviewDiff,
  revertTrackedFile,
} from "../review.js";

// Re-export pure TUI helpers & types so existing importers of fullscreen.ts keep working.
export {
  copyTextToSystemClipboard,
  extractLastCodeBlock,
  extractPaneScopedSelection,
  extractSelectedInputText,
  findTranscriptMatches,
  fitLineToWidth,
  formatSessionExitBanner,
  highlightSearchRow,
  isImmediateOnlyCommand,
  parseSgrMouseEvent,
  PromptQueue,
  renderFullScreenAnsiBuffer,
  renderFullScreenViewport,
  scrollOffsetForLine,
  splitMouseAndKeyboardBytes,
  stripMouseEscapeGarbage,
  truncateLineToWidth,
  wrapTranscriptLines,
};
export type {
  FullScreenModalState,
  FullScreenTuiState,
  InputSelectionRange,
  ModalOption,
  PaneSelectionRange,
  SessionExitBannerOptions,
  SgrMouseEvent,
};

const BRAILLE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Returns the UTF-16 offset of the start of the grapheme cluster immediately before `offset`. */
function prevGraphemeOffset(text: string, offset: number): number {
  if (offset <= 0) return 0;
  let pos = 0;
  let prev = 0;
  for (const cluster of graphemes(text)) {
    const next = pos + cluster.length;
    if (next >= offset) return pos;
    prev = pos;
    pos = next;
  }
  return prev;
}

/** Returns the UTF-16 offset immediately after the grapheme cluster starting at `offset`. */
function nextGraphemeOffset(text: string, offset: number): number {
  if (offset >= text.length) return text.length;
  let pos = 0;
  for (const cluster of graphemes(text)) {
    const next = pos + cluster.length;
    if (next > offset) return next;
    pos = next;
  }
  return text.length;
}

/**
 * Transcript lines retained in memory. A long session appends a line per tool
 * card, diff hunk, and streamed paragraph, so an unbounded array grows into tens
 * of megabytes. Trimming keeps the tail (what the user is looking at) and drops
 * whole turns from the top.
 */
export const MAX_TRANSCRIPT_LINES = 5_000;

/**
 * Full-screen TUI shell.
 *
 * This module is the *imperative shell*: it owns the terminal, the mutable
 * session state, and the wiring to the agent. Everything that can be decided
 * without side effects lives in a pure module next to it, so it is unit-testable
 * and cannot drift from the shell:
 *
 *   width.ts        display cells for CJK / emoji / combining marks
 *   layout.ts       viewport geometry + composer row offsets (renderer & mouse)
 *   input-line.ts   horizontal scrolling of the input line, caret placement
 *   keymap.ts       which action a keypress means, given the current state
 *   keyboard.ts     raw stdin decoding (SGR mouse, CSI-u, paste normalization)
 *   modal-nav.ts    modal filtering, selection movement, list windowing
 *   modal-options.ts  modal row builders (models, sessions, jobs, teams, ...)
 *   composer.ts     inline composer + suggestion engine (mini mode)
 *   select.ts       the single slash-command registry
 *
 * The shell keeps only the parts that genuinely need the live terminal: the
 * render loop, the agent callbacks, and the command execution path.
 */
export interface FullScreenTuiOptions {
  /** Resolves asynchronously with a newer version string (e.g. "1.3.1") when available. */
  checkUpdatePromise?: Promise<string | null>;
}

export async function startFullScreenTui(
  agent: AivoAgent,
  initialKeyStatus: KeyInspectStatus | null,
  fetchFn: typeof fetch = fetch,
  initialPrompt?: string,
  updateNotice?: string | null,
  options?: FullScreenTuiOptions,
): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY) {
    return;
  }

  let keyStatus = initialKeyStatus;
  let workspaceFiles = walkWorkspaceFiles(agent.config.cwd);
  let gitBranch = getGitBranchLabel(agent.config.cwd);
  // Sidebar stays visible by default (like OpenCode V2); OpenTUI-style pane-scoped mouse selection
  // selects & copies ONLY from the left transcript pane without ever copying the right sidebar!
  let showSidebar = true;
  let selection: PaneSelectionRange | null = null;
  let isDraggingSelection = false;
  let inputSelection: InputSelectionRange | null = null;
  let isDraggingInputSelection = false;

  const transcriptLines: string[] = [
    `${c.cyan("◆")} ${c.bold("Welcome to AivoCode Full-Screen Studio")} ${c.slate("(Native AivoKey Harness)")}`,
    `  ${c.slate("• Type")} ${c.cyan("/")} ${c.slate("for commands,")} ${c.cyan("@")} ${c.slate("to attach files,")} ${c.cyan("!cmd")} ${c.slate("for shell,")} ${c.cyan("/copy")} ${c.slate("or")} ${c.amber("Alt+C")} ${c.slate("to copy code.")}`,
    `  ${c.slate("• Hotkeys:")} ${c.amber("Shift+Tab")} Mode · ${c.amber("Ctrl+K")} Model · ${c.amber("Ctrl+F")} Find · ${c.amber("Alt+U")} Subagents · ${c.amber("Ctrl+P")} Commands · ${c.amber("Ctrl+B")} Sidebar`,
    "",
  ];
  if (updateNotice) {
    transcriptLines.push(`${c.amber("◆")} ${c.white(updateNotice)}`, "");
  }

  /**
   * Replays a session's conversation into the transcript. Used on startup when
   * `-c`/`-s` resumed an existing session, and again whenever the session
   * switcher swaps the live session.
   */
  const replaySessionMessages = (messages: readonly ChatMessage[]): void => {
    for (const message of messages) {
      if (message.role === "user") {
        transcriptLines.push(`${c.cyan("❯")} ${c.white(sanitizeTerminalText(message.content))}`);
      } else if (message.role === "assistant" && message.content.trim()) {
        transcriptLines.push(...renderTerminalMarkdown(message.content).split("\n"));
      }
    }
  };

  if (agent.session.messages.length > 0) {
    transcriptLines.push(
      `${c.slate(`Resumed session ${agent.session.id} (${agent.session.messages.length} messages)`)}`,
      "",
    );
    replaySessionMessages(agent.session.messages);
    transcriptLines.push("");
  }

  let buffer = "";
  let cursorPos = 0;
  let selectedSuggestionIdx = 0;
  let scrollOffset = 0;
  let notice: string | null = null;
  let busyBaseLabel: string | null = null;
  let busyStartedAt = 0;
  let spinnerFrameIdx = 0;
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;
  let activeAbort: AbortController | null = null;
  let modal: FullScreenModalState | null = null;
  let permissionDraft: { kind: PermissionKind; action: PermissionAction } | null = null;
  let pendingPermissionKind: PermissionKind | null = null;
  let permissionRuleTarget: { kind: PermissionKind; index: number } | null = null;
  let pendingConfirmResolve: ((choice: "yes" | "always" | "no") => void) | null = null;
  const confirmQueue: Array<{
    description: string;
    resolve: (choice: "yes" | "always" | "no") => void;
  }> = [];
  const history: string[] = [];
  let historyIdx = 0;

  // Live streaming accumulators for the active assistant turn
  let streamingAssistantLineIdx: number | null = null;
  let streamingAssistantBuffer = "";
  let streamingReasoningLineIdx: number | null = null;
  let streamingReasoningBuffer = "";
  let streamingToolProgressLineIdx: number | null = null;
  let lastProgressRenderAt = 0;
  let pendingStrategyResolve: ((choice: "subagent-driven" | "native") => void) | null = null;
  let pendingBudgetResolve: ((choice: "continue" | "unlimited" | "stop") => void) | null = null;
  let pendingConflictCtx: WorktreeConflictContext | null = null;
  let pendingConflictResolve: ((choice: WorktreeConflictResolution) => void) | null = null;
  let pendingElicitation: PendingElicitationState | null = null;
  let reviewModalState: ReviewModalState | null = null;
  let updateAvailableVersion: string | null = null;
  const promptQueue = new PromptQueue();
  let searchOpen = false;
  let searchQuery = "";
  let searchMatches: TranscriptSearchMatch[] = [];
  let searchActiveIdx = 0;

  let cachedSystemPrompt = "";
  let cachedSystemPromptKey = "";
  let cachedSystemPromptAt = 0;
  const getSystemPromptForState = (): string => {
    const key = `${agent.config.cwd}|${agent.config.mode}|${agent.config.team ?? ""}`;
    const now = Date.now();
    if (key !== cachedSystemPromptKey || now - cachedSystemPromptAt > 5_000) {
      cachedSystemPrompt = buildSystemPrompt(
        agent.config.cwd,
        agent.config.mode,
        agent.config.team,
        agent.lspManager.hasServers(),
      );
      cachedSystemPromptKey = key;
      cachedSystemPromptAt = now;
    }
    return cachedSystemPrompt;
  };

  let ctxCacheKey = "";
  let ctxCacheValue = 0;
  const estimateCachedTokens = (sysPrompt: string): number => {
    const messages = agent.session.messages;
    const last = messages[messages.length - 1];
    const key = [
      sysPrompt.length,
      messages.length,
      last?.content.length ?? 0,
      last?.toolCalls?.length ?? 0,
      last?.images?.length ?? 0,
    ].join("|");
    if (key !== ctxCacheKey) {
      ctxCacheValue = estimateConversationTokens(sysPrompt, messages);
      ctxCacheKey = key;
    }
    return ctxCacheValue;
  };

  const getAvailableCatalog = () => {
    const base = agent.catalog.length > 0 ? agent.catalog : DEFAULT_AIVOKEY_CATALOG;
    return filterEligibleModelsForAccount(base, keyStatus);
  };

  const getExtraCommands = () =>
    agent.customCommands.map((command) => ({
      cmd: `/${command.name}`,
      description: command.description,
    }));

  const computeCurrentSuggestions = () =>
    computeComposerSuggestions(
      buffer,
      workspaceFiles,
      getAvailableCatalog().map((m) => m.id),
      getExtraCommands(),
    );

  const clampScrollOffset = (next: number): number => {
    const cols = stdout.columns || 110;
    const rows = stdout.rows || 30;
    const { mainWidth } = viewportGeometry(cols, rows, showSidebar);
    const compLayout = computeComposerLayout(buffer, cursorPos, rows);
    const wrapped = wrapTranscriptLines(transcriptLines, Math.max(20, mainWidth - 2));
    const reservedRows = (busyBaseLabel ? 1 : 0) + (searchOpen ? 1 : 0);
    const availRows = Math.max(1, compLayout.bodyHeight - reservedRows);
    const maxSc = Math.max(0, wrapped.length - availRows);
    return Math.max(0, Math.min(maxSc, next));
  };

  const recomputeSearchMatches = (jumpToActive = true): void => {
    const cols = stdout.columns || 110;
    const rows = stdout.rows || 30;
    const { mainWidth } = viewportGeometry(cols, rows, showSidebar);
    const compLayout = computeComposerLayout(buffer, cursorPos, rows);
    const wrapped = wrapTranscriptLines(transcriptLines, Math.max(20, mainWidth - 2));
    searchMatches = findTranscriptMatches(wrapped, searchQuery);
    if (searchMatches.length === 0) {
      searchActiveIdx = 0;
      return;
    }
    if (searchActiveIdx >= searchMatches.length) searchActiveIdx = 0;
    if (searchActiveIdx < 0) searchActiveIdx = searchMatches.length - 1;
    if (jumpToActive) {
      const target = searchMatches[searchActiveIdx]!;
      const reservedRows = (busyBaseLabel ? 1 : 0) + (searchOpen ? 1 : 0);
      const availRows = Math.max(1, compLayout.bodyHeight - reservedRows);
      scrollOffset = scrollOffsetForLine(wrapped.length, availRows, target.lineIdx);
    }
  };

  const openSearchBar = (initialQuery = ""): void => {
    searchOpen = true;
    if (initialQuery) searchQuery = initialQuery;
    searchActiveIdx = 0;
    recomputeSearchMatches(true);
    render();
  };

  const copyLastCodeBlockAction = (): void => {
    const lastAssistant = [...agent.session.messages]
      .reverse()
      .find((m) => m.role === "assistant" && m.content.trim().length > 0);
    if (!lastAssistant) {
      notice = "No assistant response to copy code from yet";
      render();
      return;
    }
    const block = extractLastCodeBlock(lastAssistant.content);
    const ok = copyTextToSystemClipboard(block);
    stdout.write(`\x1b]52;c;${Buffer.from(block, "utf8").toString("base64")}\x07`);
    const linesCount = block.split(/\r?\n/).length;
    notice = ok
      ? `Copied last code block (${linesCount} lines, ${block.length} chars) to clipboard!`
      : "Sent last code block to terminal clipboard (OSC 52)";
    render();
  };

  const computeState = (): FullScreenTuiState => {
    const sysPrompt = getSystemPromptForState();
    const usedCtx = estimateCachedTokens(sysPrompt);
    const modelInfo = agent.getActiveModelInfo();
    const maxCtx = modelInfo?.contextWindow ?? 1_000_000;
    const totalPrompt = agent.session.totalInputTokens + agent.session.totalCacheReadTokens;
    const cacheHitPct =
      totalPrompt > 0
        ? Math.round((agent.session.totalCacheReadTokens / totalPrompt) * 100)
        : 0;

    let formattedBusy: string | null = null;
    if (busyBaseLabel) {
      const frame = BRAILLE_FRAMES[spinnerFrameIdx % BRAILLE_FRAMES.length]!;
      const elapsed = ((Date.now() - busyStartedAt) / 1000).toFixed(1);
      formattedBusy = `${frame} ${busyBaseLabel} (${elapsed}s · Esc to interrupt)`;
    }

    return {
      cols: stdout.columns || 110,
      rows: stdout.rows || 30,
      showSidebar,
      version: AIVO_CLIENT_VERSION,
      cwd: agent.config.cwd,
      gitBranch,
      gatewayUrl: agent.config.baseUrl,
      model: agent.config.model,
      fastModel: agent.config.fastModel,
      wire: agent.config.wire,
      effort: agent.config.reasoningEffort,
      mode: agent.config.mode,
      team: agent.config.team ?? "fullstack",
      sessionId: agent.session.id,
      usedContextTokens: usedCtx,
      maxContextTokens: maxCtx,
      cacheHitPct,
      sessionCostMicro: BigInt(agent.session.totalCostMicro || "0"),
      balanceMicro: keyStatus?.balanceMicro ?? null,
      keyStatus,
      todos: agent.todos,
      modifiedFiles: agent.checkpoints.listModifiedFiles(),
      subagentRuns: agent.subagentRuns,
      backgroundJobs: agent.backgroundJobs.listJobs(),
      transcriptLines,
      scrollOffset,
      busyLabel: formattedBusy,
      buffer,
      cursorPos,
      suggestions: modal
        ? { kind: "none", query: "", items: [] }
        : computeCurrentSuggestions(),
      selectedSuggestionIdx,
      modal,
      notice,
      selection,
      inputSelection,
      updateAvailableVersion,
      budgetMaxCostMicro: agent.budget.limitCostMicro,
      queuedPromptsCount: promptQueue.size,
      queuedPromptPreview: promptQueue.preview(34),
      searchBar: searchOpen
        ? {
            query: searchQuery,
            matchCount: searchMatches.length,
            activeMatchIdx: searchActiveIdx,
            activeLineIdx: searchMatches[searchActiveIdx]?.lineIdx ?? null,
            activeStartChar: searchMatches[searchActiveIdx]?.startChar ?? null,
          }
        : null,
    };
  };

  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduledRenderTimer: ReturnType<typeof setTimeout> | null = null;
  let exitResolve: (() => void) | null = null;
  let cleanedUp = false;

  /**
   * Trims the transcript to `MAX_TRANSCRIPT_LINES`, keeping the tail.
   *
   * Streaming index markers are shifted by the same amount so the in-flight
   * assistant/reasoning block keeps being spliced at the right offset.
   */
  const trimTranscript = () => {
    const overflow = transcriptLines.length - MAX_TRANSCRIPT_LINES;
    if (overflow <= 0) return;
    transcriptLines.splice(0, overflow);
    const shift = (idx: number | null): number | null =>
      idx === null ? null : Math.max(0, idx - overflow);
    streamingAssistantLineIdx = shift(streamingAssistantLineIdx);
    streamingReasoningLineIdx = shift(streamingReasoningLineIdx);
    streamingToolProgressLineIdx = shift(streamingToolProgressLineIdx);
    // Scroll is measured from the bottom, so trimming the top does not move the
    // viewport — but a large offset can now exceed the content; clamp it.
    scrollOffset = Math.max(0, Math.min(scrollOffset, transcriptLines.length));
  };

  const render = (clearScreen: boolean = false) => {
    if (cleanedUp) return;
    if (scheduledRenderTimer) {
      clearTimeout(scheduledRenderTimer);
      scheduledRenderTimer = null;
    }
    trimTranscript();
    const ansiBuf = renderFullScreenAnsiBuffer(computeState(), clearScreen);
    stdout.write(ansiBuf);
  };
  /** Coalesces streaming deltas into at most ~30 fps instead of rendering per token. */
  const scheduleRender = () => {
    if (cleanedUp || scheduledRenderTimer) return;
    scheduledRenderTimer = setTimeout(() => {
      scheduledRenderTimer = null;
      render();
    }, 33);
    (scheduledRenderTimer as unknown as { unref?: () => void }).unref?.();
  };

  const startBusy = (label: string) => {
    busyBaseLabel = label;
    busyStartedAt = Date.now();
    spinnerFrameIdx = 0;
    if (!spinnerTimer) {
      spinnerTimer = setInterval(() => {
        spinnerFrameIdx++;
        if (modal?.id === "subagent_inspect_list") {
          modal.items = buildSubagentOptions(agent.subagentRuns);
        }
        render();
      }, 100);
      (spinnerTimer as unknown as { unref?: () => void }).unref?.();
    }
    render();
  };

  const stopBusy = () => {
    busyBaseLabel = null;
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
    render();
  };

  const openNextConfirmModal = () => {
    if (pendingConfirmResolve || confirmQueue.length === 0) return;
    const next = confirmQueue.shift()!;
    stopBusy();
    modal = {
      id: "confirm",
      title: `Allow ${next.description}?`,
      filter: "",
      selectedIdx: 0,
      items: [
        { value: "yes", label: "Yes, allow once", detail: "Execute this operation now" },
        {
          value: "always",
          label: "Always allow in session",
          detail: "Remember this exact operation for the current session",
        },
        { value: "no", label: "No, decline", detail: "Skip this operation" },
      ],
    };
    pendingConfirmResolve = (choice) => {
      pendingConfirmResolve = null;
      next.resolve(choice);
      openNextConfirmModal();
    };
    render();
  };

  // Wire agent callbacks into the full-screen transcript pane (FIFO-queued so concurrent prompts never deadlock)
  const showConfirmModal = (
    description: string,
  ): Promise<"yes" | "always" | "no"> => {
    if (cleanedUp) return Promise.resolve("no");
    return new Promise<"yes" | "always" | "no">((resolveChoice) => {
      confirmQueue.push({ description, resolve: resolveChoice });
      openNextConfirmModal();
    });
  };

  (agent as unknown as { callbacks: Record<string, unknown> }).callbacks = {
    onReasoningDelta: (delta: string) => {
      busyBaseLabel = `Thinking with ${agent.config.model}`;
      if (streamingReasoningLineIdx === null) {
        transcriptLines.push(`${c.slate(`  ── ◆ Thinking (${agent.config.reasoningEffort}) ──────────────────────`)}`);
        streamingReasoningLineIdx = transcriptLines.length;
        streamingReasoningBuffer = "";
        transcriptLines.push("");
      }
      streamingReasoningBuffer += delta;
      const previewLines = sanitizeTerminalText(streamingReasoningBuffer)
        .split(/\r?\n/)
        .slice(-6)
        .map((l) => `    ${c.dim(l)}`);
      transcriptLines.splice(
        streamingReasoningLineIdx,
        transcriptLines.length - streamingReasoningLineIdx,
        ...previewLines,
      );
      scheduleRender();
    },
    onTextDelta: (delta: string) => {
      busyBaseLabel = `Streaming from ${agent.config.model}`;
      if (streamingReasoningLineIdx !== null) {
        transcriptLines.push(`${c.slate("  ── End Thinking ─────────────────────────────")}`);
        streamingReasoningLineIdx = null;
      }
      if (streamingAssistantLineIdx === null) {
        transcriptLines.push(`${c.emerald("◆")} ${c.bold(agent.config.model)}`);
        streamingAssistantLineIdx = transcriptLines.length;
        streamingAssistantBuffer = "";
        transcriptLines.push("");
      }
      streamingAssistantBuffer += delta;
      const formatted = renderTerminalMarkdown(streamingAssistantBuffer)
        .split("\n")
        .map((l) => `  ${l}`);
      transcriptLines.splice(
        streamingAssistantLineIdx,
        transcriptLines.length - streamingAssistantLineIdx,
        ...formatted,
      );
      scheduleRender();
    },
    onToolCall: (name: string, args: Record<string, unknown>) => {
      streamingAssistantLineIdx = null;
      streamingReasoningLineIdx = null;
      streamingToolProgressLineIdx = null;
      busyBaseLabel = `Running ${name}`;
      void args;
      render();
    },
    onToolCallProgress: (
      target: string,
      bytes: number,
      lines: number,
      preview: string,
    ) => {
      const kb = (bytes / 1024).toFixed(1);
      busyBaseLabel = `Streaming ${target} · ${lines} lines (${kb} KB)`;
      const now = Date.now();
      if (now - lastProgressRenderAt < 80) return;
      lastProgressRenderAt = now;

      if (streamingReasoningLineIdx !== null) {
        transcriptLines.push(`${c.slate("  ── End Thinking ─────────────────────────────")}`);
        streamingReasoningLineIdx = null;
      }
      if (streamingToolProgressLineIdx === null) {
        streamingToolProgressLineIdx = transcriptLines.length;
        transcriptLines.push("");
      }
      const previewRow = `${c.cyan("◌")} ${c.bold(sanitizeTerminalText(target))} ${c.emerald(`${lines} lines`)} ${c.slate(`(${kb} KB)`)} ${c.dim(sanitizeTerminalText(preview.slice(-60)))}`;
      transcriptLines.splice(
        streamingToolProgressLineIdx,
        transcriptLines.length - streamingToolProgressLineIdx,
        previewRow,
      );
      scheduleRender();
    },
    onToolResult: (
      name: string,
      _output: string,
      isError?: boolean,
      details?: { durationMs?: number; summary?: string; diff?: { filePath: string; before: string; after: string } },
      args?: Record<string, unknown>,
    ) => {
      if (streamingToolProgressLineIdx !== null) {
        transcriptLines.splice(
          streamingToolProgressLineIdx,
          transcriptLines.length - streamingToolProgressLineIdx,
        );
        streamingToolProgressLineIdx = null;
      }
      const card = renderToolCallCard({
        name,
        args: args ?? {},
        status: isError ? "error" : "ok",
        durationMs: details?.durationMs,
        summary: details?.summary,
      });
      transcriptLines.push(card);
      if (!isError && details?.diff) {
        const diffLines = renderUnifiedDiff(
          details.diff.filePath,
          details.diff.before,
          details.diff.after,
          2,
        ).split("\n");
        transcriptLines.push(...diffLines);
      }
      if (!isError && name === "todo_write") {
        transcriptLines.push(...renderTodoBoard(agent.todos).split("\n"));
      }
      render();
    },
    onTodoUpdate: () => {
      render();
    },
    onNotice: (msg: string) => {
      notice = sanitizeTerminalText(msg);
      transcriptLines.push(`  ${c.amber(`⚡ ${sanitizeTerminalText(msg)}`)}`);
      render();
    },
    chooseStrategy: async (decision: {
      teamName: string;
      recommendedMode: "subagent-driven" | "native";
    }) => {
      stopBusy();
      modal = {
        id: "strategy",
        title: `Choose Execution Strategy — ${decision.teamName}`,
        filter: "",
        selectedIdx: decision.recommendedMode === "subagent-driven" ? 0 : 1,
        items: [
          {
            value: "subagent-driven",
            label: "Subagent-Driven Team Workflow",
            badge: "[Recommended]",
            detail: `Multi-stage specialist workflow (${decision.teamName}: Architect → Builder → QA)`,
          },
          {
            value: "native",
            label: "Native Direct Execution",
            badge: "[Fast]",
            detail: "Implement directly in this session + automated Review & Fix gate",
          },
        ],
      };
      render();
      return new Promise<"subagent-driven" | "native">((resStrategy) => {
        pendingStrategyResolve = resStrategy;
      });
    },
    confirmAction: async (description: string) => {
      const choice = await showConfirmModal(description);
      return choice !== "no";
    },
    confirmActionChoice: async (description: string) => showConfirmModal(description),
    onSubagentUpdate: () => {
      if (modal?.id === "subagent_inspect_list") {
        modal.items = buildSubagentOptions(agent.subagentRuns);
      }
      const now = Date.now();
      if (now - lastProgressRenderAt >= 80) {
        lastProgressRenderAt = now;
        render();
      }
    },
    onBudgetExceeded: async (info: BudgetExceededInfo) => {
      if (cleanedUp) return "stop";
      stopBusy();
      const continueLabel =
        info.reason === "cost"
          ? "Continue (+50% cost cap)"
          : "Continue (+10 steps)";
      modal = {
        id: "budget_exceeded",
        title: `Budget Limit Reached — ${info.summary}`,
        filter: "",
        selectedIdx: 0,
        items: [
          {
            value: "continue",
            label: continueLabel,
            badge: "[Extend]",
            detail: "Extend the active session limit and continue this turn",
          },
          {
            value: "stop",
            label: "Stop turn here",
            badge: "[Safe]",
            detail: "Save partial work and return to the prompt",
          },
          {
            value: "unlimited",
            label: "Remove cap for session",
            detail: "Disable budget limits for the rest of this session",
          },
        ],
      };
      render();
      return new Promise<"continue" | "unlimited" | "stop">((resBudget) => {
        pendingBudgetResolve = resBudget;
      });
    },
    onWorktreeConflict: async (ctx: WorktreeConflictContext) => {
      if (cleanedUp) return "keep";
      stopBusy();
      pendingConflictCtx = ctx;
      modal = {
        id: "worktree_conflict",
        title: `Worktree Conflict (${ctx.subagentId}: ${ctx.conflicts.length} file(s))`,
        filter: "",
        selectedIdx: 0,
        items: [
          {
            value: "ask_agent",
            label: "Ask Agent to Resolve",
            badge: "[Recommended]",
            detail: `Pass conflict diff (${ctx.conflicts.slice(0, 3).join(", ")}) to parent agent`,
          },
          {
            value: "inspect_diff",
            label: "Inspect Diff",
            badge: "[Preview]",
            detail: `View unified diff from branch ${ctx.branch}`,
          },
          {
            value: "keep",
            label: "Keep Worktree (Manual)",
            detail: `Preserve ${ctx.worktreePath} for manual merge`,
          },
          {
            value: "discard",
            label: "Discard Worktree",
            badge: "[Delete]",
            detail: "Delete conflicting worktree & branch permanently",
          },
        ],
      };
      render();
      return new Promise<WorktreeConflictResolution>((resConflict) => {
        pendingConflictResolve = (choice) => {
          pendingConflictResolve = null;
          pendingConflictCtx = null;
          resConflict(choice);
        };
      });
    },
    onMcpElicitation: async (req: McpElicitationFormRequest) => {
      if (cleanedUp) return { action: "cancel" };
      stopBusy();
      const values = initialElicitationValues(req.fields);
      const errors: Record<string, string> = {};
      return new Promise<McpElicitationFormResult>((resForm) => {
        pendingElicitation = {
          req,
          values,
          errors,
          resolve: (result) => {
            pendingElicitation = null;
            resForm(result);
          },
        };
        const firstField = req.fields[0];
        modal = {
          id: "mcp_elicitation",
          title: `MCP ${req.server}: ${req.message.slice(0, 52)}`,
          filter: firstField ? (values[firstField.name] ?? "") : "",
          filterLabel: firstField ? firstField.title : "Form",
          filterHint: "↑/↓ field · Type to edit · Space toggle · Enter next/submit · Esc decline",
          disableFilter: true,
          selectedIdx: 0,
          items: buildElicitationModalItems(req, values, errors),
        };
        render();
      });
    },
  };

  // Resolve asynchronous background update check without blocking TUI startup.
  if (options?.checkUpdatePromise) {
    void options.checkUpdatePromise.then((latest) => {
      if (cleanedUp || !latest) return;
      updateAvailableVersion = latest;
      render();
    });
  }

  let activeSubagentRoleTarget: "explore" | "architect" | "builder" | "reviewer" | "all" = "explore";

  const buildModelModalItems = (): ModalOption[] => {
    const base = agent.catalog.length > 0 ? agent.catalog : DEFAULT_AIVOKEY_CATALOG;
    return buildModelOptions(base, keyStatus);
  };

  const openModelModal = () => {
    const items = buildModelModalItems();
    const curIdx = Math.max(
      0,
      items.findIndex((i) => i.value === agent.config.model),
    );
    modal = {
      id: "model",
      title: `Select Primary AivoKey Model (${items.length} models · Ctrl+K)`,
      filter: "",
      selectedIdx: curIdx,
      items,
    };
    render();
  };

  const openSubagentModelModal = (
    role: "explore" | "architect" | "builder" | "reviewer" | "all",
  ) => {
    activeSubagentRoleTarget = role;
    const items = buildModelModalItems();
    const curModel = modelForRole(role, {
      model: agent.config.model,
      fastModel: agent.config.fastModel,
      architectModel: agent.config.architectModel,
      builderModel: agent.config.builderModel,
      reviewerModel: agent.config.reviewerModel,
    });
    const curIdx = Math.max(
      0,
      items.findIndex((i) => i.value === curModel),
    );
    modal = {
      id: "subagent_model",
      title: `Select Model for ${role.toUpperCase()} Subagent`,
      filter: "",
      selectedIdx: curIdx,
      items,
    };
    render();
  };

  const openSubagentEffortModal = () => {
    const efforts: Array<{ value: ReasoningEffort; detail: string }> = [
      { value: "off", detail: "No thinking delay on subagents" },
      { value: "minimal", detail: "Very brief thinking" },
      { value: "low", detail: "Light reasoning (recommended for fast subagents)" },
      { value: "medium", detail: "Balanced reasoning" },
      { value: "high", detail: "Deep reasoning for Architect/QA subagents" },
      { value: "xhigh", detail: "Extended reasoning" },
      { value: "max", detail: "Maximum thinking budget" },
    ];
    const cur = agent.config.subagentEffort ?? "low";
    modal = {
      id: "subagent_effort",
      title: "Select Subagent Reasoning Effort",
      filter: "",
      selectedIdx: Math.max(0, efforts.findIndex((e) => e.value === cur)),
      items: efforts.map((e) => ({ value: e.value, label: e.value, detail: e.detail })),
    };
    render();
  };

  const openSubagentRoleModal = () => {
    const cfg = agent.config;
    modal = {
      id: "subagent_role",
      title: "Configure Subagent & Specialist Role Models (Ctrl+G)",
      filter: "",
      selectedIdx: 0,
      items: [
        {
          value: "explore",
          label: "Explore / Fast Subagent",
          badge: `[${cfg.fastModel ?? `${cfg.model} (inherit)`}]`,
          detail: "Fast read-only codebase search subagent",
        },
        {
          value: "architect",
          label: "Architect Role (Stage 1)",
          badge: `[${cfg.architectModel ?? `${cfg.model} (inherit)`}]`,
          detail: "System, UX, Android, 3D & Game Systems Architect",
        },
        {
          value: "builder",
          label: "Builder Role (Stage 2)",
          badge: `[${cfg.builderModel ?? `${cfg.model} (inherit)`}]`,
          detail: "Backend, Frontend, Kotlin, Blender BPY & Gameplay Builder",
        },
        {
          value: "reviewer",
          label: "QA & Reviewer Role (Stage 3/4)",
          badge: `[${cfg.reviewerModel ?? `${cfg.model} (inherit)`}]`,
          detail: "Security, Accessibility, Anti-Slop & Test Reviewer",
        },
        {
          value: "all",
          label: "Set All Subagent Roles Together",
          badge: "[sync all]",
          detail: "Assign one model across Explore, Architect, Builder & Reviewer",
        },
        {
          value: "effort",
          label: "Subagent Reasoning Effort",
          badge: `[${cfg.subagentEffort ?? "low"}]`,
          detail: "Configure thinking effort used by child subagents",
        },
      ],
    };
    render();
  };

  const openStrategyConfigModal = () => {
    const cur = agent.config.strategy ?? "auto";
    const items: Array<{ value: ExecutionStrategy; detail: string }> = [
      {
        value: "auto",
        detail: "Auto-detect team, seed live tasks & run build + Review-Fix gate",
      },
      {
        value: "subagent-driven",
        detail: "Always run multi-stage Architect → Builder → QA team workflow",
      },
      {
        value: "native",
        detail: "Always run fast single-session build + automated Review-Fix gate",
      },
      {
        value: "ask",
        detail: "Ask me to choose Subagent-Driven vs Native before substantial builds",
      },
    ];
    modal = {
      id: "strategy_config",
      title: "Select Execution Strategy (/strategy)",
      filter: "",
      selectedIdx: Math.max(0, items.findIndex((i) => i.value === cur)),
      items: items.map((i) => ({ value: i.value, label: i.value, detail: i.detail })),
    };
    render();
  };

  const openConfigModal = () => {
    const cfg = agent.config;
    const permissionRuleCount = (["read", "write", "shell", "webfetch"] as const).reduce(
      (total, kind) => total + (cfg.permissions?.[kind]?.length ?? 0),
      0,
    );
    modal = {
      id: "config",
      title: "AivoCode Settings & Configuration Center (/config · Ctrl+O)",
      filter: "",
      selectedIdx: 0,
      items: [
        {
          value: "model",
          label: "Primary Agent Model",
          badge: `[${cfg.model}]`,
          detail: "Main model for conversation & coding",
        },
        {
          value: "subagent_explore",
          label: "Explore Subagent Model",
          badge: `[${cfg.fastModel ?? `${cfg.model} (inherit)`}]`,
          detail: "Fast model for read-only explore subagents",
        },
        {
          value: "subagent_architect",
          label: "Architect Role Model",
          badge: `[${cfg.architectModel ?? `${cfg.model} (inherit)`}]`,
          detail: "Model for Stage 1 Architecture & Design",
        },
        {
          value: "subagent_builder",
          label: "Builder Role Model",
          badge: `[${cfg.builderModel ?? `${cfg.model} (inherit)`}]`,
          detail: "Model for Stage 2 Code Implementation",
        },
        {
          value: "subagent_reviewer",
          label: "QA Reviewer Role Model",
          badge: `[${cfg.reviewerModel ?? `${cfg.model} (inherit)`}]`,
          detail: "Model for Stage 3/4 QA, Security & Anti-Slop Review",
        },
        {
          value: "subagent_all",
          label: "Sync All Subagent Models",
          badge: "[all roles]",
          detail: "Set one model for Explore, Architect, Builder & Reviewer",
        },
        {
          value: "strategy",
          label: "Execution Strategy",
          badge: `[${cfg.strategy ?? "auto"}]`,
          detail: "auto · subagent-driven · native · ask",
        },
        {
          value: "team",
          label: "Specialist Agent Team",
          badge: `[${cfg.team ?? "fullstack"}]`,
          detail: "fullstack · backend · frontend · android · blender3d · gamedev · autopilot",
        },
        {
          value: "mode",
          label: "Permission Mode",
          badge: `[${cfg.mode.toUpperCase()}]`,
          detail: "auto (Build) · plan (Read-only) · safe (Confirm)",
        },
        {
          value: "sandbox",
          label: "Sandbox Policy",
          badge: `[${cfg.sandbox ?? "workspace"}]`,
          detail: "workspace · read-only · danger-full-access",
        },
        {
          value: "permissions",
          label: "Permission Rules",
          badge: `[${permissionRuleCount} rules]`,
          detail: "Full-screen allow/ask/deny editor for read, write, shell & webfetch",
        },
        {
          value: "effort",
          label: "Primary Reasoning Effort",
          badge: `[${cfg.reasoningEffort}]`,
          detail: "off · minimal · low · medium · high · xhigh · max",
        },
        {
          value: "subagent_effort",
          label: "Subagent Reasoning Effort",
          badge: `[${cfg.subagentEffort ?? "low"}]`,
          detail: "off · minimal · low · medium · high · xhigh · max",
        },
        {
          value: "wire",
          label: "Protocol Wire",
          badge: `[${cfg.wire}]`,
          detail: "chat (/v1/chat/completions) · messages (/v1/messages) · responses (/v1/responses)",
        },
        {
          value: "autoReviewFix",
          label: "Automated Review & Fix Gate",
          badge: `[${cfg.autoReviewFix !== false ? "ON" : "OFF"}]`,
          detail: "Toggle automatic post-edit verification & review-fix pass",
        },
        {
          value: "worktreeIsolation",
          label: "Subagent Worktree Isolation",
          badge: `[${cfg.worktreeIsolation !== false ? "ON" : "OFF"}]`,
          detail: "Git worktree per mutating subagent prevents parallel edit races",
        },
      ],
    };
    render();
  };

  const permissionKinds: readonly PermissionKind[] = ["read", "write", "shell", "webfetch"];

  const permissionSettings = (): PermissionsConfig => agent.config.permissions ?? {};

  const persistPermissionSettings = () => {
    saveConfigForWorkspace(agent.config, { permissions: agent.config.permissions ?? {} });
  };

  const permissionPatternHint = (kind: PermissionKind): string => {
    if (kind === "read" || kind === "write") return "**/*.env · src/** · secrets/**";
    if (kind === "shell") return "npm * · git * · node *";
    return "https://example.com/* · https://*.github.com/*";
  };

  const addPermissionRule = (
    kind: PermissionKind,
    pattern: string,
    action: PermissionAction,
  ) => {
    const perms = { ...permissionSettings() };
    perms[kind] = [...(perms[kind] ?? []), { pattern, action }];
    agent.config.permissions = perms;
    persistPermissionSettings();
  };

  const setPermissionRuleAction = (
    kind: PermissionKind,
    index: number,
    action: PermissionAction,
  ) => {
    const perms = { ...permissionSettings() };
    const rules = [...(perms[kind] ?? [])];
    const current = rules[index];
    if (!current) return;
    rules[index] = { pattern: current.pattern, action };
    perms[kind] = rules;
    agent.config.permissions = perms;
    persistPermissionSettings();
  };

  const deletePermissionRule = (kind: PermissionKind, index: number) => {
    const perms = { ...permissionSettings() };
    const rules = [...(perms[kind] ?? [])];
    if (index < 0 || index >= rules.length) return;
    rules.splice(index, 1);
    if (rules.length > 0) perms[kind] = rules;
    else delete perms[kind];
    agent.config.permissions = perms;
    persistPermissionSettings();
  };

  const beginPermissionDraft = (kind: PermissionKind, action: PermissionAction) => {
    permissionDraft = { kind, action };
    pendingPermissionKind = null;
    permissionRuleTarget = null;
    modal = {
      id: "permissions",
      title: `New ${kind} rule · action ${action}`,
      filter: "",
      selectedIdx: 0,
      items: [],
      filterLabel: "Pattern",
      filterHint: "Enter save · Esc cancel",
      emptyText: `Type a glob pattern, e.g. ${permissionPatternHint(kind)}`,
    };
    render();
  };

  const openPermissionActionPicker = (kind: PermissionKind, targetIndex?: number) => {
    pendingPermissionKind = targetIndex === undefined ? kind : null;
    permissionRuleTarget = targetIndex === undefined ? null : { kind, index: targetIndex };
    const rule =
      targetIndex === undefined ? undefined : (permissionSettings()[kind] ?? [])[targetIndex];
    const items: ModalOption[] = [
      {
        value: "action:allow",
        label: "Allow",
        badge: "[allow]",
        detail: "Run automatically without prompting",
      },
      {
        value: "action:ask",
        label: "Ask",
        badge: "[ask]",
        detail: "Prompt before each matching operation",
      },
      {
        value: "action:deny",
        label: "Deny",
        badge: "[deny]",
        detail: "Block matching operations",
      },
    ];
    if (rule) {
      items.push({
        value: "delete",
        label: "Delete this rule",
        badge: "[remove]",
        detail: rule.pattern,
      });
    }
    modal = {
      id: "permissions_action",
      title: rule ? `Edit ${kind} rule: ${rule.pattern}` : `Add ${kind} rule — choose action`,
      filter: "",
      selectedIdx: rule ? Math.max(0, ["allow", "ask", "deny"].indexOf(rule.action)) : 1,
      items,
    };
    render();
  };

  const openPermissionEditorModal = () => {
    permissionDraft = null;
    pendingPermissionKind = null;
    permissionRuleTarget = null;
    const perms = permissionSettings();
    const items: ModalOption[] = [];
    for (const kind of permissionKinds) {
      for (const [index, rule] of (perms[kind] ?? []).entries()) {
        items.push({
          value: `rule:${kind}:${index}`,
          label: `${kind} · ${rule.pattern}`,
          badge: `[${rule.action}]`,
          detail: "Enter: edit action · Del: remove",
        });
      }
    }
    for (const kind of permissionKinds) {
      items.push({
        value: `add:${kind}`,
        label: `Add ${kind} rule…`,
        badge: "[new]",
        detail: `Allow/ask/deny by glob pattern · e.g. ${permissionPatternHint(kind)}`,
      });
    }
    const network = perms.network ?? "allow";
    const outside = perms.allowOutsideWorkspace === true;
    items.push(
      {
        value: "toggle:network",
        label: "Network access",
        badge: `[${network}]`,
        detail: "Used by the shell sandbox and webfetch permission checks",
      },
      {
        value: "toggle:outside",
        label: "Allow operations outside workspace",
        badge: `[${outside ? "ON" : "OFF"}]`,
        detail: "Off by default; outside paths require an explicit rule or this toggle",
      },
      {
        value: "clear",
        label: "Clear all permission rules",
        badge: "[reset]",
        detail: "Keep network and outside-workspace settings",
      },
      {
        value: "done",
        label: "Save & close",
        badge: "[Esc]",
        detail: "Changes are persisted immediately",
      },
    );
    modal = {
      id: "permissions",
      title: "Permission Rules · read / write / shell / webfetch",
      filter: "",
      selectedIdx: 0,
      items,
      filterLabel: "Filter rules",
      emptyText: "No permission rules yet. Choose an Add … action below.",
    };
    render();
  };

  const openEffortModal = () => {
    const efforts: Array<{ value: ReasoningEffort; detail: string }> = [
      { value: "off", detail: "Fastest direct streaming (no thinking delay)" },
      { value: "minimal", detail: "Very brief thinking before answer" },
      { value: "low", detail: "Light reasoning for quick code edits" },
      { value: "medium", detail: "Balanced reasoning for multi-file tasks" },
      { value: "high", detail: "Deep architectural reasoning" },
      { value: "xhigh", detail: "Extended reasoning for hard bugs" },
      { value: "max", detail: "Maximum thinking budget" },
    ];
    modal = {
      id: "effort",
      title: "Select Reasoning Effort Level",
      filter: "",
      selectedIdx: Math.max(0, efforts.findIndex((e) => e.value === agent.config.reasoningEffort)),
      items: efforts.map((e) => ({ value: e.value, label: e.value, detail: e.detail })),
    };
    render();
  };

  const openModeModal = () => {
    const modes: Array<{ value: PermissionMode; detail: string }> = [
      { value: "auto", detail: "Full autonomous coding agent (read, edit, write, shell)" },
      { value: "plan", detail: "Read-only Architect Mode (explores & plans only)" },
      { value: "safe", detail: "Confirm before every file edit or shell command" },
    ];
    modal = {
      id: "mode",
      title: "Select Agent Permission Mode",
      filter: "",
      selectedIdx: Math.max(0, modes.findIndex((m) => m.value === agent.config.mode)),
      items: modes.map((m) => ({ value: m.value, label: m.value.toUpperCase(), detail: m.detail })),
    };
    render();
  };

  const openWireModal = () => {
    const wires: Array<{ value: AivoWire; detail: string }> = [
      { value: "chat", detail: "POST /v1/chat/completions (OpenAI Chat Completions)" },
      { value: "messages", detail: "POST /v1/messages (Anthropic Messages + ephemeral cache)" },
      { value: "responses", detail: "POST /v1/responses (OpenAI Responses wire)" },
    ];
    modal = {
      id: "wire",
      title: "Select AivoKey Protocol Wire",
      filter: "",
      selectedIdx: Math.max(0, wires.findIndex((w) => w.value === agent.config.wire)),
      items: wires.map((w) => ({ value: w.value, label: w.value, detail: w.detail })),
    };
    render();
  };

  const openTeamModal = () => {
    const curTeam = agent.config.team ?? "fullstack";
    modal = {
      id: "team",
      title: "Select Specialist Agent Team & Workflow (Ctrl+A)",
      filter: "",
      selectedIdx: Math.max(0, AGENT_TEAMS.findIndex((t) => t.id === curTeam)),
      items: AGENT_TEAMS.map((t) => ({
        value: t.id,
        label: t.id,
        badge: `[${t.roles.map((r) => r.badge).join("→")}]`,
        detail: `${t.name} — ${t.description.slice(0, 46)}`,
      })),
    };
    render();
  };

  const openSubagentInspectorListModal = () => {
    const runs = agent.subagentRuns;
    if (runs.length === 0) {
      notice = "No subagents have run in this session yet.";
      render();
      return;
    }
    modal = {
      id: "subagent_inspect_list",
      title: `Inspect Subagent Work (${runs.length} subagents · Enter to view logs)`,
      filter: "",
      selectedIdx: runs.length - 1,
      items: buildSubagentOptions(runs),
    };
    render();
  };

  const openSubagentDetailModal = (subId: string) => {
    const run = agent.subagentRuns.find((r) => r.id === subId);
    if (!run) {
      notice = `Subagent '${subId}' not found.`;
      render();
      return;
    }
    const logLines = run.logs.flatMap((l) => l.split(/\r?\n/));
    modal = {
      id: "subagent_inspect_detail",
      title: `Subagent ${run.id}: ${run.name} (${run.model} · ${run.status}) — Esc to close`,
      filter: "",
      selectedIdx: 0,
      items: (logLines.length > 0 ? logLines : ["(no logs yet)"]).map((line, idx) => ({
        value: String(idx),
        label: line.slice(0, 70),
      })),
    };
    render();
  };

  const openJobsListModal = () => {
    const jobs = agent.backgroundJobs.listJobs();
    if (jobs.length === 0) {
      notice = "No background terminal jobs running. Use /bg <cmd> or run_shell(background:true).";
      render();
      return;
    }
    modal = {
      id: "jobs_list",
      title: `Background Terminal Jobs (${jobs.length}) — Enter to view logs / kill`,
      filter: "",
      selectedIdx: jobs.length - 1,
      items: jobs.map((j) => ({
        value: j.id,
        label: `${j.id} (PID ${j.pid ?? "-"})`,
        badge: `[${j.status.toUpperCase()}${j.detectedUrl ? ` · ${j.detectedUrl}` : ""}]`,
        detail: j.command.slice(0, 48),
      })),
    };
    render();
  };

  const openJobDetailModal = (jobId: string) => {
    const job = agent.backgroundJobs.getJob(jobId);
    if (!job) {
      notice = `Background job '${jobId}' not found.`;
      render();
      return;
    }
    const items: ModalOption[] = [
      ...(job.status === "running"
        ? [{ value: `kill:${job.id}`, label: "✗ Kill / Stop This Process", badge: `[PID ${job.pid ?? "-"}]`, detail: job.command }]
        : [
            {
              value: `restart:${job.id}`,
              label: "↻ Relaunch This Job",
              badge: `[${job.status.toUpperCase()}]`,
              detail: job.command,
            },
          ]),
      ...job.logs.slice(-40).map((l, idx) => ({
        value: `log:${idx}`,
        label: l.slice(0, 68),
      })),
    ];
    modal = {
      id: "job_detail",
      title: `Terminal ${job.id} (${job.status}${job.detectedUrl ? ` · ${job.detectedUrl}` : ""})`,
      filter: "",
      selectedIdx: 0,
      items: items.length > 0 ? items : [{ value: "noop", label: "(no output yet)" }],
    };
    render();
  };

  const openCommandPaletteModal = () => {
    const builtIn = SLASH_COMMANDS.map((s) => ({
      value: s.cmd,
      label: s.cmd,
      detail: s.description,
    }));
    const seen = new Set(builtIn.map((i) => i.value.toLowerCase()));
    const custom = getExtraCommands()
      .filter((cItem) => !seen.has(cItem.cmd.toLowerCase()))
      .map((cItem) => ({
        value: cItem.cmd,
        label: cItem.cmd,
        badge: "[custom]",
        detail: cItem.description,
      }));
    modal = {
      id: "command",
      title: "AivoCode Command Palette (Ctrl+P)",
      filter: "",
      selectedIdx: 0,
      items: [...builtIn, ...custom],
    };
    render();
  };

  /**
   * Session switcher. Enter resumes the highlighted session in place, so the
   * user never has to quit the TUI to get back to earlier work.
   */
  const openSessionsModal = () => {
    // Flush the live session first, otherwise the newest messages are missing
    // from the row we are about to show.
    try {
      agent.sessionStore.saveSession(agent.session);
    } catch {
      /* a read-only home must not block the switcher */
    }
    const list = agent.sessionStore.listSessions(50);
    if (list.length === 0) {
      notice = "No saved sessions yet — this is the first one.";
      render();
      return;
    }
    const currentIdx = Math.max(
      0,
      list.findIndex((s) => s.id === agent.session.id),
    );
    modal = {
      id: "sessions",
      title: `Sessions (${list.length}) — Enter to resume · Del to delete`,
      filter: "",
      selectedIdx: currentIdx,
      items: buildSessionOptions(list, agent.session.id, formatMicroUsd),
    };
    render();
  };

  /** Replaces the live session and repaints the transcript from its history. */
  const resumeSession = (sessionId: string) => {
    if (sessionId === agent.session.id) {
      notice = "That session is already active.";
      render();
      return;
    }
    const loaded = agent.sessionStore.loadSession(sessionId);
    if (!loaded) {
      notice = `Could not load session ${sessionId}.`;
      render();
      return;
    }
    // switchSession re-points checkpoints and background jobs at the resumed
    // session id, so /undo and /jobs show that session's history rather than
    // the one we just left.
    agent.switchSession(loaded);

    transcriptLines.length = 0;
    transcriptLines.push(
      `${c.cyan("◆")} ${c.bold(`Resumed session ${loaded.id}`)} ${c.slate(`(${loaded.messages.length} messages · ${loaded.model})`)}`,
      "",
    );
    replaySessionMessages(loaded.messages);
    transcriptLines.push("");
    streamingAssistantLineIdx = null;
    streamingAssistantBuffer = "";
    streamingReasoningLineIdx = null;
    streamingReasoningBuffer = "";
    streamingToolProgressLineIdx = null;
    selection = null;
    inputSelection = null;
    isDraggingSelection = false;
    isDraggingInputSelection = false;
    scrollOffset = 0;
    notice = `Resumed ${loaded.id}`;
    render();
  };

  /** Deletes a saved session from the switcher (never the active one). */
  const deleteSavedSession = (sessionId: string) => {
    if (sessionId === agent.session.id) {
      notice = "Refusing to delete the session you are currently in.";
      render();
      return;
    }
    const removed = agent.sessionStore.deleteSession(sessionId);
    notice = removed ? `Deleted session ${sessionId}` : `Session ${sessionId} not found`;
    openSessionsModal();
  };

  const executePromptOrCommand = async (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    if (history[history.length - 1] !== line) {
      history.push(line);
    }
    historyIdx = history.length;

    if (line.startsWith("!")) {
      const shellCmd = line.slice(1).trim();
      transcriptLines.push(`${c.amber("$")} ${sanitizeTerminalText(shellCmd)}`);
      if (shellCmd) {
        const abort = new AbortController();
        activeAbort = abort;
        startBusy(`Running shell command (Esc to stop)`);
        try {
          const { stdout, stderr } = await execShellCapture(shellCmd, {
            cwd: agent.config.cwd,
            signal: abort.signal,
          });
          const combined = [stdout, stderr].filter(Boolean).join("\n").trimEnd();
          if (combined) {
            const allLines = sanitizeTerminalText(combined).split(/\r?\n/);
            const shown = allLines.slice(0, 500);
            transcriptLines.push(...shown.map((l) => `  ${c.slate(l)}`));
            if (allLines.length > shown.length) {
              transcriptLines.push(`  ${c.slate(`... (${allLines.length - shown.length} more lines)`)}`);
            }
          }
        } catch (err) {
          transcriptLines.push(
            `  ${c.rose(
              abort.signal.aborted
                ? "Command interrupted by user."
                : `Command failed: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
            )}`,
          );
        } finally {
          activeAbort = null;
          stopBusy();
        }
        gitBranch = getGitBranchLabel(agent.config.cwd);
      }
      scrollOffset = 0;
      render();
      return;
    }

    if (line.startsWith("/")) {
      try {
      const cmdOnly = line.toLowerCase();
      if (cmdOnly === "/model" || cmdOnly === "/models") {
        openModelModal();
        return;
      }
      if (cmdOnly === "/subagent" || cmdOnly === "/subagent-model" || cmdOnly === "/fast-model") {
        openSubagentRoleModal();
        return;
      }
      if (cmdOnly === "/config" || cmdOnly === "/settings") {
        openConfigModal();
        return;
      }
      if (cmdOnly === "/permissions" || cmdOnly === "/permission-rules") {
        openPermissionEditorModal();
        return;
      }
      if (cmdOnly === "/strategy") {
        openStrategyConfigModal();
        return;
      }
      if (cmdOnly === "/effort") {
        openEffortModal();
        return;
      }
      if (cmdOnly === "/mode") {
        openModeModal();
        return;
      }
      if (cmdOnly === "/wire") {
        openWireModal();
        return;
      }
      if (cmdOnly === "/team" || cmdOnly === "/agents") {
        openTeamModal();
        return;
      }
      if (cmdOnly === "/subagents" || cmdOnly === "/inspect") {
        openSubagentInspectorListModal();
        return;
      }
      if (cmdOnly === "/sessions" || cmdOnly === "/resume") {
        openSessionsModal();
        return;
      }
      if (cmdOnly === "/fork") {
        agent.sessionStore.saveSession(agent.session);
        const forked = agent.sessionStore.forkSession(agent.session.id);
        if (!forked) {
          notice = "Failed to fork the current session.";
          render();
          return;
        }
        agent.switchSession(forked);
        // A fork keeps the same transcript; only the session id changes.
        transcriptLines.push(
          `${c.emerald("✓")} Forked into new session ${c.bold(forked.id)} (parent ${agent.session.parentSessionId ?? "?"})`,
          "",
        );
        scrollOffset = 0;
        render();
        return;
      }
      if (cmdOnly === "/clear" || cmdOnly === "/new") {
        agent.switchSession(
          agent.sessionStore.createSession({
            model: agent.config.model,
            wire: agent.config.wire,
            cwd: agent.config.cwd,
          }),
        );
        transcriptLines.length = 0;
        streamingAssistantLineIdx = null;
        streamingAssistantBuffer = "";
        streamingReasoningLineIdx = null;
        streamingReasoningBuffer = "";
        streamingToolProgressLineIdx = null;
        selection = null;
        inputSelection = null;
        isDraggingSelection = false;
        isDraggingInputSelection = false;
        notice = `Started fresh session ${agent.session.id}`;
        scrollOffset = 0;
        render();
        return;
      }
      if (cmdOnly.startsWith("/inspect ")) {
        openSubagentDetailModal(line.slice("/inspect ".length).trim());
        return;
      }
      if (cmdOnly === "/jobs" || cmdOnly === "/ps") {
        openJobsListModal();
        return;
      }
      if (cmdOnly.startsWith("/logs ")) {
        openJobDetailModal(line.slice("/logs ".length).trim());
        return;
      }
      if (cmdOnly.startsWith("/kill ")) {
        const jid = line.slice("/kill ".length).trim();
        const ok = agent.backgroundJobs.killJob(jid);
        notice = ok ? `Killed background job ${jid}` : `Job ${jid} not found`;
        render();
        return;
      }
      if (cmdOnly === "/review") {
        const diffCtx = collectReviewDiff(agent.config.cwd);
        if (!diffCtx.isGitRepo) {
          notice = diffCtx.error ?? "Not a git repository";
          render();
          return;
        }
        if (diffCtx.files.length === 0) {
          transcriptLines.push(c.slate("Working tree is clean — no changes to review."), "");
          scrollOffset = 0;
          render();
          return;
        }
        reviewModalState = { ctx: diffCtx, selectedFile: null };
        modal = {
          id: "review_files",
          title: `Diff Review (${diffCtx.files.length} changed file(s) on ${diffCtx.branch})`,
          filter: "",
          selectedIdx: 0,
          items: buildReviewFileOptions(diffCtx),
        };
        render();
        return;
      }
      if (cmdOnly === "/find" || cmdOnly.startsWith("/find ")) {
        const q = line.slice("/find".length).trim();
        openSearchBar(q);
        return;
      }
      if (cmdOnly === "/queue" || cmdOnly.startsWith("/queue ")) {
        const sub = line.slice("/queue".length).trim().toLowerCase();
        if (sub === "clear") {
          const cleared = promptQueue.clear();
          notice = cleared > 0 ? `Cleared ${cleared} queued prompt(s)` : "Prompt queue is empty";
          render();
          return;
        }
        const items = promptQueue.list();
        if (items.length === 0) {
          transcriptLines.push(`${c.slate("Prompt queue is empty.")}`, "");
        } else {
          transcriptLines.push(`${c.cyan("◆")} ${c.bold(`Queued Follow-Up Prompts (${items.length}):`)}`);
          for (const [idx, item] of items.entries()) {
            transcriptLines.push(`  ${c.amber(`${idx + 1}.`)} ${sanitizeTerminalText(item.replace(/\s+/g, " "))}`);
          }
          transcriptLines.push(`  ${c.dim("Use /queue clear to remove all queued prompts.")}`, "");
        }
        scrollOffset = 0;
        render();
        return;
      }
      if (cmdOnly.startsWith("/bg ")) {
        const bgCmd = line.slice("/bg ".length).trim();
        if (bgCmd) {
          const job = agent.startBackgroundJob(bgCmd);
          notice = `Started background job ${job.id} (PID ${job.pid ?? "-"})`;
          transcriptLines.push(
            `${c.emerald("●")} Started background terminal ${c.bold(job.id)}: ${sanitizeTerminalText(bgCmd)}`,
          );
          render();
        }
        return;
      }
      const res = await handleSlashCommand(line, agent, keyStatus, fetchFn, false);
      if (res.updatedKeyStatus !== undefined) {
        keyStatus = res.updatedKeyStatus;
      }
      if (res.prompt !== undefined) {
        runPromptSafely(res.prompt);
        return;
      }
      transcriptLines.push(...res.output.split("\n"));
      transcriptLines.push("");
      scrollOffset = 0;
      render();
      if (res.shouldExit) {
        cleanupAndExit();
      }
      } catch (err) {
        stopBusy();
        transcriptLines.push(
          `  ${c.rose("✗")} ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
        );
        transcriptLines.push("");
        scrollOffset = 0;
        render();
      }
      return;
    }

    // Standard user prompt to LLM agent (format multi-line prompts cleanly per line)
    for (const [idx, subLine] of line.split(/\r?\n/).entries()) {
      const safeLine = sanitizeTerminalText(subLine);
      transcriptLines.push(
        idx === 0 ? `${c.cyan("❯")} ${c.bold(c.white(safeLine))}` : `  ${c.bold(c.white(safeLine))}`,
      );
    }
    streamingAssistantLineIdx = null;
    streamingReasoningLineIdx = null;
    scrollOffset = 0;

    activeAbort = new AbortController();
    let turnAborted = false;
    startBusy(`Connecting to ${agent.config.model}`);

    try {
      const turnRes = await agent.runUserPrompt(line, activeAbort.signal);
      stopBusy();
      workspaceFiles = walkWorkspaceFiles(agent.config.cwd);
      gitBranch = getGitBranchLabel(agent.config.cwd);

      const totalIn = turnRes.turnUsage.inputTokens + turnRes.turnUsage.cacheReadTokens;
      const cachePct =
        totalIn > 0 ? Math.round((turnRes.turnUsage.cacheReadTokens / totalIn) * 100) : 0;
      const savedTag =
        turnRes.turnCacheSavedMicro > 0n
          ? ` · saved ${formatMicroUsd(turnRes.turnCacheSavedMicro)}`
          : "";

      transcriptLines.push(
        c.slate(
          `  ↳ in=${turnRes.turnUsage.inputTokens.toLocaleString("en-US")} · cache=${turnRes.turnUsage.cacheReadTokens.toLocaleString("en-US")} (${cachePct}%) · out=${turnRes.turnUsage.outputTokens.toLocaleString("en-US")} · cost=${formatMicroUsd(turnRes.turnCostMicro)}${savedTag}`,
        ),
      );
      transcriptLines.push("");
      scrollOffset = 0;
      render();
    } catch (err) {
      stopBusy();
      if (activeAbort.signal.aborted) {
        turnAborted = true;
        transcriptLines.push(`  ${c.amber("⚠ Generation interrupted by user (Esc).")}`);
      } else if (
        err &&
        typeof (err as { formatUserAdvice?: unknown }).formatUserAdvice === "function"
      ) {
        transcriptLines.push(
          `  ${c.rose("✗")} ${c.bold(sanitizeTerminalText((err as { formatUserAdvice(): string }).formatUserAdvice()))}`,
        );
      } else {
        transcriptLines.push(
          `  ${c.rose("✗")} ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
        );
      }
      transcriptLines.push("");
      scrollOffset = 0;
      render();
    } finally {
      activeAbort = null;
      streamingAssistantLineIdx = null;
      streamingAssistantBuffer = "";
      streamingReasoningLineIdx = null;
      streamingReasoningBuffer = "";
      streamingToolProgressLineIdx = null;
      if (!turnAborted && !cleanedUp && !promptQueue.isEmpty()) {
        const nextQueued = promptQueue.shift();
        if (nextQueued) {
          notice =
            promptQueue.size > 0
              ? `Running queued prompt (${promptQueue.size} remaining)`
              : "Running queued follow-up prompt";
          render();
          setImmediate(() => {
            if (!cleanedUp) runPromptSafely(nextQueued);
          });
        }
      }
    }
  };

  const runPromptSafely = (line: string) => {
    void executePromptOrCommand(line).catch((err) => {
      stopBusy();
      transcriptLines.push(
        `  ${c.rose("✗")} ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
      );
      transcriptLines.push("");
      render();
    });
  };

  const keyboardStream = new PassThrough();
  emitKeypressEvents(keyboardStream);
  const stdinDecoder = createStdinInputDecoder();

  // Single source of truth for row offsets: the renderer uses the same module,
  // so a click can never land one row away from where the caret is drawn.
  const getComposerLineLayout = (cols: number, rows: number) => {
    const layout = computeComposerLayout(buffer, cursorPos, rows);
    void cols;
    return {
      lineMeta: layout.lineMeta,
      visibleLines: layout.visibleLines,
      activeLineIdx: layout.activeLineIdx,
      bodyH: layout.bodyHeight,
      firstInputRowY: layout.firstInputRowY,
      lastInputRowY: layout.lastInputRowY,
    };
  };

  /**
   * Maps a click in the composer to a buffer offset.
   *
   * Coordinates are cell-based: the prompt glyph and any scroll ellipsis consume
   * columns, and a wide character under the cursor maps to its cluster start.
   */
  const mapMouseToInputOffset = (
    x: number,
    y: number,
    cols: number,
    layout: ReturnType<typeof getComposerLineLayout>,
  ): number => {
    const relRow = Math.max(
      0,
      Math.min(layout.visibleLines.length - 1, y - layout.firstInputRowY),
    );
    const meta = layout.visibleLines[relRow]!;
    const innerCompW = Math.max(10, cols - 4);
    const textBudget = Math.max(1, innerCompW - 2);
    // Mirror the renderer exactly: the same caret position produces the same
    // horizontal window, so a click lands on the character under the pointer.
    const caretOnLine =
      cursorPos >= meta.startOffset && cursorPos <= meta.endOffset
        ? cursorPos - meta.startOffset
        : -1;
    const windowed = windowInputLine(meta.text, caretOnLine, textBudget);

    // Columns: 1 = leading space, 2..3 = "❯ " or "  ", 4.. = input text.
    const cellsIntoLine = Math.max(0, x - 4);
    let cellsIntoWindow = Math.max(0, cellsIntoLine - (windowed.leftEllipsis ? 1 : 0));
    // Account for the rendered 1-cell caret glyph `▏` when clicking to its right
    // on the active line (only when no active selection hides the caret).
    const hasInputSel = Boolean(inputSelection && inputSelection.anchor !== inputSelection.focus);
    if (!hasInputSel && windowed.caret >= 0) {
      const caretCell = textWidth(windowed.text.slice(0, windowed.caret));
      if (cellsIntoWindow > caretCell) {
        cellsIntoWindow = Math.max(0, cellsIntoWindow - 1);
      }
    }
    const charIndex = charIndexAtCell(windowed.text, cellsIntoWindow);
    return Math.min(
      meta.endOffset,
      meta.startOffset + windowed.startChar + charIndex,
    );
  };

  const handleMouseEvent = (ev: SgrMouseEvent) => {
    if (ev.type === "wheel_up") {
      scrollOffset = clampScrollOffset(scrollOffset + 4);
      render();
      return;
    }
    if (ev.type === "wheel_down") {
      scrollOffset = clampScrollOffset(scrollOffset - 4);
      render();
      return;
    }

    // Never allow mouse clicks to overwrite an active modal (especially confirm / strategy modals)
    if (modal) {
      return;
    }

    const cols = stdout.columns || 110;
    const rows = stdout.rows || 30;
    const hasSb = showSidebar && cols >= 95;
    const sbW = hasSb ? Math.min(36, Math.max(28, Math.floor(cols * 0.28))) : 0;
    const mainW = hasSb ? cols - sbW - 1 : cols;
    const compLayout = getComposerLineLayout(cols, rows);
    const bodyH = compLayout.bodyH;

    // 1-based terminal coordinates -> 0-based transcript row & col
    const bodyRow = ev.y - 3;
    const bodyCol = Math.max(0, Math.min(mainW - 2, ev.x - 2));

    if (ev.type === "down") {
      // 1. Click inside Bottom Input Composer -> position cursor & start partial input text selection!
      if (ev.y >= compLayout.firstInputRowY - 1 && ev.y <= compLayout.lastInputRowY + 1) {
        selection = null;
        isDraggingSelection = false;
        const offset = mapMouseToInputOffset(ev.x, ev.y, cols, compLayout);
        cursorPos = offset;
        inputSelection = { anchor: offset, focus: offset };
        isDraggingInputSelection = true;
        render();
        return;
      }

      // Clear any input selection when clicking outside composer
      inputSelection = null;
      isDraggingInputSelection = false;

      // 2. Click in Right Sidebar body rows -> open Subagent or Terminal Job Inspector
      if (hasSb && ev.x > mainW && bodyRow >= 0 && bodyRow < bodyH) {
        selection = null;
        isDraggingSelection = false;
        if (agent.subagentRuns.length > 0) {
          openSubagentInspectorListModal();
          return;
        }
        if (agent.backgroundJobs.listJobs().length > 0) {
          openJobsListModal();
          return;
        }
        return;
      }

      // 3. Click inside Left Transcript Pane -> start pane-scoped text selection
      if (bodyRow >= 0 && bodyRow < bodyH && ev.x <= mainW) {
        selection = {
          startRow: bodyRow,
          startCol: bodyCol,
          endRow: bodyRow,
          endCol: bodyCol,
        };
        isDraggingSelection = true;
        render();
        return;
      }

      if (selection) {
        selection = null;
        isDraggingSelection = false;
        render();
      }
      return;
    }

    if (ev.type === "drag") {
      if (isDraggingInputSelection && inputSelection) {
        const offset = mapMouseToInputOffset(ev.x, ev.y, cols, compLayout);
        cursorPos = offset;
        inputSelection = { anchor: inputSelection.anchor, focus: offset };
        render();
        return;
      }
      if (isDraggingSelection && selection) {
        const clampedRow = Math.max(0, Math.min(bodyH - 1, bodyRow));
        selection = {
          ...selection,
          endRow: clampedRow,
          endCol: bodyCol,
        };
        render();
        return;
      }
      return;
    }

    if (ev.type === "up") {
      if (isDraggingInputSelection && inputSelection) {
        isDraggingInputSelection = false;
        const selectedInput = extractSelectedInputText(buffer, inputSelection);
        if (selectedInput.length > 0) {
          copyTextToSystemClipboard(selectedInput);
          stdout.write(`\x1b]52;c;${Buffer.from(selectedInput, "utf8").toString("base64")}\x07`);
          notice = `Copied selected input (${selectedInput.length} chars) to clipboard! (Backspace to delete)`;
        } else {
          inputSelection = null;
        }
        render();
        return;
      }

      if (isDraggingSelection && selection) {
        isDraggingSelection = false;
        const hasSpan =
          selection.startRow !== selection.endRow ||
          Math.abs(selection.endCol - selection.startCol) >= 2;
        if (hasSpan) {
          const st = computeState();
          const wrapped = wrapTranscriptLines(st.transcriptLines, Math.max(20, mainW - 2));
          const availRows = Math.max(1, bodyH - (st.busyLabel ? 1 : 0));
          const maxSc = Math.max(0, wrapped.length - availRows);
          const clampedSc = Math.min(maxSc, Math.max(0, st.scrollOffset));
          const endI = wrapped.length - clampedSc;
          const startI = Math.max(0, endI - availRows);
          const visSlice = wrapped.slice(startI, endI);

          const copied = extractPaneScopedSelection(visSlice, selection);
          if (copied.length > 0) {
            copyTextToSystemClipboard(copied);
            // Also emit OSC 52 clipboard sequence for terminal emulators
            stdout.write(`\x1b]52;c;${Buffer.from(copied, "utf8").toString("base64")}\x07`);
            notice = `Copied ${copied.length} chars from transcript (sidebar excluded)!`;
          }
        } else {
          selection = null;
        }
        render();
      }
    }
  };

  const onRawStdinData = (chunk: Buffer) => {
    const { keyboardText, mouseEvents } = stdinDecoder.push(chunk);
    for (const ev of mouseEvents) {
      handleMouseEvent(ev);
    }
    if (keyboardText.length > 0) {
      keyboardStream.write(keyboardText);
    }
  };

  const onStdinEnd = () => {
    cleanupAndExit();
  };

  const onTermSignal = () => {
    cleanupAndExit();
  };

  const cleanupAndExit = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    activeAbort?.abort();
    if (pendingConfirmResolve) {
      const fn = pendingConfirmResolve;
      pendingConfirmResolve = null;
      fn("no");
    }
    while (confirmQueue.length > 0) {
      confirmQueue.shift()!.resolve("no");
    }
    if (pendingStrategyResolve) {
      const fn = pendingStrategyResolve;
      pendingStrategyResolve = null;
      fn("native");
    }
    if (pendingBudgetResolve) {
      const fn = pendingBudgetResolve;
      pendingBudgetResolve = null;
      fn("stop");
    }
    if (pendingConflictResolve) {
      const fn = pendingConflictResolve;
      pendingConflictResolve = null;
      pendingConflictCtx = null;
      fn("keep");
    }
    if (pendingElicitation) {
      const fn = pendingElicitation.resolve;
      pendingElicitation = null;
      fn({ action: "cancel" });
    }
    if (spinnerTimer) clearInterval(spinnerTimer);
    if (resizeTimer) clearTimeout(resizeTimer);
    if (scheduledRenderTimer) clearTimeout(scheduledRenderTimer);
    agent.backgroundJobs.stopAll();
    agent.dispose();
    stdout.off("resize", onResize);
    stdin.off("data", onRawStdinData);
    stdin.off("end", onStdinEnd);
    stdin.off("close", onStdinEnd);
    process.off("SIGINT", onTermSignal);
    process.off("SIGTERM", onTermSignal);
    process.off("SIGHUP", onTermSignal);
    keyboardStream.off("keypress", onKeypress);
    if (stdin.isTTY) stdin.setRawMode(false);
    // Explicitly disable bracketed paste, mouse tracking, and modifyOtherKeys, restore auto-wrap, cursor, and normal screen buffer.
    stdout.write("\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1007l\x1b[>4;0m\x1b[<u\x1b[?7h\x1b[?25h\x1b[?1049l");
    // Print the session summary card on the normal terminal screen!
    stdout.write(
      "\n" +
        formatSessionExitBanner({
          sessionId: agent.session.id,
          cwd: agent.config.cwd,
          model: agent.config.model,
          fastModel: agent.config.fastModel,
          messageCount: agent.session.messages.length,
          modifiedFilesCount: agent.checkpoints.listModifiedFiles().length,
          inputTokens: agent.session.totalInputTokens,
          cacheReadTokens: agent.session.totalCacheReadTokens,
          outputTokens: agent.session.totalOutputTokens,
          costMicro: BigInt(agent.session.totalCostMicro || "0"),
        }) +
        "\n\n",
    );
    exitResolve?.();
  };

  const onResize = () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      render(true);
    }, 30);
    (resizeTimer as unknown as { unref?: () => void }).unref?.();
  };

  const onKeypress = (
    str: string | undefined,
    key: { name?: string; ctrl?: boolean; shift?: boolean; meta?: boolean } | undefined,
  ) => {
    // 1. If a centered modal is open, handle modal navigation
    if (modal) {
      const m = modal;
      const filtered = filterModalItems(m.items, m.filter);

      if (m.id === "permissions" && permissionDraft) {
        if (key?.name === "escape" || (key?.ctrl && key?.name === "c")) {
          permissionDraft = null;
          openPermissionEditorModal();
          return;
        }
        if (key?.name === "backspace") {
          m.filter = backspaceFilter(m.filter);
          render();
          return;
        }
        if (key?.name === "return" || key?.name === "enter") {
          const pattern = m.filter.trim();
          if (!pattern) {
            notice = "Permission pattern cannot be empty";
            render();
            return;
          }
          const draft = permissionDraft;
          addPermissionRule(draft.kind, pattern, draft.action);
          permissionDraft = null;
          notice = `Added ${draft.kind} ${draft.action} rule: ${pattern}`;
          openPermissionEditorModal();
          return;
        }
        if (str && !key?.ctrl && !key?.meta) {
          const printable = sanitizeTerminalText(stripMouseEscapeGarbage(str)).replace(
            /[\x00-\x1f\x7f]/g,
            "",
          );
          if (printable) {
            m.filter = sanitizeTerminalText(m.filter + printable);
            render();
          }
          return;
        }
        return;
      }

      if (m.id === "mcp_elicitation" && pendingElicitation) {
        const form = pendingElicitation;
        const syncModal = () => syncElicitationModalState(m, form);

        const submitForm = () => {
          const validated = coerceAndValidateElicitation(form.req.fields, form.values);
          if (validated.ok) {
            modal = null;
            render();
            form.resolve({ action: "accept", content: validated.content });
          } else {
            for (const k of Object.keys(form.errors)) delete form.errors[k];
            Object.assign(form.errors, validated.errors);
            const firstErrField = Object.keys(validated.errors)[0];
            const errIdx = form.req.fields.findIndex((f) => f.name === firstErrField);
            if (errIdx >= 0) m.selectedIdx = errIdx;
            notice = `Validation failed: ${validated.errors[firstErrField ?? ""] ?? "check highlighted fields"}`;
            syncModal();
            render();
          }
        };

        if (key?.name === "escape" || (key?.ctrl && key?.name === "c")) {
          modal = null;
          render();
          form.resolve({ action: "decline" });
          return;
        }
        if (key?.ctrl && key?.name === "s") {
          submitForm();
          return;
        }
        if (key?.name === "up") {
          m.selectedIdx = moveSelection(m.selectedIdx, m.items.length, -1);
          syncModal();
          render();
          return;
        }
        if (key?.name === "down" || key?.name === "tab") {
          m.selectedIdx = moveSelection(m.selectedIdx, m.items.length, 1);
          syncModal();
          render();
          return;
        }

        const selectedItem = m.items[m.selectedIdx];
        const fieldName = selectedItem?.value.startsWith("field:")
          ? selectedItem.value.slice("field:".length)
          : null;
        const fieldSpec = fieldName
          ? form.req.fields.find((f) => f.name === fieldName)
          : undefined;

        if (key?.name === "return" || key?.name === "enter") {
          if (selectedItem?.value === "action:submit") {
            submitForm();
            return;
          }
          if (selectedItem?.value === "action:decline") {
            modal = null;
            render();
            form.resolve({ action: "decline" });
            return;
          }
          if (fieldSpec?.type === "boolean") {
            form.values[fieldSpec.name] =
              (form.values[fieldSpec.name] ?? "false") === "true" ? "false" : "true";
            delete form.errors[fieldSpec.name];
            syncModal();
            render();
            return;
          }
          if (fieldSpec?.type === "enum" && fieldSpec.enumValues?.length) {
            const cur = form.values[fieldSpec.name] ?? "";
            const idx = fieldSpec.enumValues.indexOf(cur);
            form.values[fieldSpec.name] =
              fieldSpec.enumValues[(idx + 1) % fieldSpec.enumValues.length]!;
            delete form.errors[fieldSpec.name];
            syncModal();
            render();
            return;
          }
          m.selectedIdx = Math.min(m.items.length - 1, m.selectedIdx + 1);
          syncModal();
          render();
          return;
        }

        if (fieldSpec) {
          if (
            fieldSpec.type === "boolean" &&
            (str === " " || key?.name === "space" || key?.name === "left" || key?.name === "right")
          ) {
            form.values[fieldSpec.name] =
              (form.values[fieldSpec.name] ?? "false") === "true" ? "false" : "true";
            delete form.errors[fieldSpec.name];
            syncModal();
            render();
            return;
          }
          if (
            fieldSpec.type === "enum" &&
            fieldSpec.enumValues?.length &&
            (str === " " || key?.name === "space" || key?.name === "left" || key?.name === "right")
          ) {
            const dir = key?.name === "left" ? -1 : 1;
            const cur = form.values[fieldSpec.name] ?? "";
            const idx = fieldSpec.enumValues.indexOf(cur);
            const nextIdx =
              idx < 0
                ? 0
                : (idx + dir + fieldSpec.enumValues.length) % fieldSpec.enumValues.length;
            form.values[fieldSpec.name] = fieldSpec.enumValues[nextIdx]!;
            delete form.errors[fieldSpec.name];
            syncModal();
            render();
            return;
          }
          if (key?.name === "backspace" && fieldSpec.type !== "boolean" && fieldSpec.type !== "enum") {
            form.values[fieldSpec.name] = backspaceFilter(form.values[fieldSpec.name] ?? "");
            delete form.errors[fieldSpec.name];
            syncModal();
            render();
            return;
          }
          if (
            str &&
            !key?.ctrl &&
            !key?.meta &&
            fieldSpec.type !== "boolean" &&
            fieldSpec.type !== "enum"
          ) {
            const printable = sanitizeTerminalText(stripMouseEscapeGarbage(str)).replace(
              /[\x00-\x1f\x7f]/g,
              "",
            );
            if (printable) {
              form.values[fieldSpec.name] = (form.values[fieldSpec.name] ?? "") + printable;
              delete form.errors[fieldSpec.name];
              syncModal();
              render();
            }
            return;
          }
        }
        return;
      }

      if (key?.name === "escape" || (key?.ctrl && key?.name === "c")) {
        if (m.id === "permissions_action") {
          pendingPermissionKind = null;
          permissionRuleTarget = null;
          openPermissionEditorModal();
          return;
        }
        if (m.id === "strategy" && pendingStrategyResolve) {
          const fn = pendingStrategyResolve;
          pendingStrategyResolve = null;
          modal = null;
          render();
          fn("native");
          return;
        }
        if (m.id === "confirm" && pendingConfirmResolve) {
          const fn = pendingConfirmResolve;
          pendingConfirmResolve = null;
          modal = null;
          render();
          fn("no");
          return;
        }
        if (m.id === "budget_exceeded" && pendingBudgetResolve) {
          const fn = pendingBudgetResolve;
          pendingBudgetResolve = null;
          modal = null;
          render();
          fn("stop");
          return;
        }
        if (m.id === "review_file_detail" && reviewModalState) {
          reviewModalState.selectedFile = null;
          modal = {
            id: "review_files",
            title: `Diff Review (${reviewModalState.ctx.files.length} changed file(s) on ${reviewModalState.ctx.branch})`,
            filter: "",
            selectedIdx: 0,
            items: buildReviewFileOptions(reviewModalState.ctx),
          };
          render();
          return;
        }
        if (m.id === "review_files") {
          reviewModalState = null;
          modal = null;
          render();
          return;
        }
        if (m.id === "worktree_diff" && pendingConflictCtx) {
          const ctx = pendingConflictCtx;
          modal = {
            id: "worktree_conflict",
            title: `Worktree Conflict (${ctx.subagentId}: ${ctx.conflicts.length} file(s))`,
            filter: "",
            selectedIdx: 0,
            items: [
              {
                value: "ask_agent",
                label: "Ask Agent to Resolve",
                badge: "[Recommended]",
                detail: `Pass conflict diff (${ctx.conflicts.slice(0, 3).join(", ")}) to parent agent`,
              },
              {
                value: "inspect_diff",
                label: "Inspect Diff",
                badge: "[Preview]",
                detail: `View unified diff from branch ${ctx.branch}`,
              },
              {
                value: "keep",
                label: "Keep Worktree (Manual)",
                detail: `Preserve ${ctx.worktreePath} for manual merge`,
              },
              {
                value: "discard",
                label: "Discard Worktree",
                badge: "[Delete]",
                detail: "Delete conflicting worktree & branch permanently",
              },
            ],
          };
          render();
          return;
        }
        if (m.id === "worktree_conflict" && pendingConflictResolve) {
          const fn = pendingConflictResolve;
          pendingConflictResolve = null;
          pendingConflictCtx = null;
          modal = null;
          render();
          fn("keep");
          return;
        }
        modal = null;
        render();
        return;
      }

      if (key?.name === "up") {
        m.selectedIdx = moveSelection(m.selectedIdx, filtered.length, -1);
        render();
        return;
      }
      if (key?.name === "down") {
        m.selectedIdx = moveSelection(m.selectedIdx, filtered.length, 1);
        render();
        return;
      }
      if (key?.name === "backspace") {
        m.filter = backspaceFilter(m.filter);
        m.selectedIdx = 0;
        render();
        return;
      }
      if (m.id === "permissions" && key?.name === "delete") {
        const current = filtered[m.selectedIdx];
        if (current?.value.startsWith("rule:")) {
          const [, kind, index] = current.value.split(":");
          deletePermissionRule(kind as PermissionKind, Number(index));
          notice = `Removed ${kind} rule`;
          openPermissionEditorModal();
          return;
        }
      }
      if (m.id === "sessions" && key?.name === "delete") {
        const current = filtered[m.selectedIdx];
        if (current) deleteSavedSession(current.value);
        return;
      }
      if (key?.name === "return" || key?.name === "enter") {
        const chosen = filtered[m.selectedIdx];
        const modalId = m.id;
        modal = null;
        if (modalId === "strategy" && pendingStrategyResolve) {
          const fn = pendingStrategyResolve;
          pendingStrategyResolve = null;
          render();
          fn(chosen?.value === "subagent-driven" ? "subagent-driven" : "native");
          return;
        }
        if (modalId === "confirm" && pendingConfirmResolve) {
          const fn = pendingConfirmResolve;
          pendingConfirmResolve = null;
          render();
          fn(
            chosen?.value === "always"
              ? "always"
              : chosen?.value === "yes"
                ? "yes"
                : "no",
          );
          return;
        }
        if (modalId === "budget_exceeded" && pendingBudgetResolve) {
          const fn = pendingBudgetResolve;
          pendingBudgetResolve = null;
          render();
          fn(
            chosen?.value === "continue"
              ? "continue"
              : chosen?.value === "unlimited"
                ? "unlimited"
                : "stop",
          );
          return;
        }
        if (modalId === "worktree_conflict" && pendingConflictResolve) {
          if (chosen?.value === "inspect_diff" && pendingConflictCtx) {
            const diffLines = (pendingConflictCtx.diffPreview || "(no textual diff available)").split(/\r?\n/);
            modal = {
              id: "worktree_diff",
              title: `Worktree Diff: ${pendingConflictCtx.branch} (${diffLines.length} lines · Esc to go back)`,
              filter: "",
              selectedIdx: 0,
              items: diffLines.map((line, idx) => ({
                value: String(idx),
                label: line.slice(0, 72),
              })),
            };
            render();
            return;
          }
          const fn = pendingConflictResolve;
          pendingConflictResolve = null;
          pendingConflictCtx = null;
          render();
          fn(
            chosen?.value === "ask_agent"
              ? "ask_agent"
              : chosen?.value === "discard"
                ? "discard"
                : "keep",
          );
          return;
        }
        if (modalId === "review_files" && reviewModalState) {
          if (chosen?.value === "action:review_all") {
            const prompt = buildStructuredReviewPrompt(reviewModalState.ctx);
            reviewModalState = null;
            render();
            runPromptSafely(prompt);
            return;
          }
          if (chosen?.value.startsWith("file:")) {
            const rel = chosen.value.slice("file:".length);
            const fileObj = reviewModalState.ctx.files.find((f) => f.path === rel) ?? null;
            if (fileObj) {
              reviewModalState.selectedFile = fileObj;
              modal = {
                id: "review_file_detail",
                title: `Diff: ${fileObj.path} (+${fileObj.added}/-${fileObj.removed} · Esc back)`,
                filter: "",
                selectedIdx: 0,
                items: buildReviewFileDetailOptions(fileObj),
              };
              render();
              return;
            }
          }
          reviewModalState = null;
          render();
          return;
        }
        if (modalId === "review_file_detail" && reviewModalState?.selectedFile) {
          const targetFile = reviewModalState.selectedFile;
          if (chosen?.value === "file_action:review") {
            const singleCtx = {
              ...reviewModalState.ctx,
              files: [targetFile],
              fullDiff: targetFile.patch,
            };
            reviewModalState = null;
            render();
            runPromptSafely(buildStructuredReviewPrompt(singleCtx, `Focus on ${targetFile.path}`));
            return;
          }
          if (chosen?.value === "file_action:revert") {
            const res = revertTrackedFile(agent.config.cwd, targetFile.path);
            notice = res.message;
            const refreshed = collectReviewDiff(agent.config.cwd);
            if (refreshed.files.length === 0) {
              reviewModalState = null;
              modal = null;
            } else {
              reviewModalState = { ctx: refreshed, selectedFile: null };
              modal = {
                id: "review_files",
                title: `Diff Review (${refreshed.files.length} changed file(s) on ${refreshed.branch})`,
                filter: "",
                selectedIdx: 0,
                items: buildReviewFileOptions(refreshed),
              };
            }
            render();
            return;
          }
          reviewModalState.selectedFile = null;
          modal = {
            id: "review_files",
            title: `Diff Review (${reviewModalState.ctx.files.length} changed file(s) on ${reviewModalState.ctx.branch})`,
            filter: "",
            selectedIdx: 0,
            items: buildReviewFileOptions(reviewModalState.ctx),
          };
          render();
          return;
        }
        if (modalId === "worktree_diff" && pendingConflictCtx) {
          const ctx = pendingConflictCtx;
          modal = {
            id: "worktree_conflict",
            title: `Worktree Conflict (${ctx.subagentId}: ${ctx.conflicts.length} file(s))`,
            filter: "",
            selectedIdx: 0,
            items: [
              {
                value: "ask_agent",
                label: "Ask Agent to Resolve",
                badge: "[Recommended]",
                detail: `Pass conflict diff (${ctx.conflicts.slice(0, 3).join(", ")}) to parent agent`,
              },
              {
                value: "inspect_diff",
                label: "Inspect Diff",
                badge: "[Preview]",
                detail: `View unified diff from branch ${ctx.branch}`,
              },
              {
                value: "keep",
                label: "Keep Worktree (Manual)",
                detail: `Preserve ${ctx.worktreePath} for manual merge`,
              },
              {
                value: "discard",
                label: "Discard Worktree",
                badge: "[Delete]",
                detail: "Delete conflicting worktree & branch permanently",
              },
            ],
          };
          render();
          return;
        }
        if (!chosen && (modalId === "permissions" || modalId === "permissions_action")) {
          modal = m;
          render();
          return;
        }
        if (chosen) {
          if (modalId === "permissions_action") {
            const action = chosen.value.startsWith("action:")
              ? (chosen.value.slice("action:".length) as PermissionAction)
              : null;
            if (chosen.value === "delete" && permissionRuleTarget) {
              const target = permissionRuleTarget;
              deletePermissionRule(target.kind, target.index);
              permissionRuleTarget = null;
              notice = `Removed ${target.kind} rule`;
              openPermissionEditorModal();
              return;
            }
            if (action && permissionRuleTarget) {
              const target = permissionRuleTarget;
              setPermissionRuleAction(target.kind, target.index, action);
              permissionRuleTarget = null;
              notice = `${target.kind} rule set to ${action}`;
              openPermissionEditorModal();
              return;
            }
            if (action && pendingPermissionKind) {
              beginPermissionDraft(pendingPermissionKind, action);
              return;
            }
            openPermissionEditorModal();
            return;
          }
          if (modalId === "permissions") {
            if (chosen.value.startsWith("rule:")) {
              const [, kind, index] = chosen.value.split(":");
              openPermissionActionPicker(kind as PermissionKind, Number(index));
              return;
            }
            if (chosen.value.startsWith("add:")) {
              openPermissionActionPicker(chosen.value.slice("add:".length) as PermissionKind);
              return;
            }
            if (chosen.value === "toggle:network") {
              const perms = permissionSettings();
              const next = (perms.network ?? "allow") === "allow" ? "deny" : "allow";
              agent.config.permissions = { ...perms, network: next };
              persistPermissionSettings();
              notice = `Network access: ${next}`;
              openPermissionEditorModal();
              return;
            }
            if (chosen.value === "toggle:outside") {
              const perms = permissionSettings();
              const next = perms.allowOutsideWorkspace !== true;
              agent.config.permissions = { ...perms, allowOutsideWorkspace: next };
              persistPermissionSettings();
              notice = `Outside workspace access: ${next ? "ON" : "OFF"}`;
              openPermissionEditorModal();
              return;
            }
            if (chosen.value === "clear") {
              modal = null;
              render();
              void showConfirmModal(
                "Clear all read/write/shell/webfetch permission rules?",
              ).then((choice) => {
                if (choice !== "no") {
                  const perms = permissionSettings();
                  agent.config.permissions = {
                    ...(perms.network ? { network: perms.network } : {}),
                    ...(perms.allowOutsideWorkspace !== undefined
                      ? { allowOutsideWorkspace: perms.allowOutsideWorkspace }
                      : {}),
                  };
                  persistPermissionSettings();
                  notice = "Cleared all permission rules";
                }
                openPermissionEditorModal();
              });
              return;
            }
            if (chosen.value === "done") {
              permissionDraft = null;
              render();
              return;
            }
          }
          if (modalId === "model") {
            agent.config.model = chosen.value;
            agent.session.model = chosen.value;
            saveConfigForWorkspace(agent.config, { model: chosen.value });
            notice = `Primary model switched to ${chosen.value}`;
          } else if (modalId === "subagent_role") {
            if (chosen.value === "effort") {
              openSubagentEffortModal();
              return;
            }
            openSubagentModelModal(
              chosen.value as "explore" | "architect" | "builder" | "reviewer" | "all",
            );
            return;
          } else if (modalId === "subagent_model") {
            const role = activeSubagentRoleTarget;
            if (role === "explore") {
              agent.config.fastModel = chosen.value;
              saveConfigForWorkspace(agent.config, { fastModel: chosen.value });
            } else if (role === "architect") {
              agent.config.architectModel = chosen.value;
              saveConfigForWorkspace(agent.config, { architectModel: chosen.value });
            } else if (role === "builder") {
              agent.config.builderModel = chosen.value;
              saveConfigForWorkspace(agent.config, { builderModel: chosen.value });
            } else if (role === "reviewer") {
              agent.config.reviewerModel = chosen.value;
              saveConfigForWorkspace(agent.config, { reviewerModel: chosen.value });
            } else if (role === "all") {
              agent.config.fastModel = chosen.value;
              agent.config.architectModel = chosen.value;
              agent.config.builderModel = chosen.value;
              agent.config.reviewerModel = chosen.value;
              saveConfigForWorkspace(agent.config, {
                fastModel: chosen.value,
                architectModel: chosen.value,
                builderModel: chosen.value,
                reviewerModel: chosen.value,
              });
            }
            notice = `Set ${role} subagent model to ${chosen.value}`;
          } else if (modalId === "subagent_effort") {
            agent.config.subagentEffort = chosen.value as ReasoningEffort;
            saveConfigForWorkspace(agent.config, {
              subagentEffort: chosen.value as ReasoningEffort,
            });
            notice = `Subagent reasoning effort set to ${chosen.value}`;
          } else if (modalId === "strategy_config") {
            agent.config.strategy = chosen.value as ExecutionStrategy;
            saveConfigForWorkspace(agent.config, {
              strategy: chosen.value as ExecutionStrategy,
            });
            notice = `Execution strategy set to ${chosen.value}`;
          } else if (modalId === "config") {
            switch (chosen.value) {
              case "model":
                openModelModal();
                return;
              case "subagent_explore":
                openSubagentModelModal("explore");
                return;
              case "subagent_architect":
                openSubagentModelModal("architect");
                return;
              case "subagent_builder":
                openSubagentModelModal("builder");
                return;
              case "subagent_reviewer":
                openSubagentModelModal("reviewer");
                return;
              case "subagent_all":
                openSubagentModelModal("all");
                return;
              case "strategy":
                openStrategyConfigModal();
                return;
              case "team":
                openTeamModal();
                return;
              case "mode":
                openModeModal();
                return;
              case "sandbox": {
                const modes = ["workspace", "read-only", "danger-full-access"] as const;
                const current = agent.config.sandbox ?? "workspace";
                const nextMode = modes[(modes.indexOf(current) + 1) % modes.length]!;
                agent.config.sandbox = nextMode;
                saveConfigForWorkspace(agent.config, { sandbox: nextMode });
                notice = `Sandbox set to ${nextMode}`;
                openConfigModal();
                return;
              }
              case "permissions":
                openPermissionEditorModal();
                return;
              case "effort":
                openEffortModal();
                return;
              case "subagent_effort":
                openSubagentEffortModal();
                return;
              case "wire":
                openWireModal();
                return;
              case "autoReviewFix": {
                const nextVal = agent.config.autoReviewFix === false;
                agent.config.autoReviewFix = nextVal;
                saveConfigForWorkspace(agent.config, { autoReviewFix: nextVal });
                notice = `Auto Review & Fix Gate: ${nextVal ? "ON" : "OFF"}`;
                openConfigModal();
                return;
              }
              case "worktreeIsolation": {
                const nextVal = agent.config.worktreeIsolation === false;
                agent.config.worktreeIsolation = nextVal;
                saveConfigForWorkspace(agent.config, { worktreeIsolation: nextVal });
                notice = `Subagent worktree isolation: ${nextVal ? "ON" : "OFF"}`;
                openConfigModal();
                return;
              }
            }
          } else if (modalId === "effort") {
            agent.config.reasoningEffort = chosen.value as ReasoningEffort;
            saveConfigForWorkspace(agent.config, {
              reasoningEffort: chosen.value as ReasoningEffort,
            });
            notice = `Reasoning effort set to ${chosen.value}`;
          } else if (modalId === "mode") {
            agent.config.mode = chosen.value as PermissionMode;
            saveConfigForWorkspace(agent.config, { mode: chosen.value as PermissionMode });
            notice = `Mode switched to ${chosen.value.toUpperCase()}`;
          } else if (modalId === "wire") {
            agent.config.wire = chosen.value as AivoWire;
            agent.session.wire = chosen.value as AivoWire;
            saveConfigForWorkspace(agent.config, { wire: chosen.value as AivoWire });
            notice = `Protocol wire set to ${chosen.value}`;
          } else if (modalId === "team") {
            agent.config.team = chosen.value as TeamId;
            saveConfigForWorkspace(agent.config, { team: chosen.value as TeamId });
            const t = getAgentTeam(chosen.value);
            notice = `Specialist Team: ${t?.name ?? chosen.value}`;
          } else if (modalId === "subagent_inspect_list") {
            openSubagentDetailModal(chosen.value);
            return;
          } else if (modalId === "sessions") {
            resumeSession(chosen.value);
            return;
          } else if (modalId === "jobs_list") {
            openJobDetailModal(chosen.value);
            return;
          } else if (modalId === "job_detail") {
            if (chosen.value.startsWith("kill:")) {
              const jid = chosen.value.slice(5);
              agent.backgroundJobs.killJob(jid);
              notice = `Stopped background job ${jid}`;
            } else if (chosen.value.startsWith("restart:")) {
              const jid = chosen.value.slice("restart:".length);
              const restarted = agent.backgroundJobs.restartJob(jid);
              notice = restarted
                ? `Relaunched ${restarted.id} (PID ${restarted.pid ?? "-"})`
                : `Job ${jid} not found`;
            }
          } else if (modalId === "command") {
            render();
            runPromptSafely(chosen.value);
            return;
          }
        }
        render();
        return;
      }
      if (str && str.length === 1 && str >= " " && !key?.ctrl && !key?.meta) {
        m.filter = sanitizeTerminalText(
          stripMouseEscapeGarbage(appendFilterChar(m.filter, str)),
        );
        m.selectedIdx = 0;
        render();
      }
      return;
    }

    // 1b. Inline transcript search bar (`Ctrl+F`) owns typing until Esc closes it.
    if (searchOpen) {
      if (key?.name === "escape" || (key?.ctrl && key?.name === "c")) {
        searchOpen = false;
        render();
        return;
      }
      if (key?.name === "return" || key?.name === "enter" || key?.name === "down") {
        if (searchMatches.length > 0) {
          const delta = key.shift ? -1 : 1;
          searchActiveIdx = (searchActiveIdx + delta + searchMatches.length) % searchMatches.length;
          recomputeSearchMatches(true);
        }
        render();
        return;
      }
      if (key?.name === "up") {
        if (searchMatches.length > 0) {
          searchActiveIdx = (searchActiveIdx - 1 + searchMatches.length) % searchMatches.length;
          recomputeSearchMatches(true);
        }
        render();
        return;
      }
      if (key?.name === "backspace") {
        searchQuery = searchQuery.slice(0, prevGraphemeOffset(searchQuery, searchQuery.length));
        searchActiveIdx = 0;
        recomputeSearchMatches(true);
        render();
        return;
      }
      if (key?.ctrl && key?.name === "u") {
        searchQuery = "";
        searchMatches = [];
        searchActiveIdx = 0;
        render();
        return;
      }
      if (str && !key?.ctrl && !key?.meta) {
        const printable = sanitizeTerminalText(str).replace(/[\x00-\x1f\x7f]/g, "");
        if (printable) {
          searchQuery += printable;
          searchActiveIdx = 0;
          recomputeSearchMatches(true);
          render();
        }
      }
      return;
    }

    // Arrow scrolling works at all times (even while the agent is busy).
    // PageUp/PageDown are owned by the keymap so there is a single owner.
    if (
      (key?.shift && key.name === "up") ||
      (key?.meta && key.name === "up") ||
      (activeAbort && key?.name === "up")
    ) {
      scrollOffset = clampScrollOffset(scrollOffset + 3);
      render();
      return;
    }
    if (
      (key?.shift && key.name === "down") ||
      (key?.meta && key.name === "down") ||
      (activeAbort && key?.name === "down")
    ) {
      scrollOffset = clampScrollOffset(scrollOffset - 3);
      render();
      return;
    }

    // 2. Global hotkeys. The key→action mapping lives in keymap.ts so it is
    //    testable and cannot drift from what the footer advertises; this branch
    //    only performs the action.
    const availableCatalog = getAvailableCatalog();
    const action = resolveHotkey(key, {
      modalOpen: false, // the modal branch returned above
      busy: activeAbort !== null,
      hasInput: buffer.length > 0,
      hasCatalog: availableCatalog.length > 0,
    });

    if (action) {
      switch (action.type) {
        case "interrupt":
          activeAbort?.abort();
          // Restore the first queued follow-up prompt into the composer if empty so typed text is never lost.
          if (!promptQueue.isEmpty() && buffer.length === 0) {
            const restored = promptQueue.shift();
            if (restored) {
              buffer = restored;
              cursorPos = buffer.length;
              notice =
                promptQueue.size > 0
                  ? `Interrupted — restored queued prompt (${promptQueue.size} still queued)`
                  : "Interrupted — restored queued prompt to editor";
              render();
            }
          }
          return;

        case "open_search":
          openSearchBar();
          return;

        case "copy_code":
          copyLastCodeBlockAction();
          return;

        case "scroll":
          scrollOffset = clampScrollOffset(scrollOffset + action.delta);
          render();
          return;

        case "open_modal":
          switch (action.modal) {
            case "model":
              openModelModal();
              return;
            case "subagent_roles":
              openSubagentRoleModal();
              return;
            case "config":
              openConfigModal();
              return;
            case "team":
              openTeamModal();
              return;
            case "command":
              openCommandPaletteModal();
              return;
            case "sessions":
              openSessionsModal();
              return;
            case "subagents":
              openSubagentInspectorListModal();
              return;
            case "jobs":
              openJobsListModal();
              return;
            default:
              return;
          }

        case "cycle_model": {
          if (availableCatalog.length === 0) return;
          const idx = availableCatalog.findIndex((m) => m.id === agent.config.model);
          const next = availableCatalog[(idx + 1) % availableCatalog.length]!;
          agent.config.model = next.id;
          agent.session.model = next.id;
          saveConfigForWorkspace(agent.config, { model: next.id });
          notice = `Cycled model to ${next.id}`;
          render();
          return;
        }

        case "toggle_sidebar":
          showSidebar = !showSidebar;
          notice = showSidebar
            ? "Sidebar drawer shown (Ctrl+B to hide for clean copy)"
            : "Sidebar drawer hidden (clean full-width copy)";
          render();
          return;

        case "cycle_mode":
        case "cycle_effort":
        case "cycle_wire": {
          const next = applyComposerHotkeys(
            {
              mode: agent.config.mode,
              effort: agent.config.reasoningEffort,
              wire: agent.config.wire,
            },
            key,
          );
          if (!next) return;
          agent.config.mode = next.mode;
          agent.config.reasoningEffort = next.effort;
          agent.config.wire = next.wire;
          agent.session.wire = next.wire;
          saveConfigForWorkspace(agent.config, {
            mode: next.mode,
            reasoningEffort: next.effort,
            wire: next.wire,
          });
          notice = `Mode=${next.mode.toUpperCase()} · Effort=${next.effort} · Wire=${next.wire}`;
          render();
          return;
        }

        case "clear_input": {
          // Ctrl+C with a selection copies it instead of discarding the text.
          const selInput = extractSelectedInputText(buffer, inputSelection);
          if (key?.ctrl && key.name === "c" && selInput.length > 0) {
            copyTextToSystemClipboard(selInput);
            stdout.write(`\x1b]52;c;${Buffer.from(selInput, "utf8").toString("base64")}\x07`);
            inputSelection = null;
            notice = `Copied selected input (${selInput.length} chars) to clipboard!`;
            render();
            return;
          }
          buffer = "";
          cursorPos = 0;
          inputSelection = null;
          selectedSuggestionIdx = 0;
          notice = "Input cleared (Ctrl+C again to exit)";
          render();
          return;
        }

        case "exit":
          cleanupAndExit();
          return;

        case "copy": {
          const selInput = extractSelectedInputText(buffer, inputSelection);
          if (selInput.length > 0) {
            const ok = copyTextToSystemClipboard(selInput);
            stdout.write(`\x1b]52;c;${Buffer.from(selInput, "utf8").toString("base64")}\x07`);
            notice = ok
              ? `Copied selected input (${selInput.length} chars) to clipboard!`
              : "Failed to access system clipboard";
            render();
            return;
          }
          const lastAssistant = [...agent.session.messages]
            .reverse()
            .find((m) => m.role === "assistant" && m.content.trim().length > 0);
          if (lastAssistant) {
            const ok = copyTextToSystemClipboard(lastAssistant.content);
            stdout.write(
              `\x1b]52;c;${Buffer.from(lastAssistant.content, "utf8").toString("base64")}\x07`,
            );
            notice = ok
              ? `Copied last response (${lastAssistant.content.length} chars) to clipboard!`
              : "Sent last response to terminal clipboard (OSC 52)";
          } else {
            notice = "No assistant response to copy yet";
          }
          render();
          return;
        }

        case "cut": {
          const selInput = extractSelectedInputText(buffer, inputSelection);
          if (selInput.length > 0 && inputSelection) {
            copyTextToSystemClipboard(selInput);
            stdout.write(`\x1b]52;c;${Buffer.from(selInput, "utf8").toString("base64")}\x07`);
            const s = Math.min(inputSelection.anchor, inputSelection.focus);
            const e = Math.max(inputSelection.anchor, inputSelection.focus);
            buffer = buffer.slice(0, s) + buffer.slice(e);
            cursorPos = s;
            inputSelection = null;
            notice = `Cut selected input (${selInput.length} chars) to clipboard!`;
            render();
            return;
          }
          break;
        }
      }
    }

    // PageUp / PageDown -> Scroll Transcript
    if (key?.name === "pageup") {
      scrollOffset = clampScrollOffset(scrollOffset + 8);
      render();
      return;
    }
    if (key?.name === "pagedown") {
      scrollOffset = clampScrollOffset(scrollOffset - 8);
      render();
      return;
    }

    // Esc has one meaning per state, in this order: close overlay, clear
    // selection, clear the typed buffer. It never scrolls the transcript — that
    // is what PgUp/PgDn are for — so the viewport cannot jump unexpectedly.
    if (key?.name === "escape") {
      if (modal) {
        return; // handled by the modal branch above
      }
      if (selection || inputSelection) {
        selection = null;
        inputSelection = null;
        notice = "Selection cleared";
        render();
        return;
      }
      if (buffer.length > 0) {
        buffer = "";
        cursorPos = 0;
        selectedSuggestionIdx = 0;
        notice = "Input cleared (Esc again does nothing; Ctrl+C twice exits)";
        render();
        return;
      }
      notice = null;
      render();
      return;
    }

    const suggestions = computeCurrentSuggestions();

    // Multi-line Newline Insertion: Shift+Enter, Alt+Enter, Ctrl+Enter, Ctrl+J, or CSI-u Shift+Enter
    if (isNewlineKeyEvent(str, key)) {
      if (inputSelection) {
        const s = Math.min(inputSelection.anchor, inputSelection.focus);
        const e = Math.max(inputSelection.anchor, inputSelection.focus);
        buffer = buffer.slice(0, s) + "\n" + buffer.slice(e);
        cursorPos = s + 1;
        inputSelection = null;
      } else {
        buffer = buffer.slice(0, cursorPos) + "\n" + buffer.slice(cursorPos);
        cursorPos++;
      }
      selectedSuggestionIdx = 0;
      notice = null;
      render();
      return;
    }

    // Up / Down arrows:
    // 1. If `/` or `@` suggestion dropdown is open -> navigate suggestions
    // 2. If buffer is multi-line and no Ctrl -> move cursor up/down between lines inside composer
    // 3. If buffer is empty & already scrolled (or no history) -> scroll transcript; otherwise recall prompt history
    if (key?.name === "up") {
      if (suggestions.items.length > 0) {
        selectedSuggestionIdx =
          (selectedSuggestionIdx - 1 + suggestions.items.length) %
          suggestions.items.length;
        render();
        return;
      }
      if (buffer.includes("\n") && !key.ctrl) {
        const layout = getComposerLineLayout(stdout.columns || 110, stdout.rows || 30);
        if (layout.activeLineIdx > 0) {
          const curLine = layout.lineMeta[layout.activeLineIdx]!;
          const prevLine = layout.lineMeta[layout.activeLineIdx - 1]!;
          const colInLine = cursorPos - curLine.startOffset;
          cursorPos = prevLine.startOffset + Math.min(prevLine.text.length, colInLine);
          inputSelection = null;
          render();
          return;
        }
      }
      if (buffer.length === 0 && !key.ctrl && (scrollOffset > 0 || historyIdx === 0)) {
        scrollOffset = clampScrollOffset(scrollOffset + 3);
        render();
        return;
      }
      if (history.length > 0 && historyIdx > 0) {
        historyIdx--;
        buffer = history[historyIdx] ?? "";
        cursorPos = buffer.length;
        inputSelection = null;
        render();
      }
      return;
    }

    if (key?.name === "down") {
      if (suggestions.items.length > 0) {
        selectedSuggestionIdx =
          (selectedSuggestionIdx + 1) % suggestions.items.length;
        render();
        return;
      }
      if (buffer.includes("\n") && !key.ctrl) {
        const layout = getComposerLineLayout(stdout.columns || 110, stdout.rows || 30);
        if (layout.activeLineIdx < layout.lineMeta.length - 1) {
          const curLine = layout.lineMeta[layout.activeLineIdx]!;
          const nextLine = layout.lineMeta[layout.activeLineIdx + 1]!;
          const colInLine = cursorPos - curLine.startOffset;
          cursorPos = nextLine.startOffset + Math.min(nextLine.text.length, colInLine);
          inputSelection = null;
          render();
          return;
        }
      }
      if (buffer.length === 0 && scrollOffset > 0 && !key.ctrl) {
        scrollOffset = clampScrollOffset(scrollOffset - 3);
        render();
        return;
      }
      if (historyIdx < history.length - 1) {
        historyIdx++;
        buffer = history[historyIdx] ?? "";
        cursorPos = buffer.length;
        inputSelection = null;
        render();
      } else if (historyIdx === history.length - 1) {
        historyIdx = history.length;
        buffer = "";
        cursorPos = 0;
        inputSelection = null;
        render();
      }
      return;
    }

    if (key?.name === "left") {
      if (key.shift) {
        const anchor = inputSelection ? inputSelection.anchor : cursorPos;
        cursorPos = prevGraphemeOffset(buffer, cursorPos);
        inputSelection = { anchor, focus: cursorPos };
      } else if (inputSelection && inputSelection.anchor !== inputSelection.focus) {
        cursorPos = Math.min(inputSelection.anchor, inputSelection.focus);
        inputSelection = null;
      } else {
        inputSelection = null;
        cursorPos = prevGraphemeOffset(buffer, cursorPos);
      }
      render();
      return;
    }
    if (key?.name === "right") {
      if (key.shift) {
        const anchor = inputSelection ? inputSelection.anchor : cursorPos;
        cursorPos = nextGraphemeOffset(buffer, cursorPos);
        inputSelection = { anchor, focus: cursorPos };
      } else if (inputSelection && inputSelection.anchor !== inputSelection.focus) {
        cursorPos = Math.max(inputSelection.anchor, inputSelection.focus);
        inputSelection = null;
      } else {
        inputSelection = null;
        cursorPos = nextGraphemeOffset(buffer, cursorPos);
      }
      render();
      return;
    }
    if (key?.name === "home") {
      if (key.shift) {
        const anchor = inputSelection ? inputSelection.anchor : cursorPos;
        cursorPos = 0;
        inputSelection = { anchor, focus: 0 };
      } else {
        inputSelection = null;
        cursorPos = 0;
      }
      render();
      return;
    }
    if (key?.name === "end") {
      if (key.shift) {
        const anchor = inputSelection ? inputSelection.anchor : cursorPos;
        cursorPos = buffer.length;
        inputSelection = { anchor, focus: buffer.length };
      } else {
        inputSelection = null;
        cursorPos = buffer.length;
      }
      render();
      return;
    }

    // Tab: complete highlighted `/` command, argument, or `@file`
    if (key?.name === "tab" && !key.shift) {
      const chosen = suggestions.items[selectedSuggestionIdx];
      if (chosen) {
        if (suggestions.kind === "slash") {
          buffer = `${chosen.value} `;
          cursorPos = buffer.length;
          selectedSuggestionIdx = 0;
        } else if (suggestions.kind === "arg") {
          buffer = chosen.value;
          cursorPos = buffer.length;
          selectedSuggestionIdx = 0;
        } else if (suggestions.kind === "file") {
          buffer = buffer.replace(/(^|\s)@([^\s]*)$/, `$1@${chosen.value} `);
          cursorPos = buffer.length;
          selectedSuggestionIdx = 0;
        }
        inputSelection = null;
        render();
      }
      return;
    }

    // Enter / Return (Plain Enter submits unless preceded by trailing `\`)
    if (key?.name === "return" || key?.name === "enter") {
      // Support trailing backslash `\` + Enter for newline continuation
      if (cursorPos > 0 && buffer[cursorPos - 1] === "\\") {
        buffer = buffer.slice(0, cursorPos - 1) + "\n" + buffer.slice(cursorPos);
        inputSelection = null;
        render();
        return;
      }
      if (suggestions.kind === "file" && suggestions.items.length > 0) {
        const chosen = suggestions.items[selectedSuggestionIdx];
        if (chosen) {
          buffer = buffer.replace(/(^|\s)@([^\s]*)$/, `$1@${chosen.value} `);
          cursorPos = buffer.length;
          selectedSuggestionIdx = 0;
          inputSelection = null;
          render();
          return;
        }
      }
      if (
        (suggestions.kind === "slash" || suggestions.kind === "arg") &&
        suggestions.items.length > 0
      ) {
        const chosen = suggestions.items[selectedSuggestionIdx];
        if (chosen && buffer.trim() !== chosen.value) {
          buffer = chosen.value;
          cursorPos = buffer.length;
          if (chosen.value.endsWith(" ")) {
            selectedSuggestionIdx = 0;
            inputSelection = null;
            render();
            return;
          }
        }
      }
      if (activeAbort !== null) {
        const queuedLine = buffer.trim();
        if (!queuedLine) {
          notice = "Agent is busy — type a follow-up prompt to queue, or press Esc to interrupt";
          render();
          return;
        }
        if (isImmediateOnlyCommand(queuedLine)) {
          notice = `Interrupt active turn (Esc) before running ${queuedLine.split(/\s+/)[0]}`;
          render();
          return;
        }
        if (promptQueue.enqueue(queuedLine)) {
          buffer = "";
          cursorPos = 0;
          inputSelection = null;
          selectedSuggestionIdx = 0;
          notice = `Queued follow-up (#${promptQueue.size}) — runs automatically when turn finishes`;
        } else {
          notice = `Prompt queue is full (max ${promptQueue.maxItems}) — use /queue clear`;
        }
        render();
        return;
      }
      const lineToRun = buffer.trim();
      buffer = "";
      cursorPos = 0;
      inputSelection = null;
      selectedSuggestionIdx = 0;
      notice = null;
      render();
      if (lineToRun) {
        runPromptSafely(lineToRun);
      }
      return;
    }

    if (key?.name === "backspace") {
      if (inputSelection && inputSelection.anchor !== inputSelection.focus) {
        const s = Math.min(inputSelection.anchor, inputSelection.focus);
        const e = Math.max(inputSelection.anchor, inputSelection.focus);
        buffer = buffer.slice(0, s) + buffer.slice(e);
        cursorPos = s;
        inputSelection = null;
        selectedSuggestionIdx = 0;
        notice = null;
        render();
        return;
      }
      if (cursorPos > 0) {
        const prev = prevGraphemeOffset(buffer, cursorPos);
        buffer = buffer.slice(0, prev) + buffer.slice(cursorPos);
        cursorPos = prev;
        selectedSuggestionIdx = 0;
        notice = null;
        render();
      }
      return;
    }

    if (key?.name === "delete") {
      if (inputSelection && inputSelection.anchor !== inputSelection.focus) {
        const s = Math.min(inputSelection.anchor, inputSelection.focus);
        const e = Math.max(inputSelection.anchor, inputSelection.focus);
        buffer = buffer.slice(0, s) + buffer.slice(e);
        cursorPos = s;
        inputSelection = null;
        selectedSuggestionIdx = 0;
        render();
        return;
      }
      if (cursorPos < buffer.length) {
        const next = nextGraphemeOffset(buffer, cursorPos);
        buffer = buffer.slice(0, cursorPos) + buffer.slice(next);
        selectedSuggestionIdx = 0;
        render();
      }
      return;
    }

    if (str && !key?.ctrl && !key?.meta) {
      const clean = sanitizeTerminalText(
        stripMouseEscapeGarbage(str.replace(/\r\n/g, "\n").replace(/\r/g, "\n")),
      );
      if (clean.length > 0 && (clean >= " " || clean.includes("\n"))) {
        if (inputSelection && inputSelection.anchor !== inputSelection.focus) {
          const s = Math.min(inputSelection.anchor, inputSelection.focus);
          const e = Math.max(inputSelection.anchor, inputSelection.focus);
          buffer = buffer.slice(0, s) + clean + buffer.slice(e);
          cursorPos = Math.min(buffer.length, s + clean.length);
          inputSelection = null;
        } else {
          buffer = buffer.slice(0, cursorPos) + clean + buffer.slice(cursorPos);
          cursorPos = Math.min(buffer.length, cursorPos + clean.length);
        }
        selectedSuggestionIdx = 0;
        notice = null;
        render();
      }
    }
  };

  agent.backgroundJobs.setOnUpdate(() => {
    scheduleRender();
  });

  // Enter Alternate Screen Buffer + Enable Bracketed Paste (\x1b[?2004h) + Button-Drag SGR Mouse Mode
  // + xterm modifyOtherKeys (\x1b[>4;1m) & Kitty keyboard disambiguation (\x1b[>1u)
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.resume();
  stdout.write(
    "\x1b[?1049h\x1b[?2004h\x1b[?1003l\x1b[?1002h\x1b[?1006h\x1b[>4;1m\x1b[>1u\x1b[?7l\x1b[?25l\x1b[2J\x1b[H",
  );

  stdout.on("resize", onResize);
  stdin.on("data", onRawStdinData);
  stdin.on("end", onStdinEnd);
  stdin.on("close", onStdinEnd);
  process.on("SIGINT", onTermSignal);
  process.on("SIGTERM", onTermSignal);
  process.on("SIGHUP", onTermSignal);
  keyboardStream.on("keypress", onKeypress);
  render(true);

  if (initialPrompt && initialPrompt.trim()) {
    runPromptSafely(initialPrompt.trim());
  }

  return new Promise<void>((resPromise) => {
    exitResolve = resPromise;
  });
}

/**
 * Determines whether a keypress should insert a newline (`\n`) instead of
 * submitting. Kept as a thin alias so the rule lives in exactly one place
 * (`keymap.ts`); see `isNewlineKey` for the terminal-specific details.
 */
export function isNewlineKeyEvent(
  str: string | undefined,
  key:
    | {
        name?: string;
        ctrl?: boolean;
        shift?: boolean;
        meta?: boolean;
        sequence?: string;
      }
    | undefined,
): boolean {
  return isNewlineKey(key, str);
}
