/**
 * Pure full-screen viewport and session exit banner rendering for the TUI.
 */
import type { AivoWire, PermissionMode, ReasoningEffort } from "../../config.js";
import { getAgentTeam, type TeamId } from "../../teams.js";
import { formatMicroUsd, type KeyInspectStatus } from "../../aivokey-client.js";
import type { TodoItem } from "../../tools/index.js";
import type { SubagentRunRecord } from "../../agent.js";
import type { BackgroundJob } from "../../background-jobs.js";
import {
  c,
  formatCompactTokens,
  modeBadge,
  padEndVisible,
  sanitizeTerminalText,
  stripAnsi,
  visibleLength,
} from "../theme.js";
import { charIndexAtCell, windowInputLine } from "../input-line.js";
import { clampSelection, filterModalItems, visibleModalRange } from "../modal-nav.js";
import { scrollWindow, type ComposerSuggestions } from "../composer.js";
import { MIN_COLS, MIN_ROWS, computeComposerLayout, viewportGeometry } from "../layout.js";
import { fitLineToWidth, truncateLineToWidth, wrapTranscriptLines } from "./wrap.js";
import { highlightSearchRow } from "./search.js";
import {
  endCharIndexAtCellInclusive,
  normalizeSelection,
  type InputSelectionRange,
  type PaneSelectionRange,
} from "./clipboard.js";

const BRAILLE_SPINNER_RE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s/;

export interface ModalOption {
  value: string;
  label: string;
  badge?: string;
  detail?: string;
}

export interface FullScreenModalState {
  id?:
    | "model"
    | "subagent_role"
    | "subagent_model"
    | "subagent_effort"
    | "subagent_inspect_list"
    | "subagent_inspect_detail"
    | "jobs_list"
    | "job_detail"
    | "strategy_config"
    | "config"
    | "permissions"
    | "permissions_action"
    | "effort"
    | "mode"
    | "wire"
    | "team"
    | "command"
    | "sessions"
    | "confirm"
    | "strategy"
    | "budget_exceeded"
    | "worktree_conflict"
    | "worktree_diff"
    | "mcp_elicitation"
    | "review_files"
    | "review_file_detail";
  title: string;
  filter: string;
  selectedIdx: number;
  items: ModalOption[];
  /** Label for the filter/input line (defaults to "Search"). */
  filterLabel?: string;
  /** Hint shown next to the filter count. */
  filterHint?: string;
  /** Message shown when no item matches (defaults to "No matching items."). */
  emptyText?: string;
  /** When true, `filter` is rendered as an input field without filtering `items` (used by form modals). */
  disableFilter?: boolean;
}

export interface FullScreenTuiState {
  cols: number;
  rows: number;
  showSidebar: boolean;
  version: string;
  cwd: string;
  gitBranch: string;
  gatewayUrl: string;
  model: string;
  fastModel?: string | null;
  wire: AivoWire;
  effort: ReasoningEffort;
  mode: PermissionMode;
  team?: TeamId;
  sessionId: string;
  usedContextTokens: number;
  maxContextTokens: number;
  cacheHitPct: number;
  sessionCostMicro: bigint;
  balanceMicro?: bigint | null;
  keyStatus: KeyInspectStatus | null;
  todos: TodoItem[];
  modifiedFiles: string[];
  subagentRuns?: SubagentRunRecord[];
  backgroundJobs?: BackgroundJob[];
  transcriptLines: string[];
  scrollOffset: number;
  busyLabel: string | null;
  buffer: string;
  cursorPos: number;
  suggestions: ComposerSuggestions;
  selectedSuggestionIdx: number;
  modal: FullScreenModalState | null;
  notice: string | null;
  selection?: PaneSelectionRange | null;
  inputSelection?: InputSelectionRange | null;
  /** Optional newer release version discovered asynchronously in the background. */
  updateAvailableVersion?: string | null;
  /** Optional session cost cap in micro-USD for sidebar telemetry display. */
  budgetMaxCostMicro?: bigint | null;
  /** Number of follow-up prompts currently queued behind an active turn. */
  queuedPromptsCount?: number;
  /** Short one-line preview of the next queued prompt. */
  queuedPromptPreview?: string | null;
  /** Active inline transcript search strip (`Ctrl+F`). */
  searchBar?: {
    query: string;
    matchCount: number;
    activeMatchIdx: number;
    activeLineIdx: number | null;
    activeStartChar: number | null;
  } | null;
  /** Optional clock override for deterministic tests of live subagent timers. */
  nowMs?: number;
}

