/**
 * Drop-in & manifest-sandboxed plugin runtime.
 *
 * Supports two plugin formats discovered in `~/.aivokey/plugins` (global) and
 * `<cwd>/.aivokey/plugins` (workspace):
 *
 * 1. **Manifest plugins** (`<dir>/<name>/plugin.json`):
 *    Declares explicit `capabilities` (`tools`, `hooks`, `env`, `network`),
 *    allowed `env` variable names, and `isolation` (`"subprocess"` by default,
 *    or `"in-process"`). Tools are automatically namespaced as
 *    `plugin_<name>_<tool>`. Workspace manifest plugins require both workspace
 *    trust AND explicit global opt-in via `aivo plugins enable <name>`.
 *
 * 2. **Legacy single-file plugins** (`<dir>/<name>.mjs`):
 *    Preserved for backwards compatibility in global directories and trusted
 *    workspaces.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginPolicyConfig } from "./config.js";
import type { HookEvent, HookResult, HookRunPayload } from "./hooks.js";
import { HOOK_EVENTS } from "./hooks.js";
import { isPathInside } from "./path-utils.js";
import { SubprocessPluginHost } from "./plugin-worker.js";
import type { ToolSpec } from "./protocol.js";
import type { ToolExecutionResult } from "./tools/index.js";

export type PluginCapability = "tools" | "hooks" | "env" | "network";
export type PluginIsolation = "subprocess" | "in-process";

export const VALID_PLUGIN_CAPABILITIES = new Set<PluginCapability>([
  "tools",
  "hooks",
  "env",
  "network",
]);

export interface PluginManifest {
  name: string;
  version: string;
  description?: string;
  main: string;
  capabilities: PluginCapability[];
  env?: string[];
  isolation: PluginIsolation;
}

export interface DiscoveredPluginRecord {
  name: string;
  scope: "global" | "workspace";
  kind: "manifest" | "legacy";
  path: string;
  entryPath?: string;
  manifest?: PluginManifest;
  status: "loaded" | "disabled" | "untrusted" | "opt-in-required" | "error";
  reason?: string;
  tools: string[];
  hooks: string[];
}

export interface PluginContext {
  cwd: string;
  sessionId?: string;
  mode: string;
}

export type PluginHookHandler = (
  payload: HookRunPayload,
) => Promise<
  | void
  | { block?: string; reason?: string; additionalContext?: string | string[] }
  | HookResult
>;

export interface PluginTool {
  spec: ToolSpec;
  handler: (args: Record<string, unknown>, ctx: PluginContext) => Promise<ToolExecutionResult>;
}

export interface ProgrammaticHook {
  event: HookEvent;
  matcher?: string;
  handler: PluginHookHandler;
}

export interface PluginApi {
  on(event: string, handler: PluginHookHandler): void;
  on(event: string, options: { matcher?: string }, handler: PluginHookHandler): void;
  addTool(
    spec: ToolSpec,
    handler: (args: Record<string, unknown>, ctx: PluginContext) => Promise<ToolExecutionResult>,
  ): void;
  log(message: string): void;
}

interface PluginModule {
  default?: unknown;
}

const RESERVED_BUILTIN_TOOLS = new Set([
  "read_file",
  "write_file",
  "edit_file",
  "apply_patch",
  "delete_file",
  "list_dir",
  "glob_files",
  "grep_search",
  "run_shell",
  "background_job",
  "web_search",
  "web_fetch",
  "todo_write",
  "subagent",
  "team_workflow",
  "image_generate",
  "memory_recall",
  "memory_remember",
  "memory_forget",
  "skill_load",
  "skill_create",
  "lsp_diagnostics",
  "lsp_hover",
  "lsp_definition",
  "lsp_references",
  "lsp_symbols",
  "browser_navigate",
  "browser_snapshot",
  "browser_interact",
  "browser_screenshot",
  "notebook_read",
  "notebook_edit",
  "computer_use",
  "mcp_list_resources",
  "mcp_read_resource",
  "mcp_list_prompts",
  "mcp_get_prompt",
]);

/** Auto-namespaces manifest plugin tools as `plugin_<pluginName>_<toolName>`. */
export function namespacePluginToolName(pluginName: string, rawToolName: string): string {
  const safePlugin = pluginName
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "") || "ext";
  const prefix = `plugin_${safePlugin}_`;
  const cleanTool = rawToolName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const combined = cleanTool.startsWith(prefix) ? cleanTool : `${prefix}${cleanTool}`;
  return combined.slice(0, 64);
}

