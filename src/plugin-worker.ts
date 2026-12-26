/**
 * Subprocess isolation host for manifest-based plugins (`isolation: "subprocess"`).
 *
 * Runs each plugin inside a dedicated Node.js child process with:
 * - Scrubbed environment variables via `buildChildEnv` (only vars declared in
 *   `manifest.env` when `capabilities` includes `"env"`).
 * - Network guard (`globalThis.fetch` blocked when `capabilities` lacks `"network"`).
 * - Strict capability checks (`tools`, `hooks`) enforced inside both worker & host.
 * - Per-call timeout (default 30s) with process-tree cleanup on timeout or `dispose()`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { buildChildEnv } from "./env-utils.js";
import { killProcessTree } from "./shared/process-tree.js";
import type { HookEvent, HookResult, HookRunPayload } from "./hooks.js";
import { HOOK_EVENTS } from "./hooks.js";
import type { ToolSpec } from "./protocol.js";
import type { ToolExecutionResult } from "./tools/index.js";
import type { PluginCapability, PluginContext } from "./plugins.js";

/**
 * Pure ESM worker bootstrap executed via `node --input-type=module -e`.
 * Using an embedded ESM bootstrap guarantees identical behavior whether AivoCode
 * runs from TypeScript sources (Vitest) or compiled `dist/` on Node 20/22/24.
 */
export const PLUGIN_WORKER_SOURCE = `
import { createInterface } from "node:readline";

const realStdoutWrite = process.stdout.write.bind(process.stdout);
const send = (obj) => {
  try {
    realStdoutWrite(JSON.stringify(obj) + "\\n");
  } catch {
    /* parent pipe closed */
  }
};

// Redirect plugin console.log away from stdout so it never corrupts JSON-RPC framing.
console.log = (...args) => {
  send({ notification: "log", message: args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") });
};

const tools = new Map();
const hooks = [];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  try {
    if (method === "init") {
      const caps = new Set(Array.isArray(params.capabilities) ? params.capabilities : []);
      const pluginName = String(params.pluginName || "plugin");
      if (!caps.has("network")) {
        const denyNetwork = () => {
          throw new Error("Plugin '" + pluginName + "' does not declare the 'network' capability in plugin.json.");
        };
        globalThis.fetch = denyNetwork;
      }

      const mod = await import(params.entryUrl);
      if (typeof mod.default !== "function") {
        throw new Error("Plugin entry point default export must be a function");
      }

      const registeredTools = [];
      const registeredHooks = [];
      const warnings = [];

      const api = {
        on(event, handlerOrOptions, maybeHandler) {
          if (!caps.has("hooks")) {
            warnings.push("Ignored api.on('" + String(event) + "'): plugin lacks 'hooks' capability.");
            return;
          }
          const handler = typeof handlerOrOptions === "function" ? handlerOrOptions : maybeHandler;
          if (typeof handler !== "function") {
            warnings.push("'on' requires a handler function");
            return;
          }
          const matcher =
            typeof handlerOrOptions === "object" && handlerOrOptions && typeof handlerOrOptions.matcher === "string"
              ? handlerOrOptions.matcher
              : undefined;
          const idx = hooks.length;
          hooks.push(handler);
          registeredHooks.push({ idx, event: String(event), matcher });
        },
        addTool(spec, handler) {
          if (!caps.has("tools")) {
            warnings.push("Ignored api.addTool('" + String(spec && spec.name) + "'): plugin lacks 'tools' capability.");
            return;
          }
          if (!spec || typeof spec.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(spec.name)) {
            warnings.push("Invalid tool name '" + String(spec && spec.name) + "'");
            return;
          }
          if (typeof handler !== "function") {
            warnings.push("Tool '" + spec.name + "' has no handler");
            return;
          }
          if (tools.has(spec.name)) {
            warnings.push("Duplicate tool '" + spec.name + "' ignored");
            return;
          }
          tools.set(spec.name, handler);
          registeredTools.push(spec);
        },
        log(message) {
          send({ notification: "log", message: String(message) });
        },
        get resolvedCwd() {
          return String(params.cwd || "");
        },
      };

      await mod.default(api);
      send({ id, result: { tools: registeredTools, hooks: registeredHooks, warnings } });
      return;
    }

    if (method === "callTool") {
      const handler = tools.get(params.name);
      if (!handler) {
        throw new Error("Unknown plugin tool '" + String(params.name) + "'");
      }
      const res = await handler(params.args || {}, params.ctx || {});
      send({
        id,
        result: {
          output: res && typeof res.output === "string" ? res.output : String((res && res.output) ?? ""),
          isError: Boolean(res && res.isError),
          ...(res && typeof res.summary === "string" ? { summary: res.summary } : {}),
        },
      });
      return;
    }

    if (method === "callHook") {
      const handler = hooks[params.idx];
      if (!handler) {
        throw new Error("Unknown plugin hook index " + String(params.idx));
      }
      const res = await handler(params.payload || {});
      send({ id, result: res ?? null });
      return;
    }

    throw new Error("Unknown worker method '" + String(method) + "'");
  } catch (err) {
    send({ id, error: { message: err instanceof Error ? err.message : String(err) } });
  }
});
`;

