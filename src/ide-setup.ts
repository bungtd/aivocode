/**
 * IDE Auto-Configurator (`aivo ide status` & `aivo ide setup <ide>`).
 *
 * Safely configures ACP integration (`aivo acp`) for Zed, VS Code, Cursor, and
 * JetBrains with JSONC-tolerant parsing, timestamped `.bak` backups, `--dry-run`
 * previews, and zero secret material (credentials always remain in `~/.aivokey/config.json`).
 */
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./fs-util.js";

export type SupportedIde = "zed" | "vscode" | "cursor" | "jetbrains";

export const SUPPORTED_IDES: readonly SupportedIde[] = [
  "zed",
  "vscode",
  "cursor",
  "jetbrains",
];

export interface IdeTargetInfo {
  ide: SupportedIde;
  label: string;
  path: string;
  scope: "global" | "workspace";
  protocol: "acp";
}

export interface IdeSetupOptions {
  cwd?: string;
  workspace?: boolean;
  dryRun?: boolean;
  command?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export interface IdeSetupResult {
  ide: SupportedIde;
  label: string;
  path: string;
  scope: "global" | "workspace";
  status: "created" | "updated" | "unchanged" | "would-create" | "would-update";
  backupPath?: string;
  content: string;
  notes: string[];
}

export interface IdeStatusEntry {
  ide: SupportedIde;
  label: string;
  path: string;
  scope: "global" | "workspace";
  configExists: boolean;
  configured: boolean;
}

const IDE_LABELS: Record<SupportedIde, string> = {
  zed: "Zed Editor",
  vscode: "Visual Studio Code",
  cursor: "Cursor",
  jetbrains: "JetBrains IDEs (IntelliJ / WebStorm / PyCharm)",
};

export function normalizeSupportedIde(raw: string): SupportedIde | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "zed") return "zed";
  if (lower === "vscode" || lower === "vs-code" || lower === "code") return "vscode";
  if (lower === "cursor") return "cursor";
  if (
    lower === "jetbrains" ||
    lower === "intellij" ||
    lower === "webstorm" ||
    lower === "pycharm" ||
    lower === "idea"
  ) {
    return "jetbrains";
  }
  return null;
}

/**
 * Strips single-line (`//`), multi-line (`/* ... *\/`) comments, and trailing
 * commas from JSONC files without corrupting string literals such as URLs.
 */
