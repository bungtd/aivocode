import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AivoAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { SessionStore } from "../src/session.js";
import {
  startFullScreenTui,
  type TuiInputStream,
  type TuiOutputStream,
} from "../src/ui/fullscreen.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-v16-tui-"));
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

class MockTtyInput extends PassThrough implements TuiInputStream {
  isTTY = true;
  rawModeHistory: boolean[] = [];
  setRawMode(mode: boolean): void {
    this.rawModeHistory.push(mode);
  }
}

class MockTtyOutput extends PassThrough implements TuiOutputStream {
  isTTY = true;
  columns = 110;
  rows = 30;
  chunks: string[] = [];

  constructor() {
    super();
    this.on("data", (buf: Buffer | string) => {
      this.chunks.push(typeof buf === "string" ? buf : buf.toString("utf8"));
    });
  }

  get text(): string {
    return this.chunks.join("");
  }
}

async function typeAndSubmit(input: MockTtyInput, text: string): Promise<void> {
  input.write(text);
  await new Promise((r) => setTimeout(r, 15));
  input.write("\r");
}

function stripAnsi(raw: string): string {
  return raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

async function waitForOutput(
  output: MockTtyOutput,
  predicate: (raw: string, plain: string) => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = output.text;
    if (predicate(raw, stripAnsi(raw))) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  const stripped = stripAnsi(output.text).slice(-600);
  throw new Error(`Timed out after ${timeoutMs}ms waiting for expected TUI output.\nTail:\n${stripped}`);
}

function makeSseTextResponse(text: string, delayMs = 0): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
        ),
      );
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 15 },
          })}\n\n`,
        ),
      );
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Headless Mock-TTY Full-Screen TUI E2E (`startFullScreenTui`)", () => {
  it("enters alt screen, runs /help, streams response, copies code via Alt+C, searches via Ctrl+F, resizes, and exits cleanly", async () => {
    const dir = makeTmpDir();
    const cfg = resolveConfig({
      cwd: dir,
      globalConfigPath: join(dir, "global.json"),
      env: { AIVOKEY_API_KEY: "sk-test-tui-123456" },
    });
    const mockFetch = (async () =>
      makeSseTextResponse("Here is a snippet:\n```ts\nexport const hello = 42;\n```")) as unknown as typeof fetch;

    const agent = new AivoAgent({
      config: cfg,
      sessionStore: new SessionStore(join(dir, "sessions")),
      fetchFn: mockFetch,
      ephemeralSession: false,
    });

    const input = new MockTtyInput();
    const output = new MockTtyOutput();

    const tuiDone = startFullScreenTui(agent, null, mockFetch, undefined, null, {
      io: { stdin: input, stdout: output, registerSignals: false },
    });

    // Wait for alt-screen entry & initial studio welcome banner
    await waitForOutput(output, (raw) => raw.includes("\x1b[?1049h") && raw.includes("AivoCode"));
    expect(input.rawModeHistory).toContain(true);

    // Submit a real prompt and wait for streamed assistant code block
    await typeAndSubmit(input, "write hello");
    await waitForOutput(output, (_raw, plain) => plain.includes("export const hello = 42;"));

    // Press Alt+C to copy last code block via OSC 52
    input.write("\x1bc");
    const expectedB64 = Buffer.from("export const hello = 42;", "utf8").toString("base64");
    await waitForOutput(output, (raw) => raw.includes(`\x1b]52;c;${expectedB64}\x07`));

    // Open live transcript search with Ctrl+F, type query, then press Esc
    input.write("\x06");
    await new Promise((r) => setTimeout(r, 15));
    input.write("hello");
    await waitForOutput(output, (_raw, plain) => plain.includes("Find: hello"));
    input.write("\x1b");
    // 35ms decoder escape flush + 500ms Node readline escapeCodeTimeout
    await new Promise((r) => setTimeout(r, 620));

    // Emit terminal resize event
    output.columns = 92;
    output.rows = 24;
    output.emit("resize");
    await new Promise((r) => setTimeout(r, 60));

    // Fork and rewind via slash commands
    const origSessionId = agent.session.id;
    await typeAndSubmit(input, "/fork");
    await waitForOutput(output, (_raw, plain) => plain.includes("Forked into new session"));
    expect(agent.session.id).not.toBe(origSessionId);

    await typeAndSubmit(input, "/rewind 1 --messages-only");
    await waitForOutput(output, (_raw, plain) => plain.includes("Rewound session"));
    expect(agent.session.messages).toHaveLength(0);

    // Exit cleanly via /quit
    await typeAndSubmit(input, "/quit");
    await tuiDone;

    // Verify raw mode disabled, normal screen restored (\x1b[?1049l), and exit banner printed
    expect(input.rawModeHistory[input.rawModeHistory.length - 1]).toBe(false);
    expect(output.text).toContain("\x1b[?1049l");
    expect(output.text).toContain("Session");
  }, 20_000);

  it("queues follow-up prompts while busy and drains automatically after first turn", async () => {
    const dir = makeTmpDir();
    const cfg = resolveConfig({
      cwd: dir,
      globalConfigPath: join(dir, "global.json"),
      env: { AIVOKEY_API_KEY: "sk-test-tui-queue-123456" },
    });

    let turn = 0;
    const mockFetch = (async () => {
      turn++;
      if (turn === 1) return makeSseTextResponse("FIRST_TURN_DONE", 220);
      return makeSseTextResponse("SECOND_QUEUED_DONE", 20);
    }) as unknown as typeof fetch;

    const agent = new AivoAgent({
      config: cfg,
      sessionStore: new SessionStore(join(dir, "sessions")),
      fetchFn: mockFetch,
      ephemeralSession: true,
    });

    const input = new MockTtyInput();
    const output = new MockTtyOutput();

    const tuiDone = startFullScreenTui(agent, null, mockFetch, undefined, null, {
      io: { stdin: input, stdout: output, registerSignals: false },
    });

    await waitForOutput(output, (raw) => raw.includes("\x1b[?1049h"));

    // Send first prompt (takes ~220ms), then immediately queue second prompt while busy
    await typeAndSubmit(input, "first task");
    await new Promise((r) => setTimeout(r, 40));
    await typeAndSubmit(input, "second queued task");

    await waitForOutput(output, (raw) => raw.includes("FIRST_TURN_DONE"));
    await waitForOutput(output, (raw) => raw.includes("SECOND_QUEUED_DONE"));
    expect(turn).toBe(2);

    await typeAndSubmit(input, "/quit");
    await tuiDone;
  }, 20_000);
});
