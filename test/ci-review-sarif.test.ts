import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs, runCli } from "../src/cli.js";
import {
  AIVO_REVIEW_COMMENT_MARKER,
  postGitHubPrComment,
  renderReviewPrComment,
  renderReviewSarif,
  type ParsedReviewReport,
  type ReviewDiffContext,
} from "../src/review.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-v16-sarif-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  }
});

function makeSseTextResponse(text: string): Response {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 40, completion_tokens: 25 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("CI/PR code review (SARIF 2.1.0 & idempotent PR comments)", () => {
  it("renders valid SARIF 2.1.0 and Markdown PR comment with severity table", () => {
    const ctx: ReviewDiffContext = {
      isGitRepo: true,
      mode: "branch",
      baseBranch: "main",
      branch: "feat/auth",
      files: [{ path: "src/auth.ts", added: 12, removed: 2, patch: "" }],
      fullDiff: "diff --git a/src/auth.ts b/src/auth.ts",
      truncated: false,
    };
    const report: ParsedReviewReport = {
      summary: "Found 1 SQL injection and 1 minor warning.",
      findings: [
        {
          severity: "high",
          file: "src/auth.ts",
          line: 42,
          title: "SQL injection risk",
          detail: "User input interpolated directly into query string.",
          suggestion: "Use parameterized query placeholders ($1).",
        },
        {
          severity: "low",
          file: "src/auth.ts",
          title: "Missing timeout",
          detail: "Outbound HTTP call has no AbortSignal timeout.",
        },
      ],
    };

    const sarif = renderReviewSarif(ctx, report, "1.6.0") as {
      version: string;
      $schema: string;
      runs: Array<{
        tool: { driver: { name: string; version: string; rules: unknown[] } };
        results: Array<{
          level: string;
          ruleId: string;
          locations: Array<{ physicalLocation: { artifactLocation: { uri: string }; region?: { startLine: number } } }>;
        }>;
      }>;
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.$schema).toContain("sarif-2.1.0");
    expect(sarif.runs[0]!.tool.driver.name).toBe("AivoCode");
    expect(sarif.runs[0]!.tool.driver.version).toBe("1.6.0");
    expect(sarif.runs[0]!.tool.driver.rules).toHaveLength(2);
    expect(sarif.runs[0]!.results[0]!.level).toBe("error");
    expect(sarif.runs[0]!.results[0]!.locations[0]!.physicalLocation.artifactLocation.uri).toBe("src/auth.ts");
    expect(sarif.runs[0]!.results[0]!.locations[0]!.physicalLocation.region?.startLine).toBe(42);
    expect(sarif.runs[0]!.results[1]!.level).toBe("note");

    const comment = renderReviewPrComment(ctx, report, {
      failOn: "high",
      failedThreshold: true,
      toolVersion: "1.6.0",
    });
    expect(comment).toContain(AIVO_REVIEW_COMMENT_MARKER);
    expect(comment).toContain("| 0 | 1 | 0 | 1 | 0 |");
    expect(comment).toContain("Failed gate (`--fail-on high`)");
    expect(comment).toContain("SQL injection risk");
  });

  it("creates and idempotently updates PR comments via GitHub REST API", async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    const existingComments: Array<{ id: number; body: string }> = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ method, url, ...(bodyStr ? { body: bodyStr } : {}) });

      if (method === "GET" && url.includes("/issues/77/comments")) {
        return new Response(JSON.stringify(existingComments), { status: 200 });
      }
      if (method === "POST" && url.endsWith("/issues/77/comments")) {
        const parsed = JSON.parse(bodyStr ?? "{}") as { body: string };
        existingComments.push({ id: 901, body: parsed.body });
        return new Response(
          JSON.stringify({ id: 901, html_url: "https://github.com/acme/app/pull/77#issuecomment-901" }),
          { status: 201 },
        );
      }
      if (method === "PATCH" && url.endsWith("/issues/comments/901")) {
        const parsed = JSON.parse(bodyStr ?? "{}") as { body: string };
        existingComments[0]!.body = parsed.body;
        return new Response(
          JSON.stringify({ id: 901, html_url: "https://github.com/acme/app/pull/77#issuecomment-901" }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const env = {
      GITHUB_TOKEN: "ghs_test_token",
      GITHUB_REPOSITORY: "acme/app",
      GITHUB_REF: "refs/pull/77/merge",
    };

    const body1 = `${AIVO_REVIEW_COMMENT_MARKER}\nFirst review`;
    const r1 = await postGitHubPrComment(process.cwd(), body1, { env, fetchFn: mockFetch });
    expect(r1.ok).toBe(true);
    expect(r1.action).toBe("created");
    expect(r1.url).toContain("#issuecomment-901");

    const body2 = `${AIVO_REVIEW_COMMENT_MARKER}\nUpdated review`;
    const r2 = await postGitHubPrComment(process.cwd(), body2, { env, fetchFn: mockFetch });
    expect(r2.ok).toBe(true);
    expect(r2.action).toBe("updated");
    expect(existingComments).toHaveLength(1);
    expect(existingComments[0]!.body).toContain("Updated review");
    expect(calls.some((c) => c.method === "PATCH")).toBe(true);
  });

  it("writes SARIF file, posts PR comment, and exits 2 via `aivo review --format sarif --out --comment --fail-on`", async () => {
    const parsed = parseCliArgs([
      "review",
      "--format",
      "sarif",
      "--out",
      "out.sarif",
      "--comment",
      "--pr",
      "#12",
      "--fail-on",
      "high",
    ]);
    expect(parsed.reviewFormat).toBe("sarif");
    expect(parsed.exportOutPath).toBe("out.sarif");
    expect(parsed.reviewComment).toBe(true);
    expect(parsed.reviewPrNumber).toBe("12");

    const repoDir = makeTmpDir();
    const stateDir = makeTmpDir();
    const git = (args: string[]) =>
      spawnSync("git", args, { cwd: repoDir, encoding: "utf8", windowsHide: true });

    git(["init", "-b", "main"]);
    git(["config", "user.name", "CI"]);
    git(["config", "user.email", "ci@example.org"]);
    git(["config", "core.autocrlf", "false"]);
    writeFileSync(join(repoDir, "vuln.ts"), "export const ok = true;\n", "utf8");
    git(["add", "vuln.ts"]);
    git(["commit", "-m", "chore: base"]);
    writeFileSync(join(repoDir, "vuln.ts"), "export const run = (s: string) => eval(s);\n", "utf8");

    let postedPrComment = false;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (url.endsWith("/v1/key")) return new Response(JSON.stringify({ mode: "payg", balance_micro: "1000000" }), { status: 200 });
      if (url.includes("api.github.com/repos/acme/repo/issues/12/comments")) {
        if ((init?.method ?? "GET").toUpperCase() === "GET") {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        postedPrComment = true;
        return new Response(
          JSON.stringify({ id: 55, html_url: "https://github.com/acme/repo/pull/12#issuecomment-55" }),
          { status: 201 },
        );
      }
      return makeSseTextResponse(
        '```json\n{"summary":"Critical eval usage","findings":[{"severity":"critical","file":"vuln.ts","line":1,"title":"Remote code execution","detail":"Avoid eval on untrusted input"}]}\n```',
      );
    }) as unknown as typeof fetch;

    const outLines: string[] = [];
    const code = await runCli(
      ["review", "--format", "sarif", "--out", "report.sarif", "--fail-on", "high", "--comment", "--pr", "12"],
      {
        cwd: repoDir,
        globalConfigPath: join(stateDir, "global.json"),
        env: {
          AIVOKEY_API_KEY: "sk-test-sarif-123456",
          GITHUB_TOKEN: "ghs_ci_token",
          GITHUB_REPOSITORY: "acme/repo",
        },
        fetchFn: mockFetch,
        writeOut: (t) => outLines.push(t),
      },
    );

    expect(code).toBe(2);
    expect(postedPrComment).toBe(true);
    const sarifPath = join(repoDir, "report.sarif");
    expect(existsSync(sarifPath)).toBe(true);
    const sarif = JSON.parse(readFileSync(sarifPath, "utf8")) as {
      version: string;
      runs: Array<{ results: Array<{ level: string }> }>;
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0]!.results).toHaveLength(1);
    expect(sarif.runs[0]!.results[0]!.level).toBe("error");
  }, 20_000);
});
