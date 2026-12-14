/**
 * Ecosystem scaffolding helpers for `aivo plugins init` and `aivo mcp add/remove/presets`.
 *
 * Writes plugin templates safely with path-traversal guards and persists MCP server entries
 * strictly to `~/.aivokey/config.json` (never writing credentials into workspace `.aivokey.json`).
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultGlobalConfigPath,
  loadUserConfig,
  saveUserConfig,
  type McpServerConfig,
} from "./config.js";
import { writeFileAtomic } from "./fs-util.js";
import { isPathInside } from "./path-utils.js";
import {
  VALID_PLUGIN_CAPABILITIES,
  type PluginCapability,
  type PluginManifest,
} from "./plugins.js";

export interface ScaffoldPluginOptions {
  name: string;
  cwd: string;
  workspace?: boolean;
  globalPluginsDir?: string;
  capabilities?: PluginCapability[];
  force?: boolean;
}

export interface ScaffoldPluginResult {
  name: string;
  dir: string;
  manifestPath: string;
  entryPath: string;
  manifest: PluginManifest;
}

export interface McpPresetSpec {
  id: string;
  description: string;
  config: McpServerConfig;
  notes?: string;
}

export const CURATED_MCP_PRESETS: readonly McpPresetSpec[] = [
  {
    id: "filesystem",
    description: "Official MCP Filesystem server (read/write scoped to a directory)",
    config: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      approval: "ask",
    },
  },
  {
    id: "github",
    description: "GitHub MCP server for issues, PRs, and repositories (requires GITHUB_TOKEN)",
    config: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      approval: "ask",
    },
    notes: "Allowlist GITHUB_TOKEN in permissions.env to forward it safely.",
  },
  {
    id: "fetch",
    description: "MCP Fetch server for reading web pages as Markdown",
    config: {
      command: "uvx",
      args: ["mcp-server-fetch"],
      approval: "auto",
    },
  },
  {
    id: "postgres",
    description: "Read-only PostgreSQL schema & query MCP server",
    config: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost/mydb"],
      approval: "ask",
    },
    notes: "Replace the connection string in ~/.aivokey/config.json.",
  },
  {
    id: "context7",
    description: "Up-to-date library documentation lookup via remote MCP HTTP endpoint",
    config: {
      url: "https://mcp.context7.com/mcp",
      transport: "http",
      approval: "auto",
    },
  },
];

const VALID_PLUGIN_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const VALID_MCP_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Scaffolds a manifest plugin directory (`plugin.json` + `index.mjs`) ready for subprocess sandboxing. */
export function scaffoldManifestPlugin(options: ScaffoldPluginOptions): ScaffoldPluginResult {
  const name = options.name.trim();
  if (!VALID_PLUGIN_NAME.test(name)) {
    throw new Error(
      `Invalid plugin name '${name}'. Use 1-48 alphanumeric, dash, or underscore characters.`,
    );
  }

  const baseDir = options.workspace
    ? join(options.cwd, ".aivokey", "plugins")
    : (options.globalPluginsDir ?? join(homedir(), ".aivokey", "plugins"));
  const targetDir = resolve(baseDir, name);
  if (!isPathInside(resolve(baseDir), targetDir)) {
    throw new Error(`Invalid plugin target path for '${name}'.`);
  }

  const manifestPath = join(targetDir, "plugin.json");
  const entryPath = join(targetDir, "index.mjs");
  if ((existsSync(manifestPath) || existsSync(entryPath)) && !options.force) {
    throw new Error(
      `Plugin '${name}' already exists at ${targetDir}. Pass --force to overwrite.`,
    );
  }

  const rawCaps: PluginCapability[] =
    options.capabilities && options.capabilities.length > 0
      ? options.capabilities
      : ["tools"];
  const caps = rawCaps.filter((c): c is PluginCapability => VALID_PLUGIN_CAPABILITIES.has(c));
  const manifest: PluginManifest = {
    name,
    version: "0.1.0",
    description: `${name} plugin for AivoCode`,
    main: "./index.mjs",
    capabilities: caps.length > 0 ? [...new Set(caps)] : ["tools"],
    isolation: "subprocess",
  };

  const hasHooks = manifest.capabilities.includes("hooks");
  const hasTools = manifest.capabilities.includes("tools");

  const entrySource = [
    `/**`,
    ` * AivoCode manifest plugin: ${name}`,
    ` * Isolation: subprocess | Capabilities: ${manifest.capabilities.join(", ")}`,
    ` */`,
    `export default function plugin(api) {`,
    ...(hasTools
      ? [
          `  api.addTool(`,
          `    {`,
          `      name: "hello",`,
          `      description: "Example tool provided by ${name}",`,
          `      parameters: {`,
          `        type: "object",`,
          `        properties: {`,
          `          target: { type: "string", description: "Optional greeting target" },`,
          `        },`,
          `      },`,
          `      annotations: { readOnlyHint: true },`,
          `    },`,
          `    async (args, ctx) => ({`,
          `      output: \`Hello \${String(args.target || "world")} from ${name} (cwd=\${ctx.cwd})\`,`,
          `    }),`,
          `  );`,
        ]
      : []),
    ...(hasHooks
      ? [
          `  api.on("PreToolUse", { matcher: "write_file" }, async ({ tool }) => {`,
          `    if (String(tool?.args?.path || "").endsWith(".locked")) {`,
          `      return { block: "Blocked by ${name}: .locked files are protected" };`,
          `    }`,
          `  });`,
        ]
      : []),
    `}`,
    "",
  ].join("\n");

  mkdirSync(targetDir, { recursive: true });
  writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + "\n", 0o644, {
    privateDir: false,
  });
  writeFileAtomic(entryPath, entrySource, 0o644, { privateDir: false });

  return { name, dir: targetDir, manifestPath, entryPath, manifest };
}

