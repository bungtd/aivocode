import { endpointUrl, type AivoWire, type ReasoningEffort } from "./config.js";
import { clientHeaders } from "./client-identity.js";
import type { TurnUsageMetrics } from "./aivokey-client.js";
import { AivoApiError, parseAivoErrorResponse } from "./errors.js";
import { buildMultimodalContentForWire, type ImageAttachment } from "./vision.js";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments: string;
}

export interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  images?: ImageAttachment[];
  reasoning?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Optional hints (also used by plugin tools to allow plan/read-only execution). */
  annotations?: { readOnlyHint?: boolean };
}

export interface StreamTurnOptions {
  baseUrl: string;
  apiKey: string;
  sessionId: string;
  wire: AivoWire;
  model: string;
  systemPrompt: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  reasoningEffort?: ReasoningEffort;
  maxTokens?: number;
  webSearch?: boolean;
  connectTimeoutMs?: number;
  chunkIdleTimeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onToolCallStart?: (id: string, name: string) => void;
  onToolCallProgress?: (name: string, bytes: number, lines: number, preview: string) => void;
}

export interface StreamTurnResult {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  usage: TurnUsageMetrics;
  requestId: string | null;
  resolvedModel: string | null;
}

function safeParseJsonObj(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function isValidJsonObjectString(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * Builds a retryable error for failures that arrive inside an already-open HTTP 200 stream.
 * Upstreams commonly report overload/rate-limit conditions as SSE error events instead of
 * a non-2xx status, so ignoring them used to look like a successful empty answer.
 */
function createStreamError(
  message: string,
  code: string = "upstream_stream_error",
  retryable: boolean = true,
): AivoApiError {
  return new AivoApiError({
    status: 502,
    code,
    type: "upstream_error",
    message,
    requestId: null,
    resetAt: null,
    retryAfterS: retryable ? 2 : null,
    recoveryAction: retryable ? "wait_and_retry" : "fail_fast",
  });
}

function extractStreamErrorMessage(payload: unknown, fallback: string): { message: string; code: string } {
  if (typeof payload !== "object" || payload === null) {
    return { message: fallback, code: "upstream_stream_error" };
  }
  const obj = payload as Record<string, unknown>;
  const nested =
    typeof obj.error === "object" && obj.error !== null
      ? (obj.error as Record<string, unknown>)
      : obj;
  const message =
    typeof nested.message === "string" && nested.message.trim()
      ? nested.message
      : typeof obj.message === "string" && obj.message.trim()
        ? obj.message
        : fallback;
  const code =
    typeof nested.code === "string" && nested.code.trim()
      ? nested.code
      : typeof nested.type === "string" && nested.type.trim()
        ? nested.type
        : "upstream_stream_error";
  return { message, code };
}

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
  if (!timeoutMs || timeoutMs <= 0) {
    return reader.read();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readPromise = reader.read();
  // Prevent an unhandled rejection if the idle timeout rejects first and reader.read() rejects after abort.
  readPromise.catch(() => {});
  try {
    return await Promise.race([
      readPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(
            new AivoApiError({
              status: 504,
              code: "stream_stalled",
              type: "upstream_error",
              message: `Upstream SSE stream stalled (${timeoutMs}ms idle timeout)`,
              requestId: null,
              resetAt: null,
              retryAfterS: 1,
              recoveryAction: "wait_and_retry",
            }),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isCompleteSseJsonOrDone(payload: string): boolean {
  if (payload === "[DONE]") return true;
  const trimmed = payload.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

async function* iterateSseData(
  stream: ReadableStream<Uint8Array>,
  chunkIdleTimeoutMs: number = 90_000,
  onTimeoutAbort?: () => void,
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  let lastDataAt = Date.now();

  const flushDataLines = (): string | null => {
    if (dataLines.length === 0) return null;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload) return null;
    lastDataAt = Date.now();
    return payload;
  };

  try {
    while (true) {
      const elapsedSinceData = Date.now() - lastDataAt;
      const waitBudget =
        chunkIdleTimeoutMs > 0 ? Math.max(20, chunkIdleTimeoutMs - elapsedSinceData) : 0;
      const { value, done } = await readWithIdleTimeout(reader, waitBudget, onTimeoutAbort);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      let yieldedData = false;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
        buffer = buffer.slice(newlineIdx + 1);
        if (line === "") {
          const payload = flushDataLines();
          if (payload) {
            yieldedData = true;
            yield payload;
          }
          continue;
        }
        if (line.startsWith(":")) {
          // SSE comment / keepalive
          continue;
        }
        if (line.startsWith("data:")) {
          const chunk = line.slice(5).replace(/^ /, "");
          if (dataLines.length > 0 && isCompleteSseJsonOrDone(dataLines.join("\n"))) {
            const payload = flushDataLines();
            if (payload) {
              yieldedData = true;
              yield payload;
            }
          }
          dataLines.push(chunk);
          // Emit immediately when this single-line data frame is already complete JSON or [DONE]
          // so streaming tokens have zero extra latency even when servers omit blank delimiters.
          if (isCompleteSseJsonOrDone(dataLines.join("\n"))) {
            const payload = flushDataLines();
            if (payload) {
              yieldedData = true;
              yield payload;
            }
          }
          continue;
        }
        if (line.startsWith("event:")) {
          const payload = flushDataLines();
          if (payload) {
            yieldedData = true;
            yield payload;
          }
        }
      }
      if (!yieldedData && chunkIdleTimeoutMs > 0 && Date.now() - lastDataAt >= chunkIdleTimeoutMs) {
        onTimeoutAbort?.();
        throw new AivoApiError({
          status: 504,
          code: "stream_stalled",
          type: "upstream_error",
          message: `Upstream SSE stream stalled without data events (${chunkIdleTimeoutMs}ms)`,
          requestId: null,
          resetAt: null,
          retryAfterS: 1,
          recoveryAction: "wait_and_retry",
        });
      }
    }
    // Flush trailing multibyte UTF-8 bytes from the decoder.
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        const line = rawLine.replace(/\r$/, "");
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
        }
      }
    }
    const tail = flushDataLines();
    if (tail) yield tail;
  } finally {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      /* ignore cancel error */
    }
    try {
      reader.releaseLock();
    } catch {
      /* ignore lock error */
    }
  }
}

function stickyHeaders(apiKey: string, sessionId: string, wire: AivoWire): Record<string, string> {
  const base: Record<string, string> = {
    ...clientHeaders(),
    "content-type": "application/json",
    accept: "text/event-stream",
    "x-opencode-session": sessionId,
    "x-opencode-session-id": sessionId,
    "x-session-id": sessionId,
    "x-claude-code-session-id": sessionId,
  };
  if (wire === "messages") {
    base["x-api-key"] = apiKey;
    base["anthropic-version"] = "2023-06-01";
  } else {
    base.authorization = `Bearer ${apiKey}`;
  }
  return base;
}

function buildChatCompletionsBody(opts: StreamTurnOptions): Record<string, unknown> {
  const apiMessages: Array<Record<string, unknown>> = [
    { role: "system", content: opts.systemPrompt },
  ];

  for (const m of opts.messages) {
    if (m.role === "user") {
      if (m.images && m.images.length > 0) {
        apiMessages.push({
          role: "user",
          content: buildMultimodalContentForWire(m.content, m.images, "chat"),
        });
      } else {
        apiMessages.push({ role: "user", content: m.content });
      }
    } else if (m.role === "assistant") {
      const msg: Record<string, unknown> = {
        role: "assistant",
        content: m.content || "",
      };
      if (m.reasoning) {
        msg.reasoning_content = m.reasoning;
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.rawArguments || JSON.stringify(tc.arguments),
          },
        }));
      }
      apiMessages.push(msg);
    } else if (m.role === "tool") {
      apiMessages.push({
        role: "tool",
        tool_call_id: m.toolCallId ?? "call_0",
        content: m.content,
      });
    }
  }

  const body: Record<string, unknown> = {
    model: opts.model,
    messages: apiMessages,
    stream: true,
    stream_options: { include_usage: true },
    prompt_cache_key: opts.sessionId,
    session_id: opts.sessionId,
  };

  if (opts.maxTokens && opts.maxTokens > 0) {
    body.max_tokens = opts.maxTokens;
  }

  if (opts.tools.length > 0) {
    body.tools = opts.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  if (opts.reasoningEffort && opts.reasoningEffort !== "off") {
    body.reasoning_effort = opts.reasoningEffort;
    body.reasoning = { effort: opts.reasoningEffort };
  }

  return body;
}