export interface SessionExitBannerOptions {
  sessionId: string;
  cwd: string;
  model: string;
  fastModel?: string | null;
  messageCount: number;
  modifiedFilesCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costMicro: bigint;
}

function buildSidebarLines(state: FullScreenTuiState, width: number, height: number): string[] {
  const inner = Math.max(10, width - 2);
  const rows: string[] = [];

  const addSection = (title: string) => {
    const hdr = `${c.cyan("◆")} ${c.bold(title)}`;
    rows.push(fitLineToWidth(hdr, inner));
  };
  const addRow = (text: string) => {
    rows.push(fitLineToWidth(`  ${text}`, inner));
  };
  const addDivider = () => {
    rows.push(c.slate("─".repeat(inner)));
  };

  addSection("AivoKey Telemetry");
  const modeStr =
    state.keyStatus?.mode === "plan" && state.keyStatus.plan
      ? `${c.violet(sanitizeTerminalText(state.keyStatus.plan.name))}`
      : c.cyan("PAYG");
  const balStr =
    state.balanceMicro !== null && state.balanceMicro !== undefined
      ? c.emerald(formatMicroUsd(state.balanceMicro))
      : c.amber("unverified");
  addRow(`${c.slate("Account :")} ${modeStr}`);
  addRow(`${c.slate("Balance :")} ${balStr}`);
  const ctxPct =
    state.maxContextTokens > 0
      ? Math.round((state.usedContextTokens / state.maxContextTokens) * 100)
      : 0;
  addRow(
    `${c.slate("Context :")} ${c.white(`${formatCompactTokens(state.usedContextTokens)}/${formatCompactTokens(state.maxContextTokens)}`)} ${c.slate(`(${ctxPct}%)`)}`,
  );
  addRow(
    `${c.slate("Cache   :")} ${c.teal(`${state.cacheHitPct}% hit`)} · ${c.white(formatMicroUsd(state.sessionCostMicro))}`,
  );
  if (state.budgetMaxCostMicro !== undefined && state.budgetMaxCostMicro !== null && state.budgetMaxCostMicro > 0n) {
    const pct = Math.round(
      (Number(state.sessionCostMicro) / Number(state.budgetMaxCostMicro)) * 100,
    );
    const pctColored =
      pct >= 100
        ? c.rose(`${pct}%`)
        : pct >= 80
          ? c.amber(`${pct}%`)
          : c.emerald(`${pct}%`);
    addRow(
      `${c.slate("Budget  :")} ${c.white(`${formatMicroUsd(state.sessionCostMicro)}/${formatMicroUsd(state.budgetMaxCostMicro)}`)} ${pctColored}`,
    );
  }

  if (state.keyStatus && state.keyStatus.freeTokens.length > 0) {
    const freeTotal = state.keyStatus.freeTokens.reduce((a, b) => a + b.remainingTokens, 0n);
    addRow(`${c.slate("Faucet  :")} ${c.amber(`${formatCompactTokens(Number(freeTotal))} free`)}`);
  }

  addDivider();
  addSection("Engine & Agent Team");
  const activeTeam = getAgentTeam(state.team ?? "fullstack");
  addRow(
    `${c.slate("Team    :")} ${c.amber(c.bold(activeTeam?.shortLabel ?? "Full-Stack"))} ${c.slate(`[${activeTeam?.roles.map((r) => r.badge).join("→") ?? "ARCH→QA"}]`)}`,
  );
  addRow(`${c.slate("Primary :")} ${c.emerald(c.bold(sanitizeTerminalText(state.model)))}`);
  if (state.fastModel) {
    addRow(`${c.slate("Explorer:")} ${c.teal(sanitizeTerminalText(state.fastModel))}`);
  }
  addRow(
    `${c.slate("Wire    :")} ${c.cyan(state.wire)} · ${c.slate("Effort:")} ${c.violet(state.effort)}`,
  );
  addRow(`${c.slate("Session :")} ${c.dim(sanitizeTerminalText(state.sessionId).slice(0, 18))}`);

  addDivider();
  const doneCount = state.todos.filter((t) => t.status === "completed").length;
  addSection(`Tasks (${doneCount}/${state.todos.length})`);
  if (state.todos.length === 0) {
    addRow(c.dim("No active tasks"));
  } else {
    for (const t of state.todos.slice(0, 5)) {
      const icon =
        t.status === "completed"
          ? c.emerald("✓")
          : t.status === "in_progress"
            ? c.amber("▸")
            : c.slate("○");
      addRow(`${icon} ${sanitizeTerminalText(t.content)}`);
    }
  }

  addDivider();
  addSection(`Touched Files (${state.modifiedFiles.length})`);
  if (state.modifiedFiles.length === 0) {
    addRow(c.dim("No edits in session"));
  } else {
    for (const f of state.modifiedFiles.slice(-4)) {
      const shortF = sanitizeTerminalText(f.replace(/\\/g, "/").split("/").slice(-3).join("/"));
      addRow(`${c.emerald("•")} ${c.white(shortF)}`);
    }
  }

  if (state.subagentRuns && state.subagentRuns.length > 0) {
    addDivider();
    const activeRuns = state.subagentRuns.filter((r) => r.status === "running").length;
    const subHeader =
      activeRuns > 0
        ? `Subagents (${activeRuns}/${state.subagentRuns.length} run) [Alt+U]`
        : `Subagents (${state.subagentRuns.length}) [Alt+U]`;
    addSection(subHeader);
    const now = state.nowMs ?? Date.now();
    for (const sub of state.subagentRuns.slice(-3)) {
      const hasConflicts = Boolean(sub.worktreeConflicts && sub.worktreeConflicts.length > 0);
      const stIcon = hasConflicts
        ? c.rose("!")
        : sub.status === "completed"
          ? c.emerald("✓")
          : sub.status === "running"
            ? c.amber("▸")
            : c.rose("✗");
      const elapsedSec =
        typeof sub.startedAt === "number" && sub.startedAt > 0
          ? `${Math.max(0, ((sub.endedAt ?? now) - sub.startedAt) / 1000).toFixed(0)}s`
          : "";
      const detailTag = hasConflicts
        ? c.rose("[CONFLICT]")
        : sub.status === "running" && sub.activeTool
          ? c.cyan(`▸${sanitizeTerminalText(sub.activeTool)}`)
          : typeof sub.costMicro === "bigint" && sub.costMicro > 0n
            ? c.dim(formatMicroUsd(sub.costMicro))
            : c.dim(sanitizeTerminalText(sub.model));
      const timeTag = elapsedSec ? ` ${c.slate(elapsedSec)}` : "";
      addRow(
        `${stIcon} ${c.cyan(sanitizeTerminalText(sub.id))}${timeTag} ${sanitizeTerminalText(sub.name)} ${detailTag}`,
      );
    }
  }

  if (state.backgroundJobs && state.backgroundJobs.length > 0) {
    addDivider();
    addSection(`Terminals (${state.backgroundJobs.length}) [Alt+J]`);
    for (const j of state.backgroundJobs.slice(-2)) {
      const stIcon = j.status === "running" ? c.emerald("●") : c.slate("○");
      addRow(
        `${stIcon} ${c.cyan(sanitizeTerminalText(j.id))} ${sanitizeTerminalText(j.detectedUrl ?? j.command.slice(0, 18))}`,
      );
    }
  }

  while (rows.length < height) {
    rows.push(" ".repeat(inner));
  }
  return rows.slice(0, height);
}

