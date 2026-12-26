import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { CheckpointManager } from "../src/checkpoint.js";
import { runCli } from "../src/cli.js";
import {
  createWorktree,
  findGitRoot,
  hasCommits,
  mergeWorktree,
  removeWorktree,
  withWorktree,
  worktreeChanges,
} from "../src/worktree.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

function initRepo(): string {
  const parent = mkdtempSync(join(tmpdir(), "aivo-worktree-"));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = join(parent, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Aivo Test"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "README.md"), "# base\n", "utf8");
  writeFileSync(join(repo, "app.ts"), "export const version = 1;\n", "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "initial"]);
  return repo;
}

describe("Git worktree isolation", () => {
  it("returns incomplete with a preserved path and skips checks when a subagent cannot merge", async () => {
    const repo = initRepo();
    const target = join(repo, "app.ts");
    writeFileSync(target, "user change\n");
    const call = (name: string, args: Record<string, string>) => ({
      tool_calls: [{ id: name, index: 0, function: { name, arguments: JSON.stringify(args) } }],
    });
    const sequence = [
      call("subagent", { agent: "general", prompt: "Update app.ts", description: "Update" }),
      call("write_file", { path: "app.ts", content: "agent change\n" }),
      { content: "Edited app.ts" }, { content: "Finished" },
    ];
    const output: string[] = [];
    const exit = await runCli(["run", "Implement update", "--json", "--verify", "node --version"], {
      cwd: repo, env: { AIVOKEY_API_KEY: "sk-local" }, writeOut: (line) => output.push(line),
      fetchFn: async (url) => {
        if (!String(url).endsWith("/completions")) return Response.json({ data: [] });
        const frame = JSON.stringify({ choices: [{ delta: sequence.shift() }] });
        return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`);
      },
    });
    const result = JSON.parse(output.join(""));
    const tree = result.unmergedWorktrees?.[0];
    if (tree) cleanups.push(() => git(repo, ["worktree", "remove", "--force", tree.path]));
    expect(exit).toBe(2);
    expect(result).toMatchObject({ incomplete: true, verification: [], unmergedWorktrees: [{ files: ["app.ts"] }] });
    expect(readFileSync(target, "utf8")).toBe("user change\n");
    expect(readFileSync(join(tree.path, "app.ts"), "utf8")).toBe("agent change\n");
  }, 30_000);

  it("preserves the user's index through successful merge, undo, redo and rejected conflicting merges", () => {
    const repo = initRepo();
    const cp = new CheckpointManager();
    const a = withWorktree({ cwd: repo, label: "first" });
    const b = withWorktree({ cwd: repo, label: "second" });
    expect(a.info).toBeTruthy();
    expect(b.info).toBeTruthy();
    cleanups.push(() => removeWorktree(a.info!, true), () => removeWorktree(b.info!, true));
    writeFileSync(join(repo, "README.md"), "user staged change\n");
    git(repo, ["add", "README.md"]);
    const index = git(repo, ["write-tree"]);
    const target = join(repo, "app.ts");
    const original = readFileSync(target);
    writeFileSync(join(a.cwd, "app.ts"), "first change\n");
    writeFileSync(join(a.cwd, "new.bin"), Buffer.from([0, 255, 42, 1]));
    expect(a.finish(cp).conflicts).toEqual([]);
    expect(git(repo, ["write-tree"])).toBe(index);
    // Git expands Windows 8.3 names and resolves symlinked temp directories.
    // Compare both sets by their existing filesystem paths, including the full parent path.
    const canonical = (paths: string[]) => paths.map((path) => realpathSync.native(path)).sort();
    expect(canonical(cp.listModifiedFiles())).toEqual(canonical([target, join(repo, "new.bin")]));
    cp.undoLastTurn();
    expect(readFileSync(target)).toEqual(original);
    expect(existsSync(join(repo, "new.bin"))).toBe(false);
    expect(git(repo, ["write-tree"])).toBe(index);
    cp.redoLastUndo();
    expect(readFileSync(join(repo, "new.bin"))).toEqual(Buffer.from([0, 255, 42, 1]));
    writeFileSync(join(b.cwd, "app.ts"), "second change\n");
    writeFileSync(join(b.cwd, "extra.txt"), "must not be applied\n");
    expect(b.finish(cp).conflicts).toContain("app.ts");
    expect(existsSync(b.cwd)).toBe(true);
    expect(readFileSync(target, "utf8").trim()).toBe("first change");
    expect(existsSync(join(repo, "extra.txt"))).toBe(false);
    expect(git(repo, ["write-tree"])).toBe(index);
    expect(cp.undoCount()).toBe(1);
  }, 40_000);

  it("never treats a failed git add as an empty worktree to discard", () => {
    const repo = initRepo();
    const context = withWorktree({ cwd: repo, label: "locked" });
    const lock = git(context.cwd, ["rev-parse", "--git-path", "index.lock"]);
    const lockFile = resolve(context.cwd, lock);
    cleanups.push(() => {
      rmSync(lockFile, { force: true });
      removeWorktree(context.info!, true);
    });
    writeFileSync(join(context.cwd, "valuable"), "keep me");
    writeFileSync(lockFile, "locked");
    const result = context.finish();
    expect(result.conflicts.length).toBeGreaterThan(0);
    expect(readFileSync(join(context.cwd, "valuable"), "utf8")).toBe("keep me");
    expect(existsSync(join(repo, "valuable"))).toBe(false);
  }, 30_000);
  it("detects git roots and commits", () => {
    const repo = initRepo();
    expect(findGitRoot(repo)).toBeTruthy();
    expect(hasCommits(repo)).toBe(true);

    const plain = mkdtempSync(join(tmpdir(), "aivo-not-git-"));
    cleanups.push(() => rmSync(plain, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    expect(findGitRoot(plain)).toBeNull();
    expect(createWorktree({ cwd: plain, label: "nope" })).toBeNull();
  }, 30_000);

  it("creates an isolated worktree whose edits do not touch the primary tree", () => {
    const repo = initRepo();
    const info = createWorktree({ cwd: repo, label: "agent-a" });
    expect(info).toBeTruthy();
    cleanups.push(() => removeWorktree(info!, true));

    expect(existsSync(info!.path)).toBe(true);
    expect(info!.branch.startsWith("aivo/agent-a")).toBe(true);
    expect(readFileSync(join(info!.path, "app.ts"), "utf8")).toContain("version = 1");

    writeFileSync(join(info!.path, "app.ts"), "export const version = 2;\n", "utf8");
    writeFileSync(join(info!.path, "new-file.ts"), "export const added = true;\n", "utf8");

    // Primary workspace is untouched until the merge.
    expect(readFileSync(join(repo, "app.ts"), "utf8")).toContain("version = 1");
    expect(existsSync(join(repo, "new-file.ts"))).toBe(false);

    const changes = worktreeChanges(info!);
    expect(changes).toContain("app.ts");
    expect(changes).toContain("new-file.ts");

    const merged = mergeWorktree(info!);
    expect(merged.conflicts).toEqual([]);
    expect(readFileSync(join(repo, "app.ts"), "utf8")).toContain("version = 2");
    expect(readFileSync(join(repo, "new-file.ts"), "utf8")).toContain("added = true");
  }, 30_000);

  it("supports two parallel worktrees editing the same file without losing either change", () => {
    const repo = initRepo();
    const a = createWorktree({ cwd: repo, label: "parallel-a" })!;
    const b = createWorktree({ cwd: repo, label: "parallel-b" })!;
    cleanups.push(() => removeWorktree(a, true));
    cleanups.push(() => removeWorktree(b, true));

    writeFileSync(join(a.path, "a-only.ts"), "export const fromA = 1;\n", "utf8");
    writeFileSync(join(b.path, "b-only.ts"), "export const fromB = 1;\n", "utf8");

    const mergedA = mergeWorktree(a);
    const mergedB = mergeWorktree(b);
    expect(mergedA.conflicts).toEqual([]);
    expect(mergedB.conflicts).toEqual([]);
    expect(existsSync(join(repo, "a-only.ts"))).toBe(true);
    expect(existsSync(join(repo, "b-only.ts"))).toBe(true);
  }, 30_000);

  it("falls back to the shared workspace when git isolation is unavailable", () => {
    const plain = mkdtempSync(join(tmpdir(), "aivo-worktree-fallback-"));
    cleanups.push(() => rmSync(plain, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const context = withWorktree({ cwd: plain, label: "fallback" });
    expect(context.info).toBeNull();
    expect(context.cwd).toBe(plain);
    const result = context.finish();
    expect(result.summary).toContain("shared workspace");
  });

  it("finishes idempotently and removes the worktree", () => {
    const repo = initRepo();
    const context = withWorktree({ cwd: repo, label: "idempotent" });
    expect(context.info).toBeTruthy();
    const worktreePath = context.cwd;
    writeFileSync(join(worktreePath, "done.ts"), "export const done = true;\n", "utf8");

    const first = context.finish();
    expect(first.added).toContain("done.ts");
    expect(existsSync(worktreePath)).toBe(false);

    const second = context.finish();
    expect(second.summary).toContain("already finished");
    expect(existsSync(join(repo, "done.ts"))).toBe(true);

    const worktrees = git(repo, ["worktree", "list"]);
    expect(worktrees.split("\n").filter(Boolean)).toHaveLength(1);
  }, 30_000);
});
