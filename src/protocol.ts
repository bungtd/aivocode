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
  /** Local transcript metadata. Never sent as API fields. */
  turnId?: string;
  synthetic?: boolean;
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

export interface WireFallback {
  model: string;
  from: AivoWire;
  to: AivoWire;
  status: number;
}

export interface StreamTurnOptions {
  baseUrl: string;
  apiKey: string;
  sessionId: string;
  wire: AivoWire;
  fallbackWire?: AivoWire;
  onWireFallback?: (change: WireFallback) => void;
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

/** Keep progress linear in the number of streamed bytes, even for very large writes. */
class StreamingCall {
  private parts: string[] = [];
  private prefix = "";
  private tail = "";
  private lines = 1;
  private bytes = 0;
  input?: string;

  constructor(public id: string, public name: string) {}

  append(chunk: string, progress: StreamTurnOptions["onToolCallProgress"]): void {
    this.parts.push(chunk);
    if (!progress) return;
    this.bytes += Buffer.byteLength(chunk);
    const splitEscape = this.tail.endsWith("\\") && chunk.startsWith("n");
    this.lines += (chunk.match(/\\n/g)?.length ?? 0) + Number(splitEscape);
    this.tail = (this.tail + chunk).slice(-180);
    if (this.prefix.length < 512) this.prefix += chunk.slice(0, 512 - this.prefix.length);
    const path = this.prefix.match(/"path"\s*:\s*"([^"]+)"/)?.[1];
    const target = path ? `${this.name}(${path})` : this.name;
    progress(target, this.bytes, this.lines, this.tail.replace(/\\n/g, " ↵ ").replace(/\\"/g, '"'));
  }

  complete(): ToolCall {
    const raw = this.parts.length ? this.parts.join("") : this.input;
    const rawArguments = raw?.trim() ? raw : "{}";
    if (!this.name.trim() || !this.id.trim()) {
      throw createStreamError("Missing tool name or call ID.", "invalid_tool_call");
    }
    let args: unknown;
    try {
      args = JSON.parse(rawArguments);
    } catch {
      throw createStreamError("Malformed tool arguments. No tools were executed.", "invalid_tool_call");
    }
    if (typeof args !== "object" || !args || Array.isArray(args)) {
      throw createStreamError("Tool arguments must be a JSON object.", "invalid_tool_call");
    }
    return { id: this.id, name: this.name, arguments: args as Record<string, unknown>, rawArguments };
  }
}

function decodeFrame(data: string): Record<string, unknown> {
  try {
    const obj = JSON.parse(data);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch { /* reject the entire batch below */ }
  throw createStreamError("Invalid SSE data frame. No tools were executed.", "invalid_stream");
}

function completeBatch(
  calls: Map<number, StreamingCall>, text: string, finished: boolean, truncated: boolean,
): ToolCall[] {
  if (truncated || !finished) {
    throw createStreamError(
      "The response ended before completion. No tools were executed.",
      calls.size ? "truncated_tool_call" : "incomplete_stream",
    );
  }
  if (!calls.size && !text.trim()) throw createStreamError("Empty model response.", "empty_stream");
  const ids = new Set<string>();
  return [...calls.entries()].sort(([a], [b]) => a - b).map(([, entry]) => {
    if (ids.has(entry.id)) throw createStreamError("Duplicate tool call ID.", "invalid_tool_call");
    ids.add(entry.id);
    return entry.complete();
  });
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

function tokens(n: unknown): number | undefined {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** Some gateways defer input counts until message_delta. Each field is cumulative. */
function mergeMessagesUsage(usage: TurnUsageMetrics, update: unknown): void {
  if (!update || typeof update !== "object") return;
  const u = update as Record<string, unknown>;
  usage.inputTokens = Math.max(usage.inputTokens, tokens(u.input_tokens) ?? 0);
  usage.outputTokens = Math.max(usage.outputTokens, tokens(u.output_tokens) ?? 0);
  usage.cacheReadTokens = Math.max(usage.cacheReadTokens, tokens(u.cache_read_input_tokens) ?? 0);
  usage.cacheWriteTokens = Math.max(usage.cacheWriteTokens, tokens(u.cache_creation_input_tokens) ?? 0);
}

function mergeOpenAiUsage(usage: TurnUsageMetrics, u: Record<string, unknown>, chat: boolean): void {
  const details = chat ? u.prompt_tokens_details : u.input_tokens_details;
  const d = details && typeof details === "object" ? details as Record<string, unknown> : {};
  const prompt = tokens(chat ? u.prompt_tokens : u.input_tokens) ?? (usage.inputTokens + usage.cacheReadTokens);
  usage.cacheReadTokens = tokens(d.cached_tokens) ?? usage.cacheReadTokens;
  usage.cacheWriteTokens = tokens(d.cache_creation_input_tokens) ?? usage.cacheWriteTokens;
  usage.inputTokens = Math.max(0, prompt - usage.cacheReadTokens);
  usage.outputTokens = tokens(chat ? u.completion_tokens : u.output_tokens) ?? usage.outputTokens;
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
  opts.signal?.throwIfAborted();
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
      redirect: "error",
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
      const error = await parseAivoErrorResponse(res, idleTimeout, opts.signal);
      opts.signal?.throwIfAborted();
      // Only explicit HTTP refusals are eligible. Never replay a received stream,
      // an ambiguous client timeout, a quota error or a server-requested backoff.
      const alternate = opts.fallbackWire;
      const unavailable = [502, 503, 504].includes(error.status)
        && ["model_service_unavailable", "service_unavailable", "upstream_error", "bad_gateway", "unknown_error"].includes(error.code);
      const unsupported = [404, 405, 501].includes(error.status)
        && ["unsupported_endpoint", "unsupported_protocol", "method_not_allowed", "not_implemented"].includes(error.code);
      if (alternate && alternate !== opts.wire && !error.retryAfterS && (unavailable || unsupported)) {
        opts.onWireFallback?.({ from: opts.wire, to: alternate, status: error.status, model: opts.model });
        return streamTurn({ ...opts, wire: alternate, fallbackWire: undefined });
      }
      throw error;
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

    let finished = false;
    if (opts.wire === "chat") {
      const toolMap = new Map<number, StreamingCall>();
      const toolIdToIdx = new Map<string, number>();
      let truncatedByLength = false;

      for await (const data of iterateSseData(res.body, idleTimeout, () => connectAbort.abort())) {
        if (data === "[DONE]") { finished = true; break; }
        const chunk = decodeFrame(data);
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
          if (typeof choice.index === "number" && choice.index !== 0) continue;
          if (choice.finish_reason === "content_filter") {
            throw createStreamError("Model response was filtered.", "content_filter", false);
          }
          if (choice.finish_reason) finished = true;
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
                entry = new StreamingCall(`call_${idx}`, "");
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
                if (fn.arguments != null && typeof fn.arguments !== "string") {
                  throw createStreamError("Expected serialized tool arguments.", "invalid_tool_call");
                }
                if (typeof fn.arguments === "string" && fn.arguments) {
                  entry.append(fn.arguments, opts.onToolCallProgress);
                }
              }
            }
          }
        }

        if (typeof chunk.usage === "object" && chunk.usage !== null) {
          mergeOpenAiUsage(usage, chunk.usage as Record<string, unknown>, true);
        }
      }

      const toolCalls = completeBatch(toolMap, text, finished, truncatedByLength);
      return { text, reasoning, toolCalls, usage, requestId, resolvedModel };
    }

