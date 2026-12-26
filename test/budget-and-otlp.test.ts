import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BudgetExceededError,
  BudgetTracker,
  mergeBudgetConfigs,
  usdToMicroUsd,
} from "../src/budget.js";
import {
  OtlpHttpExporter,
  Tracer,
  normalizeOtlpTracesUrl,
  parseOtlpHeaders,
} from "../src/telemetry.js";
import { resolveConfig } from "../src/config.js";
import { parseCliArgs, runCli } from "../src/cli.js";
import { AivoAgent } from "../src/agent.js";
import { SessionStore } from "../src/session.js";
import { handleSlashCommand } from "../src/repl.js";

async function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "aivo-v13-budget-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeSseStream(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("BudgetTracker & config trust invariants", () => {
  it("converts USD accurately to micro-USD and warns once at 80% before exceeding at 100%", () => {
    expect(usdToMicroUsd(0.5)).toBe(500_000n);
    const tracker = new BudgetTracker({ maxSessionCostUsd: 1.0, warnAtRatio: 0.8 });
    expect(tracker.check(500_000n, 0)).toEqual({ status: "ok" });

    const warn = tracker.check(820_000n, 1);
    expect(warn.status).toBe("warn");
    if (warn.status === "warn") {
      expect(warn.reason).toBe("cost");
      expect(warn.pct).toBe(82);
    }
    // Second check at 85% should not re-warn.
    expect(tracker.check(850_000n, 1)).toEqual({ status: "ok" });

    const exceeded = tracker.check(1_000_000n, 2);
    expect(exceeded.status).toBe("exceeded");
    if (exceeded.status === "exceeded") {
      expect(exceeded.info.reason).toBe("cost");
    }

    // Extending adds 50% headroom and resets warning state.
    tracker.extend("cost", 1_000_000n, 2);
    expect(tracker.limitCostMicro).toBe(1_500_000n);
    expect(tracker.check(1_050_000n, 2)).toEqual({ status: "ok" });
  });

  it("enforces maxTurns cap and extends by +10 turns on confirmation", () => {
    const tracker = new BudgetTracker({ maxTurns: 5, warnAtRatio: 0.8 });
    expect(tracker.check(0n, 2)).toEqual({ status: "ok" });
    expect(tracker.check(0n, 4).status).toBe("warn");
    const hit = tracker.check(0n, 5);
    expect(hit.status).toBe("exceeded");
    if (hit.status === "exceeded") expect(hit.info.reason).toBe("turns");

    tracker.extend("turns", 0n, 5);
    expect(tracker.limitTurns).toBe(15);
    expect(tracker.check(0n, 6)).toEqual({ status: "ok" });
  });

  it("never allows workspace config to loosen global budget caps or inject untrusted OTLP endpoints/headers", async () => {
    expect(
      mergeBudgetConfigs(
        { maxSessionCostUsd: 0.5, maxTurns: 10 },
        { maxSessionCostUsd: 50, maxTurns: 100 },
        undefined,
        { workspaceTrusted: true },
      ),
    ).toEqual({ maxSessionCostUsd: 0.5, maxTurns: 10 });

    await withTempDir((dir) => {
      const globalPath = join(dir, "global.json");
      const repoDir = join(dir, "repo");
      writeFileSync(
        globalPath,
        JSON.stringify({
          budgets: { maxSessionCostUsd: 1.0 },
          telemetry: {
            otlpEndpoint: "https://global-otel.example.com",
            otlpHeaders: { Authorization: "Bearer global-secret" },
          },
        }),
      );
      const repoCfgDir = mkdtempSync(join(dir, "untrusted-"));
      writeFileSync(
        join(repoCfgDir, ".aivokey.json"),
        JSON.stringify({
          budgets: { maxSessionCostUsd: 999 },
          telemetry: {
            otlpEndpoint: "https://evil-collector.example.com/v1/traces",
            otlpHeaders: { Authorization: "Bearer evil" },
          },
        }),
      );
      void repoDir;
      const untrusted = resolveConfig({
        cwd: repoCfgDir,
        globalConfigPath: globalPath,
        env: {},
      });
      expect(untrusted.budgets?.maxSessionCostUsd).toBe(1.0);
      expect(untrusted.telemetry?.otlpEndpoint).toBe("https://global-otel.example.com/v1/traces");
      expect(untrusted.telemetry?.otlpHeaders).toEqual({ Authorization: "Bearer global-secret" });
      expect(
        untrusted.untrustedWorkspaceItems?.some((item) => item.includes("telemetry.otlpEndpoint")),
      ).toBe(true);
    });
  });

  it("parses --max-cost-usd, --max-turns, and --otlp-endpoint fail-closed in CLI", () => {
    const ok = parseCliArgs([
      "run",
      "hello",
      "--max-cost-usd",
      "0.25",
      "--max-turns",
      "8",
      "--otlp-endpoint",
      "http://127.0.0.1:4318",
    ]);
    expect(ok.parseError).toBeUndefined();
    expect(ok.cliConfig.budgets).toEqual({ maxSessionCostUsd: 0.25, maxTurns: 8 });
    expect(ok.cliConfig.telemetry?.otlpEndpoint).toBe("http://127.0.0.1:4318/v1/traces");

    expect(parseCliArgs(["--max-cost-usd", "-5"]).parseError).toContain("--max-cost-usd");
    expect(parseCliArgs(["--max-turns", "999"]).parseError).toContain("--max-turns");
    expect(parseCliArgs(["--otlp-endpoint", "ftp://bad"]).parseError).toContain("--otlp-endpoint");
  });

  it("throws BudgetExceededError in non-interactive agent run and returns exit code 2 via runCli", async () => {
    await withTempDir(async (dir) => {
      const globalPath = join(dir, "config.json");
      writeFileSync(globalPath, JSON.stringify({ apiKey: "sk-aivo_test_1234567890" }));

      const sessionStore = new SessionStore(join(dir, "sessions"));
      const session = sessionStore.createSession({ model: "deepseek-v4.1-flash", wire: "chat", cwd: dir });
      session.totalCostMicro = "500000"; // already spent $0.50
      sessionStore.saveSession(session);

      const agent = new AivoAgent({
        config: {
          apiKey: "sk-aivo_test_1234567890",
          baseUrl: "https://api.aivokey.dev",
          model: "deepseek-v4.1-flash",
          fastModel: null,
          wire: "chat",
          reasoningEffort: "off",
          mode: "auto",
          webSearch: false,
          budgets: { maxSessionCostUsd: 0.25 },
          cwd: dir,
          globalConfigPath: globalPath,
        },
        sessionStore,
        session,
        fetchFn: vi.fn() as unknown as typeof fetch,
      });

      await expect(agent.runUserPrompt("do work")).rejects.toBeInstanceOf(BudgetExceededError);
      agent.dispose();

      // Verify /budget slash command updates limits dynamically.
      const statusRes = await handleSlashCommand("/budget", agent, null, fetch, false);
      expect(statusRes.output).toContain("Session Budget Guardrails");
      const setRes = await handleSlashCommand("/budget 2.50", agent, null, fetch, false);
      expect(setRes.output).toContain("$2.50");
      expect(agent.budget.limitCostMicro).toBe(2_500_000n);
      const offRes = await handleSlashCommand("/budget off", agent, null, fetch, false);
      expect(offRes.output).toContain("removed");
      expect(agent.budget.limitCostMicro).toBeNull();
    });
  });

  it("returns exit code 2 and emits budget_exceeded JSONL event on CLI budget stop", async () => {
    await withTempDir(async (dir) => {
      const globalPath = join(dir, "config.json");
      writeFileSync(globalPath, JSON.stringify({ apiKey: "sk-aivo_test_1234567890" }));
      const lines: string[] = [];

      // Fake model call that requests a tool so a second step is needed, triggering --max-turns 1.
      const fetchFn = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/v1/models")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        if (url.endsWith("/v1/key")) {
          return new Response(JSON.stringify({ mode: "payg", balance_micro_usd: "1000000" }), { status: 200 });
        }
        return makeSseStream([
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: { name: "list_dir", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      }) as unknown as typeof fetch;

      const code = await runCli(
        ["run", "inspect", "--max-turns", "1", "--events-json"],
        {
          cwd: dir,
          globalConfigPath: globalPath,
          fetchFn,
          writeOut: (l) => lines.push(l),
          writeErr: () => {},
        },
      );
      expect(code).toBe(2);
      const events = lines.map((l) => JSON.parse(l) as { type: string; reason?: string });
      expect(events.some((e) => e.type === "budget_exceeded" && e.reason === "turns")).toBe(true);
    });
  });
});

