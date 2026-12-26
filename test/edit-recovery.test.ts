import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointManager } from "../src/checkpoint.js";
import { createToolset } from "../src/tools/index.js";
import { applyPatchToWorkspace } from "../src/tools/patch-tool.js";
import { toolEndEvent } from "../src/events.js";
import { AivoAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { SessionStore, countUserTurns } from "../src/session.js";
import { restoreSession } from "../src/rewind.js";

let cwd: string;
let cp: CheckpointManager;
const file = (name: string) => join(cwd, name);
const load = (name: string) => readFileSync(file(name), "utf8");
const save = (name: string, text: string) => writeFileSync(file(name), text);
const reload = () => new CheckpointManager({ dir: file(".history") });
const tools = () => createToolset({ cwd, checkpoints: cp, mode: "auto", todos: [] });
const patch = (patchText: string) => tools().execute("apply_patch", { patchText });

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "aivo-recovery-"));
  cp = reload();
});
afterEach(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));

describe("precise multi-file edits", () => {
  it.each([
    "*** Add File: app\n+overwrite",
    "*** Update File: app\n@@\n-foo\n+bar",
    "*** Update File: app\n@@\n-owner\n+bar",
    "*** Update File: app\n@@\n-x\n+y\n*** Unknown: app",
    "*** Begin Patch\n*** Delete File: app",
  ])("rejects ambiguous, partial, or malformed edits without changing bytes (%s)", async (text) => {
    const original = "foo\nfoo\nco-owner\nx\n";
    save("app", original);
    const result = await patch(text);
    expect(result.isError).toBe(true);
    expect(load("app")).toBe(original);
    expect(cp.undoCount()).toBe(0);
  });

  it("matches @@ context and EOF and handles blank lines, deletion and CRLF exactly", async () => {
    save("app", "alpha\r\n  return 1\r\n\r\nbeta\r\n  return 1\r\ntail\r\n");
    const result = await patch("*** Update File: app\n@@ alpha\n-\n@@ beta\n-  return 1\n+  return 2\n@@\n-tail\n*** End of File");
    expect(result.isError).toBeFalsy();
    expect(load("app")).toBe("alpha\r\n  return 1\r\nbeta\r\n  return 2\r\n");
  });

  it("preserves BOMs, no final newline, and unchanged lines during whitespace fallback", async () => {
    save("app", "\uFEFFfunction f() {\n  old\n}");
    const result = await patch("*** Update File: app\n@@\n function f() {\n-old\n+  updated\n }");
    expect(result.isError).toBeFalsy();
    expect(load("app")).toBe("\uFEFFfunction f() {\n  updated\n}");
  });

  it("preflights an impossible destination before writing any file", async () => {
    save("app", "v1\n");
    save("blocked", "not a directory");
    const result = await patch("*** Update File: app\n@@\n-v1\n+v2\n*** Add File: blocked/file\n+content");
    expect(result.isError).toBe(true);
    expect(load("app")).toBe("v1\n");
    expect(cp.undoCount()).toBe(0);
  });

  it("does not corrupt binary or non-UTF8 contents", async () => {
    const bytes = Buffer.from([0, 1, 2, 255]);
    writeFileSync(file("app"), bytes);
    expect((await patch("*** Update File: app\n@@\n+text")).isError).toBe(true);
    expect(readFileSync(file("app"))).toEqual(bytes);
  });

  it("rolls back earlier renames if a later path becomes impossible during commit", async () => {
    save("a", "old\n");
    const result = await patch("*** Update File: a\n@@\n-old\n+new\n*** Add File: parent\n+text\n*** Add File: parent/child\n+content");
    expect(result.isError).toBe(true);
    expect(result.output).toContain("apply_patch failed:");
    expect(load("a")).toBe("old\n");
    expect(existsSync(file("parent"))).toBe(false);
    expect(cp.undoCount()).toBe(0);
    expect(reload().undoCount()).toBe(0);
  });

  it("restores the first unsaved editor buffer when the host declines a second write", async () => {
    save("a", "disk-a\n");
    save("b", "disk-b\n");
    const buffers = new Map([[file("a"), "editor-a\n"], [file("b"), "editor-b\n"]]);
    const written: string[] = [];
    const result = await applyPatchToWorkspace({
      cwd, checkpoints: cp, authorizeWrite: async () => null, collectDiagnostics: async () => "",
      patchText: "*** Update File: a\n@@\n-editor-a\n+new-a\n*** Update File: b\n@@\n-editor-b\n+new-b",
      readTextFile: async (path) => buffers.get(path) ?? null,
      writeTextFile: async (path, content) => {
        if (path === file("b")) return false;
        written.push(content);
        buffers.set(path, content);
        return true;
      },
    });
    expect(result.isError).toBe(true);
    expect(written).toEqual(["new-a\n", "editor-a\n"]);
    expect([...buffers.values()]).toEqual(["editor-a\n", "editor-b\n"]);
    expect([load("a"), load("b")]).toEqual(["disk-a\n", "disk-b\n"]);
    expect(cp.undoCount()).toBe(0);
  });

  it("edits notebooks transactionally without losing outputs on no-ops or stripping extension data", async () => {
    const path = "analysis.ipynb";
    const original = JSON.stringify({ extension: 1, cells: [
      { cell_type: "code", source: ["2+2"], id: "id", metadata: {}, outputs: [{ text: "4" }], custom: true },
    ] });
    save(path, original);
    const update = (cell: number, source: string) => tools().execute("notebook_edit", { path, cell, source });
    expect((await update(9, "fail")).isError).toBe(true);
    expect((await update(1, "2+2")).summary).toBe("unchanged");
    expect(load(path)).toBe(original);
    expect(cp.undoCount()).toBe(0);
    expect((await update(1, "1+2")).isError).toBeFalsy();
    expect(JSON.parse(load(path))).toMatchObject({ extension: 1, cells: [{ custom: true, source: ["1+2"], outputs: [] }] });
    reload().undoLastTurn();
    expect(load(path)).toBe(original);
  });

  it("does not silently remove unknown cells when editing another cell", async () => {
    const path = "unknown.ipynb";
    const text = JSON.stringify({ cells: [{ cell_type: "raw", source: "x" }, { cell_type: "custom", source: "y" }] });
    save(path, text);
    expect((await tools().execute("notebook_edit", { path, cell: 1, source: "z" })).isError).toBe(true);
    expect(load(path)).toBe(text);
    expect(cp.undoCount()).toBe(0);
  });

  it("rejects a stale file changed during asynchronous staging", async () => {
    save("a", "before\n");
    const result = await applyPatchToWorkspace({
      cwd, checkpoints: cp, authorizeWrite: async () => null, collectDiagnostics: async () => "",
      patchText: "*** Update File: a\n@@\n-before\n+after\n*** Add File: b\n+content",
      readTextFile: async (path) => {
        if (path === file("b")) save("a", "manual\n");
        return null;
      },
    });
    expect(result.isError).toBe(true);
    expect(load("a")).toBe("manual\n");
    expect(existsSync(file("b"))).toBe(false);
    expect(cp.undoCount()).toBe(0);
  });

  it("rejects a line-number-only snippet rather than inserting text between each character", async () => {
    save("src", "a\nb\n");
    const result = await tools().execute("edit_file", { path: "src", oldString: "1: ", newString: "oops", replaceAll: true });
    expect(result.isError).toBe(true);
    expect(load("src")).toBe("a\nb\n");
  });

  it("leaves files alone when staging a directory as text", async () => {
    mkdirSync(file("app"));
    expect((await patch("*** Delete File: app")).isError).toBe(true);
    expect(existsSync(file("app"))).toBe(true);
  });
});

