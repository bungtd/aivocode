import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AivoAgent } from "../src/agent.js";
import { parseCliArgs, runCli } from "../src/cli.js";
import { resolveConfig } from "../src/config.js";
import { handleSlashCommand } from "../src/repl.js";
import {
  buildStructuredReviewPrompt,
  collectReviewDiff,
  evaluateFailThreshold,
  parseReviewFindings,
  revertTrackedFile,
} from "../src/review.js";
import { SessionStore } from "../src/session.js";
import {
  buildReviewFileDetailOptions,
  buildReviewFileOptions,
} from "../src/ui/tui/review-modal.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-v15-review-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSseTextResponse(text: string): Response {
  const body =
    `data: ${JSON.stringify({
      choices: [{ delta: { content: text }, finish_reason: null }],
    })}\n\n` +
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 40, completion_tokens: 30 },
    })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("code review engine (`src/review.ts`, `aivo review`, `/review`, `/init`)", () => {
  it("parses structured review findings, sorts by severity, and evaluates CI --fail-on thresholds", () => {
    const raw = [
      "Found 2 issues in the patch.",
      "```json",
      JSON.stringify({
        summary: "One high-severity SQL injection risk and one low suggestion.",
        findings: [
          {
            severity: "low",
            file: "src/app.ts",
            line: 12,
            title: "Redundant null check",
            detail: "Value is already narrowed.",
          },
          {
            severity: "high",
            file: "src/db.ts",
            line: 88,
            title: "Unparameterized SQL query",
            detail: "User input is concatenated directly into SQL.",
            suggestion: "Use $1 positional parameters.",
          },
        ],
      }),
      "```",
    ].join("\n");

    const parsed = parseReviewFindings(raw);
    expect(parsed.findings).toHaveLength(2);
    expect(parsed.findings[0]!.severity).toBe("high");
    expect(parsed.findings[1]!.severity).toBe("low");

    expect(evaluateFailThreshold(parsed.findings, "critical")).toBe(false);
    expect(evaluateFailThreshold(parsed.findings, "high")).toBe(true);
    expect(evaluateFailThreshold(parsed.findings, "medium")).toBe(true);
    expect(evaluateFailThreshold([], "low")).toBe(false);
  });

  it("collects real git diffs, supports TUI review modal builders & single-file revert, and runs `aivo review --fail-on`", async () => {
    const repoDir = makeTmpDir();
    const stateDir = makeTmpDir();
    const git = (args: string[]) =>
      spawnSync("git", args, { cwd: repoDir, encoding: "utf8", windowsHide: true });

    git(["init", "-b", "main"]);
    git(["config", "user.name", "Reviewer"]);
    git(["config", "user.email", "review@example.org"]);
    git(["config", "core.autocrlf", "false"]);
    writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");
    git(["add", "app.ts"]);
    git(["commit", "-m", "chore: init"]);

    // Modify file in working tree
    writeFileSync(join(repoDir, "app.ts"), "export const x = eval(userInput);\n", "utf8");

    const diffCtx = collectReviewDiff(repoDir);
    expect(diffCtx.isGitRepo).toBe(true);
    expect(diffCtx.files).toHaveLength(1);
    expect(diffCtx.files[0]!.path).toBe("app.ts");
    expect(diffCtx.files[0]!.added).toBe(1);
    expect(diffCtx.files[0]!.removed).toBe(1);
    expect(buildStructuredReviewPrompt(diffCtx)).toContain("eval(userInput)");

    // TUI modal builders
    const fileOpts = buildReviewFileOptions(diffCtx);
    expect(fileOpts[0]?.value).toBe("action:review_all");
    expect(fileOpts[1]?.value).toBe("file:app.ts");
    const detailOpts = buildReviewFileDetailOptions(diffCtx.files[0]!);
    expect(detailOpts.some((o) => o.value === "file_action:revert")).toBe(true);

    // CLI `aivo review --json --fail-on high` returns exit code 2 when high finding is reported
    const parsedArgs = parseCliArgs(["review", "--staged", "--base", "main", "--fail-on", "high"]);
    expect(parsedArgs.command).toBe("review");
    expect(parsedArgs.staged).toBe(true);
    expect(parsedArgs.baseBranch).toBe("main");
    expect(parsedArgs.failOn).toBe("high");

    const reviewOut: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (url.endsWith("/v1/key")) return new Response(JSON.stringify({ mode: "payg", balance_micro: "1000000" }), { status: 200 });
      return makeSseTextResponse(
        '```json\n{"summary":"Unsafe eval detected.","findings":[{"severity":"high","file":"app.ts","line":1,"title":"Avoid eval","detail":"Arbitrary code execution risk."}]}\n```',
      );
    }) as unknown as typeof fetch;

    const exitCode = await runCli(["review", "--json", "--fail-on", "high"], {
      cwd: repoDir,
      globalConfigPath: join(stateDir, "global.json"),
      env: { AIVOKEY_API_KEY: "sk-test-review-key-123456" },
      fetchFn: mockFetch,
      writeOut: (t) => reviewOut.push(t),
    });
    expect(exitCode).toBe(2);
    const jsonReport = JSON.parse(reviewOut.join("\n")) as {
      failedThreshold: boolean;
      findings: Array<{ severity: string; file: string }>;
    };
    expect(jsonReport.failedThreshold).toBe(true);
    expect(jsonReport.findings[0]?.severity).toBe("high");

    // Slash commands `/review` and `/init --dry-run`
    const cfg = resolveConfig({
      cwd: repoDir,
      globalConfigPath: join(stateDir, "global.json"),
      env: { AIVOKEY_API_KEY: "sk-test-review-key-123456" },
    });
    const agent = new AivoAgent({
      config: cfg,
      sessionStore: new SessionStore(join(stateDir, "sessions")),
      ephemeralSession: true,
    });
    try {
      const reviewSlash = await handleSlashCommand("/review", agent, null, fetch, false);
      expect(reviewSlash.prompt).toContain("eval(userInput)");

      const initSlash = await handleSlashCommand("/init --dry-run", agent, null, fetch, false);
      expect(initSlash.output).toContain("AGENTS.md");
    } finally {
      agent.dispose();
    }

    // Single-file revert restores tracked file cleanly
    const reverted = revertTrackedFile(repoDir, "app.ts");
    expect(reverted.ok).toBe(true);
    expect(readFileSync(join(repoDir, "app.ts"), "utf8").replace(/\r\n/g, "\n")).toBe("export const x = 1;\n");
  }, 20_000);
});