function buildAnthropicMessagesBody(opts: StreamTurnOptions): Record<string, unknown> {
  const anthropicMessages: Array<Record<string, unknown>> = [];

  for (const m of opts.messages) {
    if (m.role === "user") {
      const blocks =
        m.images && m.images.length > 0
          ? buildMultimodalContentForWire(m.content, m.images, "messages")
          : m.content
            ? [{ type: "text", text: m.content }]
            : [{ type: "text", text: " " }];
      const filteredBlocks = blocks.filter(
        (b) => !(b.type === "text" && typeof b.text === "string" && b.text.length === 0),
      );
      const finalBlocks =
        filteredBlocks.length > 0 ? filteredBlocks : [{ type: "text", text: " " }];
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as Array<Record<string, unknown>>).push(...finalBlocks);
      } else {
        anthropicMessages.push({
          role: "user",
          content: finalBlocks,
        });
      }
    } else if (m.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content && m.content.length > 0) {
        blocks.push({ type: "text", text: m.content });
      }
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: tc.arguments,
          });
        }
      }
      if (blocks.length > 0) {
        const prev = anthropicMessages[anthropicMessages.length - 1];
        if (prev && prev.role === "assistant" && Array.isArray(prev.content)) {
          (prev.content as Array<Record<string, unknown>>).push(...blocks);
        } else {
          anthropicMessages.push({ role: "assistant", content: blocks });
        }
      }
    } else if (m.role === "tool") {
      const last = anthropicMessages[anthropicMessages.length - 1];
      const toolResultBlock = {
        type: "tool_result",
        tool_use_id: m.toolCallId ?? "toolu_0",
        content: m.content,
        ...(m.isError ? { is_error: true } : {}),
      };
      if (last && last.role === "user" && Array.isArray(last.content)) {
        (last.content as Array<Record<string, unknown>>).push(toolResultBlock);
      } else {
        anthropicMessages.push({
          role: "user",
          content: [toolResultBlock],
        });
      }
    }
  }

  if (anthropicMessages.length > 0) {
    const lastMsg = anthropicMessages[anthropicMessages.length - 1]!;
    if (Array.isArray(lastMsg.content) && lastMsg.content.length > 0) {
      const lastBlock = lastMsg.content[lastMsg.content.length - 1] as Record<string, unknown>;
      lastBlock.cache_control = { type: "ephemeral" };
    }
  }

  // Note: We strictly use client-side web_search and web_fetch tools, never AivoKey server-side web_search_20250305
  const tools: Array<Record<string, unknown>> = opts.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));

  const body: Record<string, unknown> = {
    model: opts.model,
    max_tokens: opts.maxTokens ?? 8192,
    system: [
      {
        type: "text",
        text: opts.systemPrompt,
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: anthropicMessages,
    stream: true,
    session_id: opts.sessionId,
  };

  if (tools.length > 0) {
    body.tools = tools;
  }

  if (opts.reasoningEffort && opts.reasoningEffort !== "off") {
    body.reasoning = { effort: opts.reasoningEffort };
  }

  return body;
}

function buildResponsesBody(opts: StreamTurnOptions): Record<string, unknown> {
  const input: Array<Record<string, unknown>> = [];

  for (const m of opts.messages) {
    if (m.role === "user") {
      if (m.images && m.images.length > 0) {
        input.push({
          role: "user",
          content: buildMultimodalContentForWire(m.content, m.images, "responses"),
        });
      } else {
        input.push({ role: "user", content: m.content });
      }
    } else if (m.role === "assistant") {
      if (m.content) {
        input.push({ role: "assistant", content: m.content });
      }
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.name,
            arguments: tc.rawArguments || JSON.stringify(tc.arguments),
          });
        }
      }
    } else if (m.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: m.toolCallId ?? "fc_0",
        output: m.content,
      });
    }
  }

  // Client-side tools only; never inject server-side { type: "web_search" }
  const tools: Array<Record<string, unknown>> = opts.tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));

  const body: Record<string, unknown> = {
    model: opts.model,
    instructions: opts.systemPrompt,
    input,
    stream: true,
    prompt_cache_key: opts.sessionId,
    session_id: opts.sessionId,
  };

  if (opts.maxTokens && opts.maxTokens > 0) {
    body.max_output_tokens = opts.maxTokens;
  }
  if (tools.length > 0) {
    body.tools = tools;
  }
  if (opts.reasoningEffort && opts.reasoningEffort !== "off") {
    body.reasoning = { effort: opts.reasoningEffort };
  }

  return body;
}

