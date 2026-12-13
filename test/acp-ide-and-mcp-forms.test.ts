import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AcpServer } from "../src/acp.js";
import { AivoAgent } from "../src/agent.js";
import { CheckpointManager } from "../src/checkpoint.js";
import { resolveConfig } from "../src/config.js";
import {
  coerceAndValidateElicitation,
  initialElicitationValues,
  parseElicitationSchema,
} from "../src/mcp-elicitation.js";
import { SessionStore } from "../src/session.js";
import { createToolset } from "../src/tools/index.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-acp-mcp-v14-"));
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
      usage: { prompt_tokens: 20, completion_tokens: 10 },
    })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function makeSseToolCallResponse(toolName: string, args: Record<string, unknown>, id = "tc_1"): Response {
  const body =
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: "function",
                function: { name: toolName, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 15 },
    })}\n\n` + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("MCP Elicitation schema parser & validator (v1.4.0)", () => {
  it("parses primitive JSON Schema fields and coerces/validates user values", () => {
    const parsed = parseElicitationSchema({
      type: "object",
      required: ["email", "replicas", "env"],
      properties: {
        email: { type: "string", format: "email", title: "Contact Email" },
        replicas: { type: "integer", minimum: 1, maximum: 10, default: 2 },
        dryRun: { type: "boolean", default: true },
        env: { type: "string", enum: ["staging", "prod"] },
        ratio: { type: "number", minimum: 0, maximum: 1 },
      },
    });

    expect(parsed.unsupportedReason).toBeUndefined();
    expect(parsed.fields).toHaveLength(5);

    const defaults = initialElicitationValues(parsed.fields);
    expect(defaults.replicas).toBe("2");
    expect(defaults.dryRun).toBe("true");
    expect(defaults.env).toBe("staging");

    const invalid = coerceAndValidateElicitation(parsed.fields, {
      ...defaults,
      email: "not-an-email",
      replicas: "2.5",
      env: "dev",
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors.email).toContain("email");
      expect(invalid.errors.replicas).toContain("integer");
      expect(invalid.errors.env).toContain("Must be one of");
    }

    const valid = coerceAndValidateElicitation(parsed.fields, {
      email: "ops@example.org",
      replicas: "3",
      dryRun: "false",
      env: "prod",
      ratio: "0.75",
    });
    expect(valid).toEqual({
      ok: true,
      content: {
        email: "ops@example.org",
        replicas: 3,
        dryRun: false,
        env: "prod",
        ratio: 0.75,
      },
    });
  });

  it("rejects required nested object/array schemas cleanly", () => {
    const parsed = parseElicitationSchema({
      type: "object",
      required: ["nested"],
      properties: {
        nested: { type: "object", properties: { a: { type: "string" } } },
      },
    });
    expect(parsed.unsupportedReason).toContain("unsupported schema type");
  });
});

describe("AivoAgent MCP elicitation & sampling cost guardrails (v1.4.0)", () => {
  it("routes required MCP elicitation schemas to onMcpElicitation when interactive and declines headless", async () => {
    const dir = makeTmpDir();
    const cfg = resolveConfig({
      cwd: dir,
      env: { AIVOKEY_API_KEY: "sk-test-1234567890abcdef" },
      globalConfigPath: join(dir, "cfg.json"),
    });

    const interactiveAgent = new AivoAgent({
      config: cfg,
      sessionStore: new SessionStore(join(dir, "sessions")),
      ephemeralSession: true,
      callbacks: {
        onMcpElicitation: async (req) => {
          expect(req.server).toBe("deploy-mcp");
          expect(req.fields.map((f) => f.name)).toEqual(["region", "confirm"]);
          return { action: "accept", content: { region: "ap-southeast-1", confirm: true } };
        },
      },
    });

    const handleElicit = (
      interactiveAgent as unknown as {
        handleMcpElicitation: (req: {
          server: string;
          message: string;
          requestedSchema?: unknown;
        }) => Promise<unknown>;
      }
    ).handleMcpElicitation.bind(interactiveAgent);

    const accepted = await handleElicit({
      server: "deploy-mcp",
      message: "Select target region",
      requestedSchema: {
        type: "object",
        required: ["region"],
        properties: {
          region: { type: "string", enum: ["us-east-1", "ap-southeast-1"] },
          confirm: { type: "boolean", default: false },
        },
      },
    });
    expect(accepted).toEqual({
      action: "accept",
      content: { region: "ap-southeast-1", confirm: true },
    });
    interactiveAgent.dispose();

    // Headless agent without onMcpElicitation must decline required-field schemas honestly.
    const notices: string[] = [];
    const headlessAgent = new AivoAgent({
      config: cfg,
      sessionStore: new SessionStore(join(dir, "sessions-h")),
      ephemeralSession: true,
      callbacks: { onNotice: (m) => notices.push(m) },
    });
    const headlessElicit = (
      headlessAgent as unknown as {
        handleMcpElicitation: (req: {
          server: string;
          message: string;
          requestedSchema?: unknown;
        }) => Promise<unknown>;
      }
    ).handleMcpElicitation.bind(headlessAgent);

    const declined = await headlessElicit({
      server: "deploy-mcp",
      message: "Need region",
      requestedSchema: {
        type: "object",
        required: ["region"],
        properties: { region: { type: "string" } },
      },
    });
    expect(declined).toEqual({ action: "decline" });
    expect(notices.join("\n")).toContain("Declined elicitation");
    headlessAgent.dispose();
  });

  it("enforces session budget cap before MCP sampling and reports actual cost after completion", async () => {
    const dir = makeTmpDir();
    const cfg = resolveConfig({
      cwd: dir,
      env: { AIVOKEY_API_KEY: "sk-test-1234567890abcdef" },
      globalConfigPath: join(dir, "cfg.json"),
      cli: { budgets: { maxSessionCostUsd: 0.000001 } },
    });
    const mockCatalog = [
      {
        id: cfg.model,
        name: cfg.model,
        contextWindow: 128000,
        maxOutputTokens: 8192,
        supportsTools: true,
        supportsVision: false,
        supportsReasoning: false,
        supportsPromptCache: false,
        supportsJsonMode: true,
        supportedEfforts: [],
        inputMicroPer1M: 1_000_000n,
        outputMicroPer1M: 2_000_000n,
        cacheReadMicroPer1M: 0n,
        cacheWriteMicroPer1M: null,
        category: "coding" as const,
      },
    ];

    const blockedAgent = new AivoAgent({
      config: cfg,
      catalog: mockCatalog,
      sessionStore: new SessionStore(join(dir, "s1")),
      ephemeralSession: true,
      fetchFn: (async () => makeSseTextResponse("should not run")) as unknown as typeof fetch,
    });
    const callSampling = (
      blockedAgent as unknown as {
        handleMcpSampling: (req: {
          server: string;
          messages: Array<{ role: string; content: unknown }>;
          maxTokens?: number;
        }) => Promise<unknown>;
      }
    ).handleMcpSampling.bind(blockedAgent);

    await expect(
      callSampling({
        server: "advisor-mcp",
        messages: [{ role: "user", content: "Summarize this repo" }],
        maxTokens: 1000,
      }),
    ).rejects.toThrow(/budget/i);
    blockedAgent.dispose();

    // With sufficient budget, sampling completes and emits a cost notice.
    const notices: string[] = [];
    const okAgent = new AivoAgent({
      config: { ...cfg, budgets: { maxSessionCostUsd: 5 } },
      catalog: mockCatalog,
      sessionStore: new SessionStore(join(dir, "s2")),
      ephemeralSession: true,
      fetchFn: (async () => makeSseTextResponse("Concise summary")) as unknown as typeof fetch,
      callbacks: { onNotice: (m) => notices.push(m) },
    });
    const okSampling = (
      okAgent as unknown as {
        handleMcpSampling: (req: {
          server: string;
          messages: Array<{ role: string; content: unknown }>;
          maxTokens?: number;
        }) => Promise<unknown>;
      }
    ).handleMcpSampling.bind(okAgent);

    const sampleRes = (await okSampling({
      server: "advisor-mcp",
      messages: [{ role: "user", content: "Hi" }],
      maxTokens: 256,
    })) as { content?: { text?: string } };
    expect(sampleRes.content?.text).toBe("Concise summary");
    expect(notices.some((n) => n.includes("[MCP:advisor-mcp] Sampling completed"))).toBe(true);
    okAgent.dispose();
  });
});

describe("ACP HostCapabilitiesBridge IDE parity (v1.4.0)", () => {
  it("delegates read_file, write_file, edit_file, apply_patch, and run_shell through hostBridge with fallback", async () => {
    const dir = makeTmpDir();
    const targetFile = join(dir, "hello.ts");
    writeFileSync(targetFile, "disk-version\n", "utf8");

    const ideBuffers = new Map<string, string>([[targetFile, "unsaved-ide-buffer\nline2\n"]]);
    const terminalCalls: Array<{ command: string; env: Record<string, string> }> = [];

    const toolset = createToolset({
      cwd: dir,
      mode: "auto",
      checkpoints: new CheckpointManager({ dir: join(dir, "ckpt") }),
      todos: [],
      hostBridge: {
        readTextFile: async ({ absPath }) => ideBuffers.get(absPath) ?? null,
        writeTextFile: async ({ absPath, content }) => {
          ideBuffers.set(absPath, content);
          return true;
        },
        runTerminal: async ({ command, env }) => {
          terminalCalls.push({ command, env });
          return { stdout: "from-ide-terminal\n", stderr: "", exitCode: 0 };
        },
      },
    });

    // read_file reads unsaved IDE buffer instead of stale disk file
    const readRes = await toolset.execute("read_file", { path: "hello.ts" });
    expect(readRes.isError).toBeFalsy();
    expect(readRes.output).toContain("unsaved-ide-buffer");

    // edit_file updates IDE buffer without clobbering disk directly
    const editRes = await toolset.execute("edit_file", {
      path: "hello.ts",
      oldString: "unsaved-ide-buffer",
      newString: "edited-in-ide",
    });
    expect(editRes.isError).toBeFalsy();
    expect(ideBuffers.get(targetFile)).toContain("edited-in-ide");
    expect(readFileSync(targetFile, "utf8")).toBe("disk-version\n");

    // apply_patch also routes through hostBridge
    const patchRes = await toolset.execute("apply_patch", {
      patchText: [
        "*** Update File: hello.ts",
        "@@",
        "-line2",
        "+line2-patched",
      ].join("\n"),
    });
    expect(patchRes.isError).toBeFalsy();
    expect(ideBuffers.get(targetFile)).toContain("line2-patched");

    // run_shell routes to IDE terminal with scrubbed env (no AIVOKEY_API_KEY)
    const prevKey = process.env.AIVOKEY_API_KEY;
    process.env.AIVOKEY_API_KEY = "sk-super-secret-do-not-leak";
    try {
      const shellRes = await toolset.execute("run_shell", { command: "echo hi" });
      expect(shellRes.isError).toBeFalsy();
      expect(shellRes.output).toContain("from-ide-terminal");
      expect(terminalCalls).toHaveLength(1);
      expect(terminalCalls[0]!.env.AIVOKEY_API_KEY).toBeUndefined();
    } finally {
      if (prevKey === undefined) delete process.env.AIVOKEY_API_KEY;
      else process.env.AIVOKEY_API_KEY = prevKey;
    }
  });

  it("bridges ACP fs/read_text_file, fs/write_text_file, and terminal/* lifecycle end-to-end", async () => {
    const dir = makeTmpDir();
    const input = new PassThrough();
    const output = new PassThrough();
    const targetPath = join(dir, "app.ts");
    const ideBuffers = new Map<string, string>([[targetPath, "const v = 1;\n"]]);
    const clientRequests: string[] = [];
    let releasedTerminal = false;
    let fetchTurn = 0;

    const mockFetch = (async () => {
      fetchTurn++;
      if (fetchTurn === 1) {
        return makeSseToolCallResponse("read_file", { path: "app.ts" }, "tc_read");
      }
      if (fetchTurn === 2) {
        return makeSseToolCallResponse(
          "write_file",
          { path: "app.ts", content: "const v = 2;\n" },
          "tc_write",
        );
      }
      if (fetchTurn === 3) {
        return makeSseToolCallResponse("run_shell", { command: "echo acp-ok" }, "tc_term");
      }
      return makeSseTextResponse("Done via IDE capabilities");
    }) as unknown as typeof fetch;

    const config = resolveConfig({
      cwd: dir,
      env: { AIVOKEY_API_KEY: "sk-test-1234567890abcdef" },
      globalConfigPath: join(dir, "global.json"),
    });

    const server = new AcpServer({
      config,
      sessionStore: new SessionStore(join(dir, "acp-sessions")),
      fetchFn: mockFetch,
      input,
      output,
      writeErr: () => {},
    });
    const servePromise = server.serve();

    let outBuf = "";
    const responses = new Map<number, Record<string, unknown>>();
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();

    output.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      let nl = outBuf.indexOf("\n");
      while (nl !== -1) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as Record<string, unknown>;
          // Handle server -> client JSON-RPC requests!
          if (typeof msg.method === "string" && msg.id !== undefined) {
            clientRequests.push(msg.method);
            const params = (msg.params ?? {}) as Record<string, unknown>;
            if (msg.method === "fs/read_text_file") {
              const p = String(params.path ?? "");
              input.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { content: ideBuffers.get(p) ?? "" },
                }) + "\n",
              );
            } else if (msg.method === "fs/write_text_file") {
              ideBuffers.set(String(params.path ?? ""), String(params.content ?? ""));
              input.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
            } else if (msg.method === "terminal/create") {
              input.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { terminalId: "term_ide_1" },
                }) + "\n",
              );
            } else if (msg.method === "terminal/wait_for_exit") {
              input.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { exitCode: 0 },
                }) + "\n",
              );
            } else if (msg.method === "terminal/output") {
              input.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { output: "acp-ide-terminal-output", exitStatus: { exitCode: 0 } },
                }) + "\n",
              );
            } else if (msg.method === "terminal/release") {
              releasedTerminal = true;
              input.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
            }
          } else if (typeof msg.id === "number") {
            const waiter = waiters.get(msg.id);
            if (waiter) {
              waiters.delete(msg.id);
              waiter(msg);
            } else {
              responses.set(msg.id, msg);
            }
          }
        }
        nl = outBuf.indexOf("\n");
      }
    });

    const rpc = (id: number, method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.set(id, resolve);
        input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    await rpc(1, "initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
    });
    const newSes = await rpc(2, "session/new", { cwd: dir });
    const sessionId = (newSes.result as { sessionId: string }).sessionId;

    const promptRes = await rpc(3, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Read, update, and run shell" }],
    });
    expect((promptRes.result as { stopReason?: string }).stopReason).toBe("end_turn");
    expect(ideBuffers.get(targetPath)).toBe("const v = 2;\n");
    expect(clientRequests).toContain("fs/read_text_file");
    expect(clientRequests).toContain("fs/write_text_file");
    expect(clientRequests).toContain("terminal/create");
    expect(clientRequests).toContain("terminal/wait_for_exit");
    expect(clientRequests).toContain("terminal/output");
    expect(clientRequests).toContain("terminal/release");
    expect(releasedTerminal).toBe(true);

    input.end();
    await servePromise;
  });
});
