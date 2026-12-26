import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AivoAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { runToolBatch } from "../src/tool-batch.js";
import { compactConversation } from "../src/context.js";
import { countUserTurns, SessionStore } from "../src/session.js";
import type { ChatMessage } from "../src/protocol.js";
import { runCli } from "../src/cli.js";

let cwd: string;
const env = { AIVOKEY_API_KEY: "sk-local-test" };
const call = (name: string, args: Record<string, unknown>, id = "call1") => ({
  name, id, arguments: args, rawArguments: JSON.stringify(args),
});
const tool = (name: string, args: Record<string, unknown>, id = "call1") => ({
  tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }],
});
const reply = (delta: unknown) => new Response(
  `data: ${JSON.stringify({ choices: [{ delta }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\ndata: [DONE]\n\n`,
);
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "aivo-control-")); });
afterEach(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));

describe("prompt limits and recovery", () => {
  it("routes a trusted custom agent by name and preserves its read-only policy and model", async () => {
    const dir = join(cwd, ".aivokey", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "checker.md"), "---\nmodel: custom-check\nreadOnly: true\n---\nCheck invariants.");
    writeFileSync(join(dir, "main.md"), "---\nmode: primary\n---\nPrimary only");
    const requests: string[] = [];
    const sequence = [
      tool("subagent", { agent: "checker", description: "review", prompt: "Inspect" }),
      tool("write_file", { path: "oops", content: "x" }),
      { content: "checked" },
      { content: "final" },
    ];
    const agent = new AivoAgent({
      config: resolveConfig({ cwd, env, trustWorkspace: true }),
      fetchFn: async (_url, init) => {
        requests.push(String(init?.body));
        return reply(sequence[requests.length - 1]);
      },
    });
    try {
      const result = await agent.runUserPrompt("Investigate");
      expect(requests[0]).toContain('"enum":["explore","general","checker"]');
      expect(requests[1]).toContain("Check invariants.");
      expect(JSON.parse(requests[1]!).model).toBe("custom-check");
      expect(existsSync(join(cwd, "oops"))).toBe(false);
      expect(result.steps).toBe(4);
      expect(result.turnUsage.inputTokens).toBe(400);
      expect(agent.session.totalInputTokens).toBe(400);
    } finally { agent.dispose(); }
  });

  it("limits parallel work, stops dispatch on abort, drains active tasks and keeps request order", async () => {
    const tasks = Array.from({ length: 20 }, (_, i) => call("read_file", { path: "a" }, String(i)));
    const ac = new AbortController();
    let active = 0;
    let high = 0;
    const finished: string[] = [];
    const results = await runToolBatch(tasks, 3, ac.signal, async (tc) => {
      high = Math.max(high, ++active);
      await new Promise((resolve) => setTimeout(resolve, tc.id === "0" ? 20 : 2));
      ac.abort();
      finished.push(tc.id);
      active--;
      return { output: tc.id };
    });
    expect(high).toBe(3);
    expect(active).toBe(0);
    expect(finished).toHaveLength(3);
    expect(results.map((r) => r.execRes.output)).toEqual(["0", "1", "2"]);
  });

  it("counts delegated model calls exactly once and stops the child at a shared turn limit", async () => {
    const sequence = [
      tool("subagent", { agent: "explore", prompt: "Explore", description: "Research" }),
      tool("read_file", { path: "missing" }), { content: "must not run" },
    ];
    let requests = 0;
    const agent = new AivoAgent({
      config: { ...resolveConfig({ cwd, env }), budgets: { maxTurns: 2 }, worktreeIsolation: false },
      fetchFn: async () => reply(sequence[requests++]),
    });
    try {
      await expect(agent.runUserPrompt("Investigate")).rejects.toMatchObject({
        code: "budget_exceeded", info: { steps: 2 },
      });
      expect(requests).toBe(2);
      expect(agent.session.totalInputTokens).toBe(200);
      expect(agent.session.totalOutputTokens).toBe(40);
    } finally { agent.dispose(); }
  });

  it("applies one budget across workflow stages and writes a parseable terminal JSONL event", async () => {
    let calls = 0;
    const events: { type: string }[] = [];
    const code = await runCli(["workflow", "Build API", "--team", "backend", "--events-json", "--max-turns", "1"], {
      cwd, env, writeOut: (line) => events.push(JSON.parse(line)),
      fetchFn: async (url) => {
        if (!String(url).endsWith("/completions")) return Response.json({ data: [] });
        calls++;
        return reply({ content: "Architecture decided" });
      },
    });
    expect(calls).toBe(1);
    expect(code).toBe(2);
    expect(events[0]?.type).toBe("start");
    expect(events.at(-1)).toMatchObject({ type: "budget_exceeded", steps: 1, reason: "turns" });
  });

  it("cancels a headless run with exit 130 and no success event", async () => {
    const ac = new AbortController();
    const output: string[] = [];
    const exit = await runCli(["run", "Change it", "--events-json"], {
      cwd, env, signal: ac.signal, writeOut: (line) => output.push(line),
      fetchFn: async (url) => {
        if (!String(url).endsWith("/completions")) return Response.json({ data: [] });
        ac.abort();
        return reply(tool("write_file", { path: "late", content: "late" }));
      },
    });
    expect(exit).toBe(130);
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ type: "error", code: "cancelled" });
    expect(existsSync(join(cwd, "late"))).toBe(false);
  });

  it("honors cancellation even when the provider returns a late text-only answer", async () => {
    const ac = new AbortController();
    const output: string[] = [];
    const exit = await runCli(["run", "Explain", "--json"], {
      cwd, env, signal: ac.signal, writeOut: (line) => output.push(line),
      fetchFn: async (url) => {
        if (!String(url).endsWith("/completions")) return Response.json({ data: [] });
        ac.abort();
        return reply({ content: "finished" });
      },
    });
    expect(exit).toBe(130);
    expect(JSON.parse(output.join("")).code).toBe("cancelled");
  });

  it("never runs a write requested by a read-only model even with a permission engine", async () => {
    let calls = 0;
    const agent = new AivoAgent({
      config: resolveConfig({ cwd, env }), readOnlyOnly: true,
      fetchFn: async () => reply(calls++ === 0 ? tool("write_file", { path: "oops", content: "x" }) : { content: "OK" }),
    });
    try {
      await agent.runUserPrompt("Explain");
      expect(existsSync(join(cwd, "oops"))).toBe(false);
      expect(agent.session.messages.find((m) => m.role === "tool")?.isError).toBe(true);
    } finally { agent.dispose(); }
  });

  it("warns on repeated failures then exits 2 without a fabricated completion", async () => {
    let requests = 0;
    const events: { type: string; code?: string; message?: string }[] = [];
    const code = await runCli(["run", "Investigate", "--events-json"], {
      cwd, env, writeOut: (line) => events.push(JSON.parse(line)),
      fetchFn: async (url) => {
        if (!String(url).endsWith("/completions")) return Response.json({ data: [] });
        return reply(tool("read_file", { path: "missing" }, `call_${++requests}`));
      },
    });
    expect(requests).toBe(3);
    expect(code).toBe(2);
    expect(events.some((e) => e.message?.includes("Repeated failure"))).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "tool_loop" });
  });

  it("keeps the actual prompt, failed tool evidence and intact call/result pairs through compaction", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "Preserve uploaded changes", turnId: "real" }];
    for (let i = 0; i < 12; i++) {
      messages.push(
        { role: "assistant", content: "", toolCalls: [call("read_file", {}, String(i))] },
        { role: "tool", content: "missing " + i, toolCallId: String(i), isError: true },
      );
    }
    const compact = compactConversation(messages, { keepRecentMessages: 3 });
    expect(countUserTurns(compact)).toBe(1);
    expect(compact.some((m) => m.turnId === "real" && m.content === "Preserve uploaded changes")).toBe(true);
    expect(compact[0]?.content).toContain("missing 9");
    expect(compact.at(-2)?.toolCalls?.[0]?.id).toEqual(compact.at(-1)?.toolCallId);
    expect(countUserTurns(compactConversation(compact, { keepRecentMessages: 2 }))).toBe(1);
  });

  it("returns JSON errors on missing IDs and refuses to resume another project's session", async () => {
    const sessionsDir = join(cwd, "sessions");
    const store = new SessionStore(sessionsDir);
    const other = store.createSession({ model: "other", cwd: join(cwd, "other"), wire: "chat" });
    store.saveSession(other);
    expect(store.loadSession("../" + other.id)).toBeNull();
    for (const sub of ["fork", "export"]) {
      const lines: string[] = [];
      expect(await runCli(["sessions", sub], {
        cwd, env, sessionsDir, writeOut: (line) => lines.push(line),
      })).toBe(1);
      expect(lines.join("")).toMatch(/no saved sessions/i);
    }
    for (const [id, expected] of [[other.id, "workspace_mismatch"], ["unknown", "unknown_session"]] as const) {
      const out: string[] = [];
      const code = await runCli(["run", "Resume", "-s", id, "--json"], {
        cwd, env, sessionsDir, writeOut: (line) => out.push(line), fetchFn: async () => Response.json({ data: [] }),
      });
      expect(code).toBe(1);
      expect(JSON.parse(out.join(""))).toMatchObject({ code: expected });
    }
  });
});
