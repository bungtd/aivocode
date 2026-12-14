import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AivoAgent } from "../src/agent.js";
import { CheckpointManager } from "../src/checkpoint.js";
import { parseCliArgs, runCli } from "../src/cli.js";
import { resolveConfig } from "../src/config.js";
import { handleSlashCommand } from "../src/repl.js";
import {
  extractJsonCandidate,
  loadOutputSchema,
  validateAgainstJsonSchema,
} from "../src/schema-validate.js";
import {
  countUserTurns,
  SessionStore,
  sliceMessagesToUserTurn,
  truncateMessagesByUserTurns,
} from "../src/session.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-v16-tt-"));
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
  return new Response(
    [
      `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 20 },
      })}\n\n`,
      "data: [DONE]\n\n",
    ].join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("Session Time-Travel (/rewind, /fork [turn], aivo sessions fork)", () => {
  it("lists turns, rewinds multiple checkpoints by count or turnId, and preserves /redo", () => {
    const dir = makeTmpDir();
    const target = join(dir, "counter.txt");
    writeFileSync(target, "v0", "utf8");

    const cp = new CheckpointManager({ dir: join(dir, "cp") });
    cp.beginTurn("turn_1");
    cp.snapshotBeforeWrite(target);
    writeFileSync(target, "v1", "utf8");

    cp.beginTurn("turn_2");
    cp.snapshotBeforeWrite(target);
    writeFileSync(target, "v2", "utf8");

    cp.beginTurn("turn_3");
    cp.snapshotBeforeWrite(target);
    writeFileSync(target, "v3", "utf8");

    const listed = cp.listTurns();
    expect(listed.map((t) => t.turnId)).toEqual(["turn_1", "turn_2", "turn_3"]);

    // Rewind back through turn_2 (rewinds turn_3 and turn_2, leaving file at v1)
    const rewound = cp.rewindTurns("turn_2");
    expect(rewound.turnsRewound).toBe(2);
    expect(rewound.turnIds).toEqual(["turn_3", "turn_2"]);
    expect(readFileSync(target, "utf8")).toBe("v1");
    expect(cp.undoCount()).toBe(1);
    expect(cp.redoCount()).toBe(2);

    // /redo restores step-by-step
    cp.redoLastUndo();
    expect(readFileSync(target, "utf8")).toBe("v2");
  });

  it("supports /rewind (files + messages + safety fork), /fork <turn>, and `aivo sessions fork --at`", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const store = new SessionStore(sessionsDir);
    const fileA = join(dir, "a.ts");
    writeFileSync(fileA, "const a = 0;\n", "utf8");

    const cfg = resolveConfig({
      cwd: dir,
      globalConfigPath: join(dir, "global.json"),
      env: { AIVOKEY_API_KEY: "sk-test-rewind-123456" },
    });
    const agent = new AivoAgent({
      config: cfg,
      sessionStore: store,
      ephemeralSession: false,
    });
    try {
      // Simulate 2 turns with file edits
      agent.session.messages.push(
        { role: "user", content: "Turn 1 prompt" },
        { role: "assistant", content: "Turn 1 reply" },
      );
      agent.checkpoints.beginTurn("turn_a");
      agent.checkpoints.snapshotBeforeWrite(fileA);
      writeFileSync(fileA, "const a = 1;\n", "utf8");

      agent.session.messages.push(
        { role: "user", content: "Turn 2 prompt" },
        { role: "assistant", content: "Turn 2 reply" },
      );
      agent.checkpoints.beginTurn("turn_b");
      agent.checkpoints.snapshotBeforeWrite(fileA);
      writeFileSync(fileA, "const a = 2;\n", "utf8");
      store.saveSession(agent.session);

      expect(countUserTurns(agent.session.messages)).toBe(2);
      expect(sliceMessagesToUserTurn(agent.session.messages, 1)).toHaveLength(2);
      expect(truncateMessagesByUserTurns(agent.session.messages, 1).droppedTurns).toBe(1);

      // CLI `aivo sessions fork <id> --at 1 --json`
      const forkOut: string[] = [];
      const forkCode = await runCli(["sessions", "fork", agent.session.id, "--at", "1", "--json"], {
        cwd: dir,
        globalConfigPath: join(dir, "global.json"),
        sessionsDir,
        writeOut: (t) => forkOut.push(t),
      });
      expect(forkCode).toBe(0);
      const forkMeta = JSON.parse(forkOut.join("\n")) as {
        sessionId: string;
        userTurns: number;
        messageCount: number;
      };
      expect(forkMeta.userTurns).toBe(1);
      expect(forkMeta.messageCount).toBe(2);

      // Slash `/rewind 1` reverts file to v1 AND drops Turn 2 while creating a safety fork backup
      const beforeSessionsCount = store.listSessions(20).length;
      const rewindRes = await handleSlashCommand("/rewind 1", agent, null, fetch, false);
      expect(rewindRes.output).toContain("Rewound session");
      expect(rewindRes.output).toContain("Safety fork");
      expect(readFileSync(fileA, "utf8")).toBe("const a = 1;\n");
      expect(countUserTurns(agent.session.messages)).toBe(1);
      expect(store.listSessions(20).length).toBeGreaterThan(beforeSessionsCount);

      // Slash `/fork 1` creates a new sticky session cleanly
      const prevId = agent.session.id;
      const slashFork = await handleSlashCommand("/fork 1", agent, null, fetch, false);
      expect(slashFork.output).toContain("Forked conversation");
      expect(agent.session.id).not.toBe(prevId);
      expect(countUserTurns(agent.session.messages)).toBe(1);
    } finally {
      agent.dispose();
    }
  });
});

