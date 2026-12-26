/**
 * Agent Client Protocol (ACP) server.
 *
 * Implements the ACP v1 JSON-RPC subset that code editors (Zed, Neovim, VS Code
 * bridges, ...) need to drive AivoCode: initialize, session/new, session/load,
 * session/prompt, session/cancel and optional session/set_mode.
 *
 * Transport: newline-delimited JSON on stdin/stdout (the ACP stdio transport).
 * Diagnostics go to stderr so stdout stays a clean protocol stream.
 *
 * Spec: https://agentclientprotocol.com/protocol/overview
 */
import { createInterface } from "node:readline";
import { isAbsolute, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { AivoAgent } from "./agent.js";
import type { AivoConfig, McpServerConfig, PermissionMode } from "./config.js";
import type { AivoModelInfo } from "./aivokey-client.js";
import type { SessionStore } from "./session.js";
import { sameWorkspace } from "./path-utils.js";
import type {
  HostCapabilitiesBridge,
  HostTerminalResult,
  ToolExecutionResult,
} from "./tools/index.js";
import { toolDiffs } from "./tools/specs.js";
import { detectImageMagic, type ImageAttachment } from "./vision.js";
import { AIVO_CLIENT_VERSION } from "./client-identity.js";

const ACP_PROTOCOL_VERSION = 1;

type JsonRpcId = string | number;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface AcpContentBlock {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  resource?: { uri?: string; mimeType?: string; text?: string };
}

interface AcpPromptParams {
  sessionId?: string;
  prompt?: AcpContentBlock[];
}

interface AcpSessionNewParams {
  cwd?: string;
  mcpServers?: unknown[];
  additionalDirectories?: string[];
}

interface AcpSessionState {
  id: string;
  agent: AivoAgent;
  cwd: string;
  abort: AbortController | null;
  cancelRequested: boolean;
  toolCalls: Map<string, { title: string; kind: string; name: string }>;
  pendingToolCallIds: Array<{ id: string; name: string }>;
  messageSeq: number;
  promptSeq: number;
}

export interface AcpServerOptions {
  config: AivoConfig;
  catalog?: AivoModelInfo[];
  sessionStore: SessionStore;
  fetchFn?: typeof fetch;
  writeErr?: (text: string) => void;
  input?: Readable;
  output?: Writable;
}

interface AcpClientCapabilities {
  fs?: { readTextFile?: boolean; writeTextFile?: boolean };
  terminal?: boolean;
  session?: { notices?: unknown; compaction?: unknown };
}

const ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  authRequired: -32000,
  unknownSession: -32002,
} as const;

/** Maps AivoCode tools to the coarse ACP tool kinds editors use for icons/UX. */
function toolKind(name: string): string {
  if (name === "read_file" || name === "vision_analyze" || name === "lsp_diagnostics") return "read";
  if (name === "grep_search" || name === "glob_files" || name === "code_search" || name === "web_search") {
    return "search";
  }
  if (name === "web_fetch") return "fetch";
  if (name === "write_file" || name === "edit_file" || name === "apply_patch") return "edit";
  if (name === "run_shell") return "execute";
  if (name === "todo_write" || name === "memory_remember" || name === "skill_create") return "other";
  if (name === "subagent" || name === "team_workflow") return "think";
  return "other";
}

function toolTitle(name: string, args: Record<string, unknown>): string {
  const target =
    typeof args.path === "string"
      ? args.path
      : typeof args.command === "string"
        ? args.command
        : typeof args.query === "string"
          ? args.query
          : typeof args.description === "string"
            ? args.description
            : "";
  return target ? `${name}: ${target.slice(0, 120)}` : name;
}

/** Extracts file locations a tool touched, so editors can follow along. */
function toolLocations(
  cwd: string,
  name: string,
  args: Record<string, unknown>,
  result: ToolExecutionResult | undefined,
): Array<{ path: string; line?: number }> {
  const candidates: string[] = [];
  if (typeof args.path === "string") candidates.push(args.path);
  for (const diff of toolDiffs(result)) candidates.push(diff.filePath);
  void name;
  const locations: Array<{ path: string; line?: number }> = [];
  for (const candidate of candidates) {
    const abs = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
    if (!locations.some((location) => location.path === abs)) locations.push({ path: abs });
  }
  return locations;
}

