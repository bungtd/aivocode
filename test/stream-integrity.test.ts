import { describe, expect, it } from "vitest";
import { streamTurn, type StreamTurnOptions } from "../src/protocol.js";

const done = "[DONE]";
function stream(wire: StreamTurnOptions["wire"], data: unknown[], extra: Partial<StreamTurnOptions> = {}) {
  const body = data.map((item) => "data: " + (typeof item === "string" ? item : JSON.stringify(item)) + "\r\n\r\n").join("");
  return streamTurn({
    apiKey: "sk-test", baseUrl: "https://api.aivokey.dev", sessionId: "ses_local", model: "test",
    wire, tools: [], messages: [], systemPrompt: "Test", fetchFn: async () => new Response(body), ...extra,
  });
}
function chat(args: string, finish?: string) {
  return { choices: [{ delta: { tool_calls: [
    { index: 0, id: "id", function: { name: "write_file", arguments: args } },
  ] }, finish_reason: finish }] };
}
const call = { type: "function_call", name: "read_file", call_id: "id", arguments: '{"path":"x"}' };

describe("gateway compatibility", () => {
  it("keeps cumulative token counts even if input usage arrives at the end of messages", async () => {
    const result = await stream("messages", [
      { type: "message_start", message: { usage: { input_tokens: 0, cache_read_input_tokens: 6 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "AIVO_OK" } },
      { type: "message_delta", usage: { input_tokens: 36, output_tokens: 5, cache_creation_input_tokens: 8 } },
      { type: "message_delta", usage: { input_tokens: 36, output_tokens: 5 } },
      { type: "message_stop", usage: { cache_read_input_tokens: 0 } },
    ]);
    expect(result.usage).toEqual({ inputTokens: 36, outputTokens: 5, cacheReadTokens: 6, cacheWriteTokens: 8 });
  });
  it("retains earlier fields when chat reports only output usage at the end", async () => {
    const result = await stream("chat", [
      { choices: [{ delta: { content: "ok" } }], usage: { prompt_tokens: 70, prompt_tokens_details: { cached_tokens: 40 } } },
      { usage: { completion_tokens: 3, prompt_tokens: -1 } }, done,
    ]);
    expect(result.usage).toMatchObject({ inputTokens: 30, cacheReadTokens: 40, outputTokens: 3 });
  });
  it("recognizes text in completed responses with and without preceding deltas", async () => {
    const item = { type: "message", content: [{ type: "output_text", text: "hello" }, { type: "output_text", text: "!" }] };
    const final = { type: "response.completed", response: { output: [item] } };
    for (const data of [[final], [
      { type: "response.output_text.delta", delta: "hel" },
      { type: "response.output_text.done", text: "hello" },
      { type: "response.output_item.done", item }, final,
    ]]) {
      let printed = "";
      const result = await stream("responses", data, { onTextDelta: (s) => { printed += s; } });
      expect(result.text).toBe("hello!");
      expect(printed).toBe("hello!");
    }
  });
  it("rebuilds headers and request bodies only once for an alternate wire", async () => {
    const requests: string[] = [];
    const result = await stream("messages", [], {
      fallbackWire: "chat", fetchFn: async (url, init) => {
        requests.push(new URL(String(url)).pathname);
        expect(init?.redirect).toBe("error");
        const headers = new Headers(init?.headers);
        const payload = JSON.parse(String(init?.body));
        expect(payload.model).toBe("test");
        if (requests.length === 1) {
          expect(headers.get("x-api-key")).toBe("sk-test");
          return Response.json({ error: { code: "model_service_unavailable" } }, { status: 503 });
        }
        expect(headers.get("authorization")).toBe("Bearer sk-test");
        expect(headers.has("x-api-key")).toBe(false);
        expect(payload.messages[0].role).toBe("system");
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
      },
    });
    expect(requests).toEqual(["/v1/messages", "/v1/chat/completions"]);
    expect(result.text).toBe("ok");
  });
  it.each([
    [401, "invalid_api_key"], [403, "model_not_in_plan"], [429, "rate_limited"], [503, "no_supply"],
    [503, "auth_unavailable"], [503, "model_service_unavailable", "10"], [404, "not_found"],
  ] as const)("respects %s %s without changing wire", async (status, code, retryAfter?: string) => {
    let attempts = 0;
    await expect(stream("messages", [], {
      fallbackWire: "chat", fetchFn: async () => {
        attempts++;
        return Response.json({ error: { code } }, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} });
      },
    })).rejects.toMatchObject({ code });
    expect(attempts).toBe(1);
  });
  it("does not switch wire after a partial SSE response", async () => {
    let switched = false;
    await expect(stream("chat", [
      { choices: [{ delta: { content: "partial answer" } }] }, { error: { code: "model_service_unavailable" } },
    ], { fallbackWire: "responses", onWireFallback: () => { switched = true; } })).rejects.toThrow();
    expect(switched).toBe(false);
  });
  it("bounds error-body reads when headers arrive but the gateway stops sending data", async () => {
    let cancelled = false;
    await expect(stream("chat", [], {
      chunkIdleTimeoutMs: 50,
      fetchFn: async () => new Response(new ReadableStream({ cancel: () => { cancelled = true; } }), { status: 401 }),
    })).rejects.toMatchObject({ status: 401, code: "invalid_api_key" });
    expect(cancelled).toBe(true);
  });
});