/** Validates a parsed `plugin.json` object and resolves its entry file safely inside `pluginDir`. */
export function parsePluginManifest(
  raw: unknown,
  pluginDir: string,
): { ok: true; manifest: PluginManifest; entryPath: string } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "plugin.json must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name)) {
    return {
      ok: false,
      error: "plugin.json 'name' must be 1-48 alphanumeric/dash/underscore characters",
    };
  }
  const version = typeof obj.version === "string" ? obj.version.trim() : "";
  if (!version) {
    return { ok: false, error: "plugin.json 'version' is required" };
  }
  const main = typeof obj.main === "string" ? obj.main.trim() : "";
  if (!main) {
    return { ok: false, error: "plugin.json 'main' entry path is required" };
  }
  const resolvedDir = resolve(pluginDir);
  const entryPath = resolve(resolvedDir, main);
  if (!isPathInside(resolvedDir, entryPath)) {
    return {
      ok: false,
      error: `plugin.json 'main' ('${main}') escapes the plugin directory`,
    };
  }
  if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
    return {
      ok: false,
      error: `plugin.json 'main' file not found: ${main}`,
    };
  }

  const capabilities: PluginCapability[] = [];
  if (obj.capabilities !== undefined) {
    if (!Array.isArray(obj.capabilities)) {
      return { ok: false, error: "plugin.json 'capabilities' must be an array" };
    }
    for (const item of obj.capabilities) {
      if (typeof item !== "string" || !VALID_PLUGIN_CAPABILITIES.has(item as PluginCapability)) {
        return {
          ok: false,
          error: `plugin.json has unknown capability '${String(item)}' (valid: tools, hooks, env, network)`,
        };
      }
      if (!capabilities.includes(item as PluginCapability)) {
        capabilities.push(item as PluginCapability);
      }
    }
  }

  let env: string[] | undefined;
  if (obj.env !== undefined) {
    if (!Array.isArray(obj.env)) {
      return { ok: false, error: "plugin.json 'env' must be an array of env var names" };
    }
    env = [];
    for (const item of obj.env) {
      if (typeof item !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item)) {
        return {
          ok: false,
          error: `plugin.json has invalid env variable name '${String(item)}'`,
        };
      }
      if (!env.includes(item)) env.push(item);
    }
  }

  let isolation: PluginIsolation = "subprocess";
  if (obj.isolation !== undefined) {
    if (obj.isolation !== "subprocess" && obj.isolation !== "in-process") {
      return {
        ok: false,
        error: `plugin.json 'isolation' must be 'subprocess' or 'in-process'`,
      };
    }
    isolation = obj.isolation;
  }

  const description =
    typeof obj.description === "string" && obj.description.trim()
      ? obj.description.trim().slice(0, 240)
      : undefined;

  return {
    ok: true,
    manifest: {
      name,
      version,
      ...(description ? { description } : {}),
      main,
      capabilities,
      ...(env && env.length > 0 ? { env } : {}),
      isolation,
    },
    entryPath,
  };
}

export class PluginRuntime {
  readonly tools = new Map<string, PluginTool>();
  readonly hooks: ProgrammaticHook[] = [];
  readonly errors: string[] = [];
  readonly loaded: string[] = [];
  readonly skippedWorkspacePlugins: string[] = [];
  private readonly discovered: DiscoveredPluginRecord[] = [];
  private readonly subprocessHosts: SubprocessPluginHost[] = [];
  private loadedOnce = false;
  private loadPromise: Promise<void> | null = null;

