import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AivoAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import {
  buildCommitPrompt,
  buildPrPrompt,
  collectCommitContext,
  collectPrContext,
} from "../src/git-workflow.js";
import { SelfLearningMemory } from "../src/memory.js";
import { handleSlashCommand } from "../src/repl.js";
import { SessionStore } from "../src/session.js";
import { exportSessionToHtml, exportSessionToMarkdown } from "../src/session-export.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-v14-mem-git-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Smart Memory BM25, lockfile recovery, edit & prune (v1.4.0)", () => {
  it("ranks title/tag matches higher with BM25, enforces strict zero-match exclusion, and recovers stale lockfiles", () => {
    const dir = makeTmpDir();
    const memFile = join(dir, "memories.jsonl");

    // Pre-create a stale lockfile (>15s old) to verify stale lock recovery
    const lockFile = `${memFile}.lock`;
    writeFileSync(lockFile, "999999\n", "utf8");
    const staleDate = new Date(Date.now() - 20_000);
    utimesSync(lockFile, staleDate, staleDate);

    const mem = new SelfLearningMemory(memFile);
    mem.remember({
      category: "architecture",
      title: "Postgres connection pooling",
      content: "Use PgBouncer transaction pooling on port 6432 for serverless workers.",
      tags: ["postgres", "pgbouncer", "database"],
      projectScope: "/repo/a",
    });
    mem.remember({
      category: "workflow",
      title: "General coding notes",
      content: "Always check logs and pooling metrics when debugging latency.",
      tags: ["notes"],
      projectScope: "global",
    });
    mem.remember({
      category: "bug_lesson",
      title: "CSS grid overflow",
      content: "Set min-width: 0 on flex and grid children.",
      tags: ["css", "layout"],
      projectScope: "/repo/a",
    });

    // Lockfile must have been cleaned up after recovery
    expect(existsSync(lockFile)).toBe(false);

    // BM25 ranks exact title/tag/scope match first
    const hits = mem.recall("postgres pooling pgbouncer", "/repo/a", 5);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]!.title).toBe("Postgres connection pooling");

    // Unrelated query must return empty (never pollute context)
    expect(mem.recall("kubernetes helm chart ingress", "/repo/a", 5)).toEqual([]);

    // Edit memory entry
    const edited = mem.edit(hits[0]!.id, {
      content: "Use PgBouncer on port 6432 with max_client_conn=500.",
      tags: ["postgres", "pgbouncer"],
    });
    expect(edited?.content).toContain("max_client_conn=500");

    // Prune dry-run and real execution by maxEntries
    const dry = mem.prune({ maxEntries: 2, dryRun: true });
    expect(dry.removed).toHaveLength(1);
    expect(mem.listAll()).toHaveLength(3);

    const pruned = mem.prune({ maxEntries: 2 });
    expect(pruned.removed).toHaveLength(1);
    expect(pruned.remaining).toBe(2);
    expect(mem.listAll()).toHaveLength(2);
  });
});