describe("recovering work across restarts", () => {
  it("keeps redo after a question and failed patch, then invalidates it at the next edit", async () => {
    const agent = new AivoAgent({
      config: resolveConfig({ cwd, globalConfigPath: file("settings"), env: { AIVOKEY_API_KEY: "test" } }),
      fetchFn: async () => new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'),
      checkpoints: cp, sessionStore: new SessionStore(file(".sessions")),
    });
    try {
      await patch("*** Add File: a\n+initial");
      cp.undoLastTurn();
      await agent.runUserPrompt("Explain the project");
      await patch("*** Add File: parent\n+one\n*** Add File: parent/child\n+two");
      expect(reload().redoCount()).toBe(1);
      await patch("*** Add File: b\n+second");
      expect(reload().redoCount()).toBe(0);
    } finally { agent.dispose(); }
  });

  it("moves and adds files, reports every diff and reverses the whole patch", async () => {
    save("a", "one\n");
    const result = await patch("*** Begin Patch\n*** Update File: a\n*** Move to: dir/b\n@@\n-one\n+two\n*** Add File: c\n+three\n*** End Patch");
    expect(result.isError).toBeFalsy();
    expect(result.diffs?.map((d) => d.filePath)).toEqual(["a", "dir/b", "c"]);
    expect(toolEndEvent("apply_patch", result.output, false, result)).toMatchObject({ diffs: result.diffs });
    expect(load("dir/b")).toBe("two\n");
    expect(existsSync(file("a"))).toBe(false);
    expect(reload().undoLastTurn().restoredFiles).toHaveLength(3);
    expect(load("a")).toBe("one\n");
    expect(existsSync(file("dir/b"))).toBe(false);
    expect(existsSync(file("c"))).toBe(false);
    reload().redoLastUndo();
    expect(load("c")).toBe("three\n");
    expect(load("dir/b")).toBe("two\n");
  });

  it("detects changes at any depth before rewinding, and preserves manual edits in forced redo", async () => {
    save("a", "before");
    cp.beginTurn("first");
    await tools().execute("write_file", { path: "a", content: "first" });
    cp.beginTurn("second");
    await patch("*** Add File: b\n+new");
    save("a", "manual");
    cp = reload();
    expect(cp.previewRestore(2).files).toContainEqual({ path: file("a"), action: "update", conflict: true });
    expect(() => cp.rewindTurns(2)).toThrow("Restore blocked");
    expect(load("a")).toBe("manual");
    expect(load("b")).toBe("new\n");
    expect(reload().undoCount()).toBe(2);
    cp.rewindTurns(2, true);
    expect(load("a")).toBe("before");
    expect(existsSync(file("b"))).toBe(false);
    reload().redoLastUndo();
    expect(load("a")).toBe("manual");
    save("b", "manually added");
    expect(() => reload().redoLastUndo()).toThrow("Restore blocked");
    expect(load("b")).toBe("manually added");
  });

  it("restores the earliest value for repeated edits, and redoes one turn at a time", async () => {
    save("a", "before");
    for (const id of ["first", "second", "third"]) {
      cp.beginTurn(id);
      await tools().execute("write_file", { path: "a", content: id });
      await tools().execute("edit_file", { path: "a", oldString: id, newString: id + "!" });
    }
    reload().rewindTurns("first");
    expect(load("a")).toBe("before");
    for (const id of ["first", "second", "third"]) {
      expect(reload().redoLastUndo().turnId).toBe(id);
      expect(load("a")).toBe(id + "!");
    }
  });

  it("previews without mutating disk or creating forks and separates read-only and synthetic turns", async () => {
    const store = new SessionStore(file(".sessions"));
    const agent = new AivoAgent({
      config: resolveConfig({ cwd, globalConfigPath: file("settings"), env: {} }),
      checkpoints: cp, sessionStore: store,
    });
    try {
      save("a", "before");
      cp.beginTurn("edit");
      await tools().execute("write_file", { path: "a", content: "edited" });
      agent.session.messages.push(
        { role: "user", content: "change", turnId: "edit" },
        { role: "user", content: "image", synthetic: true },
        { role: "user", content: "explain", turnId: "read" },
        { role: "assistant", content: "answer" },
      );
      expect(countUserTurns(agent.session.messages)).toBe(2);
      expect(restoreSession(agent, "/rewind", "edit --dry-run")).toContain("update a");
      expect(store.listSessions().length).toBe(0);
      expect(load("a")).toBe("edited");
      expect(restoreSession(agent, "/rewind", "1")).toContain("Safety fork");
      expect(load("a")).toBe("edited");
      expect(agent.session.messages).toHaveLength(2);
      save("a", "manual");
      expect(restoreSession(agent, "/rewind", "edit")).toContain("CONFLICT");
      const diff = restoreSession(agent, "/rewind", "edit --diff --force");
      expect(diff).toContain("CONFLICT");
      expect(diff).toContain("- manual");
      expect(diff).toContain("+ before");
      expect(load("a")).toBe("manual");
      expect(agent.session.messages).toHaveLength(2);
      expect(restoreSession(agent, "/rewind", "edit --messages-only")).toContain("Safety fork");
      expect(agent.session.messages).toHaveLength(0);
      expect(load("a")).toBe("manual");
      expect(restoreSession(agent, "/undo", "--dry-run")).toContain("CONFLICT");
    } finally {
      agent.dispose();
    }
  });
});