    if (opts.wire === "messages") {
      const blockTools = new Map<number, StreamingCall>();
      let truncatedByMaxTokens = false;

      for await (const data of iterateSseData(res.body, idleTimeout, () => connectAbort.abort())) {
        if (data === "[DONE]") { finished = true; break; }
        const event = decodeFrame(data);
        const type = event.type;
        if (type === "message_stop") finished = true;
        if (type === "error") {
          const { message, code } = extractStreamErrorMessage(
            event,
            "Upstream messages stream returned an error event",
          );
          throw createStreamError(message, code);
        }
        if (type === "message_start" && typeof event.message === "object" && event.message !== null) {
          const msg = event.message as Record<string, unknown>;
          mergeMessagesUsage(usage, msg.usage);
        } else if (type === "content_block_start") {
          const idx = typeof event.index === "number" ? event.index : 0;
          const cb =
            typeof event.content_block === "object" && event.content_block !== null
              ? (event.content_block as Record<string, unknown>)
              : {};
          if (cb.type === "tool_use") {
            const id = typeof cb.id === "string" ? cb.id : `toolu_${idx}`;
            const name = typeof cb.name === "string" ? cb.name : "";
            const entry = new StreamingCall(id, name);
            if (cb.input !== undefined) entry.input = JSON.stringify(cb.input);
            blockTools.set(idx, entry);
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
            if (!entry) throw createStreamError("Missing tool block.", "invalid_tool_call");
            entry.append(delta.partial_json, opts.onToolCallProgress);
          }
        } else if (type === "message_delta") {
          const delta =
            typeof event.delta === "object" && event.delta !== null
              ? (event.delta as Record<string, unknown>)
              : {};
          if (delta.stop_reason) finished = true;
          if (delta.stop_reason === "max_tokens") {
            truncatedByMaxTokens = true;
          }
          mergeMessagesUsage(usage, event.usage);
        } else if (type === "message_stop") {
          mergeMessagesUsage(usage, event.usage);
        }
      }

      const toolCalls = completeBatch(blockTools, text, finished, truncatedByMaxTokens);
      return { text, reasoning, toolCalls, usage, requestId, resolvedModel };
    }