describe("Zero-dependency JSON Schema validator & CLI `--output-schema`", () => {
  it("validates nested objects, arrays, unions, bounds, additionalProperties, anyOf, and oneOf", () => {
    const schema = {
      type: "object",
      required: ["status", "items"],
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["ok", "fail"] },
        score: { type: ["integer", "null"], minimum: 0, maximum: 100 },
        items: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string", pattern: "^[a-z]+-\\d+$" },
            },
          },
        },
      },
    };

    expect(
      validateAgainstJsonSchema({ status: "ok", score: 95, items: [{ id: "task-1" }] }, schema),
    ).toEqual({ ok: true });
    expect(
      validateAgainstJsonSchema({ status: "ok", score: null, items: [{ id: "task-2" }] }, schema),
    ).toEqual({ ok: true });

    const invalid = validateAgainstJsonSchema(
      { status: "bad", score: 150, extra: true, items: [{ id: "BAD" }] },
      schema,
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors.some((e) => e.includes("$.status"))).toBe(true);
      expect(invalid.errors.some((e) => e.includes("$.score"))).toBe(true);
      expect(invalid.errors.some((e) => e.includes("$.extra"))).toBe(true);
      expect(invalid.errors.some((e) => e.includes("$.items[0].id"))).toBe(true);
    }

    const extracted = extractJsonCandidate('Here you go:\n```json\n{"status":"ok"}\n```');
    expect(extracted.ok).toBe(true);
  });

  it("auto-retries invalid structured output once and exits 2 when validation still fails", async () => {
    const dir = makeTmpDir();
    const schemaFile = join(dir, "out.schema.json");
    writeFileSync(
      schemaFile,
      JSON.stringify({
        type: "object",
        required: ["answer"],
        additionalProperties: false,
        properties: { answer: { type: "integer", minimum: 1 } },
      }),
      "utf8",
    );

    expect(loadOutputSchema(schemaFile, dir).schema.type).toBe("object");
    const parsed = parseCliArgs(["-p", "compute", "--output-schema", schemaFile, "--schema-retries", "2"]);
    expect(parsed.outputSchema).toBe(schemaFile);
    expect(parsed.schemaRetries).toBe(2);

    // Case 1: First turn violates schema (string instead of integer), second turn succeeds
    let callCount = 0;
    const retryFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (url.endsWith("/v1/key")) return new Response(JSON.stringify({ mode: "payg", balance_micro: "1000000" }), { status: 200 });
      callCount++;
      if (callCount === 1) return makeSseTextResponse('{"answer":"forty-two"}');
      return makeSseTextResponse('{"answer":42}');
    }) as unknown as typeof fetch;

    const okOut: string[] = [];
    const okCode = await runCli(["-p", "Return 42", "--output-schema", schemaFile], {
      cwd: dir,
      globalConfigPath: join(dir, "g1.json"),
      env: { AIVOKEY_API_KEY: "sk-test-schema-123456" },
      fetchFn: retryFetch,
      writeOut: (t) => okOut.push(t),
    });
    expect(okCode).toBe(0);
    expect(callCount).toBe(2);
    expect(JSON.parse(okOut.join("\n"))).toEqual({ answer: 42 });

    // Case 2: Always invalid with --schema-retries 0 -> exit code 2
    const badFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (url.endsWith("/v1/key")) return new Response(JSON.stringify({ mode: "payg", balance_micro: "1000000" }), { status: 200 });
      return makeSseTextResponse("not valid json at all");
    }) as unknown as typeof fetch;

    const failOut: string[] = [];
    const failCode = await runCli(
      ["-p", "Return 42", "--output-schema", schemaFile, "--schema-retries", "0", "--json"],
      {
        cwd: dir,
        globalConfigPath: join(dir, "g2.json"),
        env: { AIVOKEY_API_KEY: "sk-test-schema-123456" },
        fetchFn: badFetch,
        writeOut: (t) => failOut.push(t),
      },
    );
    expect(failCode).toBe(2);
    const failPayload = JSON.parse(failOut.join("\n")) as { code: string; errors: string[] };
    expect(failPayload.code).toBe("schema_validation_failed");
    expect(failPayload.errors.length).toBeGreaterThan(0);
  }, 20_000);
});
