import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs, runCli } from "../src/cli.js";
import { CheckpointManager, defaultCheckpointDir } from "../src/checkpoint.js";
import { countUserTurns, SessionStore } from "../src/session.js";
import { AivoAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { CompletionChecks } from "../src/cli/completion.js";
import { getAgentTeam } from "../src/teams.js";

let cwd: string;
const path = (name: string) => join(cwd, name);
const env = { AIVOKEY_API_KEY: "sk-test-verify-local" };
const text = (content: string) => ({ content });
const write = (content: string) => ({
  tool_calls: [{ id: "write-" + content, index: 0, function: {
    name: "write_file", arguments: JSON.stringify({ path: "result", content }),
  } }],
});
const response = (delta: unknown) => new Response(
  "data: " + JSON.stringify({
    choices: [{ delta, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 5 },
  }) + "\n\ndata: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } },
);

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "aivo-verify-"));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));

async function run(args: string[], deltas: unknown[]) {
  const lines: string[] = [];
  const requests: string[] = [];
  const code = await runCli(["run", "Implement result", ...args], {
    cwd, globalConfigPath: path("config"), sessionsDir: path("sessions"), env,
    writeOut: (line) => lines.push(line), writeErr: () => {},
    fetchFn: async (url, init) => {
      if (String(url).endsWith("/v1/models")) return Response.json({ data: [] });
      if (String(url).endsWith("/v1/key")) return Response.json({ mode: "payg" });
      requests.push(String(init?.body));
      if (!deltas.length) throw new Error("Unexpected extra model call.");
      return response(deltas.shift());
    },
  });
  return { code, requests, events: lines.map((line) => JSON.parse(line)) };
}