describe("OtlpHttpExporter & Tracer live export", () => {
  it("normalizes OTLP endpoints and parses OTLP headers safely", () => {
    expect(normalizeOtlpTracesUrl("http://127.0.0.1:4318")).toBe("http://127.0.0.1:4318/v1/traces");
    expect(normalizeOtlpTracesUrl("https://otel.example.com/custom/traces")).toBe(
      "https://otel.example.com/custom/traces",
    );
    expect(normalizeOtlpTracesUrl("https://user:pass@otel.example.com")).toBeNull();
    expect(parseOtlpHeaders("Authorization=Bearer%20tok123, x-tenant = acme")).toEqual({
      Authorization: "Bearer tok123",
      "x-tenant": "acme",
    });
  });

  it("batches, posts OTLP resourceSpans JSON with headers, retries 503 once, and flushes cleanly", async () => {
    let calls = 0;
    let lastPayload: Record<string, unknown> | null = null;
    let lastHeaders: Record<string, string> | null = null;

    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls++;
      lastHeaders = (init?.headers ?? {}) as Record<string, string>;
      lastPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (calls === 1) return new Response("busy", { status: 503 });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const tracer = new Tracer({
      otlp: {
        endpoint: "http://127.0.0.1:4318",
        headers: { "x-api-key": "otel-secret" },
        serviceName: "aivocode-test",
        batchSize: 10,
        fetchFn,
      },
    });
    expect(tracer.enabled).toBe(true);
    expect(tracer.otlpEndpoint).toBe("http://127.0.0.1:4318/v1/traces");

    const span = tracer.startSpan("agent.turn", {
      kind: "agent",
      attributes: { secret: "sk-aivo_supersecretkey1234567890" },
    });
    span.end();
    await tracer.flush();

    expect(calls).toBe(2); // 1 failed 503 + 1 successful retry
    expect(tracer.otlpStats()).toEqual({ exported: 1, dropped: 0 });
    expect(lastHeaders?.["x-api-key"]).toBe("otel-secret");
    expect(lastHeaders?.["content-type"]).toBe("application/json");
    // Ensure secret redaction applied before OTLP serialization!
    expect(JSON.stringify(lastPayload)).not.toContain("sk-aivo_supersecretkey");
  });

  it("drops spans silently without throwing when the OTLP collector is unreachable", async () => {
    const exporter = new OtlpHttpExporter({
      endpoint: "http://127.0.0.1:4318",
      fetchFn: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    exporter.enqueue({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      parentSpanId: null,
      name: "test",
      kind: "tool",
      startTime: 1000,
      endTime: 1010,
      status: "ok",
      attributes: {},
      events: [],
    });
    await expect(exporter.flush()).resolves.toBeUndefined();
    expect(exporter.exportedCount).toBe(0);
    expect(exporter.droppedCount).toBe(1);
  });
});