/**
 * Pure function that renders the entire Full-Screen Terminal Viewport (`rows` lines × `cols` columns).
 */
export function renderFullScreenViewport(state: FullScreenTuiState): string {
  const rawCols = state.cols || 100;
  const rawRows = state.rows || 28;
  if (rawCols < MIN_COLS || rawRows < MIN_ROWS) {
    const message =
      `Terminal too small (${rawCols}x${rawRows}) — need ${MIN_COLS}x${MIN_ROWS}. Resize to continue.`;
    const first = truncateLineToWidth(c.rose(message), Math.max(1, rawCols));
    const lines = [first];
    while (lines.length < rawRows) lines.push("");
    return lines.join("\n");
  }

  const { cols, rows, hasSidebar, sidebarWidth, mainWidth } = viewportGeometry(
    rawCols,
    rawRows,
    state.showSidebar,
  );

  const composerLayout = computeComposerLayout(state.buffer, state.cursorPos, rows);
  const visibleInputMeta = composerLayout.visibleLines;
  const bodyHeight = composerLayout.bodyHeight;

  // ── 1. Top Header Bar (Row 0 & Row 1) ─────────────────────────────────────
  const safeCwd = sanitizeTerminalText(state.cwd);
  const shortCwd =
    safeCwd.length > 34 ? "…" + safeCwd.slice(safeCwd.length - 33) : safeCwd;
  const gitPart = state.gitBranch
    ? ` ${c.violet(`(⎇ ${sanitizeTerminalText(state.gitBranch)})`)}`
    : "";
  const updatePill = state.updateAvailableVersion
    ? ` ${c.amber(`↑ v${sanitizeTerminalText(state.updateAvailableVersion)}`)}`
    : "";
  const leftHdr = ` ${c.cyan(c.bold("◆ AIVO CODE"))} ${c.slate(`v${state.version}`)}${updatePill} ${c.slate("│")} ${c.white(shortCwd)}${gitPart}`;
  const rightHdr = `${modeBadge(state.mode)} ${c.slate("│")} ${c.emerald(c.bold(sanitizeTerminalText(state.model)))} `;
  const hdrGap = Math.max(1, cols - visibleLength(leftHdr) - visibleLength(rightHdr));
  const row0 = fitLineToWidth(`${leftHdr}${" ".repeat(hdrGap)}${rightHdr}`, cols);

  const row1 = hasSidebar
    ? `${c.slate("─".repeat(mainWidth))}${c.slate("┬")}${c.slate("─".repeat(sidebarWidth))}`
    : c.slate("─".repeat(cols));

  // ── 2. Main Transcript Pane + Optional Right Sidebar ─────────────────────
  const mainInnerWidth = Math.max(20, mainWidth - 2);
  const wrappedTranscript = wrapTranscriptLines(state.transcriptLines, mainInnerWidth);

  const reservedBusyRows = (state.busyLabel ? 1 : 0) + (state.searchBar ? 1 : 0);
  const availTranscriptRows = Math.max(1, bodyHeight - reservedBusyRows);

  const totalLines = wrappedTranscript.length;
  const maxScroll = Math.max(0, totalLines - availTranscriptRows);
  const clampedScroll = Math.min(maxScroll, Math.max(0, state.scrollOffset));
  const endIdx = totalLines - clampedScroll;
  const startIdx = Math.max(0, endIdx - availTranscriptRows);
  const visibleSlice = wrappedTranscript.slice(startIdx, endIdx);

  const leftRows: string[] = [];
  const normSel = state.selection ? normalizeSelection(state.selection) : null;

  for (let r = 0; r < visibleSlice.length; r++) {
    let line = visibleSlice[r]!;
    const absLineIdx = startIdx + r;
    if (state.searchBar && state.searchBar.query.trim().length > 0) {
      const activeStart =
        state.searchBar.activeLineIdx === absLineIdx ? state.searchBar.activeStartChar : null;
      line = highlightSearchRow(line, state.searchBar.query, activeStart);
    }
    if (normSel && r >= normSel.startRow && r <= normSel.endRow) {
      const plain = stripAnsi(line);
      const fromCell = r === normSel.startRow ? Math.max(0, normSel.startCol) : 0;
      const fromIdx = charIndexAtCell(plain, fromCell);
      const toIdx =
        r === normSel.endRow
          ? endCharIndexAtCellInclusive(plain, normSel.endCol)
          : plain.length;
      if (toIdx > fromIdx && fromIdx < plain.length) {
        line =
          plain.slice(0, fromIdx) +
          `\x1b[7m${plain.slice(fromIdx, toIdx)}\x1b[27m` +
          plain.slice(toIdx);
      }
    }
    leftRows.push(
      hasSidebar ? fitLineToWidth(` ${line}`, mainWidth) : truncateLineToWidth(` ${line}`, mainWidth),
    );
  }
  while (leftRows.length < availTranscriptRows) {
    leftRows.push(hasSidebar ? " ".repeat(mainWidth) : "");
  }

  if (state.busyLabel) {
    const cleanBusy = sanitizeTerminalText(state.busyLabel);
    const busyLine = BRAILLE_SPINNER_RE.test(cleanBusy)
      ? ` ${c.cyan(cleanBusy.slice(0, 1))} ${c.amber(cleanBusy.slice(2))}`
      : ` ${c.cyan("⠋")} ${c.amber(cleanBusy)}`;
    leftRows.push(
      hasSidebar ? fitLineToWidth(busyLine, mainWidth) : truncateLineToWidth(busyLine, mainWidth),
    );
  }

  if (state.searchBar) {
    const sb = state.searchBar;
    const safeQ = sanitizeTerminalText(sb.query);
    const countLabel =
      sb.query.trim().length === 0
        ? c.dim("type to search")
        : sb.matchCount === 0
          ? c.rose("0 matches")
          : c.emerald(`${sb.activeMatchIdx + 1}/${sb.matchCount}`);
    const searchLine = ` ${c.cyan("Find:")} ${c.white(`${safeQ}▏`)}  ${c.slate("(")}${countLabel}${c.slate(" · Enter next · Shift+Enter prev · Esc close)")}`;
    leftRows.push(
      hasSidebar ? fitLineToWidth(searchLine, mainWidth) : truncateLineToWidth(searchLine, mainWidth),
    );
  }

  // Overlay floating `/`, arg, or `@` suggestion dropdown at the bottom of `leftRows` if active
  if (!state.modal && state.suggestions.kind !== "none" && state.suggestions.items.length > 0) {
    const maxItems = Math.min(10, Math.max(3, bodyHeight - 3));
    const total = state.suggestions.items.length;
    const { start, end } = scrollWindow(total, state.selectedSuggestionIdx, maxItems);
    const popRows: string[] = [];
    const title =
      state.suggestions.kind === "slash"
        ? "Slash Commands (↑/↓ navigate · Enter/Tab select · Esc close)"
        : state.suggestions.kind === "arg"
          ? "Command Arguments (↑/↓ navigate · Enter/Tab select · Esc close)"
          : "Workspace Files (↑/↓ navigate · Enter/Tab attach · Esc close)";
    const position = total > maxItems ? ` ${start + 1}-${end}/${total}` : "";
    popRows.push(
      fitLineToWidth(` ${c.cyan("╭─")} ${c.bold(title)}${c.slate(position)} ${c.cyan("─".repeat(20))}`, mainWidth),
    );
    if (start > 0) {
      popRows.push(fitLineToWidth(` ${c.cyan("│")} ${c.slate(`↑ ${start} more`)}`, mainWidth));
    }
    for (let idx = start; idx < end; idx++) {
      const it = state.suggestions.items[idx]!;
      const sel = idx === state.selectedSuggestionIdx;
      const ptr = sel ? c.cyan("❯") : " ";
      const safeLabel = fitLineToWidth(sanitizeTerminalText(it.label), 24);
      const safeDesc = sanitizeTerminalText(it.description);
      const lbl = sel ? c.bold(c.cyan(safeLabel)) : c.white(safeLabel);
      const desc = sel ? c.white(safeDesc) : c.slate(safeDesc);
      popRows.push(fitLineToWidth(` ${c.cyan("│")} ${ptr} ${lbl} ${desc}`, mainWidth));
    }
    if (end < total) {
      popRows.push(fitLineToWidth(` ${c.cyan("│")} ${c.slate(`↓ ${total - end} more`)}`, mainWidth));
    }
    popRows.push(fitLineToWidth(` ${c.cyan("╰" + "─".repeat(Math.max(10, mainWidth - 4)))}`, mainWidth));

    const replaceStart = Math.max(0, leftRows.length - popRows.length);
    for (let i = 0; i < popRows.length && replaceStart + i < leftRows.length; i++) {
      leftRows[replaceStart + i] = popRows[i]!;
    }
  }

  const rightRows = hasSidebar
    ? buildSidebarLines(state, sidebarWidth, bodyHeight)
    : [];

  const bodyLines: string[] = [];
  for (let r = 0; r < bodyHeight; r++) {
    if (hasSidebar) {
      const leftCell = leftRows[r] ?? " ".repeat(mainWidth);
      const rightCell = rightRows[r] ?? " ".repeat(sidebarWidth - 2);
      bodyLines.push(`${leftCell}${c.slate("│")} ${fitLineToWidth(rightCell, sidebarWidth - 1)}`);
    } else {
      bodyLines.push(leftRows[r] ?? "");
    }
  }

  // Overlay Centered Modal if `state.modal` is open
  if (state.modal) {
    const m = state.modal;
    const filtered = m.disableFilter ? m.items : filterModalItems(m.items, m.filter);

    const modalW = Math.min(cols - 6, 78);
    const maxList = Math.min(10, Math.max(3, bodyHeight - 5));
    const modalLines: string[] = [];
    const innerModalW = modalW - 4;
    const safeTitle = truncateLineToWidth(sanitizeTerminalText(m.title), Math.max(8, modalW - 7));
    const safeFilter = sanitizeTerminalText(m.filter);

    modalLines.push(
      c.cyan(`╭─ ${safeTitle} ${"─".repeat(Math.max(2, modalW - visibleLength(safeTitle) - 5))}╮`),
    );
    const filterLabel = sanitizeTerminalText(m.filterLabel ?? "Search");
    const filterHint = sanitizeTerminalText(
      m.filterHint ?? `${filtered.length} items · ↑/↓ · Enter · Esc`,
    );
    const filterText = `${filterLabel}: ${safeFilter ? c.white(safeFilter) : c.dim("type…")} (${filterHint})`;
    modalLines.push(`${c.cyan("│")} ${padEndVisible(fitLineToWidth(filterText, innerModalW), innerModalW)} ${c.cyan("│")}`);
    modalLines.push(c.cyan(`├${"─".repeat(modalW - 2)}┤`));

    const selIdx = clampSelection(m.selectedIdx, filtered.length);
    const { start: listStart, end: listEnd } = visibleModalRange(
      filtered.length,
      selIdx,
      maxList,
    );

    if (filtered.length === 0) {
      const emptyText = sanitizeTerminalText(m.emptyText ?? "No matching items.");
      modalLines.push(
        `${c.cyan("│")} ${padEndVisible(fitLineToWidth(c.rose(emptyText), innerModalW), innerModalW)} ${c.cyan("│")}`,
      );
    } else {
      for (let i = listStart; i < listEnd; i++) {
        const item = filtered[i]!;
        const isCur = i === selIdx;
        const ptr = isCur ? c.cyan("❯") : " ";
        const safeLabel = fitLineToWidth(sanitizeTerminalText(item.label), 23);
        const lbl = isCur ? c.bold(c.emerald(safeLabel)) : c.white(safeLabel);
        const bdg = item.badge ? ` ${c.cyan(sanitizeTerminalText(item.badge))}` : "";
        const dtl = item.detail ? ` ${c.slate(sanitizeTerminalText(item.detail))}` : "";
        const rowContent = fitLineToWidth(`${ptr} ${lbl}${bdg}${dtl}`, innerModalW);
        modalLines.push(`${c.cyan("│")} ${rowContent} ${c.cyan("│")}`);
      }
    }
    modalLines.push(c.cyan(`╰${"─".repeat(modalW - 2)}╯`));

    const startRow = Math.max(0, Math.floor((bodyHeight - modalLines.length) / 2));
    for (let i = 0; i < modalLines.length && startRow + i < bodyLines.length; i++) {
      bodyLines[startRow + i] = fitLineToWidth(`  ${modalLines[i]!}`, cols);
    }
  }

  // ── 3. Bottom Docked Composer ──────────────────────────────────────────────
  const borderColor =
    state.mode === "plan" ? c.violet : state.mode === "safe" ? c.amber : c.cyan;
  const modeLabel =
    state.mode === "plan"
      ? "PLAN · ARCHITECT (Read-Only)"
      : state.mode === "safe"
        ? "SAFE · CONFIRM EDITS"
        : "AUTO · BUILD AGENT";

  const scrollTag =
    clampedScroll > 0 ? ` · ↑ Scrolled +${clampedScroll} lines (PgDn)` : "";
  const queueTag =
    state.queuedPromptsCount && state.queuedPromptsCount > 0
      ? ` · Queued (${state.queuedPromptsCount})${state.queuedPromptPreview ? `: "${sanitizeTerminalText(state.queuedPromptPreview)}"` : ""}`
      : "";
  const noticeTag = state.notice ? ` · ⚡ ${sanitizeTerminalText(state.notice)}` : "";
  const compHeader = `── ◆ ${modeLabel}${scrollTag}${queueTag}${noticeTag} `;
  const compTopDash = Math.max(2, cols - visibleLength(compHeader));
  const compTop = truncateLineToWidth(
    borderColor(`${compHeader}${"─".repeat(compTopDash)}`),
    cols,
  );

  const glyph =
    state.mode === "plan"
      ? c.violet("❯ ")
      : state.mode === "safe"
        ? c.amber("❯ ")
        : c.cyan("❯ ");

  const innerCompW = Math.max(10, cols - 4);
  const compMidRows: string[] = [];

  if (!state.buffer) {
    const placeholder = `${glyph}${c.white("▏")}${c.dim("Ask anything, @file to attach, / for commands, Shift+Enter for new line…")}`;
    compMidRows.push(` ${truncateLineToWidth(placeholder, innerCompW)}`);
  } else {
    const hasInputSel =
      Boolean(state.inputSelection) &&
      state.inputSelection!.anchor !== state.inputSelection!.focus;
    const selStart = hasInputSel
      ? Math.min(state.inputSelection!.anchor, state.inputSelection!.focus)
      : -1;
    const selEnd = hasInputSel
      ? Math.max(state.inputSelection!.anchor, state.inputSelection!.focus)
      : -1;

    for (let vIdx = 0; vIdx < visibleInputMeta.length; vIdx++) {
      const meta = visibleInputMeta[vIdx]!;
      const linePrefix = meta.lineIdx === 0 ? glyph : "  ";
      const rawLine = meta.text;

      const textBudget = Math.max(1, innerCompW - 2);
      const caretOnThisLine =
        state.cursorPos >= meta.startOffset && state.cursorPos <= meta.endOffset
          ? state.cursorPos - meta.startOffset
          : null;

      const windowed = windowInputLine(rawLine, caretOnThisLine ?? -1, textBudget);
      const prefix = `${windowed.leftEllipsis ? "…" : ""}`;
      let formattedLine: string;

      if (hasInputSel) {
        const localSelStart = Math.max(0, selStart - meta.startOffset - windowed.startChar);
        const localSelEnd = Math.min(
          windowed.text.length,
          selEnd - meta.startOffset - windowed.startChar,
        );
        if (localSelEnd > localSelStart && localSelStart < windowed.text.length) {
          const beforeSel = windowed.text.slice(0, localSelStart);
          const selectedPart = windowed.text.slice(localSelStart, localSelEnd);
          const afterSel = windowed.text.slice(localSelEnd);
          formattedLine = `${c.white(prefix + beforeSel)}\x1b[7m${selectedPart}\x1b[27m${c.white(afterSel)}`;
        } else {
          formattedLine = c.white(prefix + windowed.text);
        }
      } else if (windowed.caret >= 0) {
        const before = windowed.text.slice(0, windowed.caret);
        const after = windowed.text.slice(windowed.caret);
        formattedLine = c.white(`${prefix}${before}▏${after}`);
      } else {
        formattedLine = c.white(prefix + windowed.text);
      }

      const suffix = windowed.rightEllipsis ? "…" : "";
      compMidRows.push(` ${truncateLineToWidth(`${linePrefix}${formattedLine}${suffix}`, innerCompW)}`);
    }
  }

  const compBot = borderColor("─".repeat(Math.max(2, cols)));

  const footerBar = truncateLineToWidth(
    ` ${c.bold("Shift+Enter:")} Newline ${c.slate("│")} ${c.bold("Shift+Tab:")} Mode ${c.slate("│")} ${c.bold("Ctrl+K:")} Model ${c.slate("│")} ${c.bold("Ctrl+F:")} Find ${c.slate("│")} ${c.bold("Alt+C:")} Code ${c.slate("│")} ${c.bold("Alt+U:")} Subagents ${c.slate("│")} ${c.bold("Ctrl+P:")} Cmds`,
    cols,
  );

  const allRows = [row0, row1, ...bodyLines, compTop, ...compMidRows, compBot, footerBar];
  return allRows.slice(0, rows).join("\n");
}