function textFromPrompt(prompt: AcpContentBlock[] | undefined, cwd: string): string {
  if (!Array.isArray(prompt)) return "";
  const parts: string[] = [];
  for (const block of prompt) {
    if (typeof block !== "object" || block === null) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
      continue;
    }
    if (block.type === "resource_link" && typeof block.uri === "string") {
      parts.push(`@${block.uri}`);
      continue;
    }
    if (block.type === "resource" && typeof block.resource === "object" && block.resource) {
      const uri = block.resource.uri ?? "";
      if (block.resource.text) {
        parts.push(`<file path="${uri}">\n${block.resource.text}\n</file>`);
      } else if (uri) {
        parts.push(`@${uri}`);
      }
      continue;
    }
    if (block.type === "image") {
      parts.push(`[image attachment: ${block.mimeType ?? "image"}]`);
    }
  }
  void cwd;
  return parts.join("\n\n").trim();
}

const MAX_ACP_IMAGE_BYTES = 5 * 1024 * 1024;

function imageAttachmentsFromPrompt(
  prompt: AcpContentBlock[] | undefined,
): ImageAttachment[] {
  if (!Array.isArray(prompt)) return [];
  const images: ImageAttachment[] = [];
  for (const block of prompt) {
    if (block?.type !== "image" || typeof block.data !== "string") continue;
    const declaredMime = block.mimeType ?? "image/png";
    if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(declaredMime)) continue;
    const base64 = block.data.replace(/\s+/g, "");
    const estBytes = Math.ceil((base64.length * 3) / 4);
    if (estBytes === 0 || estBytes > MAX_ACP_IMAGE_BYTES) continue;
    let buf: Buffer;
    try {
      buf = Buffer.from(base64, "base64");
    } catch {
      continue;
    }
    if (buf.length === 0 || buf.length > MAX_ACP_IMAGE_BYTES) continue;
    const detected = detectImageMagic(buf);
    if (!detected) continue;
    images.push({
      filePath: `acp-image-${images.length + 1}`,
      mimeType: detected.mimeType,
      width: detected.width,
      height: detected.height,
      byteSize: buf.length,
      base64,
      dataUrl: `data:${detected.mimeType};base64,${base64}`,
    });
  }
  return images;
}