  constructor(
    private readonly opts: {
      cwd: string;
      onNotice?: (message: string) => void;
      /**
       * Whether `<cwd>/.aivokey/plugins/*` may be loaded.
       * Must only be true for explicitly trusted workspaces (defaults to false).
       */
      allowWorkspacePlugins?: boolean;
      /** Global opt-in / opt-out policy from `~/.aivokey/config.json`. */
      pluginPolicy?: PluginPolicyConfig;
      /** Override global plugins directory (primarily for tests). */
      globalPluginsDir?: string;
      /** Override subprocess per-call timeout in milliseconds (default 30_000). */
      callTimeoutMs?: number;
      /** Separate budget for cold start and importing the entry point. */
      startupTimeoutMs?: number;
    },
  ) {}

  static pluginDirectories(
    cwd: string,
    includeWorkspace = true,
    globalPluginsDir?: string,
  ): Array<{ dir: string; scope: "global" | "workspace" }> {
    // Global user plugins load FIRST so a workspace plugin cannot silently shadow a global plugin.
    const dirs: Array<{ dir: string; scope: "global" | "workspace" }> = [
      { dir: globalPluginsDir ?? join(homedir(), ".aivokey", "plugins"), scope: "global" },
    ];
    if (includeWorkspace) {
      dirs.push({ dir: join(cwd, ".aivokey", "plugins"), scope: "workspace" });
    }
    return dirs;
  }

  /** Loads plugin modules once. Safe to call repeatedly (subagents share the runtime). */
  async ensureLoaded(): Promise<void> {
    if (this.loadedOnce) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.loadAll();
    try {
      await this.loadPromise;
    } finally {
      this.loadedOnce = true;
    }
  }

  /** Returns metadata for every discovered plugin (loaded, disabled, untrusted, or failed). */
  listDiscovered(): readonly DiscoveredPluginRecord[] {
    return this.discovered;
  }

  /** Looks up one discovered plugin by name. */
  inspectPlugin(name: string): DiscoveredPluginRecord | undefined {
    const lower = name.trim().toLowerCase();
    return this.discovered.find((item) => item.name.toLowerCase() === lower);
  }

  /** Terminates all isolated subprocess plugin workers cleanly. */
  dispose(): void {
    for (const host of this.subprocessHosts.splice(0)) {
      host.dispose();
    }
  }