describe("stream integrity before tool execution", () => {
  it.each(["{", "null", "[]", '"string"', "false", "3"])("rejects non-object or damaged arguments %s", async (args) => {
    await expect(stream("chat", [chat(args), done])).rejects.toMatchObject({ code: "invalid_tool_call" });
  });
  it("never returns a valid-looking partial call at EOF or at the token limit", async () => {
    await expect(stream("chat", [chat("{}")])).rejects.toMatchObject({ code: "truncated_tool_call" });
    await expect(stream("chat", [chat("{}", "length"), done])).rejects.toMatchObject({ code: "truncated_tool_call" });
    await expect(stream("responses", [{ type: "response.output_item.added", item: call }, done]))
      .rejects.toMatchObject({ code: "truncated_tool_call" });
    await expect(stream("responses", [{ type: "response.output_item.done", item: call }, { type: "response.incomplete" }]))
      .rejects.toMatchObject({ code: "truncated_tool_call" });
  });
  it("rejects the entire batch on a missing frame, duplicate IDs or empty response", async () => {
    await expect(stream("chat", [chat("{}"), '{"bad":', done])).rejects.toMatchObject({ code: "invalid_stream" });
    const duplicate = chat("{}");
    duplicate.choices[0]!.delta.tool_calls.push({ ...duplicate.choices[0]!.delta.tool_calls[0]!, index: 1 });
    await expect(stream("chat", [duplicate, done])).rejects.toMatchObject({ code: "invalid_tool_call" });
    await expect(stream("chat", [done])).rejects.toMatchObject({ code: "empty_stream" });
  });
  it("consumes complete messages-wire input, including no-delta blocks", async () => {
    const start = { type: "content_block_start", content_block: { type: "tool_use", id: "id", name: "read_file", input: { path: "x" } } };
    const stop = { type: "message_stop" };
    expect((await stream("messages", [start, stop])).toolCalls[0]?.arguments).toEqual({ path: "x" });
    await expect(stream("messages", [start, { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"broken"' } }, stop]))
      .rejects.toMatchObject({ code: "invalid_tool_call" });
  });
  it("accepts completed Responses items, deduplicates final output, and preserves call IDs across deltas", async () => {
    const result = await stream("responses", [
      { type: "response.output_item.added", item: { ...call, arguments: "" } },
      { type: "response.function_call_arguments.delta", delta: call.arguments },
      { type: "response.output_item.done", item: { type: "function_call" } },
      { type: "response.completed", response: { output: [call, { ...call, call_id: "second" }] } },
    ]);
    expect(result.toolCalls.map((t) => t.id)).toEqual(["id", "second"]);
    expect(result.toolCalls[0]?.arguments).toEqual({ path: "x" });
  });
  it("reports UTF-8 byte counts and escaped lines split over SSE frames", async () => {
    const progress: [number, number][] = [];
    const a = '{"path":"café","content":"a\\';
    const b = 'n世界"}';
    await stream("chat", [
      chat(a), { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: b } }] } }] }, done,
    ], { onToolCallProgress: (_name, bytes, lines) => progress.push([bytes, lines]) });
    expect(progress.at(-1)).toEqual([Buffer.byteLength(a + b), 2]);
  });
});