    // wire === "responses"
    const calls = new Map<number, StreamingCall>();
    const pending = new Set<number>();
    const parts = new Map<string, string>();
    const acceptText = (index: number, part: number, content: string, final: boolean) => {
      const key = `${index}:${part}`;
      const previous = parts.get(key) ?? "";
      if (final && !content.startsWith(previous)) {
        throw createStreamError("Conflicting response text for the same content block.", "invalid_stream", false);
      }
      const delta = final ? content.slice(previous.length) : content;
      if (!delta) return;
      parts.set(key, previous + delta);
      text += delta;
      opts.onTextDelta?.(delta);
    };
    let responseIncomplete = false;
    const recordItem = (idx: number, item: Record<string, unknown>, done: boolean) => {
      if (done && item.type === "message" && Array.isArray(item.content)) {
        for (const [i, part] of item.content.entries()) {
          if (part?.type === "output_text" && typeof part.text === "string") acceptText(idx, i, part.text, true);
        }
      }
      if (item.type !== "function_call") return;
      const entry = calls.get(idx) ?? new StreamingCall("", "");
      const id = item.call_id ?? (entry.id || item.id);
      entry.id = typeof id === "string" ? id : `fc_${idx}`;
      if (typeof item.name === "string" && item.name) entry.name = item.name;
      if (typeof item.arguments === "string" && item.arguments) {
        // The completed item may contain authoritative arguments without any deltas.
        if (done) {
          const complete = new StreamingCall(entry.id, entry.name);
          complete.input = item.arguments;
          calls.set(idx, complete);
        } else {
          entry.input = item.arguments;
          calls.set(idx, entry);
        }
      } else calls.set(idx, entry);
      if (done) {
        if (pending.has(idx) || !finished) opts.onToolCallStart?.(entry.id, entry.name);
        pending.delete(idx);
      } else pending.add(idx);
    };

    for await (const data of iterateSseData(res.body, idleTimeout, () => connectAbort.abort())) {
      if (data === "[DONE]") { finished = true; break; }
      const event = decodeFrame(data);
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
      } else if (type === "response.output_text.delta" || type === "response.output_text.done") {
        const done = type === "response.output_text.done";
        const content = done ? event.text : event.delta;
        if (typeof content === "string") acceptText(
          typeof event.output_index === "number" ? event.output_index : 0,
          typeof event.content_index === "number" ? event.content_index : 0, content, done,
        );
      } else if (
        type === "response.output_item.added" &&
        typeof event.item === "object" &&
        event.item !== null
      ) {
        const idx = typeof event.output_index === "number" ? event.output_index : 0;
        recordItem(idx, event.item as Record<string, unknown>, false);
      } else if (type === "response.function_call_arguments.delta" && typeof event.delta === "string") {
        const idx = typeof event.output_index === "number" ? event.output_index : 0;
        const entry = calls.get(idx) ?? new StreamingCall("", "");
        calls.set(idx, entry);
        pending.add(idx);
        entry.append(event.delta, opts.onToolCallProgress);
      } else if (type === "response.function_call_arguments.done" && typeof event.arguments === "string") {
        const idx = typeof event.output_index === "number" ? event.output_index : 0;
        recordItem(idx, { ...event, type: "function_call" }, false);
      } else if (type === "response.output_item.done" && typeof event.item === "object" && event.item) {
        const idx = typeof event.output_index === "number" ? event.output_index : 0;
        recordItem(idx, event.item as Record<string, unknown>, true);
      } else if (
        type === "response.completed" &&
        typeof event.response === "object" &&
        event.response !== null
      ) {
        const resp = event.response as Record<string, unknown>;
        if (resp.status === "incomplete" || resp.status === "failed") responseIncomplete = true;
        if (Array.isArray(resp.output)) {
          for (const [idx, item] of resp.output.entries()) {
            if (item && typeof item === "object" && (!calls.has(idx) || pending.has(idx))) {
              recordItem(idx, item, true);
            }
          }
        }
        finished = true;
        const u =
          typeof resp.usage === "object" && resp.usage !== null
            ? (resp.usage as Record<string, unknown>)
            : {};
        mergeOpenAiUsage(usage, u, false);
      }
    }

    const toolCalls = completeBatch(calls, text, finished, responseIncomplete || pending.size > 0);
    return { text, reasoning, toolCalls, usage, requestId, resolvedModel };
  } finally {
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}
