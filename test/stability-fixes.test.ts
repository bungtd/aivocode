import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sliceToWidth } from "../src/ui/theme.js";
import {
  extractPaneScopedSelection,
  wrapTranscriptLines,
} from "../src/ui/fullscreen.js";
import { renderInputLine, windowInputLine } from "../src/ui/input-line.js";
import { computeComposerLayout } from "../src/ui/layout.js";
import { textWidth } from "../src/ui/width.js";
import { createStdinInputDecoder } from "../src/ui/keyboard.js";
import {
  MetricsRegistry,
  Tracer,
  loadPersistedMetrics,
  persistMetricsSnapshot,
} from "../src/telemetry.js";
import { formatTraceSummary } from "../src/telemetry-cli.js";
import { CheckpointManager } from "../src/checkpoint.js";
import { createWorktree, mergeWorktree, removeWorktree, withWorktree, worktreeDiff } from "../src/worktree.js";
import { AivoAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { writeFileAtomic } from "../src/fs-util.js";
import { execShellCapture } from "../src/shell-util.js";

const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

describe("Fase 1 & 2 TUI Stability: Infinite-Loop Guards, Width, Layout & Decoder", () => {
  it("terminates immediately on non-SGR CSI sequences and lone ESC in sliceToWidth & wrapTranscriptLines", () => {
    const evil = "hello \x1b[2Kworld \x1b[?25l\x1bfoo bar baz qux quux corge grault";
    const sliced = sliceToWidth(evil, 12);
    expect(sliced.text).toContain("hello");

    const wrapped = wrapTranscriptLines([evil, "\tindented\tline"], 18);
    expect(wrapped.length).toBeGreaterThanOrEqual(2);
    // Tabs expand to 4 spaces so sidebar dividers never drift.
    expect(wrapped.some((l) => l.startsWith("    indented"))).toBe(true);
  });

  it("keeps windowInputLine and renderInputLine within budget even with rightEllipsis", () => {
    const longText = "abcdefghijklmnopqrstuvwxyz0123456789";
    for (const budget of [8, 10, 15, 20]) {
      const win = windowInputLine(longText, 0, budget);
      expect(win.rightEllipsis).toBe(true);
      const rendered = renderInputLine(longText, 0, budget);
      expect(textWidth(rendered.text)).toBeLessThanOrEqual(budget);
    }
  });

  it("clamps computeComposerLayout on tiny viewports so composer never overflows rows", () => {
    const eightLines = "1\n2\n3\n4\n5\n6\n7\n8";
    const layout = computeComposerLayout(eightLines, eightLines.length, 10);
    expect(layout.bodyHeight).toBeGreaterThanOrEqual(1);
    expect(layout.lastInputRowY).toBeLessThan(10);
  });

  it("measures BMP emoji, regional indicator flags, and VS15 narrow override accurately", () => {
    expect(textWidth("⚡")).toBe(2);
    expect(textWidth("✅")).toBe(2);
    expect(textWidth("❌")).toBe(2);
    expect(textWidth("🇺🇸")).toBe(2);
    expect(textWidth("⚡\uFE0E")).toBe(1);
    expect(textWidth("\u26A0")).toBe(1);
    expect(textWidth("\u26A0\uFE0F")).toBe(2);
  });

  it("handles split UTF-8, split SGR mouse, bracketed paste, Kitty release, and Ctrl+Shift+C", () => {
    const decoder = createStdinInputDecoder();

    // Split multi-byte UTF-8 ("日" = E6 97 A5) across chunks.
    const c1 = decoder.push(Buffer.from([0xe6, 0x97]));
    const c2 = decoder.push(Buffer.from([0xa5]));
    expect(c1.keyboardText + c2.keyboardText).toBe("日");

    // Split SGR mouse report across chunks.
    const m1 = decoder.push("\x1b[<64;10");
    const m2 = decoder.push(";20M");
    expect(m1.mouseEvents).toHaveLength(0);
    expect(m2.mouseEvents).toEqual([{ type: "wheel_up", x: 10, y: 20 }]);

    // Bracketed paste converts CR into LF instead of submitting.
    const pasted = decoder.push("\x1b[200~line1\rline2\x1b[201~");
    expect(pasted.keyboardText).toBe("line1\nline2");

    // Kitty key-release (`:3u`) ignored; Ctrl+Shift+C (`99;6u`) NOT turned into Ctrl+C (`\x03`).
    const kitty = decoder.push("\x1b[97;1:3u\x1b[99;6u");
    expect(kitty.keyboardText).toBe("");
  });

  it("slices CJK text by terminal display cells in extractPaneScopedSelection", () => {
    const lines = ["日本語テスト"];
    // Each kanji/kana is 2 cells: cells 0..3 -> "日本"
    const copied = extractPaneScopedSelection(lines, {
      startRow: 0,
      startCol: 0,
      endRow: 0,
      endCol: 3,
    });
    expect(copied).toBe("日本");
  });
});

describe("Fase 1 & 2 Runtime Stability: Telemetry, Checkpoints, Worktree & Agent Ownership", () => {
  it("makes disabled Tracer a true no-op, honors clock, redacts secrets, handles cycles, and persists metrics", () => {
    const dir = makeTempDir("aivo-tel-");
    const traceFile = join(dir, "disabled.jsonl");
    const disabled = new Tracer({ enabled: false, jsonlPath: traceFile });
    const s0 = disabled.startSpan("noop", { kind: "tool" });
    s0.addEvent("ev");
    s0.end();
    expect(disabled.listSpans()).toHaveLength(0);
    expect(existsSync(traceFile)).toBe(false);

    let tick = 1000;
    const enabled = new Tracer({ enabled: true, now: () => (tick += 25) });
    const s1 = enabled.startSpan("tool.test", {
      kind: "tool",
      attributes: { auth: "Bearer sk-aivo_1234567890abcdef" },
    });
    s1.fail(new Error("failed with sk-aivo_abcdef1234567890"));
    s1.end();
    const spans = enabled.listSpans();
    expect(spans).toHaveLength(1);
    expect((spans[0]!.endTime ?? 0) - spans[0]!.startTime).toBe(25);
    expect(String(spans[0]!.attributes.auth)).not.toContain("sk-aivo_1234567890abcdef");
    expect(String(spans[0]!.attributes.error ?? "")).not.toContain("sk-aivo_abcdef1234567890");

    // Cyclic parentSpanId graph must NOT overflow the call stack.
    const summary = formatTraceSummary([
      {
        traceId: "t1",
        spanId: "a",
        parentSpanId: "b",
        name: "span-a",
        kind: "agent",
        startTime: 0,
        endTime: 10,
        status: "ok",
        attributes: {},
        events: [],
      },
      {
        traceId: "t1",
        spanId: "b",
        parentSpanId: "a",
        name: "span-b",
        kind: "tool",
        startTime: 1,
        endTime: 5,
        status: "ok",
        attributes: {},
        events: [],
      },
    ]);
    expect(summary).toContain("span-a");
    expect(summary).toContain("span-b");

    // Metrics persistence round-trip.
    const metricsFile = join(dir, "metrics.json");
    const reg = new MetricsRegistry();
    reg.add("aivo_turns_total", 3, { model: "deepseek-v4.1-flash" });
    reg.observe("aivo_turn_duration_ms", 120, { model: "deepseek-v4.1-flash" });
    persistMetricsSnapshot(reg, metricsFile);

    const loaded = loadPersistedMetrics(metricsFile);
    expect(loaded.toPrometheus()).toContain('aivo_turns_total{model="deepseek-v4.1-flash"} 3');
  });

  it("clears stale redo.json on beginTurn() and never evicts real checkpoints on empty turns", () => {
    const ws = makeTempDir("aivo-cp-ws-");
    const cpDir = makeTempDir("aivo-cp-store-");
    const file = join(ws, "demo.txt");
    writeFileSync(file, "v1\n", "utf8");

    const cp1 = new CheckpointManager({ dir: cpDir, maxTurns: 3 });
    cp1.beginTurn("edit 1");
    cp1.snapshotBeforeWrite(file);
    writeFileSync(file, "v2\n", "utf8");

    expect(cp1.undoLastTurn().turnId).toBe("edit 1");
    expect(existsSync(join(cpDir, "redo.json"))).toBe(true);

    // Starting a new turn must delete stale redo.json on disk.
    cp1.beginTurn("new turn");
    expect(existsSync(join(cpDir, "redo.json"))).toBe(false);
    cp1.snapshotBeforeWrite(file);
    writeFileSync(file, "v3\n", "utf8");

    // 10 empty Q&A turns must NOT evict the real undo checkpoint (maxTurns = 3).
    for (let i = 0; i < 10; i++) {
      cp1.beginTurn(`qa ${i}`);
    }
    expect(cp1.undoCount()).toBe(1);

    // Reloading from disk must see 0 redoable turns and 1 undoable turn.
    const cp2 = new CheckpointManager({ dir: cpDir, maxTurns: 3 });
    expect(cp2.redoCount()).toBe(0);
    expect(cp2.undoCount()).toBe(1);
  });

  it("captures committed changes in worktrees, preserves worktree on merge conflict, and supports abort()", () => {
    const repo = makeTempDir("aivo-wt-");
    const git = (args: string[], cwd = repo) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    writeFileSync(join(repo, "file.txt"), "line1\nline2\n", "utf8");
    git(["add", "file.txt"]);
    git(["commit", "-m", "init"]);

    // 1. Committed changes inside worktree are captured & merged.
    const wt1 = createWorktree({ cwd: repo, label: "committed" });
    expect(wt1).not.toBeNull();
    writeFileSync(join(wt1!.path, "committed.txt"), "hello commit\n", "utf8");
    git(["add", "committed.txt"], wt1!.path);
    git(["commit", "-m", "add committed"], wt1!.path);
    expect(worktreeDiff(wt1!)).toContain("committed.txt");
    const m1 = mergeWorktree(wt1!);
    expect(m1.conflicts).toHaveLength(0);
    expect(readFileSync(join(repo, "committed.txt"), "utf8").trim()).toBe("hello commit");
    removeWorktree(wt1!, true);

    // 2. abort() cleans up worktree without merging changes.
    const ctxAbort = withWorktree({ cwd: repo, label: "aborted" });
    expect(ctxAbort.info).not.toBeNull();
    writeFileSync(join(ctxAbort.cwd, "never.txt"), "discard me\n", "utf8");
    ctxAbort.abort();
    expect(existsSync(join(repo, "never.txt"))).toBe(false);
    expect(existsSync(ctxAbort.cwd)).toBe(false);

    // 3. Merge conflict preserves the worktree instead of deleting it!
    const ctxConflict = withWorktree({ cwd: repo, label: "conflict" });
    expect(ctxConflict.info).not.toBeNull();
    writeFileSync(join(ctxConflict.cwd, "file.txt"), "branch-version\nline2\n", "utf8");
    writeFileSync(join(repo, "file.txt"), "main-version\nline2\n", "utf8");
    const res = ctxConflict.finish();
    expect(res.conflicts.length).toBeGreaterThan(0);
    expect(existsSync(ctxConflict.cwd)).toBe(true);
    // Cleanup preserved worktree after asserting preservation.
    if (ctxConflict.info) removeWorktree(ctxConflict.info, true);
  }, 20_000);

  it("does not dispose parent's shared mcpManager/lspManager when a child agent disposes", () => {
    const ws = makeTempDir("aivo-own-");
    const cfg = resolveConfig({ cwd: ws, env: {} });
    const parent = new AivoAgent({ config: cfg, ephemeralSession: true });
    const mcpDispose = vi.spyOn(parent.mcpManager, "dispose");
    const lspDispose = vi.spyOn(parent.lspManager, "dispose");

    const child = new AivoAgent({
      config: cfg,
      ephemeralSession: true,
      ownsSharedResources: false,
      isSubagent: true,
      mcpManager: parent.mcpManager,
      lspManager: parent.lspManager,
    });
    child.dispose();

    expect(mcpDispose).not.toHaveBeenCalled();
    expect(lspDispose).not.toHaveBeenCalled();

    parent.dispose();
    expect(mcpDispose).toHaveBeenCalledTimes(1);
    expect(lspDispose).toHaveBeenCalledTimes(1);
  });

  it("covers writeFileAtomic and execShellCapture directly", async () => {
    const dir = makeTempDir("aivo-util-");
    const target = join(dir, "sub", "data.json");
    writeFileAtomic(target, '{"ok":true}', 0o644, { privateDir: false });
    expect(readFileSync(target, "utf8")).toBe('{"ok":true}');

    // execShellCapture must scrub AIVOKEY_API_KEY from child env.
    const prevKey = process.env.AIVOKEY_API_KEY;
    process.env.AIVOKEY_API_KEY = "sk-aivo_should_never_leak_9999";
    try {
      const cmd =
        'node -e "process.stdout.write(String(Boolean(process.env.AIVOKEY_API_KEY)))"';
      const out = await execShellCapture(cmd, { cwd: dir, timeoutMs: 5000 });
      expect(out.stdout.trim()).toBe("false");
    } finally {
      if (prevKey === undefined) delete process.env.AIVOKEY_API_KEY;
      else process.env.AIVOKEY_API_KEY = prevKey;
    }

    mkdirSync(join(dir, "empty"), { recursive: true });
  });
});