describe("checked CLI runs", () => {
  it.each([["--verify"], ["--verify", "--json"], ["--verify-retries", "1"], ["--verify", "cmd", "--verify-retries", "6"]])(
    "rejects incomplete or invalid flags %s %s", (...args) => {
      expect(parseCliArgs(["run", "task", ...args]).parseError).toBeDefined();
    },
  );

  it("executes real foreground checks, supplies failure evidence and reruns the entire sequence in one undo turn", async () => {
    writeFileSync(path("result"), "original");
    writeFileSync(path("check.cjs"), [
      'const fs = require("node:fs")',
      'if (fs.readFileSync("result", "utf8") !== "fixed") {',
      '  process.stderr.write("wrong result, expected fixed")',
      '  process.exitCode = 1',
      '}',
    ].join("\n"));
    const { code, events, requests } = await run(
      ["--json", "--verify", "node --version", "--verify", "node check.cjs"],
      [write("broken"), text("Done"), write("fixed"), text("Verified")],
    );
    expect(events).toHaveLength(1);
    expect(code).toBe(0);
    expect(requests).toHaveLength(4);
    expect(requests[2]).toContain("wrong result, expected fixed");
    expect(events[0]).toMatchObject({ steps: 4, text: "Verified", usage: { inputTokens: 48, outputTokens: 20 } });
    expect(events[0].verification.map((v: { passed: boolean }) => v.passed)).toEqual([true, false, true, true]);
    expect(readFileSync(path("result"), "utf8")).toBe("fixed");
    const session = new SessionStore(path("sessions")).loadSession(events[0].sessionId)!;
    expect(countUserTurns(session.messages)).toBe(1);
    const cp = new CheckpointManager({ dir: defaultCheckpointDir(session.id) });
    expect(cp.undoCount()).toBe(1);
    cp.undoLastTurn();
    expect(readFileSync(path("result"), "utf8")).toBe("original");
  }, 30_000);

  it("exits 2 with no success event after a non-zero exit even when stdout says PASS", async () => {
    writeFileSync(path("fail.cjs"), 'process.stdout.write("PASS");process.exitCode=3');
    const result = await run(["--events-json", "--verify", "node fail.cjs", "--verify-retries", "0"], [text("Done")]);
    expect(result.code).toBe(2);
    expect(result.events.filter((event) => event.type.startsWith("verification")).map((event) => event.type))
      .toEqual(["verification_start", "verification_end"]);
    expect(result.events.at(-1)).toMatchObject({ type: "error", code: "verification_failed" });
    expect(result.events.some((event) => event.type === "result")).toBe(false);
    expect(result.requests).toHaveLength(1);
  }, 15_000);

  it("honors plan mode and never retries blocked checks", async () => {
    writeFileSync(path("side.cjs"), 'require("node:fs").writeFileSync("called","!")');
    const result = await run(["--mode", "plan", "--json", "--verify", "node side.cjs"], [text("Plan")]);
    expect(result.code).toBe(2);
    expect(result.events[0].verification[0]).toMatchObject({ exitCode: null, passed: false });
    expect(result.requests).toHaveLength(1);
    expect(existsSync(path("called"))).toBe(false);
  });

  it.each(["-p", "workflow"])("checks the final structured answer from %s without a needless correction", async (entry) => {
    const stages = entry === "workflow" ? getAgentTeam("backend")!.workflowStages.length : 1;
    let calls = 0;
    const output: string[] = [];
    const code = await runCli([
      entry, "Implement result", "--team", "backend", "--json", "--verify", "node --version",
      "--schema-retries", "0", "--output-schema", '{"type":"object","required":["stage"]}',
    ], {
      cwd, env, writeOut: (line) => output.push(line),
      fetchFn: async (url) => {
        if (!String(url).endsWith("/completions")) return Response.json({ data: [] });
        return response(text(JSON.stringify({ stage: ++calls })));
      },
    });
    expect(code).toBe(0);
    expect(calls).toBe(stages);
    expect(JSON.parse(output.join(""))).toMatchObject({
      steps: stages, verification: [{ passed: true, exitCode: 0 }], structuredOutput: { stage: stages },
    });
  }, 15_000);

  it.each([false, 0, null, "OK"])("preserves a JSON scalar in structured output (%j)", async (value) => {
    const result = await run(["--json", "--output-schema", JSON.stringify({ const: value })], [text(JSON.stringify(value))]);
    expect(result.code).toBe(0);
    expect(result.events[0].structuredOutput).toBe(value);
    expect(result.requests).toHaveLength(1);
  });

  it("charges structured-output retries to the original step budget", async () => {
    const result = await run(["--events-json", "--max-turns", "1", "--output-schema", '{"type":"object"}'], [text("oops")]);
    expect(result.code).toBe(2);
    expect(result.events.at(-1)).toMatchObject({ type: "budget_exceeded", steps: 1, reason: "turns" });
    expect(result.requests).toHaveLength(1);
  });

  it("counts successful schema repair in the final usage and emits one structured result", async () => {
    const result = await run(["--json", "--output-schema", '{"type":"object"}'], [text("oops"), text('{"ok":true}')]);
    expect(result.events[0]).toMatchObject({ steps: 2, structuredOutput: { ok: true }, usage: { inputTokens: 24 } });
    expect(result.code).toBe(0);
  });

  it("does not start the implicit summary at the exact configured turn limit", async () => {
    let calls = 0;
    const agent = new AivoAgent({
      config: { ...resolveConfig({ cwd, env }), budgets: { maxTurns: 1 } },
      ephemeralSession: true, maxSteps: 1,
      fetchFn: async () => { calls++; return response(write("one")); },
    });
    try {
      await expect(agent.runUserPrompt("do it")).rejects.toMatchObject({ code: "budget_exceeded" });
      expect(calls).toBe(1);
    } finally { agent.dispose(); }
  });

  it("never retries an execution that was blocked before spawning a foreground process", async () => {
    const gate = new CompletionChecks({ commands: ["node check.cjs"], onCheck: () => {} });
    expect(await gate.assess("done", async () => ({ output: "Blocked", isError: true }))).toBeNull();
    expect(gate.failure?.code).toBe("verification_failed");
  });
});