export async function streamTurn(opts: StreamTurnOptions): Promise<StreamTurnResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const url = endpointUrl(opts.baseUrl, opts.wire);
  const headers = stickyHeaders(opts.apiKey, opts.sessionId, opts.wire);

  const body =
    opts.wire === "messages"
      ? buildAnthropicMessagesBody(opts)
      : opts.wire === "responses"
        ? buildResponsesBody(opts)
        : buildChatCompletionsBody(opts);

  const connectTimeout = opts.connectTimeoutMs ?? opts.chunkIdleTimeoutMs ?? 180_000;
  const idleTimeout = opts.chunkIdleTimeoutMs ?? 90_000;
  const connectAbort = new AbortController();
  const onParentAbort = () => connectAbort.abort(opts.signal?.reason);
  if (opts.signal?.aborted) {
    connectAbort.abort(opts.signal.reason);
  } else {
    opts.signal?.addEventListener("abort", onParentAbort, { once: true });
  }

  try {
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let res: Response;
    const fetchPromise = fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: connectAbort.signal,
    });
    // Avoid unhandled rejection if connectTimeout rejects the race first.
    fetchPromise.catch(() => {});
    try {
      res = await Promise.race([
        fetchPromise,
        new Promise<never>((_, reject) => {
          if (connectTimeout > 0) {
            connectTimer = setTimeout(() => {
              connectAbort.abort();
              reject(
                new AivoApiError({
                  status: 504,
                  code: "stream_stalled",
                  type: "upstream_error",
                  message: `Upstream connection timed out before response headers (${connectTimeout}ms)`,
                  requestId: null,
                  resetAt: null,
                  retryAfterS: 1,
                  recoveryAction: "wait_and_retry",
                }),
              );
            }, connectTimeout);
          }
        }),
      ]);
    } finally {
      if (connectTimer) clearTimeout(connectTimer);
    }

    if (!res.ok) {
      throw await parseAivoErrorResponse(res);
    }

    const requestId = res.headers.get("x-air-request-id");
    const resolvedModel = res.headers.get("x-air-model");

    if (!res.body) {
      throw createStreamError(
        "Upstream returned HTTP 200 but no response body for the streaming request",
        "empty_stream",
      );
    }

    let text = "";
    let reasoning = "";
    const usage: TurnUsageMetrics = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    if (opts.wire === "chat") {
      const toolMap = new Map<number, { id: string; name: string; args: string }>();
      const toolIdToIdx = new Map<string, number>();
      let truncatedByLength = false;

      for await (const data of iterateSseData(res.body, idleTimeout, () => connectAbort.abort())) {
        if (data === "[DONE]") break;
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(data) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (chunk.error !== undefined || chunk.type === "error") {
          const { message, code } = extractStreamErrorMessage(
            chunk.error ?? chunk,
            "Upstream chat stream returned an error event",
          );
          throw createStreamError(message, code);
        }

        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
        for (const ch of choices) {
          const choice = typeof ch === "object" && ch !== null ? (ch as Record<string, unknown>) : {};
          if (choice.finish_reason === "error") {
            throw createStreamError("Upstream chat completion finished with finish_reason=error");
          }
          if (choice.finish_reason === "length") {
            truncatedByLength = true;
          }
          const delta = choice.delta as Record<string, unknown> | undefined;
          if (!delta) continue;

          const rDelta =
            typeof delta.reasoning_content === "string"
              ? delta.reasoning_content
              : typeof delta.reasoning === "string"
                ? delta.reasoning
                : "";
          if (rDelta) {
            reasoning += rDelta;
            opts.onReasoningDelta?.(rDelta);
          }

          if (typeof delta.content === "string" && delta.content) {
            text += delta.content;
            opts.onTextDelta?.(delta.content);
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const rawTc of delta.tool_calls) {
              if (typeof rawTc !== "object" || rawTc === null) continue;
              const tc = rawTc as Record<string, unknown>;
              let idx: number;
              if (typeof tc.index === "number") {
                idx = tc.index;
              } else if (typeof tc.id === "string" && tc.id && toolIdToIdx.has(tc.id)) {
                idx = toolIdToIdx.get(tc.id)!;
              } else if (typeof tc.id === "string" && tc.id) {
                idx = toolMap.size;
                toolIdToIdx.set(tc.id, idx);
              } else {
                idx = Math.max(0, toolMap.size - 1);
              }
              let entry = toolMap.get(idx);
              if (!entry) {
                entry = { id: `call_${idx}`, name: "", args: "" };
                toolMap.set(idx, entry);
              }
              if (typeof tc.id === "string" && tc.id) {
                entry.id = tc.id;
                toolIdToIdx.set(tc.id, idx);
              }
              const fn =
                typeof tc.function === "object" && tc.function !== null
                  ? (tc.function as Record<string, unknown>)
                  : undefined;
              if (fn) {
                if (typeof fn.name === "string" && fn.name) {
                  entry.name += fn.name;
                  opts.onToolCallStart?.(entry.id, entry.name);
                }
                if (typeof fn.arguments === "string" && fn.arguments) {
                  entry.args += fn.arguments;
                  if (opts.onToolCallProgress) {
                    const lines = (entry.args.match(/\\n/g)?.length ?? 0) + 1;
                    const pathMatch = entry.args.match(/"path"\s*:\s*"([^"]+)"/);
                    const target = pathMatch?.[1] ? `${entry.name}(${pathMatch[1]})` : entry.name;
                    const tail = entry.args
                      .slice(-180)
                      .replace(/\\n/g, " ↵ ")
                      .replace(/\\"/g, '"');
                    opts.onToolCallProgress(target, entry.args.length, lines, tail);
                  }
                }
              }
            }
          }
        }

        if (typeof chunk.usage === "object" && chunk.usage !== null) {
          const u = chunk.usage as Record<string, unknown>;
          const promptTokens = typeof u.prompt_tokens === "number" ? u.prompt_tokens : 0;
          const completionTokens = typeof u.completion_tokens === "number" ? u.completion_tokens : 0;
          const details =
            typeof u.prompt_tokens_details === "object" && u.prompt_tokens_details !== null
              ? (u.prompt_tokens_details as Record<string, unknown>)
              : {};
          const cached = typeof details.cached_tokens === "number" ? details.cached_tokens : 0;
          const cacheWrite =
            typeof details.cache_creation_input_tokens === "number"
              ? details.cache_creation_input_tokens
              : 0;
          usage.cacheReadTokens = cached;
          usage.cacheWriteTokens = cacheWrite;
          usage.inputTokens = Math.max(0, promptTokens - cached);
          usage.outputTokens = completionTokens;
        }
      }

      const orderedEntries = [...toolMap.entries()].sort((a, b) => a[0] - b[0]);
      if (
        truncatedByLength &&
        orderedEntries.some(([, v]) => v.name.length > 0 && !isValidJsonObjectString(v.args))
      ) {
        throw createStreamError(
          "Tool call arguments were truncated because the model hit the output token limit (finish_reason=length).",
          "truncated_tool_call",
          true,
        );
      }

      const toolCalls: ToolCall[] = orderedEntries
        .map(([, v]) => ({
          id: v.id,
          name: v.name,
          arguments: safeParseJsonObj(v.args),
          rawArguments: v.args || "{}",
        }))
        .filter((tc) => tc.name.length > 0);

      return { text, reasoning, toolCalls, usage, requestId, resolvedModel };
    }

    if (opts.wire === "messages") {
      const blockTools = new Map<number, { id: string; name: string; args: string }>();
      let truncatedByMaxTokens = false;

      for await (const data of iterateSseData(res.body, idleTimeout, () => connectAbort.abort())) {
        if (data === "[DONE]") break;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(data) as Record<string, unknown>;
        } catch {
          continue;
        }

        const type = event.type;
        if (type === "error") {
          const { message, code } = extractStreamErrorMessage(
            event,
            "Upstream messages stream returned an error event",
          );
          throw createStreamError(message, code);
        }
        if (type === "message_start" && typeof event.message === "object" && event.message !== null) {
          const msg = event.message as Record<string, unknown>;
          const u =
            typeof msg.usage === "object" && msg.usage !== null
              ? (msg.usage as Record<string, unknown>)
              : {};
          if (typeof u.input_tokens === "number") usage.inputTokens = u.input_tokens;
          if (typeof u.cache_read_input_tokens === "number") {
            usage.cacheReadTokens = u.cache_read_input_tokens;
          }
          if (typeof u.cache_creation_input_tokens === "number") {
            usage.cacheWriteTokens = u.cache_creation_input_tokens;
          }
        } else if (type === "content_block_start") {
          const idx = typeof event.index === "number" ? event.index : 0;
          const cb =
            typeof event.content_block === "object" && event.content_block !== null
              ? (event.content_block as Record<string, unknown>)
              : {};
          if (cb.type === "tool_use") {
            const id = typeof cb.id === "string" ? cb.id : `toolu_${idx}`;
            const name = typeof cb.name === "string" ? cb.name : "";
            blockTools.set(idx, { id, name, args: "" });
            if (name) opts.onToolCallStart?.(id, name);
          }
        } else if (type === "content_block_delta") {
          const idx = typeof event.index === "number" ? event.index : 0;
          const delta =
            typeof event.delta === "object" && event.delta !== null
              ? (event.delta as Record<string, unknown>)
              : {};
          if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
            reasoning += delta.thinking;
            opts.onReasoningDelta?.(delta.thinking);
          } else if (delta.type === "text_delta" && typeof delta.text === "string") {
            text += delta.text;
            opts.onTextDelta?.(delta.text);
          } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
            const entry = blockTools.get(idx);
            if (entry) {
              entry.args += delta.partial_json;
              if (opts.onToolCallProgress) {
                const lines = (entry.args.match(/\\n/g)?.length ?? 0) + 1;
                const pathMatch = entry.args.match(/"path"\s*:\s*"([^"]+)"/);
                const target = pathMatch?.[1] ? `${entry.name}(${pathMatch[1]})` : entry.name;
                const tail = entry.args
                  .slice(-180)
                  .replace(/\\n/g, " ↵ ")
                  .replace(/\\"/g, '"');
                opts.onToolCallProgress(target, entry.args.length, lines, tail);
              }
            }
          }
        } else if (type === "message_delta") {
          const delta =
            typeof event.delta === "object" && event.delta !== null
              ? (event.delta as Record<string, unknown>)
              : {};
          if (delta.stop_reason === "max_tokens") {
            truncatedByMaxTokens = true;
          }
          const u =
            typeof event.usage === "object" && event.usage !== null
              ? (event.usage as Record<string, unknown>)
              : {};
          if (typeof u.output_tokens === "number") usage.outputTokens = u.output_tokens;
        }
      }

      const orderedBlocks = [...blockTools.entries()].sort((a, b) => a[0] - b[0]);
      if (
        truncatedByMaxTokens &&
        orderedBlocks.some(([, v]) => v.name.length > 0 && !isValidJsonObjectString(v.args))
      ) {
        throw createStreamError(
          "Tool call arguments were truncated because the model hit max_tokens.",
          "truncated_tool_call",
          true,
        );
      }

      const toolCalls: ToolCall[] = orderedBlocks
        .map(([, v]) => ({
          id: v.id,
          name: v.name,
          arguments: safeParseJsonObj(v.args),
          rawArguments: v.args || "{}",
        }))
        .filter((tc) => tc.name.length > 0);

      return { text, reasoning, toolCalls, usage, requestId, resolvedModel };
    }

    // wire === "responses"
    const toolCalls: ToolCall[] = [];
    const respToolStreams = new Map<number, { name: string; args: string }>();
    let responseIncomplete = false;

    for await (const data of iterateSseData(res.body, idleTimeout, () => connectAbort.abort())) {
      if (data === "[DONE]") break;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const type = event.type;
      if (type === "error" || type === "response.failed") {
        const { message, code } = extractStreamErrorMessage(
          event.error ?? (typeof event.response === "object" ? event.response : event),
          "Upstream responses stream returned an error event",
        );
        throw createStreamError(message, code);
      }
      if (type === "response.incomplete") {
        responseIncomplete = true;
      }
      if (
        (type === "response.reasoning_summary_text.delta" || type === "response.reasoning.delta") &&
        typeof event.delta === "string"
      ) {
        reasoning += event.delta;
        opts.onReasoningDelta?.(event.delta);
      } else if (type === "response.output_text.delta" && typeof event.delta === "string") {
        text += event.delta;
        opts.onTextDelta?.(event.delta);
      } else if (
        type === "response.output_item.added" &&
        typeof event.item === "object" &&
        event.item !== null
      ) {
        const idx = typeof event.output_index === "number" ? event.output_index : 0;
        const item = event.item as Record<string, unknown>;
        if (item.type === "function_call" && typeof item.name === "string") {
          respToolStreams.set(idx, { name: item.name, args: "" });
        }
      } else if (
        type === "response.function_call_arguments.delta" &&
        typeof event.delta === "string"
      ) {
        const idx = typeof event.output_index === "number" ? event.output_index : 0;
        let entry = respToolStreams.get(idx);
        if (!entry) {
          entry = { name: "tool", args: "" };
          respToolStreams.set(idx, entry);
        }
        entry.args += event.delta;
        if (opts.onToolCallProgress) {
          const lines = (entry.args.match(/\\n/g)?.length ?? 0) + 1;
          const pathMatch = entry.args.match(/"path"\s*:\s*"([^"]+)"/);
          const target = pathMatch?.[1] ? `${entry.name}(${pathMatch[1]})` : entry.name;
          const tail = entry.args.slice(-180).replace(/\\n/g, " ↵ ").replace(/\\"/g, '"');
          opts.onToolCallProgress(target, entry.args.length, lines, tail);
        }
      } else if (
        type === "response.output_item.done" &&
        typeof event.item === "object" &&
        event.item !== null
      ) {
        const idx = typeof event.output_index === "number" ? event.output_index : 0;
        const item = event.item as Record<string, unknown>;
        if (item.type === "function_call") {
          const id =
            typeof item.call_id === "string"
              ? item.call_id
              : typeof item.id === "string"
                ? item.id
                : `fc_${toolCalls.length}`;
          const streamed = respToolStreams.get(idx);
          const name = typeof item.name === "string" && item.name ? item.name : (streamed?.name ?? "");
          const rawArgs =
            typeof item.arguments === "string" && item.arguments.length > 0
              ? item.arguments
              : streamed?.args || "{}";
          if (name) {
            opts.onToolCallStart?.(id, name);
            toolCalls.push({
              id,
              name,
              arguments: safeParseJsonObj(rawArgs),
              rawArguments: rawArgs,
            });
          }
        }
      } else if (
        type === "response.completed" &&
        typeof event.response === "object" &&
        event.response !== null
      ) {
        const resp = event.response as Record<string, unknown>;
        const u =
          typeof resp.usage === "object" && resp.usage !== null
            ? (resp.usage as Record<string, unknown>)
            : {};
        const inputTokens = typeof u.input_tokens === "number" ? u.input_tokens : 0;
        const outputTokens = typeof u.output_tokens === "number" ? u.output_tokens : 0;
        const details =
          typeof u.input_tokens_details === "object" && u.input_tokens_details !== null
            ? (u.input_tokens_details as Record<string, unknown>)
            : {};
        const cached = typeof details.cached_tokens === "number" ? details.cached_tokens : 0;
        usage.cacheReadTokens = cached;
        usage.inputTokens = Math.max(0, inputTokens - cached);
        usage.outputTokens = outputTokens;
      }
    }

    if (
      responseIncomplete &&
      toolCalls.some((tc) => !isValidJsonObjectString(tc.rawArguments))
    ) {
      throw createStreamError(
        "Tool call arguments were truncated because the upstream response ended incomplete.",
        "truncated_tool_call",
        true,
      );
    }

    return { text, reasoning, toolCalls, usage, requestId, resolvedModel };
  } finally {
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}