export function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    out += ch;
  }

  // Strip trailing commas before `}` or `]` outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j++;
      if (out[j] === "}" || out[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Resolves the target configuration file path for a supported editor. */
export function resolveIdeConfigPath(
  ide: SupportedIde,
  options: IdeSetupOptions = {},
): IdeTargetInfo {
  const cwd = options.cwd ?? process.cwd();
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const appData = env.APPDATA || join(home, "AppData", "Roaming");
  const xdgConfig = env.XDG_CONFIG_HOME || join(home, ".config");

  if (ide === "zed") {
    const path =
      platform === "win32"
        ? join(appData, "Zed", "settings.json")
        : join(xdgConfig, "zed", "settings.json");
    return { ide, label: IDE_LABELS[ide], path, scope: "global", protocol: "acp" };
  }

  if (ide === "jetbrains") {
    const path = join(home, ".jetbrains", "acp.json");
    return { ide, label: IDE_LABELS[ide], path, scope: "global", protocol: "acp" };
  }

  if (ide === "vscode") {
    if (options.workspace) {
      return {
        ide,
        label: IDE_LABELS[ide],
        path: join(cwd, ".vscode", "settings.json"),
        scope: "workspace",
        protocol: "acp",
      };
    }
    const path =
      platform === "win32"
        ? join(appData, "Code", "User", "settings.json")
        : platform === "darwin"
          ? join(home, "Library", "Application Support", "Code", "User", "settings.json")
          : join(xdgConfig, "Code", "User", "settings.json");
    return { ide, label: IDE_LABELS[ide], path, scope: "global", protocol: "acp" };
  }

  // Cursor
  if (options.workspace) {
    return {
      ide,
      label: IDE_LABELS[ide],
      path: join(cwd, ".cursor", "settings.json"),
      scope: "workspace",
      protocol: "acp",
    };
  }
  const path =
    platform === "win32"
      ? join(appData, "Cursor", "User", "settings.json")
      : platform === "darwin"
        ? join(home, "Library", "Application Support", "Cursor", "User", "settings.json")
        : join(xdgConfig, "Cursor", "User", "settings.json");
  return { ide, label: IDE_LABELS[ide], path, scope: "global", protocol: "acp" };
}

function readExistingConfigObject(filePath: string): {
  exists: boolean;
  data: Record<string, unknown>;
} {
  if (!existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) {
    return { exists: true, data: {} };
  }
  const stripped = stripJsonCommentsAndTrailingCommas(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    throw new Error(
      `Existing IDE config at ${filePath} is not valid JSON/JSONC: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Existing IDE config at ${filePath} must be a JSON object.`);
  }
  return { exists: true, data: parsed };
}

function isAivoConfiguredInObject(ide: SupportedIde, data: Record<string, unknown>): boolean {
  if (ide === "zed" || ide === "jetbrains") {
    const servers = data.agent_servers;
    if (!isPlainObject(servers)) return false;
    const entry = servers.AivoCode;
    return (
      isPlainObject(entry) &&
      typeof entry.command === "string" &&
      Array.isArray(entry.args) &&
      entry.args.includes("acp")
    );
  }
  const acpEntry = data["aivocode.acp"];
  return (
    isPlainObject(acpEntry) &&
    typeof acpEntry.command === "string" &&
    Array.isArray(acpEntry.args) &&
    acpEntry.args.includes("acp")
  );
}

/**
 * Configures an editor to launch AivoCode via ACP (`aivo acp`).
 * Never writes API keys into editor configs; creates a timestamped `.bak` backup
 * before modifying any existing file unless `dryRun` is true.
 */
export function setupIdeIntegration(
  ide: SupportedIde,
  options: IdeSetupOptions = {},
): IdeSetupResult {
  const target = resolveIdeConfigPath(ide, options);
  const command = (options.command ?? "aivo").trim() || "aivo";
  const { exists, data } = readExistingConfigObject(target.path);
  const beforeJson = JSON.stringify(data, null, 2) + "\n";

  const next: Record<string, unknown> = { ...data };
  const notes: string[] = [
    "No API keys were written to the IDE config; authenticate once via `aivo login --browser`.",
  ];

  if (ide === "zed" || ide === "jetbrains") {
    const existingServers = isPlainObject(next.agent_servers) ? { ...next.agent_servers } : {};
    existingServers.AivoCode = {
      command,
      args: ["acp"],
    };
    next.agent_servers = existingServers;
    if (ide === "zed") {
      notes.push("Restart Zed and select 'AivoCode' from the Agent Panel external agents menu.");
    } else {
      notes.push("Restart your JetBrains IDE and open AI Assistant / ACP External Agents.");
    }
  } else {
    next["aivocode.acp"] = {
      command,
      args: ["acp"],
    };
    notes.push(
      `Configured ACP launch entry under "aivocode.acp" (${target.scope} settings). Use any ACP-compatible extension or run \`${command} acp\`.`,
    );
  }

  const afterJson = JSON.stringify(next, null, 2) + "\n";
  if (exists && beforeJson === afterJson) {
    return {
      ide,
      label: target.label,
      path: target.path,
      scope: target.scope,
      status: "unchanged",
      content: afterJson,
      notes,
    };
  }

  if (options.dryRun) {
    return {
      ide,
      label: target.label,
      path: target.path,
      scope: target.scope,
      status: exists ? "would-update" : "would-create",
      content: afterJson,
      notes,
    };
  }

  let backupPath: string | undefined;
  if (exists) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = `${target.path}.aivo-backup-${stamp}.bak`;
    copyFileSync(target.path, backupPath);
  }

  writeFileAtomic(target.path, afterJson, 0o644, { privateDir: false });

  return {
    ide,
    label: target.label,
    path: target.path,
    scope: target.scope,
    status: exists ? "updated" : "created",
    ...(backupPath ? { backupPath } : {}),
    content: afterJson,
    notes,
  };
}

/** Inspects all supported editors to see whether AivoCode ACP is configured. */
export function inspectIdeIntegrations(options: IdeSetupOptions = {}): IdeStatusEntry[] {
  return SUPPORTED_IDES.map((ide) => {
    const target = resolveIdeConfigPath(ide, options);
    let configExists = false;
    let configured = false;
    try {
      const parsed = readExistingConfigObject(target.path);
      configExists = parsed.exists;
      configured = parsed.exists && isAivoConfiguredInObject(ide, parsed.data);
    } catch {
      configExists = existsSync(target.path);
      configured = false;
    }
    return {
      ide,
      label: target.label,
      path: target.path,
      scope: target.scope,
      configExists,
      configured,
    };
  });
}