function parseAcpMcpServers(raw: unknown[] | undefined): Record<string, McpServerConfig> {
  if (!Array.isArray(raw)) return {};
  const servers: Record<string, McpServerConfig> = {};
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!name) continue;
    if (typeof row.url === "string" && row.url.trim()) {
      const headers: Record<string, string> = {};
      if (Array.isArray(row.headers)) {
        for (const h of row.headers) {
          if (typeof h === "object" && h !== null) {
            const hr = h as Record<string, unknown>;
            if (typeof hr.name === "string" && typeof hr.value === "string") {
              headers[hr.name] = hr.value;
            }
          }
        }
      } else if (typeof row.headers === "object" && row.headers !== null) {
        for (const [k, v] of Object.entries(row.headers as Record<string, unknown>)) {
          if (typeof v === "string") headers[k] = v;
        }
      }
      servers[name] = {
        transport: row.type === "sse" ? "sse" : "http",
        url: row.url.trim(),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    } else if (typeof row.command === "string" && row.command.trim()) {
      const args = Array.isArray(row.args)
        ? row.args.filter((a): a is string => typeof a === "string")
        : undefined;
      const env: Record<string, string> = {};
      if (Array.isArray(row.env)) {
        for (const e of row.env) {
          if (typeof e === "object" && e !== null) {
            const er = e as Record<string, unknown>;
            if (typeof er.name === "string" && typeof er.value === "string") {
              env[er.name] = er.value;
            }
          }
        }
      } else if (typeof row.env === "object" && row.env !== null) {
        for (const [k, v] of Object.entries(row.env as Record<string, unknown>)) {
          if (typeof v === "string") env[k] = v;
        }
      }
      servers[name] = {
        transport: "stdio",
        command: row.command.trim(),
        ...(args ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }
  }
  return servers;
}

function toPermissionMode(value: string): PermissionMode | null {
  return value === "auto" || value === "safe" || value === "plan" ? value : null;
}

export class AcpServer {
  private readonly sessions = new Map<string, AcpSessionState>();
  private readonly activePrompts = new Set<Promise<void>>();
  private readonly postResultHooks: Array<() => void> = [];
  private readonly output: Writable;
  private readonly writeErr: (text: string) => void;
  private initialized = false;
  private clientCapabilities: AcpClientCapabilities = {};
  private closed = false;
  private messageCounter = 0;

  constructor(private readonly options: AcpServerOptions) {
    this.output = options.output ?? process.stdout;
    this.writeErr = options.writeErr ?? ((text) => process.stderr.write(text));
    this.output.on("error", () => {
      this.closed = true;
    });
  }

  /**
   * Runs the server until stdin closes. Resolves with the process exit code so
   * `aivo acp` can be used directly as an editor subprocess.
   */
  async serve(): Promise<number> {
    const input = this.options.input ?? process.stdin;
    const rl = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let message: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;
        try {
          message = JSON.parse(trimmed) as JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;
        } catch {
          this.sendError(null, ERROR_CODES.parseError, "Invalid JSON");
          continue;
        }
        await this.handleMessage(message);
      }
      // Wait for any in-flight prompt turns to finish flushing before tearing down.
      if (this.activePrompts.size > 0) {
        await Promise.allSettled([...this.activePrompts]);
      }
    } finally {
      rl.close();
      this.disposeAll();
    }
    return 0;
  }

  private async handleMessage(
    message: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse,
  ): Promise<void> {
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      this.sendError(null, ERROR_CODES.invalidRequest, "Invalid JSON-RPC message");
      return;
    }

    // Client response to a request we sent (e.g. session/request_permission).
    if (!("method" in message) && "id" in message && message.id !== undefined) {
      const numericId = typeof message.id === "number" ? message.id : Number(message.id);
      const pending = this.pending.get(numericId);
      if (!pending) {
        if (!("result" in message) && !("error" in message)) {
          this.sendError(message.id, ERROR_CODES.invalidRequest, "Missing method field");
        }
        return;
      }
      clearTimeout(pending.timer);
      this.pending.delete(numericId);
      const error = (message as JsonRpcResponse).error;
      if (error) {
        pending.reject(new AcpMethodError(error.code ?? ERROR_CODES.internal, error.message));
      } else {
        pending.resolve((message as JsonRpcResponse).result);
      }
      return;
    }

    if (!("method" in message) || typeof message.method !== "string") {
      const id =
        "id" in message && (typeof message.id === "string" || typeof message.id === "number")
          ? message.id
          : null;
      this.sendError(id, ERROR_CODES.invalidRequest, "Missing or invalid method");
      return;
    }

    const isNotification = !("id" in message) || message.id === undefined;
    const id = isNotification ? null : (message as JsonRpcRequest).id;
    const method = message.method;
    const params = (message as JsonRpcRequest).params;

    // Prompt turns are long-running; dispatching them concurrently keeps
    // session/cancel (and other control messages) responsive while the agent works.
    if (method === "session/prompt" && !isNotification) {
      const promptPromise = this.dispatch(method, params, false)
        .then((result) => this.sendResult(id, result))
        .catch((err) => {
          const code = err instanceof AcpMethodError ? err.code : ERROR_CODES.internal;
          this.sendError(id, code, errorMessage(err));
        })
        .finally(() => {
          this.activePrompts.delete(promptPromise);
        });
      this.activePrompts.add(promptPromise);
      return;
    }

    try {
      const result = await this.dispatch(method, params, isNotification);
      if (!isNotification) this.sendResult(id, result);
      for (const hook of this.postResultHooks.splice(0)) {
        hook();
      }
    } catch (err) {
      this.postResultHooks.length = 0;
      if (isNotification) {
        this.writeErr(`ACP notification '${method}' failed: ${errorMessage(err)}\n`);
        return;
      }
      const code =
        err instanceof AcpMethodError ? err.code : ERROR_CODES.internal;
      this.sendError(id, code, errorMessage(err));
    }
  }

  private async dispatch(
    method: string,
    params: unknown,
    isNotification: boolean,
  ): Promise<unknown> {
    switch (method) {
      case "initialize":
        return this.initialize(params);
      case "authenticate":
        return {};
      case "session/new":
        return this.newSession(params);
      case "session/load":
        return this.loadSession(params);
      case "session/prompt":
        return this.prompt(params);
      case "session/cancel":
        this.cancel(params);
        return {};
      case "session/set_mode":
        return this.setMode(params);
      case "session/close":
        this.closeSession(params);
        return {};
      default:
        if (isNotification) return {};
        throw new AcpMethodError(ERROR_CODES.methodNotFound, `Method not supported: ${method}`);
    }
  }

  private initialize(params: unknown): unknown {
    const row = (params ?? {}) as {
      protocolVersion?: number;
      clientCapabilities?: AcpClientCapabilities;
      clientInfo?: { name?: string; version?: string };
    };
    this.initialized = true;
    this.clientCapabilities = row.clientCapabilities ?? {};
    if (typeof row.clientInfo?.name === "string") {
      this.writeErr(`ACP client: ${row.clientInfo.name} ${row.clientInfo.version ?? ""}\n`);
    }
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
      },
      agentInfo: {
        name: "aivocode",
        title: "AivoCode",
        version: AIVO_CLIENT_VERSION,
      },
      authMethods: [],
      _meta: {
        sessionCapabilities: { close: {}, setMode: {} },
      },
    };
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new AcpMethodError(ERROR_CODES.invalidRequest, "Client must call initialize first");
    }
  }

  private sessionCwd(params: { cwd?: string; additionalDirectories?: string[] }): string {
    const requested = params.cwd;
    if (requested && !isAbsolute(requested)) {
      throw new AcpMethodError(ERROR_CODES.invalidParams, "cwd must be an absolute path");
    }
    return resolve(requested ?? this.options.config.cwd);
  }

  private buildSessionConfig(cwd: string, row: AcpSessionNewParams): AivoConfig {
    const extraMcp = parseAcpMcpServers(row.mcpServers);
    const mergedMcp =
      Object.keys(extraMcp).length > 0
        ? { ...(this.options.config.mcpServers ?? {}), ...extraMcp }
        : this.options.config.mcpServers;
    const extraDirs = Array.isArray(row.additionalDirectories)
      ? row.additionalDirectories.filter((d): d is string => typeof d === "string" && isAbsolute(d))
      : [];
    const basePerms = this.options.config.permissions ?? {};
    const mergedPerms =
      extraDirs.length > 0
        ? {
            ...basePerms,
            read: [
              ...(basePerms.read ?? []),
              ...extraDirs.map((d) => ({ pattern: `${d.replace(/\\/g, "/").replace(/\/+$/, "")}/**`, action: "allow" as const })),
            ],
            write: [
              ...(basePerms.write ?? []),
              ...extraDirs.map((d) => ({ pattern: `${d.replace(/\\/g, "/").replace(/\/+$/, "")}/**`, action: "allow" as const })),
            ],
          }
        : this.options.config.permissions;
    return {
      ...this.options.config,
      cwd,
      ...(mergedMcp ? { mcpServers: mergedMcp } : {}),
      ...(mergedPerms ? { permissions: mergedPerms } : {}),
    };
  }

  private createHostBridge(getSessionId: () => string): HostCapabilitiesBridge | undefined {
    const caps = this.clientCapabilities;
    let canRead = Boolean(caps.fs?.readTextFile);
    let canWrite = Boolean(caps.fs?.writeTextFile);
    let canTerminal = Boolean(caps.terminal);
    if (!canRead && !canWrite && !canTerminal) return undefined;

    const isUnsupported = (err: unknown): boolean =>
      err instanceof AcpMethodError && err.code === ERROR_CODES.methodNotFound;

    const bridge: HostCapabilitiesBridge = {};

    if (canRead) {
      bridge.readTextFile = async ({ absPath, line, limit }) => {
        if (!canRead) return null;
        try {
          const res = (await this.request("fs/read_text_file", {
            sessionId: getSessionId(),
            path: absPath,
            ...(line !== undefined ? { line } : {}),
            ...(limit !== undefined ? { limit } : {}),
          })) as { content?: unknown } | null;
          return typeof res?.content === "string" ? res.content : null;
        } catch (err) {
          if (isUnsupported(err)) canRead = false;
          return null;
        }
      };
    }

    if (canWrite) {
      bridge.writeTextFile = async ({ absPath, content }) => {
        if (!canWrite) return false;
        try {
          await this.request("fs/write_text_file", {
            sessionId: getSessionId(),
            path: absPath,
            content,
          });
          return true;
        } catch (err) {
          if (isUnsupported(err)) canWrite = false;
          return false;
        }
      };
    }

    if (canTerminal) {
      bridge.runTerminal = async ({ command, args, cwd, env, timeoutMs, signal }) => {
        if (!canTerminal) return null;
        const sessionId = getSessionId();
        let terminalId = "";
        try {
          const created = (await this.request("terminal/create", {
            sessionId,
            command,
            args: args ?? [],
            cwd,
            env: Object.entries(env).map(([name, value]) => ({ name, value })),
          })) as { terminalId?: unknown } | null;
          if (typeof created?.terminalId !== "string" || !created.terminalId) {
            return null;
          }
          terminalId = created.terminalId;
        } catch (err) {
          if (isUnsupported(err)) canTerminal = false;
          return null;
        }

        let timedOut = false;
        let aborted = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const killTerminal = () => {
          void this.request("terminal/kill", { sessionId, terminalId }).catch(() => {});
        };
        const onAbort = () => {
          aborted = true;
          killTerminal();
        };

        try {
          if (signal?.aborted) {
            onAbort();
          } else if (signal) {
            signal.addEventListener("abort", onAbort, { once: true });
          }

          const waitPromise = this.request("terminal/wait_for_exit", {
            sessionId,
            terminalId,
          }) as Promise<{ exitCode?: unknown; signal?: unknown } | null>;

          const timeoutPromise = new Promise<{ exitCode?: number; timedOut?: boolean }>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              killTerminal();
              resolve({ exitCode: 124, timedOut: true });
            }, timeoutMs);
          });

          const waitResult = await Promise.race([waitPromise.catch(() => null), timeoutPromise]);
          const outRes = (await this.request("terminal/output", {
            sessionId,
            terminalId,
          }).catch(() => null)) as {
            output?: unknown;
            exitStatus?: { exitCode?: unknown };
          } | null;

          const rawExit =
            outRes?.exitStatus?.exitCode ?? waitResult?.exitCode ?? (aborted ? 130 : timedOut ? 124 : 0);
          const exitCode = typeof rawExit === "number" ? rawExit : 0;
          const result: HostTerminalResult = {
            stdout: typeof outRes?.output === "string" ? outRes.output : "",
            stderr: "",
            exitCode,
            ...(timedOut ? { timedOut: true } : {}),
            ...(aborted ? { aborted: true } : {}),
          };
          return result;
        } finally {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          await this.request("terminal/release", { sessionId, terminalId }).catch(() => {});
        }
      };
    }

    return bridge;
  }

  private createSessionAgent(cwd: string, row: AcpSessionNewParams): AivoAgent {
    let resolvedSessionId = "";
    const hostBridge = this.createHostBridge(() => resolvedSessionId);
    const agent = new AivoAgent({
      config: this.buildSessionConfig(cwd, row),
      catalog: this.options.catalog,
      sessionStore: this.options.sessionStore,
      fetchFn: this.options.fetchFn,
      hostBridge,
      callbacks: {},
    });
    resolvedSessionId = agent.session.id;
    return agent;
  }

  private newSession(params: unknown): unknown {
    this.ensureInitialized();
    const row = (params ?? {}) as AcpSessionNewParams;
    const cwd = this.sessionCwd(row);
    const agent = this.createSessionAgent(cwd, row);
    const state: AcpSessionState = {
      id: agent.session.id,
      agent,
      cwd,
      abort: null,
      cancelRequested: false,
      toolCalls: new Map(),
      pendingToolCallIds: [],
      messageSeq: 0,
      promptSeq: 0,
    };
    this.sessions.set(state.id, state);
    this.postResultHooks.push(() => {
      void this.advertiseCommands(state);
      void this.sendUsage(state);
    });
    return { sessionId: state.id };
  }

  private loadSession(params: unknown): unknown {
    this.ensureInitialized();
    const row = (params ?? {}) as AcpSessionNewParams & { sessionId?: string; mcpServers?: unknown[] };
    if (typeof row.sessionId !== "string" || !row.sessionId.trim()) {
      throw new AcpMethodError(ERROR_CODES.invalidParams, "sessionId is required");
    }
    const stored = this.options.sessionStore.loadSession(row.sessionId);
    if (!stored) {
      throw new AcpMethodError(ERROR_CODES.unknownSession, `Unknown session: ${row.sessionId}`);
    }
    const cwd = this.sessionCwd(row);
    if (!sameWorkspace(cwd, stored.cwd)) {
      throw new AcpMethodError(ERROR_CODES.invalidParams, "Resume the session from its original workspace.");
    }
    const existing = this.sessions.get(stored.id);
    if (existing) {
      existing.abort?.abort();
      existing.agent.dispose();
    }
    const hostBridge = this.createHostBridge(() => stored.id);
    const agent = new AivoAgent({
      config: this.buildSessionConfig(cwd, row),
      catalog: this.options.catalog,
      sessionStore: this.options.sessionStore,
      session: stored,
      fetchFn: this.options.fetchFn,
      hostBridge,
      callbacks: {},
    });
    const state: AcpSessionState = {
      id: agent.session.id,
      agent,
      cwd,
      abort: null,
      cancelRequested: false,
      toolCalls: new Map(),
      pendingToolCallIds: [],
      messageSeq: 0,
      promptSeq: 0,
    };
    this.sessions.set(state.id, state);

    // Replay history so the editor shows the restored conversation.
    for (const message of stored.messages) {
      if (message.role === "user" && typeof message.content === "string") {
        this.sendUpdate(state.id, {
          sessionUpdate: "user_message_chunk",
          messageId: `msg_replay_${state.messageSeq++}`,
          content: { type: "text", text: message.content },
        });
      } else if (message.role === "assistant" && typeof message.content === "string" && message.content) {
        this.sendUpdate(state.id, {
          sessionUpdate: "agent_message_chunk",
          messageId: `msg_replay_${state.messageSeq++}`,
          content: { type: "text", text: message.content },
        });
      }
    }
    this.postResultHooks.push(() => {
      void this.advertiseCommands(state);
    });
    return {};
  }

  private async prompt(params: unknown): Promise<unknown> {
    this.ensureInitialized();
    const row = (params ?? {}) as AcpPromptParams;
    const state = this.requireSession(row.sessionId);
    if (state.abort) {
      throw new AcpMethodError(ERROR_CODES.invalidRequest, "A prompt turn is already running");
    }
    const text = textFromPrompt(row.prompt, state.cwd);
    if (!text) {
      throw new AcpMethodError(ERROR_CODES.invalidParams, "prompt must contain at least one text block");
    }

    const images = imageAttachmentsFromPrompt(row.prompt);
    const agent = state.agent;
    if (images.length > 0 && agent.session.messages.length >= 0) {
      agent.session.messages.push({
        role: "user",
        content: "Attached image(s) from the editor for visual inspection:",
        images,
      });
    }

    const abort = new AbortController();
    state.abort = abort;
    state.cancelRequested = false;
    const messageId = `msg_${state.id}_${state.promptSeq++}`;

    // Wire agent callbacks to ACP session/update notifications.
    agent.callbacks = {
      onTextDelta: (delta) => {
        this.sendUpdate(state.id, {
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text: delta },
        });
      },
      onReasoningDelta: (delta) => {
        this.sendUpdate(state.id, {
          sessionUpdate: "agent_thought_chunk",
          messageId,
          content: { type: "text", text: delta },
        });
      },
      onToolCall: (name, args) => {
        const toolCallId = `call_${state.id}_${++state.messageSeq}_${Date.now()}`;
        state.toolCalls.set(toolCallId, { title: toolTitle(name, args), kind: toolKind(name), name });
        state.pendingToolCallIds.push({ id: toolCallId, name });
        this.sendUpdate(state.id, {
          sessionUpdate: "tool_call",
          toolCallId,
          title: toolTitle(name, args),
          name,
          kind: toolKind(name),
          status: "pending",
          rawInput: args,
          locations: toolLocations(state.cwd, name, args, undefined),
        });
      },
      onToolResult: (name, output, isError, details, args) => {
        const matchIdx = state.pendingToolCallIds.findIndex((entry) => entry.name === name);
        const matched =
          matchIdx >= 0
            ? state.pendingToolCallIds.splice(matchIdx, 1)[0]
            : state.pendingToolCallIds.shift();
        const toolCallId = matched?.id ?? `call_${state.id}_result_${Date.now()}`;
        state.toolCalls.delete(toolCallId);
        const content: unknown[] = [
          {
            type: "content",
            content: { type: "text", text: output.slice(0, 16_000) },
          },
        ];
        for (const diff of toolDiffs(details)) {
          const diffPath = resolve(state.cwd, diff.filePath);
          content.push({
            type: "diff",
            path: diffPath,
            oldText: diff.before,
            newText: diff.after,
          });
        }
        this.sendUpdate(state.id, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: isError ? "failed" : "completed",
          content,
          rawOutput: output.slice(0, 16_000),
          locations: toolLocations(state.cwd, name, args ?? {}, details),
        });
      },
      onNotice: (message) => {
        this.sendNotice(state.id, message);
      },
      onTodoUpdate: (todos) => {
        this.sendUpdate(state.id, {
          sessionUpdate: "plan",
          entries: todos.map((todo) => ({
            content: todo.content,
            priority: todo.status === "in_progress" ? "high" : "medium",
            status:
              todo.status === "completed"
                ? "completed"
                : todo.status === "in_progress"
                  ? "in_progress"
                  : "pending",
          })),
        });
      },
      confirmAction: async (description) => {
        const outcome = await this.requestPermission(state, description);
        return outcome === "allow-once" || outcome === "allow-always";
      },
      confirmActionChoice: async (description) => {
        const outcome = await this.requestPermission(state, description);
        if (outcome === "allow-always") return "always";
        if (outcome === "allow-once") return "yes";
        return "no";
      },
      chooseStrategy: async ({ recommendedMode }) => recommendedMode,
    };

    let stopReason = "end_turn";
    try {
      await agent.runUserPrompt(text, abort.signal);
      if (state.cancelRequested) stopReason = "cancelled";
    } catch (err) {
      if (state.cancelRequested || abort.signal.aborted) {
        stopReason = "cancelled";
      } else {
        stopReason = "refusal";
        this.sendNotice(state.id, `Agent error: ${errorMessage(err)}`, "error");
      }
    } finally {
      state.abort = null;
      state.cancelRequested = false;
      state.toolCalls.clear();
      state.pendingToolCallIds.length = 0;
      void this.sendUsage(state);
    }
    return { stopReason };
  }

  private cancel(params: unknown): void {
    const row = (params ?? {}) as { sessionId?: string };
    const state = typeof row.sessionId === "string" ? this.sessions.get(row.sessionId) : undefined;
    if (!state) return;
    state.cancelRequested = true;
    state.abort?.abort();
    for (const [toolCallId] of state.toolCalls) {
      this.sendUpdate(state.id, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "cancelled",
      });
    }
    state.toolCalls.clear();
    state.pendingToolCallIds.length = 0;
  }

  private setMode(params: unknown): unknown {
    const row = (params ?? {}) as { sessionId?: string; modeId?: string };
    const state = this.requireSession(row.sessionId);
    const mode = toPermissionMode(String(row.modeId ?? ""));
    if (!mode) {
      throw new AcpMethodError(
        ERROR_CODES.invalidParams,
        "modeId must be one of: auto, safe, plan",
      );
    }
    state.agent.config.mode = mode;
    this.sendUpdate(state.id, { sessionUpdate: "current_mode_update", currentModeId: mode });
    return {};
  }

  private closeSession(params: unknown): void {
    const row = (params ?? {}) as { sessionId?: string };
    if (typeof row.sessionId !== "string") return;
    const state = this.sessions.get(row.sessionId);
    if (!state) return;
    state.abort?.abort();
    state.agent.dispose();
    this.sessions.delete(row.sessionId);
  }

  private requireSession(sessionId: string | undefined): AcpSessionState {
    if (typeof sessionId !== "string" || !sessionId) {
      throw new AcpMethodError(ERROR_CODES.invalidParams, "sessionId is required");
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new AcpMethodError(ERROR_CODES.unknownSession, `Unknown session: ${sessionId}`);
    }
    return state;
  }

  private async requestPermission(
    state: AcpSessionState,
    description: string,
  ): Promise<"allow-once" | "allow-always" | "reject" | "cancelled"> {
    const id = ++this.messageCounter;
    const response = await this.request("session/request_permission", {
      sessionId: state.id,
      toolCall: { toolCallId: `permission_${id}`, title: description },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Allow for this session", kind: "allow_always" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = (response as { outcome?: { outcome?: string; optionId?: string } } | null)?.outcome;
    if (!outcome || outcome.outcome === "cancelled") return "cancelled";
    if (outcome.optionId === "allow-always") return "allow-always";
    if (outcome.optionId?.startsWith("allow")) return "allow-once";
    return "reject";
  }

  private async advertiseCommands(state: AcpSessionState): Promise<void> {
    const commands = state.agent.customCommands;
    if (commands.length === 0) return;
    this.sendUpdate(state.id, {
      sessionUpdate: "available_commands_update",
      availableCommands: commands.map((command) => ({
        name: command.name,
        description: command.description,
        input: command.argumentHint ? { hint: command.argumentHint } : null,
      })),
    });
  }

  private async sendUsage(state: AcpSessionState): Promise<void> {
    const modelInfo = state.agent.getActiveModelInfo();
    const size = modelInfo?.contextWindow ?? 128_000;
    const used =
      state.agent.session.totalInputTokens + state.agent.session.totalCacheReadTokens;
    const costMicro = BigInt(state.agent.session.totalCostMicro || "0");
    this.sendUpdate(state.id, {
      sessionUpdate: "usage_update",
      used: Math.min(used, size),
      size,
      cost: {
        amount: Number(costMicro) / 1_000_000,
        currency: "USD",
      },
    });
  }

  private sendNotice(sessionId: string, message: string, severity: "info" | "warning" | "error" = "info"): void {
    const notices = this.clientCapabilities.session?.notices;
    if (!notices) {
      // Fall back to an agent message so the user still sees the information.
      this.sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `\n_${message}_\n` },
      });
      return;
    }
    this.sendUpdate(sessionId, {
      sessionUpdate: "notice",
      severity,
      title: message.slice(0, 200),
    });
  }

  private sendUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.sendNotification("session/update", { sessionId, update });
  }

  private sendNotification(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private sendResult(id: JsonRpcId | null, result: unknown): void {
    if (id === null) return;
    this.write({ jsonrpc: "2.0", id, result });
  }

  private sendError(id: JsonRpcId | null, code: number, message: string): void {
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private write(message: unknown): void {
    if (this.closed) return;
    try {
      this.output.write(JSON.stringify(message) + "\n");
    } catch {
      this.closed = true;
    }
  }

  /** Sends a client-bound request and waits for its response. */
  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new AcpMethodError(ERROR_CODES.internal, "ACP connection closed"));
    }
    const id = ++this.messageCounter;
    return new Promise((resolvePromise, rejectPromise) => {
      const pending = this.pending.get(id);
      if (pending) clearTimeout(pending.timer);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new AcpMethodError(ERROR_CODES.internal, `Client request '${method}' timed out`));
      }, 120_000);
      this.pending.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  /** True once the transport is closed; used by the CLI to exit cleanly. */
  get isClosed(): boolean {
    return this.closed;
  }

  private disposeAll(): void {
    for (const state of this.sessions.values()) {
      state.abort?.abort();
      state.agent.dispose();
    }
    this.sessions.clear();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("ACP connection closed"));
    }
    this.pending.clear();
  }
}

class AcpMethodError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "AcpMethodError";
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Entry point used by `aivo acp`. */
export async function runAcpServer(options: AcpServerOptions): Promise<number> {
  const server = new AcpServer(options);
  return server.serve();
}
