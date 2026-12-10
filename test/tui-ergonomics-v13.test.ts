import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PromptQueue, isImmediateOnlyCommand } from "../src/ui/tui/prompt-queue.js";
import {
  findTranscriptMatches,
  highlightSearchRow,
  scrollOffsetForLine,
} from "../src/ui/tui/search.js";
import { resolveHotkey } from "../src/ui/keymap.js";
import { buildSubagentOptions } from "../src/ui/modal-options.js";
import {
  renderFullScreenViewport,
  type FullScreenTuiState,
} from "../src/ui/tui/viewport.js";
import { c, stripAnsi } from "../src/ui/theme.js";
import { removeWorktree, withWorktree } from "../src/worktree.js";

function baseViewportState(overrides: Partial<FullScreenTuiState> = {}): FullScreenTuiState {
  return {
    cols: 120,
    rows: 28,
    showSidebar: true,
    version: "1.3.0",
    cwd: "/workspace/demo",
    gitBranch: "main",
    gatewayUrl: "https://api.aivokey.dev",
    model: "deepseek-v4.1-flash",
    fastModel: "deepseek-v4.1-flash",
    wire: "chat",
    effort: "off",
    mode: "auto",
    team: "fullstack",
    sessionId: "ses_demo123",
    usedContextTokens: 1200,
    maxContextTokens: 128000,
    cacheHitPct: 40,
    sessionCostMicro: 250_000n,
    balanceMicro: 5_000_000n,
    keyStatus: null,
    todos: [],
    modifiedFiles: [],
    subagentRuns: [],
    backgroundJobs: [],
    transcriptLines: ["Welcome line", "Second line with needle here", "Third line"],
    scrollOffset: 0,
    busyLabel: null,
    buffer: "",
    cursorPos: 0,
    suggestions: { kind: "none", query: "", items: [] },
    selectedSuggestionIdx: 0,
    modal: null,
    notice: null,
    ...overrides,
  };
}

describe("PromptQueue", () => {
  it("enqueues and shifts in FIFO order and enforces max capacity", () => {
    const q = new PromptQueue(2);
    expect(q.isEmpty()).toBe(true);
    expect(q.enqueue("   ")).toBe(false);
    expect(q.enqueue("first follow-up")).toBe(true);
    expect(q.enqueue("second\nfollow-up")).toBe(true);
    expect(q.enqueue("overflow")).toBe(false);
    expect(q.size).toBe(2);
    expect(q.preview(12)).toBe("first follo…");
    expect(q.shift()).toBe("first follow-up");
    expect(q.shift()).toBe("second\nfollow-up");
    expect(q.shift()).toBeNull();
  });

  it("identifies immediate-only slash commands that must not be queued", () => {
    expect(isImmediateOnlyCommand("/exit")).toBe(true);
    expect(isImmediateOnlyCommand("/clear")).toBe(true);
    expect(isImmediateOnlyCommand("/login sk-aivo_x")).toBe(true);
    expect(isImmediateOnlyCommand("fix the tests")).toBe(false);
    expect(isImmediateOnlyCommand("/diff")).toBe(false);
  });
});

describe("Transcript Search", () => {
  it("finds case-insensitive matches across ANSI-styled lines", () => {
    const lines = [
      `${c.cyan("◆")} First Error occurred`,
      "no match here",
      `Second ${c.rose("error")} and ERROR again`,
    ];
    const matches = findTranscriptMatches(lines, "error");
    expect(matches).toHaveLength(3);
    expect(matches[0]?.lineIdx).toBe(0);
    expect(matches[1]?.lineIdx).toBe(2);
    expect(matches[2]?.lineIdx).toBe(2);
    expect(matches[2]!.startChar).toBeGreaterThan(matches[1]!.startChar);
  });

  it("highlights active match differently from secondary matches without losing text", () => {
    const line = `${c.white("foo bar foo")}`;
    const highlighted = highlightSearchRow(line, "foo", 8);
    expect(highlighted).toContain("\x1b[7mfoo\x1b[27m");
    expect(highlighted).toContain("\x1b[43;30;1mfoo\x1b[0m");
    expect(stripAnsi(highlighted)).toBe("foo bar foo");
  });

  it("centers matched line in viewport scrollOffset calculation", () => {
    const offset = scrollOffsetForLine(100, 20, 50);
    expect(offset).toBe(39);
    // Visible range [endIdx - availRows, endIdx) contains target line 50 centered.
    const endIdx = 100 - offset;
    expect(endIdx - 20).toBeLessThanOrEqual(50);
    expect(endIdx).toBeGreaterThan(50);
    expect(scrollOffsetForLine(100, 20, 99)).toBe(0);
    expect(scrollOffsetForLine(10, 20, 5)).toBe(0);
  });
});