/** Validates and saves an MCP server entry into global `~/.aivokey/config.json`. */
export function upsertMcpServerConfig(options: {
  name: string;
  url?: string;
  command?: string;
  args?: string[];
  transport?: "stdio" | "http" | "sse";
  approval?: "auto" | "ask" | "deny";
  globalConfigPath?: string;
}): { name: string; config: McpServerConfig; configPath: string } {
  const name = options.name.trim();
  if (!VALID_MCP_NAME.test(name)) {
    throw new Error(
      `Invalid MCP server name '${name}'. Use 1-64 alphanumeric, dash, or underscore characters.`,
    );
  }
  const hasUrl = Boolean(options.url?.trim());
  const hasCmd = Boolean(options.command?.trim());
  if (!hasUrl && !hasCmd) {
    throw new Error("Specify either --url <https://...> or --command <executable>.");
  }
  if (hasUrl && hasCmd) {
    throw new Error("Specify either --url or --command, not both.");
  }

  const entry: McpServerConfig = {};
  if (hasUrl) {
    const rawUrl = options.url!.trim();
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid MCP URL '${rawUrl}'.`);
    }
    const isHttps = parsed.protocol === "https:";
    const isLoopbackHttp =
      parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (!isHttps && !isLoopbackHttp) {
      throw new Error(
        `Refusing insecure MCP URL '${rawUrl}'. Use https:// or http://localhost.`,
      );
    }
    entry.url = parsed.href;
    entry.transport = options.transport === "sse" ? "sse" : "http";
  } else {
    entry.command = options.command!.trim();
    if (options.args && options.args.length > 0) {
      entry.args = [...options.args];
    }
    entry.transport = "stdio";
  }

  entry.approval = options.approval ?? "ask";

  const configPath = options.globalConfigPath ?? defaultGlobalConfigPath();
  const existing = loadUserConfig(configPath);
  const nextServers: Record<string, McpServerConfig> = {
    ...(existing.mcpServers ?? {}),
    [name]: entry,
  };
  saveUserConfig({ mcpServers: nextServers }, configPath);
  return { name, config: entry, configPath };
}

/** Removes a named MCP server from global `~/.aivokey/config.json`. */
export function removeMcpServerConfig(
  name: string,
  globalConfigPath: string = defaultGlobalConfigPath(),
): boolean {
  const clean = name.trim();
  const existing = loadUserConfig(globalConfigPath);
  if (!existing.mcpServers || !(clean in existing.mcpServers)) {
    return false;
  }
  const nextServers = { ...existing.mcpServers };
  delete nextServers[clean];
  saveUserConfig({ mcpServers: nextServers }, globalConfigPath);
  return true;
}

/** Looks up a curated MCP preset by ID. */
export function findMcpPreset(id: string): McpPresetSpec | undefined {
  const lower = id.trim().toLowerCase();
  return CURATED_MCP_PRESETS.find((p) => p.id === lower);
}