  private async loadAll(): Promise<void> {
    const seen = new Set<string>();
    const includeWorkspace = this.opts.allowWorkspacePlugins === true;
    const enabledSet = new Set(this.opts.pluginPolicy?.enabled ?? []);
    const disabledSet = new Set(this.opts.pluginPolicy?.disabled ?? []);

    const scanTargets = PluginRuntime.pluginDirectories(
      this.opts.cwd,
      true,
      this.opts.globalPluginsDir,
    );

    for (const { dir, scope } of scanTargets) {
      if (!existsSync(dir)) continue;
      let entries: string[];
      try {
        entries = readdirSync(dir).sort();
      } catch {
        continue;
      }

      for (const entry of entries) {
        const fullPath = resolve(dir, entry);
        let st;
        try {
          st = statSync(fullPath);
        } catch {
          continue;
        }

        // 1. Manifest directory plugin: <dir>/<name>/plugin.json
        if (st.isDirectory()) {
          const manifestFile = join(fullPath, "plugin.json");
          if (!existsSync(manifestFile)) continue;

          let parsedManifest: ReturnType<typeof parsePluginManifest>;
          try {
            const rawJson = JSON.parse(readFileSync(manifestFile, "utf8")) as unknown;
            parsedManifest = parsePluginManifest(rawJson, fullPath);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.errors.push(`${manifestFile}: invalid JSON (${msg})`);
            this.discovered.push({
              name: entry,
              scope,
              kind: "manifest",
              path: fullPath,
              status: "error",
              reason: `Invalid plugin.json: ${msg}`,
              tools: [],
              hooks: [],
            });
            continue;
          }

          if (!parsedManifest.ok) {
            this.errors.push(`${manifestFile}: ${parsedManifest.error}`);
            this.discovered.push({
              name: entry,
              scope,
              kind: "manifest",
              path: fullPath,
              status: "error",
              reason: parsedManifest.error,
              tools: [],
              hooks: [],
            });
            continue;
          }

          const { manifest, entryPath } = parsedManifest;
          if (seen.has(manifest.name)) continue;
          seen.add(manifest.name);

          if (disabledSet.has(manifest.name)) {
            this.discovered.push({
              name: manifest.name,
              scope,
              kind: "manifest",
              path: fullPath,
              entryPath,
              manifest,
              status: "disabled",
              reason: "Disabled in ~/.aivokey/config.json",
              tools: [],
              hooks: [],
            });
            continue;
          }

          if (scope === "workspace" && !includeWorkspace) {
            this.skippedWorkspacePlugins.push(manifest.name);
            this.discovered.push({
              name: manifest.name,
              scope,
              kind: "manifest",
              path: fullPath,
              entryPath,
              manifest,
              status: "untrusted",
              reason: "Workspace is untrusted (run 'aivo trust' first).",
              tools: [],
              hooks: [],
            });
            continue;
          }

          if (scope === "workspace" && !enabledSet.has(manifest.name)) {
            this.skippedWorkspacePlugins.push(manifest.name);
            this.discovered.push({
              name: manifest.name,
              scope,
              kind: "manifest",
              path: fullPath,
              entryPath,
              manifest,
              status: "opt-in-required",
              reason: `Workspace plugin requires explicit opt-in: run 'aivo plugins enable ${manifest.name}'.`,
              tools: [],
              hooks: [],
            });
            continue;
          }

          await this.loadManifestPlugin(scope, fullPath, entryPath, manifest);
          continue;
        }

        // 2. Legacy single-file plugin: <dir>/<name>.mjs | .js
        if (!st.isFile() || !/\.(?:mjs|js)$/i.test(entry)) continue;
        const name = entry.replace(/\.(?:mjs|js)$/i, "");
        if (seen.has(name)) continue;
        seen.add(name);

        if (disabledSet.has(name)) {
          this.discovered.push({
            name,
            scope,
            kind: "legacy",
            path: fullPath,
            entryPath: fullPath,
            status: "disabled",
            reason: "Disabled in ~/.aivokey/config.json",
            tools: [],
            hooks: [],
          });
          continue;
        }

        if (scope === "workspace" && !includeWorkspace) {
          this.skippedWorkspacePlugins.push(entry);
          this.discovered.push({
            name,
            scope,
            kind: "legacy",
            path: fullPath,
            entryPath: fullPath,
            status: "untrusted",
            reason: "Workspace is untrusted (run 'aivo trust' first).",
            tools: [],
            hooks: [],
          });
          continue;
        }

        await this.loadLegacyInProcessPlugin(scope, name, fullPath);
      }
    }
  }