describe("TUI v1.3.0 keymap, modal options, and viewport rendering", () => {
  it("resolves Ctrl+F and Alt+C in both idle and busy states", () => {
    const idleCtx = { modalOpen: false, busy: false, hasInput: false, hasCatalog: true };
    const busyCtx = { modalOpen: false, busy: true, hasInput: false, hasCatalog: true };
    expect(resolveHotkey({ name: "f", ctrl: true }, idleCtx)).toEqual({ type: "open_search" });
    expect(resolveHotkey({ name: "f", ctrl: true }, busyCtx)).toEqual({ type: "open_search" });
    expect(resolveHotkey({ name: "c", meta: true }, idleCtx)).toEqual({ type: "copy_code" });
    expect(resolveHotkey({ name: "c", meta: true }, busyCtx)).toEqual({ type: "copy_code" });
  });

  it("builds rich live subagent modal options with duration, active tool, cost, and conflict tag", () => {
    const opts = buildSubagentOptions(
      [
        {
          id: "sub_1",
          name: "builder",
          description: "Implement auth",
          model: "claude-sonnet",
          status: "running",
          startedAt: 10_000,
          activeTool: "edit_file",
          toolCallsCount: 3,
          inputTokens: 100,
          outputTokens: 50,
          costMicro: 15_000n,
          logs: [],
        },
        {
          id: "sub_2",
          name: "qa",
          description: "Merge tests",
          model: "deepseek-v4.1-flash",
          status: "completed",
          startedAt: 10_000,
          endedAt: 14_500,
          toolCallsCount: 4,
          costMicro: 8_000n,
          worktreeConflicts: ["src/a.ts"],
          logs: [],
        },
      ],
      16_200,
    );
    expect(opts[0]?.badge).toContain("RUNNING");
    expect(opts[0]?.badge).toContain("6.2s");
    expect(opts[0]?.detail).toContain("▸ edit_file");
    expect(opts[1]?.badge).toContain("CONFLICT");
    expect(opts[1]?.badge).toContain("4.5s");
    expect(opts[1]?.detail).toContain("4 tools");
  });

  it("renders update badge, budget gauge, live subagents, queued prompt banner, and inline search strip", () => {
    const rendered = renderFullScreenViewport(
      baseViewportState({
        updateAvailableVersion: "1.3.1",
        budgetMaxCostMicro: 500_000n,
        queuedPromptsCount: 2,
        queuedPromptPreview: "add unit tests",
        searchBar: {
          query: "needle",
          matchCount: 1,
          activeMatchIdx: 0,
          activeLineIdx: 1,
          activeStartChar: 17,
        },
        nowMs: 25_000,
        subagentRuns: [
          {
            id: "sub_1",
            name: "explore",
            description: "Scan repo",
            model: "deepseek-v4.1-flash",
            status: "running",
            startedAt: 15_000,
            activeTool: "grep_search",
            toolCallsCount: 2,
            costMicro: 5_000n,
            logs: [],
          },
        ],
      }),
    );
    const plain = stripAnsi(rendered);
    expect(plain).toContain("↑ v1.3.1");
    expect(plain).toContain("Budget  :");
    expect(plain).toContain("50%");
    expect(plain).toContain("Subagents (1/1 run)");
    expect(plain).toContain("10s");
    expect(plain).toContain("▸grep_s");
    expect(plain).toContain('Queued (2): "add unit tests"');
    expect(plain).toContain("Find: needle▏  (1/1");
    expect(rendered).toContain("\x1b[43;30;1mneedle\x1b[0m");
  });

  it("populates worktreePath, branch, and diffPreview when mergeWorktree hits a conflict", () => {
    const repo = mkdtempSync(join(tmpdir(), "aivo-wt-conflict-"));
    try {
      const git = (args: string[], cwd = repo) =>
        spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
      git(["init"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      writeFileSync(join(repo, "app.txt"), "line1\nline2\nline3\n");
      git(["add", "."]);
      git(["commit", "-m", "init"]);

      const wt = withWorktree({ cwd: repo, label: "conflict-test" });
      expect(wt.info).not.toBeNull();
      // Edit the same line differently in both primary repo and isolated worktree.
      writeFileSync(join(repo, "app.txt"), "line1\nPRIMARY_EDIT\nline3\n");
      git(["add", "app.txt"]);
      git(["commit", "-m", "primary edit"]);
      writeFileSync(join(wt.cwd, "app.txt"), "line1\nSUBAGENT_EDIT\nline3\n");

      const res = wt.finish();
      expect(res.conflicts).toContain("app.txt");
      expect(res.branch).toBe(wt.info!.branch);
      expect(res.worktreePath).toBe(wt.info!.path);
      expect(res.diffPreview).toContain("SUBAGENT_EDIT");
      removeWorktree(wt.info!, true);
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20_000);
});