export interface SubprocessPluginInitResult {
  tools: ToolSpec[];
  hooks: Array<{ idx: number; event: HookEvent; matcher?: string }>;
  warnings: string[];
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SubprocessPluginHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private disposed = false;
  private stderrTail = "";

  constructor(
    private readonly opts: {
      pluginName: string;
      entryPath: string;
      cwd: string;
      capabilities: readonly PluginCapability[];
      allowedEnv: readonly string[];
      callTimeoutMs?: number;
      startupTimeoutMs?: number;
      onLog?: (message: string) => void;
    },
  ) {}

  async init(): Promise<SubprocessPluginInitResult> {
    if (this.disposed) {
      throw new Error(`Plugin '${this.opts.pluginName}' host has already been disposed.`);
    }

    const allowPatterns = this.opts.capabilities.includes("env")
      ? [...this.opts.allowedEnv]
      : [];
    const childEnv = buildChildEnv({
      allow: allowPatterns,
    });

    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", PLUGIN_WORKER_SOURCE],
      {
        cwd: this.opts.cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    this.child = child;

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (this.stderrTail.length < 4096) {
        this.stderrTail += text;
      }
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.notification === "log" && typeof msg.message === "string") {
        this.opts.onLog?.(msg.message);
        return;
      }
      const id = typeof msg.id === "number" ? msg.id : -1;
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (msg.error && typeof msg.error === "object") {
        const errMsg = String(
          (msg.error as { message?: unknown }).message ?? "Plugin worker error",
        );
        pending.reject(new Error(errMsg));
      } else {
        pending.resolve(msg.result);
      }
    });

    const rejectAll = (reason: string) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
    };

    // A worker can close its pipe between writable checks and a write.
    child.stdin.on("error", (err) => {
      rejectAll(`Plugin '${this.opts.pluginName}' input error: ${err.message}`);
    });
    child.on("error", (err) => {
      rejectAll(`Plugin '${this.opts.pluginName}' worker error: ${err.message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.pending.size > 0) {
        const tail = this.stderrTail.trim();
        rejectAll(
          `Plugin '${this.opts.pluginName}' worker exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `: ${tail.slice(0, 300)}` : ""}`,
        );
      }
    });

    const raw = (await this.rpc("init", {
      entryUrl: pathToFileURL(this.opts.entryPath).href,
      pluginName: this.opts.pluginName,
      cwd: this.opts.cwd,
      capabilities: [...this.opts.capabilities],
    })) as {
      tools?: ToolSpec[];
      hooks?: Array<{ idx: number; event: string; matcher?: string }>;
      warnings?: string[];
    };

    const validHooks: Array<{ idx: number; event: HookEvent; matcher?: string }> = [];
    for (const h of raw.hooks ?? []) {
      const compact = h.event.replace(/[-_\s]/g, "").toLowerCase();
      const matched = HOOK_EVENTS.find((ev) => ev.toLowerCase() === compact);
      if (matched) {
        validHooks.push({ idx: h.idx, event: matched, matcher: h.matcher });
      }
    }

    return {
      tools: Array.isArray(raw.tools) ? raw.tools : [],
      hooks: validHooks,
      warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
    };
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: PluginContext,
  ): Promise<ToolExecutionResult> {
    const res = (await this.rpc("callTool", { name, args, ctx })) as ToolExecutionResult;
    return {
      output: typeof res?.output === "string" ? res.output : String(res?.output ?? ""),
      isError: Boolean(res?.isError),
      ...(typeof res?.summary === "string" ? { summary: res.summary } : {}),
    };
  }

  async callHook(
    idx: number,
    payload: HookRunPayload,
  ): Promise<void | { block?: string; reason?: string; additionalContext?: string | string[] } | HookResult> {
    const res = await this.rpc("callHook", { idx, payload });
    if (res === null || res === undefined) return undefined;
    return res as HookResult;
  }

  private rpc(method: string, params: unknown): Promise<unknown> {
    if (this.disposed || !this.child || !this.child.stdin.writable) {
      return Promise.reject(
        new Error(`Plugin '${this.opts.pluginName}' worker is not running.`),
      );
    }
    const id = this.nextId++;
    const timeoutMs = (method === "init" ? this.opts.startupTimeoutMs : undefined) ?? this.opts.callTimeoutMs ?? 30_000;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.dispose();
        reject(
          new Error(
            `Plugin '${this.opts.pluginName}' timed out after ${timeoutMs}ms during '${method}'.`,
          ),
        );
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child!.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error(`Plugin '${this.opts.pluginName}' worker disposed.`));
    }
    if (this.child) {
      try {
        this.child.stdin.end();
      } catch {
        /* ignore */
      }
      killProcessTree(this.child, { sync: true });
      this.child = null;
    }
  }
}