describe("Session search & Markdown/HTML export (v1.4.0)", () => {
  it("searches transcripts across sessions and exports XSS-safe HTML & Markdown", () => {
    const dir = makeTmpDir();
    const store = new SessionStore(join(dir, "sessions"));

    const s1 = store.createSession({ model: "deepseek-v4.1-flash", wire: "chat", cwd: "/proj/one" });
    s1.messages.push(
      { role: "user", content: "Fix the OAuth PKCE redirect bug with <script>alert(1)</script>" },
      {
        role: "assistant",
        reasoning: "Checking state parameter validation",
        content: "Updated PKCE state verification in oauth.ts.",
        toolCalls: [
          {
            id: "call_1",
            name: "edit_file",
            arguments: { path: "src/oauth.ts" },
            rawArguments: '{"path":"src/oauth.ts"}',
          },
        ],
      },
      { role: "tool", toolCallId: "call_1", toolName: "edit_file", content: "Edited src/oauth.ts" },
    );
    store.saveSession(s1);

    const s2 = store.createSession({ model: "claude-sonnet-5-5", wire: "messages", cwd: "/proj/two" });
    s2.messages.push({ role: "user", content: "Optimize SQL query indexes" });
    store.saveSession(s2);

    const hits = store.searchSessions("PKCE redirect");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.id).toBe(s1.id);
    expect(hits[0]!.matchCount).toBeGreaterThanOrEqual(2);
    expect(hits[0]!.snippet.toLowerCase()).toContain("pkce");

    const md = exportSessionToMarkdown(s1);
    expect(md).toContain(`# AivoCode Session — \`${s1.id}\``);
    expect(md).toContain("## User");
    expect(md).toContain("## Assistant");
    expect(md).toContain("<summary>Reasoning</summary>");
    expect(md).toContain("edit_file");

    const html = exportSessionToHtml(s1);
    expect(html).toContain("<!doctype html>");
    // Must escape raw script tag completely (XSS-safe)
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    // Standalone HTML must not reference external CDNs
    expect(html).not.toMatch(/https?:\/\/[^\s"']*cdn/i);
  });
});

describe("Git workflow helpers & /export, /commit, /pr slash commands (v1.4.0)", () => {
  it("collects real git commit/PR context and wires /commit, /pr, /export, /memory, /sessions search", async () => {
    const dir = makeTmpDir();
    const git = (args: string[]) =>
      spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });

    git(["init", "-b", "main"]);
    git(["config", "user.name", "Test User"]);
    git(["config", "user.email", "test@example.org"]);
    writeFileSync(join(dir, "README.md"), "# Demo\n", "utf8");
    git(["add", "README.md"]);
    git(["commit", "-m", "chore: initial commit"]);

    git(["checkout", "-b", "feat/device-auth"]);
    writeFileSync(join(dir, "auth.ts"), "export const ok = true;\n", "utf8");
    git(["add", "auth.ts"]);

    const commitCtx = collectCommitContext(dir);
    expect(commitCtx.isGitRepo).toBe(true);
    expect(commitCtx.branch).toBe("feat/device-auth");
    expect(commitCtx.hasStagedChanges).toBe(true);
    expect(commitCtx.stagedDiff).toContain("export const ok = true;");
    expect(buildCommitPrompt(commitCtx, "use conventional commits")).toContain(
      "use conventional commits",
    );

    git(["commit", "-m", "feat: add auth module"]);
    const prCtx = collectPrContext(dir, "main");
    expect(prCtx.isGitRepo).toBe(true);
    expect(prCtx.baseBranch).toBe("main");
    expect(prCtx.commitLog).toContain("feat: add auth module");
    expect(buildPrPrompt(prCtx)).toContain("feat/device-auth");

    // Slash command integration via handleSlashCommand (keep state files outside git repo)
    const stateDir = makeTmpDir();
    const cfg = resolveConfig({
      cwd: dir,
      env: { AIVOKEY_API_KEY: "sk-test-1234567890abcdef" },
      globalConfigPath: join(stateDir, "global.json"),
    });
    const sessionStore = new SessionStore(join(stateDir, "sessions"));
    const memory = new SelfLearningMemory(join(stateDir, "mem.jsonl"));
    const agent = new AivoAgent({
      config: cfg,
      sessionStore,
      memory,
      ephemeralSession: false,
    });
    agent.session.messages.push({ role: "user", content: "Unique needle for session search" });
    sessionStore.saveSession(agent.session);

    try {
      const reportPath = join(stateDir, "out", "report.html");
      const exportRes = await handleSlashCommand(
        `/export html ${reportPath}`,
        agent,
        null,
        fetch,
        false,
      );
      expect(exportRes.output).toContain("Exported session");
      expect(existsSync(reportPath)).toBe(true);
      expect(readFileSync(reportPath, "utf8")).toContain("Unique needle");

      const searchRes = await handleSlashCommand(
        "/sessions search Unique needle",
        agent,
        null,
        fetch,
        false,
      );
      expect(searchRes.output).toContain(agent.session.id);

      const prCmd = await handleSlashCommand("/pr --base main focus on auth", agent, null, fetch, false);
      expect(prCmd.prompt).toContain("feat/device-auth");
      expect(prCmd.prompt).toContain("focus on auth");

      // Clean working tree -> /commit returns clean message
      const cleanCommit = await handleSlashCommand("/commit", agent, null, fetch, false);
      expect(cleanCommit.output).toContain("nothing to commit");

      // Dirty working tree -> /commit returns structured prompt
      writeFileSync(join(dir, "auth.ts"), "export const ok = false;\n", "utf8");
      const dirtyCommit = await handleSlashCommand("/commit fix flag", agent, null, fetch, false);
      expect(dirtyCommit.prompt).toContain("fix flag");
    } finally {
      agent.dispose();
    }
  }, 15_000);
});