  private async loadManifestPlugin(
    scope: "global" | "workspace",
    pluginDir: string,
    entryPath: string,
    manifest: PluginManifest,
  ): Promise<void> {
    const registeredToolNames: string[] = [];
    const registeredHooks: string[] = [];

    if (manifest.isolation === "subprocess") {
      const host = new SubprocessPluginHost({
        pluginName: manifest.name,
        entryPath,
        cwd: this.opts.cwd,
        capabilities: manifest.capabilities,
        allowedEnv: manifest.env ?? [],
        callTimeoutMs: this.opts.callTimeoutMs,
        startupTimeoutMs: this.opts.startupTimeoutMs,
        onLog: (message) => this.opts.onNotice?.(`[plugin:${manifest.name}] ${message}`),
      });
      try {
        const initRes = await host.init();
        this.subprocessHosts.push(host);
        for (const warn of initRes.warnings) {
          this.errors.push(`${entryPath}: ${warn}`);
        }
        if (manifest.capabilities.includes("tools")) {
          for (const rawSpec of initRes.tools) {
            const namespaced = namespacePluginToolName(manifest.name, rawSpec.name);
            if (RESERVED_BUILTIN_TOOLS.has(namespaced) || this.tools.has(namespaced)) {
              this.errors.push(`${entryPath}: duplicate or reserved tool '${namespaced}' ignored`);
              continue;
            }
            const originalName = rawSpec.name;
            this.tools.set(namespaced, {
              spec: { ...rawSpec, name: namespaced },
              handler: (args, ctx) => host.callTool(originalName, args, ctx),
            });
            registeredToolNames.push(namespaced);
          }
        }
        if (manifest.capabilities.includes("hooks")) {
          for (const h of initRes.hooks) {
            this.hooks.push({
              event: h.event,
              matcher: h.matcher,
              handler: (payload) => host.callHook(h.idx, payload),
            });
            registeredHooks.push(`${h.event}${h.matcher ? `(${h.matcher})` : ""}`);
          }
        }
        this.loaded.push(manifest.name);
        this.discovered.push({
          name: manifest.name,
          scope,
          kind: "manifest",
          path: pluginDir,
          entryPath,
          manifest,
          status: "loaded",
          tools: registeredToolNames,
          hooks: registeredHooks,
        });
      } catch (err) {
        host.dispose();
        const message = err instanceof Error ? err.message : String(err);
        this.errors.push(`${entryPath}: ${message}`);
        this.opts.onNotice?.(`[plugin:${manifest.name}] failed to load: ${message}`);
        this.discovered.push({
          name: manifest.name,
          scope,
          kind: "manifest",
          path: pluginDir,
          entryPath,
          manifest,
          status: "error",
          reason: message,
          tools: [],
          hooks: [],
        });
      }
      return;
    }

    // In-process manifest plugin (explicitly opted into `isolation: "in-process"`).
    const api = new PluginApiImpl(manifest.name, this.opts.cwd, this.opts.onNotice, {
      allowTools: manifest.capabilities.includes("tools"),
      allowHooks: manifest.capabilities.includes("hooks"),
      namespacePrefix: manifest.name,
      onWarning: (msg) => this.errors.push(`${entryPath}: ${msg}`),
    });
    try {
      const module = (await import(pathToFileURL(entryPath).href)) as PluginModule;
      if (typeof module.default !== "function") {
        throw new Error("default export must be a function");
      }
      await (module.default as (api: PluginApi) => unknown)(api);
      for (const tool of api.tools.values()) {
        if (RESERVED_BUILTIN_TOOLS.has(tool.spec.name) || this.tools.has(tool.spec.name)) {
          this.errors.push(`${entryPath}: duplicate or reserved tool '${tool.spec.name}' ignored`);
          continue;
        }
        this.tools.set(tool.spec.name, tool);
        registeredToolNames.push(tool.spec.name);
      }
      for (const hook of api.hooks) {
        this.hooks.push(hook);
        registeredHooks.push(`${hook.event}${hook.matcher ? `(${hook.matcher})` : ""}`);
      }
      this.loaded.push(manifest.name);
      this.discovered.push({
        name: manifest.name,
        scope,
        kind: "manifest",
        path: pluginDir,
        entryPath,
        manifest,
        status: "loaded",
        tools: registeredToolNames,
        hooks: registeredHooks,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.errors.push(`${entryPath}: ${message}`);
      this.opts.onNotice?.(`[plugin:${manifest.name}] failed to load: ${message}`);
      this.discovered.push({
        name: manifest.name,
        scope,
        kind: "manifest",
        path: pluginDir,
        entryPath,
        manifest,
        status: "error",
        reason: message,
        tools: [],
        hooks: [],
      });
    }
  }

  private async loadLegacyInProcessPlugin(
    scope: "global" | "workspace",
    name: string,
    pluginPath: string,
  ): Promise<void> {
    const api = new PluginApiImpl(name, this.opts.cwd, this.opts.onNotice);
    const registeredToolNames: string[] = [];
    const registeredHooks: string[] = [];
    try {
      const module = (await import(pathToFileURL(pluginPath).href)) as PluginModule;
      if (typeof module.default !== "function") {
        this.errors.push(`${pluginPath}: default export must be a function`);
        this.discovered.push({
          name,
          scope,
          kind: "legacy",
          path: pluginPath,
          entryPath: pluginPath,
          status: "error",
          reason: "default export must be a function",
          tools: [],
          hooks: [],
        });
        return;
      }
      await (module.default as (api: PluginApi) => unknown)(api);
      for (const tool of api.tools.values()) {
        if (RESERVED_BUILTIN_TOOLS.has(tool.spec.name)) {
          this.errors.push(
            `${pluginPath}: tool '${tool.spec.name}' collides with a built-in tool and was ignored`,
          );
          continue;
        }
        if (this.tools.has(tool.spec.name)) {
          this.errors.push(`${pluginPath}: duplicate tool '${tool.spec.name}' ignored`);
          continue;
        }
        this.tools.set(tool.spec.name, tool);
        registeredToolNames.push(tool.spec.name);
      }
      for (const hook of api.hooks) {
        this.hooks.push(hook);
        registeredHooks.push(`${hook.event}${hook.matcher ? `(${hook.matcher})` : ""}`);
      }
      this.loaded.push(name);
      this.discovered.push({
        name,
        scope,
        kind: "legacy",
        path: pluginPath,
        entryPath: pluginPath,
        status: "loaded",
        tools: registeredToolNames,
        hooks: registeredHooks,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.errors.push(`${pluginPath}: ${message}`);
      this.opts.onNotice?.(`[plugin:${name}] failed to load: ${message}`);
      this.discovered.push({
        name,
        scope,
        kind: "legacy",
        path: pluginPath,
        entryPath: pluginPath,
        status: "error",
        reason: message,
        tools: [],
        hooks: [],
      });
    }
  }

  /** Tool specs ready for `createToolset({ extraTools })`. */
  async getExtraTools(contextOverride?: {
    cwd?: string;
    sessionId?: string;
    mode?: string;
  }): Promise<
    Array<{ spec: ToolSpec; handler: (args: Record<string, unknown>) => Promise<ToolExecutionResult> }>
  > {
    await this.ensureLoaded();
    return [...this.tools.values()].map((tool) => ({
      spec: tool.spec,
      handler: (args: Record<string, unknown>) =>
        tool.handler(args, {
          cwd: contextOverride?.cwd ?? this.opts.cwd,
          sessionId: contextOverride?.sessionId ?? this.sessionId,
          mode: contextOverride?.mode ?? this.mode,
        }),
    }));
  }

  sessionId: string | undefined;
  mode = "auto";

  formatInspect(name: string): string {
    const rec = this.inspectPlugin(name);
    if (!rec) {
      return `Plugin '${name}' not found. Run 'aivo plugins' to list discovered plugins.`;
    }
    const lines = [
      `Plugin: ${rec.name} (${rec.status})`,
      `  Scope     : ${rec.scope}`,
      `  Format    : ${rec.kind}`,
      `  Path      : ${rec.path}`,
    ];
    if (rec.manifest) {
      lines.push(`  Version   : ${rec.manifest.version}`);
      if (rec.manifest.description) lines.push(`  Desc      : ${rec.manifest.description}`);
      lines.push(`  Isolation : ${rec.manifest.isolation}`);
      lines.push(`  Caps      : ${rec.manifest.capabilities.join(", ") || "(none)"}`);
      if (rec.manifest.env?.length) {
        lines.push(`  Env allow : ${rec.manifest.env.join(", ")}`);
      }
    }
    if (rec.tools.length > 0) lines.push(`  Tools     : ${rec.tools.join(", ")}`);
    if (rec.hooks.length > 0) lines.push(`  Hooks     : ${rec.hooks.join(", ")}`);
    if (rec.reason) lines.push(`  Note      : ${rec.reason}`);
    return lines.join("\n");
  }

  formatStatus(): string {
    if (this.discovered.length === 0 && this.errors.length === 0) {
      return [
        "No plugins loaded.",
        "",
        "Create a manifest plugin in ~/.aivokey/plugins/<name>/plugin.json (or .aivokey/plugins/<name>/plugin.json):",
        "  {",
        '    "name": "my-plugin",',
        '    "version": "1.0.0",',
        '    "main": "./index.mjs",',
        '    "capabilities": ["tools", "hooks"],',
        '    "isolation": "subprocess"',
        "  }",
        "",
        "Manage plugins: aivo plugins [list|enable <name>|disable <name>|inspect <name>]",
      ].join("\n");
    }
    const lines: string[] = [];
    if (this.loaded.length > 0) {
      lines.push(`Plugins: ${this.loaded.join(", ")}`);
      if (this.tools.size > 0) {
        lines.push(`Plugin tools: ${[...this.tools.keys()].join(", ")}`);
      }
      if (this.hooks.length > 0) {
        lines.push(
          `Plugin hooks: ${this.hooks
            .map((hook) => `${hook.event}${hook.matcher ? `(${hook.matcher})` : ""}`)
            .join(", ")}`,
        );
      }
    }
    const inactive = this.discovered.filter((p) => p.status !== "loaded");
    if (inactive.length > 0) {
      lines.push("Inactive plugins:");
      for (const p of inactive) {
        const iso = p.manifest ? ` [${p.manifest.isolation}]` : "";
        lines.push(`  - ${p.name} (${p.scope}${iso}, ${p.status})${p.reason ? `: ${p.reason}` : ""}`);
      }
    }
    if (this.errors.length > 0) {
      lines.push("Plugin errors:");
      for (const error of this.errors) lines.push(`  - ${error}`);
    }
    return lines.join("\n");
  }
}

class PluginApiImpl implements PluginApi {
  readonly hooks: ProgrammaticHook[] = [];
  readonly tools = new Map<string, PluginTool>();

  constructor(
    private readonly pluginName: string,
    private readonly cwd: string,
    private readonly onNotice?: (message: string) => void,
    private readonly policy?: {
      allowTools: boolean;
      allowHooks: boolean;
      namespacePrefix?: string;
      onWarning?: (msg: string) => void;
    },
  ) {}

  on(
    event: string,
    handlerOrOptions: PluginHookHandler | { matcher?: string },
    maybeHandler?: PluginHookHandler,
  ): void {
    if (this.policy && !this.policy.allowHooks) {
      this.policy.onWarning?.(`Ignored api.on('${event}'): plugin lacks 'hooks' capability.`);
      return;
    }
    const handler =
      typeof handlerOrOptions === "function" ? handlerOrOptions : maybeHandler;
    if (typeof handler !== "function") {
      this.log("'on' requires a handler function");
      return;
    }
    const normalized = normalizeEvent(event);
    if (!normalized) {
      this.log(`unknown hook event '${event}'`);
      return;
    }
    const matcher =
      typeof handlerOrOptions === "object" && handlerOrOptions?.matcher
        ? handlerOrOptions.matcher
        : undefined;
    this.hooks.push({ event: normalized, matcher, handler });
  }

  addTool(
    spec: ToolSpec,
    handler: (args: Record<string, unknown>, ctx: PluginContext) => Promise<ToolExecutionResult>,
  ): void {
    if (this.policy && !this.policy.allowTools) {
      this.policy.onWarning?.(
        `Ignored api.addTool('${String(spec?.name)}'): plugin lacks 'tools' capability.`,
      );
      return;
    }
    if (!spec?.name || !/^[a-zA-Z0-9_-]{1,64}$/.test(spec.name)) {
      this.log(`invalid tool name '${String(spec?.name)}'`);
      return;
    }
    const finalName = this.policy?.namespacePrefix
      ? namespacePluginToolName(this.policy.namespacePrefix, spec.name)
      : spec.name;
    if (RESERVED_BUILTIN_TOOLS.has(finalName)) {
      this.log(`tool '${finalName}' collides with a built-in tool and was ignored`);
      return;
    }
    if (typeof handler !== "function") {
      this.log(`tool '${finalName}' has no handler`);
      return;
    }
    if (this.tools.has(finalName)) {
      this.log(`duplicate tool '${finalName}' ignored`);
      return;
    }
    this.tools.set(finalName, { spec: { ...spec, name: finalName }, handler });
  }

  log(message: string): void {
    this.onNotice?.(`[plugin:${this.pluginName}] ${String(message)}`);
  }

  get resolvedCwd(): string {
    return this.cwd;
  }
}

function normalizeEvent(raw: string): HookEvent | null {
  const compact = raw.replace(/[-_\s]/g, "").toLowerCase();
  return HOOK_EVENTS.find((event) => event.toLowerCase() === compact) ?? null;
}