/**
 * Renders the full-screen viewport using DEC Synchronized Output (`\x1b[?2026h`..`\x1b[?2026l`),
 * Auto-Wrap Disable (`\x1b[?7l`), and explicit per-row cursor positioning (`\x1b[R;1H\x1b[2K`).
 */
export function renderFullScreenAnsiBuffer(
  state: FullScreenTuiState,
  clearFirst: boolean = false,
): string {
  const rawLines = renderFullScreenViewport(state).split("\n");
  const positioned = rawLines
    .map((line, idx) => `\x1b[${idx + 1};1H\x1b[2K${line}`)
    .join("");
  const clearSeq = clearFirst ? "\x1b[2J" : "";
  return `\x1b[?2026h\x1b[?7l${clearSeq}${positioned}\x1b[?2026l`;
}

/**
 * Formats the session summary card shown on the main terminal after exiting AivoCode.
 */
export function formatSessionExitBanner(opts: SessionExitBannerOptions): string {
  const totalIn = opts.inputTokens + opts.cacheReadTokens;
  const cachePct =
    totalIn > 0 ? Math.round((opts.cacheReadTokens / totalIn) * 100) : 0;

  return [
    `${c.cyan("╭─")} ${c.bold("AivoCode Session Summary")} ${c.cyan("─".repeat(48))}`,
    `${c.cyan("│")} ${c.slate("Session ID     :")} ${c.bold(c.emerald(sanitizeTerminalText(opts.sessionId)))}`,
    `${c.cyan("│")} ${c.slate("Workspace      :")} ${c.white(sanitizeTerminalText(opts.cwd))}`,
    `${c.cyan("│")} ${c.slate("Models Used    :")} Primary ${c.emerald(sanitizeTerminalText(opts.model))} · Subagent ${c.teal(sanitizeTerminalText(opts.fastModel ?? opts.model))}`,
    `${c.cyan("│")} ${c.slate("Activity       :")} ${opts.messageCount} messages · ${opts.modifiedFilesCount} file(s) modified`,
    `${c.cyan("│")} ${c.slate("Tokens & Cost  :")} in=${opts.inputTokens.toLocaleString("en-US")} · cache=${opts.cacheReadTokens.toLocaleString("en-US")} (${cachePct}% hit) · out=${opts.outputTokens.toLocaleString("en-US")} · total=${c.emerald(formatMicroUsd(opts.costMicro))}`,
    `${c.cyan("├" + "─".repeat(75))}`,
    `${c.cyan("│")} ${c.bold("Resume this session anytime:")}`,
    `${c.cyan("│")}   ${c.amber("aivo -c")}                      ${c.slate("# Resume latest session")}`,
    `${c.cyan("│")}   ${c.amber(`aivo -s ${sanitizeTerminalText(opts.sessionId)}`)}  ${c.slate("# Resume this specific session")}`,
    `${c.cyan("╰" + "─".repeat(75))}`,
  ].join("\n");
}
