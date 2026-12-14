import { stdin, stdout } from "node:process";
import { spawnSync } from "node:child_process";
import type { SessionExportFormat } from "./session-export.js";
import {
  DEFAULT_FAST_MODEL,
  DEFAULT_MODEL,
  listTrustedWorkspaces,
  looksLikeApiKey,
  maskApiKey,
  normalizeGatewayOrigin,
  normalizeModelId,
  resolveConfig,
  saveConfigForWorkspace,
  setPluginEnabledState,
  trustWorkspace,
  untrustWorkspace,
  VALID_EFFORTS,
  VALID_MODES,
  VALID_STRATEGIES,
  VALID_TEAMS,
  VALID_WIRES,
  type AivoWire,
  type PermissionMode,
  type ReasoningEffort,
  type UserConfigFile,
} from "./config.js";
import {
  DEFAULT_AIVOKEY_CATALOG,
  fetchModels,
  filterEligibleModelsForAccount,
  formatKeyStatusSummary,
  formatMicroUsd,
  inspectKey,
  recommendCodingModels,
  type AivoModelInfo,
  type KeyInspectStatus,
} from "./aivokey-client.js";
import { interactiveSelect } from "./ui/select.js";
import { AivoAgent } from "./agent.js";
import { BudgetExceededError } from "./budget.js";
import { ShellSandbox, type NetworkAccess, type SandboxMode } from "./sandbox.js";
import { formatDetailedStatus, formatModelsTable, startInteractiveRepl } from "./repl.js";
import { startFullScreenTui } from "./ui/fullscreen.js";
import { AIVO_CLIENT_VERSION } from "./client-identity.js";
import { BrowserAuthError, runBrowserDeviceLogin } from "./browser-auth.js";
import { EVENT_STREAM_VERSION, createJsonlEventSink, todoEvent, toolEndEvent } from "./events.js";
import {
  Tracer,
  loadPersistedMetrics,
  normalizeOtlpTracesUrl,
  persistMetricsSnapshot,
} from "./telemetry.js";
import { checkForUpdate, formatUpdateNotice, runUpdate } from "./update.js";
import { AGENT_TEAMS, type TeamId } from "./teams.js";
import { SessionStore } from "./session.js";
import { McpManager } from "./mcp.js";
import { McpAuthStore } from "./mcp-oauth.js";
import { LspManager } from "./lsp.js";
import { HookRunner, loadCustomCommands } from "./hooks.js";
import { PluginRuntime, VALID_PLUGIN_CAPABILITIES, type PluginCapability } from "./plugins.js";
import { runWorkspaceInit } from "./init.js";
import {
  VALID_REVIEW_SEVERITIES,
  type ReviewOutputFormat,
  type ReviewSeverity,
} from "./review.js";
import {
  CURATED_MCP_PRESETS,
  findMcpPreset,
  removeMcpServerConfig,
  scaffoldManifestPlugin,
  upsertMcpServerConfig,
} from "./scaffolding.js";
import {
  inspectIdeIntegrations,
  normalizeSupportedIde,
  setupIdeIntegration,
  SUPPORTED_IDES,
} from "./ide-setup.js";
import {
  buildSchemaCorrectionPrompt,
  buildStructuredOutputInstruction,
  extractJsonCandidate,
  loadOutputSchema,
  validateAgainstJsonSchema,
} from "./schema-validate.js";
import { runReviewSubcommand } from "./cli/review-cmd.js";
import { runSessionsSubcommand } from "./cli/sessions-cmd.js";
import {
  c,
  createTerminalSanitizer,
  renderTodoBoard,
  renderToolCallCard,
  sanitizeTerminalText,
  TerminalSpinner,
} from "./ui/theme.js";
import { renderUnifiedDiff } from "./ui/markdown.js";
import { interactiveConfirmBar } from "./ui/composer.js";

export type CliCommand =
  | "repl"
  | "mini"
  | "run"
  | "workflow"
  | "init"
  | "review"
  | "ide"
  | "teams"
  | "config"
  | "trust"
  | "models"
  | "status"
  | "doctor"
  | "login"
  | "sessions"
  | "mcp"
  | "lsp"
  | "hooks"
  | "plugins"
  | "acp"
  | "trace"
  | "metrics"
  | "update"
  | "version"
  | "help";

export interface ParsedCliArgs {
  command: CliCommand;
  prompt: string;
  filter: string;
  sessionId?: string;
  continueLast?: boolean;
  mini?: boolean;
  json?: boolean;
  /** `aivo run --events-json`: newline-delimited JSON event stream. */
  eventsJson?: boolean;
  /** `aivo run --events-json`: include full tool output in events. */
  fullOutput?: boolean;
  /** `--trace <path>`: write a JSONL span trace. */
  tracePath?: string;
  /** `--metrics-json`: print Prometheus metrics at the end of a run. */
  metricsJson?: boolean;
  /** `--metrics-prom`: print Prometheus text at the end of a run. */
  metricsProm?: boolean;
  /** `aivo update --check`: report the newest release without installing. */
  checkUpdate?: boolean;
  /** `aivo update --dry-run`: preview manifest/checksum without downloading or installing. */
  dryRun?: boolean;
  /** `aivo update --allow-unverified`: allow installing from a manifest without SHA-256. */
  allowUnverified?: boolean;
  /** `--trust-workspace`: explicitly trust workspace config/hooks/plugins/MCP/LSP for this invocation. */
  trustWorkspace?: boolean;
  /** `aivo login --browser`: authenticate via RFC 8628 browser device flow. */
  browserLogin?: boolean;
  /** `aivo login --browser --no-open`: do not auto-open the system browser (print URL/code only). */
  noOpenBrowser?: boolean;
  /** `aivo login --browser --auth-url <url>`: override Developer Console origin for device flow. */
  authUrl?: string;
  /** `aivo sessions export --format <md|html>`: output format for session export. */
  exportFormat?: SessionExportFormat;
  /** `aivo sessions export --out <path>`: destination file path (or `-` for stdout). */
  exportOutPath?: string;
  /** `--force`: overwrite existing files in `aivo init` or `aivo plugins init`. */
  force?: boolean;
  /** `aivo init --with-config`: also scaffold non-secret `.aivokey.json`. */
  withConfig?: boolean;
  /** `aivo review --staged`: review staged git changes only. */
  staged?: boolean;
  /** `aivo review --base <branch>`: compare branch against base branch (`base...HEAD`). */
  baseBranch?: string;
  /** `aivo review --fail-on <severity>`: exit with code 2 when findings meet severity. */
  failOn?: ReviewSeverity;
  /** `aivo review --format <text|json|sarif>`: output format for code review. */
  reviewFormat?: ReviewOutputFormat;
  /** `aivo review --comment`: post or update a GitHub Pull Request review comment. */
  reviewComment?: boolean;
  /** `aivo review --pr <number>`: explicit GitHub Pull Request number for `--comment`. */
  reviewPrNumber?: string;
  /** `aivo sessions fork --at <turn>`: fork session up through 1-based user turn N. */
  forkAtTurn?: number;
  /** `aivo -p ... --output-schema <path|json>`: enforce JSON Schema on final output. */
  outputSchema?: string;
  /** `aivo -p ... --schema-retries <n>`: corrective retry turns on schema violation (default 1). */
  schemaRetries?: number;
  /** `aivo plugins init --workspace` / `aivo ide setup --workspace`: project-local scope. */
  workspaceScope?: boolean;
  /** `aivo plugins init --capabilities tools,hooks`: capability list for generated plugin.json. */
  capabilities?: PluginCapability[];
  /** `aivo mcp add --url <url>`: remote MCP server endpoint. */
  mcpUrl?: string;
  /** `aivo mcp add --command <cmd>`: stdio MCP server command. */
  mcpCommand?: string;
  /** `aivo mcp add --args <arg>`: arguments for stdio MCP server. */
  mcpArgs?: string[];
  /** `aivo mcp add --preset <id>`: curated MCP preset ID. */
  mcpPreset?: string;
  /** `aivo mcp add --approval <auto|ask|deny>`: approval policy for MCP server. */
  mcpApproval?: "auto" | "ask" | "deny";
  /** `aivo mcp add --transport <http|sse|stdio>`: MCP transport override. */
  mcpTransport?: "http" | "sse" | "stdio";
  /** Populated when a CLI flag has a missing or invalid value (fail-closed). */
  parseError?: string;
  cliConfig: Partial<UserConfigFile>;
}

const VALID_SANDBOXES = new Set<SandboxMode>(["workspace", "read-only", "danger-full-access"]);

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const cliConfig: Partial<UserConfigFile> = {};
  const positionals: string[] = [];
  let sessionId: string | undefined;
  let continueLast = false;
  let mini = false;
  let json = false;
  let eventsJson = false;
  let fullOutput = false;
  let tracePath: string | undefined;
  let metricsJson = false;
  let metricsProm = false;
  let checkUpdate = false;
  let dryRun = false;
  let allowUnverified = false;
  let trustWorkspaceFlag = false;
  let browserLogin = false;
  let noOpenBrowser = false;
  let authUrl: string | undefined;
  let exportFormat: SessionExportFormat | undefined;
  let exportOutPath: string | undefined;
  let force = false;
  let withConfig = false;
  let staged = false;
  let baseBranch: string | undefined;
  let failOn: ReviewSeverity | undefined;
  let reviewFormat: ReviewOutputFormat | undefined;
  let reviewComment = false;
  let reviewPrNumber: string | undefined;
  let forkAtTurn: number | undefined;
  let outputSchema: string | undefined;
  let schemaRetries: number | undefined;
  let workspaceScope = false;
  let capabilities: PluginCapability[] | undefined;
  let mcpUrl: string | undefined;
  let mcpCommand: string | undefined;
  const mcpArgs: string[] = [];
  let mcpPreset: string | undefined;
  let mcpApproval: "auto" | "ask" | "deny" | undefined;
  let mcpTransport: "http" | "sse" | "stdio" | undefined;
  let parseError: string | undefined;
  let explicitPrompt: string | undefined;
  let filterFlag = "";

  const takeValue = (flag: string, idx: number): { value: string; nextIdx: number } => {
    const next = argv[idx + 1];
    if (next === undefined) {
      if (!parseError) parseError = `Flag '${flag}' requires a value.`;
      return { value: "", nextIdx: idx };
    }
    return { value: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-p" || arg === "--prompt") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      explicitPrompt = taken.value;
    } else if (arg === "-m" || arg === "--model") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) cliConfig.model = normalizeModelId(taken.value);
    } else if (arg === "--fast-model" || arg === "--subagent-model") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) cliConfig.fastModel = normalizeModelId(taken.value);
    } else if (arg === "--architect-model") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) cliConfig.architectModel = normalizeModelId(taken.value);
    } else if (arg === "--builder-model") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) cliConfig.builderModel = normalizeModelId(taken.value);
    } else if (arg === "--reviewer-model") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) cliConfig.reviewerModel = normalizeModelId(taken.value);
    } else if (arg === "--strategy") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = taken.value.trim().toLowerCase() as NonNullable<UserConfigFile["strategy"]>;
      if (val && VALID_STRATEGIES.has(val)) {
        cliConfig.strategy = val;
      } else if (!parseError) {
        parseError = `Invalid --strategy '${taken.value}'. Valid: auto, subagent-driven, native, ask.`;
      }
    } else if (arg === "--wire") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = taken.value.trim().toLowerCase() as AivoWire;
      if (val && VALID_WIRES.has(val)) {
        cliConfig.wire = val;
      } else if (!parseError) {
        parseError = `Invalid --wire '${taken.value}'. Valid: chat, messages, responses.`;
      }
    } else if (arg === "--effort") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = taken.value.trim().toLowerCase() as ReasoningEffort;
      if (val && VALID_EFFORTS.has(val)) {
        cliConfig.reasoningEffort = val;
      } else if (!parseError) {
        parseError = `Invalid --effort '${taken.value}'. Valid: ${[...VALID_EFFORTS].join(", ")}.`;
      }
    } else if (arg === "--mode") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = taken.value.trim().toLowerCase() as PermissionMode;
      if (val && VALID_MODES.has(val)) {
        cliConfig.mode = val;
      } else if (!parseError) {
        parseError = `Invalid --mode '${taken.value}'. Valid: auto, safe, plan.`;
      }
    } else if (arg === "--sandbox") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = taken.value.trim().toLowerCase() as SandboxMode;
      if (val && VALID_SANDBOXES.has(val)) {
        cliConfig.sandbox = val;
      } else if (!parseError) {
        parseError = `Invalid --sandbox '${taken.value}'. Valid: workspace, read-only, danger-full-access.`;
      }
    } else if (arg === "--no-worktrees") {
      cliConfig.worktreeIsolation = false;
    } else if (arg === "--worktrees") {
      cliConfig.worktreeIsolation = true;
    } else if (arg === "--trust-workspace") {
      trustWorkspaceFlag = true;
    } else if (arg === "--browser") {
      browserLogin = true;
    } else if (arg === "--no-open") {
      noOpenBrowser = true;
    } else if (arg === "--auth-url") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) authUrl = taken.value.trim();
    } else if (arg === "--format") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const fmt = taken.value.trim().toLowerCase();
      if (fmt === "md" || fmt === "markdown") {
        exportFormat = "md";
      } else if (fmt === "html" || fmt === "htm") {
        exportFormat = "html";
      } else if (fmt === "text" || fmt === "json" || fmt === "sarif") {
        reviewFormat = fmt;
      } else if (!parseError) {
        parseError = `Invalid --format '${taken.value}'. Valid: md, html, text, json, sarif.`;
      }
    } else if (arg === "--comment") {
      reviewComment = true;
    } else if (arg === "--pr") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const cleaned = taken.value.replace(/^#/, "").trim();
      if (/^\d+$/.test(cleaned)) {
        reviewPrNumber = cleaned;
      } else if (!parseError) {
        parseError = `Invalid --pr '${taken.value}'. Expected a positive Pull Request number.`;
      }
    } else if (arg === "--at") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const parsedTurn = Number.parseInt(taken.value, 10);
      if (/^\d+$/.test(taken.value.trim()) && parsedTurn >= 1) {
        forkAtTurn = parsedTurn;
      } else if (!parseError) {
        parseError = `Invalid --at '${taken.value}'. Expected a positive integer user turn.`;
      }
    } else if (arg === "--output-schema") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) outputSchema = taken.value.trim();
    } else if (arg === "--schema-retries") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const retries = Number.parseInt(taken.value, 10);
      if (/^\d+$/.test(taken.value.trim()) && retries >= 0 && retries <= 5) {
        schemaRetries = retries;
      } else if (!parseError) {
        parseError = `Invalid --schema-retries '${taken.value}'. Expected an integer between 0 and 5.`;
      }
    } else if (arg === "--out" || arg === "-o") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) exportOutPath = taken.value.trim();
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--with-config") {
      withConfig = true;
    } else if (arg === "--staged") {
      staged = true;
    } else if (arg === "--base") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) baseBranch = taken.value.trim();
    } else if (arg === "--fail-on") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const sev = taken.value.trim().toLowerCase() as ReviewSeverity;
      if (VALID_REVIEW_SEVERITIES.has(sev)) {
        failOn = sev;
      } else if (!parseError) {
        parseError = `Invalid --fail-on '${taken.value}'. Valid: critical, high, medium, low, info.`;
      }
    } else if (arg === "--workspace") {
      workspaceScope = true;
    } else if (arg === "--capabilities") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const rawCaps = taken.value
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const valid: PluginCapability[] = [];
      for (const cap of rawCaps) {
        if (VALID_PLUGIN_CAPABILITIES.has(cap as PluginCapability)) {
          valid.push(cap as PluginCapability);
        } else if (!parseError) {
          parseError = `Invalid capability '${cap}'. Valid: tools, hooks, env, network.`;
        }
      }
      if (valid.length > 0) capabilities = valid;
    } else if (arg === "--url") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) mcpUrl = taken.value.trim();
    } else if (arg === "--command") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) mcpCommand = taken.value.trim();
    } else if (arg === "--args") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) {
        for (const piece of taken.value.split(",").map((s) => s.trim()).filter(Boolean)) {
          mcpArgs.push(piece);
        }
      }
    } else if (arg === "--preset") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) mcpPreset = taken.value.trim();
    } else if (arg === "--approval") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = taken.value.trim().toLowerCase();
      if (val === "auto" || val === "ask" || val === "deny") {
        mcpApproval = val;
      } else if (!parseError) {
        parseError = `Invalid --approval '${taken.value}'. Valid: auto, ask, deny.`;
      }
    } else if (arg === "--transport") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = taken.value.trim().toLowerCase();
      if (val === "http" || val === "sse" || val === "stdio") {
        mcpTransport = val;
      } else if (!parseError) {
        parseError = `Invalid --transport '${taken.value}'. Valid: http, sse, stdio.`;
      }
    } else if (arg === "--network") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const net = taken.value.trim().toLowerCase();
      if (net === "allow" || net === "deny") {
        cliConfig.permissions = {
          ...(cliConfig.permissions ?? {}),
          network: net as NetworkAccess,
        };
      } else if (!parseError) {
        parseError = `Invalid --network '${taken.value}'. Valid: allow, deny.`;
      }
    } else if (arg === "--allow-outside-workspace") {
      cliConfig.permissions = {
        ...(cliConfig.permissions ?? {}),
        allowOutsideWorkspace: true,
      };
    } else if (arg === "--team" || arg === "-t") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = taken.value.trim().toLowerCase() as TeamId;
      if (val && VALID_TEAMS.has(val)) {
        cliConfig.team = val;
      } else if (!parseError) {
        parseError = `Invalid --team '${taken.value}'. Valid: ${[...VALID_TEAMS].join(", ")}.`;
      }
    } else if (arg === "--mini") {
      mini = true;
    } else if (arg === "--base-url") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) cliConfig.baseUrl = normalizeGatewayOrigin(taken.value);
    } else if (arg === "--api-key") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) cliConfig.apiKey = taken.value.trim();
    } else if (arg === "--session" || arg === "-s") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) sessionId = taken.value;
    } else if (arg === "--continue" || arg === "-c") {
      continueLast = true;
    } else if (arg === "--web-search") {
      cliConfig.webSearch = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--events-json") {
      eventsJson = true;
    } else if (arg === "--full-output") {
      fullOutput = true;
    } else if (arg === "--trace") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      if (taken.value) tracePath = taken.value;
    } else if (arg === "--metrics-json") {
      metricsJson = true;
    } else if (arg === "--metrics-prom") {
      metricsProm = true;
    } else if (arg === "--max-cost-usd") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const usd = Number(taken.value);
      if (Number.isFinite(usd) && usd > 0) {
        cliConfig.budgets = { ...(cliConfig.budgets ?? {}), maxSessionCostUsd: usd };
      } else if (!parseError) {
        parseError = `Invalid --max-cost-usd '${taken.value}'. Expected a positive number (e.g. 0.50).`;
      }
    } else if (arg === "--max-turns") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const turns = Number.parseInt(taken.value, 10);
      if (/^\d+$/.test(taken.value.trim()) && turns >= 1 && turns <= 200) {
        cliConfig.budgets = { ...(cliConfig.budgets ?? {}), maxTurns: turns };
      } else if (!parseError) {
        parseError = `Invalid --max-turns '${taken.value}'. Expected an integer between 1 and 200.`;
      }
    } else if (arg === "--otlp-endpoint") {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const normalized = normalizeOtlpTracesUrl(taken.value);
      if (normalized) {
        cliConfig.telemetry = { ...(cliConfig.telemetry ?? {}), otlpEndpoint: normalized };
      } else if (!parseError) {
        parseError = `Invalid --otlp-endpoint '${taken.value}'. Expected an http:// or https:// URL.`;
      }
    } else if (arg === "--check") {
      checkUpdate = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--allow-unverified") {
      allowUnverified = true;
    } else if (arg === "--tools") {
      filterFlag = "--tools";
    } else if (arg === "--free") {
      filterFlag = "--free";
    } else if (arg === "-h" || arg === "--help") {
      positionals.unshift("help");
    } else if (arg === "-v" || arg === "--version") {
      positionals.unshift("version");
    } else {
      positionals.push(arg);
    }
  }

  const shared = {
    sessionId,
    continueLast,
    json,
    eventsJson,
    fullOutput,
    tracePath,
    metricsJson,
    metricsProm,
    dryRun,
    allowUnverified,
    trustWorkspace: trustWorkspaceFlag,
    browserLogin,
    noOpenBrowser,
    ...(authUrl ? { authUrl } : {}),
    ...(exportFormat ? { exportFormat } : {}),
    ...(exportOutPath ? { exportOutPath } : {}),
    force,
    withConfig,
    staged,
    ...(baseBranch ? { baseBranch } : {}),
    ...(failOn ? { failOn } : {}),
    ...(reviewFormat ? { reviewFormat } : {}),
    reviewComment,
    ...(reviewPrNumber ? { reviewPrNumber } : {}),
    ...(forkAtTurn !== undefined ? { forkAtTurn } : {}),
    ...(outputSchema ? { outputSchema } : {}),
    ...(schemaRetries !== undefined ? { schemaRetries } : {}),
    workspaceScope,
    ...(capabilities ? { capabilities } : {}),
    ...(mcpUrl ? { mcpUrl } : {}),
    ...(mcpCommand ? { mcpCommand } : {}),
    ...(mcpArgs.length > 0 ? { mcpArgs } : {}),
    ...(mcpPreset ? { mcpPreset } : {}),
    ...(mcpApproval ? { mcpApproval } : {}),
    ...(mcpTransport ? { mcpTransport } : {}),
    ...(parseError ? { parseError } : {}),
    cliConfig,
  };

  if (explicitPrompt !== undefined) {
    return { command: "run", prompt: explicitPrompt, filter: filterFlag, ...shared };
  }

  const first = (positionals[0] ?? "").toLowerCase();
  if (first === "mini") {
    return { command: "mini", prompt: positionals.slice(1).join(" "), filter: filterFlag, mini: true, ...shared };
  }
  if (first === "workflow") {
    return { command: "workflow", prompt: positionals.slice(1).join(" "), filter: filterFlag, mini, ...shared };
  }
  if (first === "init") {
    return { command: "init", prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "review") {
    return { command: "review", prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "ide") {
    return { command: "ide", prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "teams") {
    return { command: "teams", prompt: "", filter: filterFlag, mini, ...shared };
  }
  if (first === "config" || first === "settings") {
    return { command: "config", prompt: positionals.slice(1).join(" "), filter: filterFlag, mini, ...shared };
  }
  if (first === "trust") {
    return { command: "trust", prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "update" || first === "upgrade") {
    return { command: "update", prompt: "", filter: "", checkUpdate, ...shared };
  }
  if (first === "version") {
    return { command: "version", prompt: "", filter: filterFlag, ...shared };
  }
  if (first === "run") {
    return { command: "run", prompt: positionals.slice(1).join(" "), filter: filterFlag, ...shared };
  }
  if (first === "models") {
    return { command: "models", prompt: "", filter: filterFlag || positionals.slice(1).join(" "), ...shared };
  }
  if (first === "status" || first === "key" || first === "usage") {
    return { command: "status", prompt: "", filter: "", ...shared };
  }
  if (first === "doctor") {
    return { command: "doctor", prompt: "", filter: "", ...shared };
  }
  if (first === "mcp") {
    return { command: "mcp", prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "lsp") {
    return { command: "lsp", prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "hooks") {
    return { command: "hooks", prompt: "", filter: "", ...shared };
  }
  if (first === "plugins") {
    return { command: "plugins", prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "acp") {
    return { command: "acp", prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "trace" || first === "metrics") {
    return { command: first, prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "login" || first === "auth") {
    return { command: "login", prompt: positionals[1] ?? "", filter: "", ...shared };
  }
  if (first === "sessions") {
    return { command: "sessions", prompt: positionals.slice(1).join(" "), filter: "", ...shared };
  }
  if (first === "help") {
    return { command: "help", prompt: "", filter: "", ...shared };
  }

  return {
    command: mini ? "mini" : "repl",
    prompt: positionals.join(" "),
    filter: filterFlag,
    mini,
    ...shared,
  };
}

export interface RunCliOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  globalConfigPath?: string;
  fetchFn?: typeof fetch;
  writeOut?: (text: string) => void;
  /** Diagnostics channel; the update notice goes here so stdout stays parseable. */
  writeErr?: (text: string) => void;
  /** Optional browser launcher override for `aivo login --browser` (primarily for tests). */
  openUrlFn?: (url: string) => Promise<boolean>;
  /** Optional polling interval override (ms) for `aivo login --browser` tests. */
  pollIntervalOverrideMs?: number;
  /** Optional sessions storage directory override (primarily for tests). */
  sessionsDir?: string;
  /** Optional home directory override for `aivo ide` config resolution (primarily for tests). */
  homeDir?: string;
}

/**
 * The startup version notice.
 *
 * Deliberately conservative: only interactive launches ask, only once per day
 * (the answer is cached next to the user config), never in CI or when the user
 * opted out, and never on a non-TTY stdout where it would corrupt piped output.
 */
async function checkAvailableUpdateVersion(
  parsed: ParsedCliArgs,
  options: { env?: Record<string, string | undefined>; fetchFn: typeof fetch; globalConfigPath?: string },
): Promise<string | null> {
  if (parsed.json) return null;
  if (parsed.command !== "repl" && parsed.command !== "mini" && !parsed.mini) return null;
  const env = options.env ?? process.env;
  if (env.CI || env.AIVO_NO_UPDATE_CHECK) return null;
  if (!process.stdout.isTTY) return null;
  try {
    const status = await checkForUpdate({
      currentVersion: AIVO_CLIENT_VERSION,
      fetchFn: options.fetchFn,
      globalConfigPath: options.globalConfigPath,
    });
    return status.updateAvailable && status.latest ? status.latest : null;
  } catch {
    return null;
  }
}

async function maybeUpdateNotice(
  parsed: ParsedCliArgs,
  options: { env?: Record<string, string | undefined>; fetchFn: typeof fetch; globalConfigPath?: string },
): Promise<string | null> {
  const latest = await checkAvailableUpdateVersion(parsed, options);
  if (!latest) return null;
  return formatUpdateNotice({
    current: AIVO_CLIENT_VERSION,
    latest,
    updateAvailable: true,
    fromCache: false,
  });
}

async function readPipedStdin(): Promise<string> {
  let text = "";
  for await (const chunk of stdin) {
    text += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
  }
  return text;
}

export async function runCli(argv: string[], opts: RunCliOptions = {}): Promise<number> {
  const parsed = parseCliArgs(argv);
  // `echo "..." | aivo` (or `cat prompt.txt | aivo`) behaves like a one-shot run.
  if (parsed.command === "repl" && !parsed.prompt && !opts.writeOut && !stdin.isTTY) {
    const piped = (await readPipedStdin()).trim();
    if (piped) {
      parsed.command = "run";
      parsed.prompt = piped;
    }
  }
  const writeOut = opts.writeOut ?? ((text: string) => process.stdout.write(text + "\n"));
  const writeErr = opts.writeErr ?? ((text: string) => process.stderr.write(text + "\n"));
  const fetchFn = opts.fetchFn ?? fetch;

  if (parsed.parseError) {
    writeErr(`Error: ${parsed.parseError}`);
    return 1;
  }

  let config = resolveConfig({
    cwd: opts.cwd,
    env: opts.env,
    globalConfigPath: opts.globalConfigPath,
    cli: parsed.cliConfig,
    trustWorkspace: parsed.trustWorkspace,
  });
  const envRef = opts.env ?? process.env;
  if (parsed.command === "run" && !parsed.cliConfig.team && !envRef.AIVOKEY_TEAM) {
    delete config.team;
  }

  if (parsed.command === "version") {
    writeOut(`aivocode ${AIVO_CLIENT_VERSION}`);
    return 0;
  }

  if (parsed.command === "trust") {
    const sub = parsed.prompt.trim().toLowerCase();
    if (sub === "list") {
      const list = listTrustedWorkspaces(config.globalConfigPath);
      if (parsed.json) {
        writeOut(JSON.stringify({ trustedWorkspaces: list }, null, 2));
      } else if (list.length === 0) {
        writeOut("No trusted workspaces configured.");
      } else {
        writeOut(list.map((p) => `  • ${p}`).join("\n"));
      }
      return 0;
    }
    if (sub === "revoke" || sub === "remove") {
      untrustWorkspace(config.cwd, config.globalConfigPath);
      writeOut(`${c.amber("✓")} Revoked trust for workspace: ${config.cwd}`);
      return 0;
    }
    trustWorkspace(config.cwd, config.globalConfigPath);
    writeOut(`${c.emerald("✓")} Trusted workspace: ${config.cwd}`);
    return 0;
  }

  // Interactive workspace trust gate when an untrusted repository defines sensitive project settings.
  if (
    config.untrustedWorkspaceItems &&
    config.untrustedWorkspaceItems.length > 0 &&
    parsed.command !== "help" &&
    parsed.command !== "update"
  ) {
    const itemsList = config.untrustedWorkspaceItems.join(", ");
    if (
      (parsed.command === "repl" || parsed.command === "mini") &&
      stdin.isTTY &&
      stdout.isTTY &&
      !opts.writeOut &&
      !parsed.json &&
      !parsed.eventsJson
    ) {
      const decision = await interactiveConfirmBar(
        `Untrusted workspace (${config.cwd}) defines sensitive project settings: ${itemsList}. Trust this workspace?`,
      );
      if (decision === "always") {
        trustWorkspace(config.cwd, config.globalConfigPath);
        config = resolveConfig({
          cwd: opts.cwd,
          env: opts.env,
          globalConfigPath: opts.globalConfigPath,
          cli: parsed.cliConfig,
          trustWorkspace: true,
        });
      } else if (decision === "yes") {
        config = resolveConfig({
          cwd: opts.cwd,
          env: opts.env,
          globalConfigPath: opts.globalConfigPath,
          cli: parsed.cliConfig,
          trustWorkspace: true,
        });
      }
    } else if (!parsed.json && !parsed.eventsJson) {
      writeErr(
        `⚠ Untrusted workspace: skipped project ${itemsList}. Run 'aivo trust' or pass '--trust-workspace' to enable them.`,
      );
    }
  }

  // One-shot commands cannot prompt for a key or a prompt, so fail fast before network work.
  if (parsed.command === "run" && !parsed.prompt.trim()) {
    writeOut('Usage: aivo run "<prompt>" (or aivo -p "<prompt>")');
    return 1;
  }
  if (parsed.command === "workflow" && !parsed.prompt.trim()) {
    writeOut('Usage: aivo workflow "<goal>" [--team <id>]');
    return 1;
  }
  if (
    (parsed.command === "run" || parsed.command === "workflow" || parsed.command === "review") &&
    !config.apiKey
  ) {
    writeOut(
      "Error: AIVOKEY_API_KEY is not set. Run `aivo login <sk-aivo_...>` or pass `--api-key`.",
    );
    return 1;
  }

  if (parsed.command === "help") {
    writeOut(
      [
        `${c.cyan(c.bold(`◆ AivoCode (\`aivo\`) v${AIVO_CLIENT_VERSION}`))} — Native AI Coding Studio for AivoKey`,
        "",
        c.bold("Usage:"),
        "  aivo                          Launch Interactive TUI Studio",
        "  aivo mini                     Launch compact inline terminal mode",
        "  aivo run \"<prompt>\"           Run a coding task non-interactively",
        "  aivo -p \"<prompt>\"            Alias for `aivo run`",
        "  aivo workflow \"<goal>\"        Execute a multi-stage Specialist Agent Team workflow",
        "  aivo init [--dry-run|--force|--with-config]  Detect stack and scaffold AGENTS.md",
        "  aivo review [--staged|--base main] [--format text|json|sarif] [--out <f>] [--fail-on high] [--comment]",
        "  aivo ide [status|setup <zed|vscode|cursor|jetbrains>] [--workspace] [--dry-run]  Configure IDE ACP integration",
        "  aivo teams                    List all 7 specialist Agent Teams (Full-Stack, Backend, Frontend, Android, Blender 3D, GameDev, Autopilot)",
        "  aivo config [key value]       Inspect or update persistent AivoCode configuration",
        "  aivo trust [list|revoke]      Manage Workspace Trust for project hooks, plugins, MCP & LSP",
        "  aivo models [--tools|--free]  List live AivoKey models, prices & capabilities",
        "  aivo status                   Inspect live AivoKey balance, free tokens & plan quota",
        "  aivo doctor                   Verify AivoKey gateway connectivity, key & model setup",
        "  aivo login [--browser|<key>]  Sign in via browser device flow or save an API key",
        "  aivo sessions [search <q>|fork <id> --at <n>|export <id> --format md|html]  Manage saved sessions",
        "  aivo mcp [presets|add|remove|auth|restart]  Manage & authorize MCP servers/tools",
        "  aivo lsp [--json|restart [srv]]  Inspect or restart LSP servers for code intelligence",
        "  aivo hooks [--json]           Show lifecycle hooks and custom slash commands",
        "  aivo plugins [list|init|enable|disable|inspect <name>] [--json]  Manage manifest & sandboxed plugins",
        "  aivo acp                      Run the Agent Client Protocol server (editor integration)",
        "  aivo metrics [--json]         Print Prometheus or JSON metrics for the current process",
        "  aivo trace <trace.jsonl>      Summarize or export a recorded trace (--json)",
        "  aivo update [--check|--dry-run|--allow-unverified]  Verify SHA-256 & upgrade in place",
        "",
        c.bold("Flags:"),
        `  -m, --model <id>              Canonical model ID (default: ${DEFAULT_MODEL})`,
        "  --fast-model, --subagent-model <id>  Fast model for explore subagents",
        "  --architect-model <id>        Model for Team Stage 1 Architect role",
        "  --builder-model <id>          Model for Team Stage 2 Builder role",
        "  --reviewer-model <id>         Model for QA / Automated Review-Fix gate",
        "  --strategy <auto|subagent-driven|native|ask>  Workflow execution strategy",
        "  -t, --team <id>               Specialist team (fullstack|backend|frontend|android|blender3d|gamedev|autopilot)",
        "  --wire <chat|messages|responses> Protocol wire (default: chat)",
        "  --effort <off|minimal..max>   Reasoning effort level (default: off for instant streaming)",
        "  --mode <auto|safe|plan>       Permission mode (default: auto)",
        "  --sandbox <workspace|read-only|danger-full-access>",
        "                                OS/path sandbox policy (default: workspace)",
        "  --network <allow|deny>        Allow/deny network for permissions and shell sandbox",
        "  --allow-outside-workspace     Allow read/write outside the workspace without asking",
        "  --trust-workspace             Trust workspace .aivokey.json / plugins / hooks for this run",
        "  --worktrees / --no-worktrees  Enable/disable per-subagent git worktree isolation",
        "  --mini                        Use inline terminal mode instead of TUI Studio",
        "  --base-url <url>              AivoKey gateway URL (default: https://api.aivokey.dev)",
        "  --api-key <key>               AivoKey API key (or set AIVOKEY_API_KEY)",
        "  --browser                     Use browser device-flow login with `aivo login`",
        "  --no-open                     Print login URL/code without opening a browser",
        "  --auth-url <url>              Override Developer Console URL for `aivo login --browser`",
        "  -c, --continue                Resume most recent session",
        "  -s, --session <id>            Resume specific session ID",
        "  --json                        Machine-readable final result for one-shot runs",
        "  --output-schema <file|json>   Validate one-shot JSON output against JSON Schema (exit 2 on failure)",
        "  --schema-retries <0..5>       Corrective retries when --output-schema fails (default: 1)",
        "  --events-json                 Newline-delimited JSON event stream (headless/CI)",
        "  --full-output                 Include full tool output in --events-json",
        "  --trace <path>                Write JSONL execution trace to file",
        "  --otlp-endpoint <url>         Export spans live via OTLP/HTTP (or OTEL_EXPORTER_OTLP_ENDPOINT)",
        "  --max-cost-usd <usd>          Stop/confirm when cumulative session cost hits USD cap",
        "  --max-turns <n>               Stop/confirm when steps reach N (1..200)",
        "  --metrics-json / --metrics-prom  Print collected metrics after run",
      ].join("\n"),
    );
    return 0;
  }

  if (parsed.command === "update") {
    const { code } = await runUpdate({
      checkOnly: parsed.checkUpdate,
      dryRun: parsed.dryRun,
      allowUnverified: parsed.allowUnverified,
      json: parsed.json,
      currentVersion: AIVO_CLIENT_VERSION,
      fetchFn,
      globalConfigPath: opts.globalConfigPath,
      writeOut,
    });
    return code;
  }

  if (parsed.command === "teams") {
    writeOut(`${c.cyan("╭─")} ${c.bold("AivoCode Specialist Agent Teams & Workflows")} ${c.cyan("─".repeat(28))}`);
    for (const t of AGENT_TEAMS) {
      writeOut(
        `${c.cyan("│")} ${c.bold(c.emerald(t.id.padEnd(11)))} ${c.bold(c.white(t.name))} ${c.slate(`[${t.roles.map((r) => r.badge).join(" → ")}]`)}`,
      );
      writeOut(`${c.cyan("│")}   ${c.slate(t.description)}`);
      writeOut(
        `${c.cyan("│")}   ${c.teal("Stages:")} ${c.dim(t.workflowStages.map((s) => s.title).join("  →  "))}`,
      );
      writeOut(`${c.cyan("├" + "─".repeat(74))}`);
    }
    writeOut(`${c.cyan("╰" + "─".repeat(74))}`);
    return 0;
  }

  if (parsed.command === "init") {
    const res = runWorkspaceInit({
      cwd: config.cwd,
      dryRun: parsed.dryRun,
      force: parsed.force,
      withConfig: parsed.withConfig,
    });
    if (parsed.json) {
      writeOut(
        JSON.stringify(
          {
            profile: res.profile,
            actions: res.actions.map((a) => ({ file: a.file, path: a.path, status: a.status })),
          },
          null,
          2,
        ),
      );
    } else {
      writeOut(
        [
          `${c.cyan("◆")} ${c.bold(`AivoCode Init — ${sanitizeTerminalText(res.profile.name)}`)}`,
          `  Stack        : ${c.emerald(res.profile.stacks.join(", "))}${res.profile.monorepo ? " (monorepo)" : ""}`,
          ...(res.profile.packageManager
            ? [`  Pkg Manager  : ${c.white(res.profile.packageManager)}`]
            : []),
          `  Team         : ${c.amber(res.profile.recommendedTeam)}`,
          ...(res.profile.recommendedLsp.length > 0
            ? [`  LSP Hints    : ${c.cyan(res.profile.recommendedLsp.join(", "))}`]
            : []),
          "",
          ...res.actions.map((a) => {
            const label =
              a.status === "created" || a.status === "overwritten"
                ? c.emerald(a.status)
                : a.status === "skipped"
                  ? c.amber("skipped (already exists; pass --force to overwrite)")
                  : c.cyan(a.status);
            return `  • ${c.white(a.file)} → ${label}`;
          }),
        ].join("\n"),
      );
    }
    return 0;
  }

  if (parsed.command === "mcp") {
    const mcpTokens = parsed.prompt.trim().split(/\s+/).filter(Boolean);
    const mcpSub = (mcpTokens[0] ?? "").toLowerCase();
    if (mcpSub === "presets") {
      if (parsed.json) {
        writeOut(JSON.stringify({ presets: CURATED_MCP_PRESETS }, null, 2));
      } else {
        writeOut(`${c.cyan("◆")} ${c.bold("Curated MCP Server Presets:")}`);
        for (const preset of CURATED_MCP_PRESETS) {
          writeOut(`  • ${c.bold(c.cyan(preset.id.padEnd(12)))} ${preset.description}`);
          if (preset.notes) writeOut(`    ${c.slate(preset.notes)}`);
        }
        writeOut("");
        writeOut(c.slate("Install: aivo mcp add <name> --preset <id>"));
      }
      return 0;
    }
    if (mcpSub === "add") {
      const targetName = mcpTokens[1]?.trim() || parsed.mcpPreset || "";
      if (!targetName) {
        writeOut(
          "Usage: aivo mcp add <name> (--preset <id> | --url <https://...> | --command <cmd> [--args a,b]) [--approval ask|auto|deny]",
        );
        return 1;
      }
      try {
        let url = parsed.mcpUrl;
        let command = parsed.mcpCommand;
        let args = parsed.mcpArgs;
        let transport = parsed.mcpTransport;
        let approval = parsed.mcpApproval;
        if (parsed.mcpPreset) {
          const preset = findMcpPreset(parsed.mcpPreset);
          if (!preset) {
            writeOut(
              `Unknown MCP preset '${sanitizeTerminalText(parsed.mcpPreset)}'. Run 'aivo mcp presets' to list presets.`,
            );
            return 1;
          }
          url = url ?? preset.config.url;
          command = command ?? preset.config.command;
          args = args ?? preset.config.args;
          transport = transport ?? preset.config.transport;
          approval = approval ?? preset.config.approval;
        }
        const saved = upsertMcpServerConfig({
          name: targetName,
          url,
          command,
          args,
          transport,
          approval,
          globalConfigPath: config.globalConfigPath,
        });
        if (parsed.json) {
          writeOut(JSON.stringify(saved, null, 2));
        } else {
          writeOut(
            `${c.emerald("✓")} Saved MCP server '${sanitizeTerminalText(saved.name)}' to ${saved.configPath}.`,
          );
        }
        return 0;
      } catch (err) {
        writeOut(
          `${c.rose("✗")} ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
        );
        return 1;
      }
    }
    if (mcpSub === "remove" || mcpSub === "rm") {
      const targetName = mcpTokens[1]?.trim() ?? "";
      if (!targetName) {
        writeOut("Usage: aivo mcp remove <name>");
        return 1;
      }
      const removed = removeMcpServerConfig(targetName, config.globalConfigPath);
      if (parsed.json) {
        writeOut(JSON.stringify({ name: targetName, removed }, null, 2));
      } else if (removed) {
        writeOut(
          `${c.amber("✓")} Removed MCP server '${sanitizeTerminalText(targetName)}' from ${config.globalConfigPath}.`,
        );
      } else {
        writeOut(`MCP server '${sanitizeTerminalText(targetName)}' was not found in ${config.globalConfigPath}.`);
        return 1;
      }
      return 0;
    }

    const authMatch = parsed.prompt.match(/^auth(?:\s+(\S+))?$/i);
    if (authMatch) {
      const serverName = authMatch[1]?.trim();
      const servers = config.mcpServers ?? {};
      const names = serverName ? [serverName] : Object.keys(servers);
      if (names.length === 0) {
        writeOut("No MCP servers configured.");
        return 1;
      }
      const { authorizeMcpServer } = await import("./mcp-oauth.js");
      const authStore = new McpAuthStore(config.mcpAuthPath);
      let failed = false;
      for (const name of names) {
        const server = servers[name];
        if (!server?.url) {
          writeOut(`${c.amber("skip")} ${name}: not a remote (HTTP/SSE) server`);
          continue;
        }
        writeOut(`${c.cyan("◆")} Authorizing ${name} (${server.url})...`);
        try {
          const result = await authorizeMcpServer({
            serverName: name,
            serverUrl: server.url,
            fetchFn,
            presentUrl: (url) => writeOut(`Open: ${url}`),
          });
          authStore.set(server.url, {
            serverUrl: server.url,
            tokens: result.tokens,
            registration: result.registration,
            metadata: result.metadata,
            resource: result.resource,
          });
          writeOut(`${c.emerald("✓")} Saved OAuth tokens for ${name}`);
        } catch (err) {
          failed = true;
          writeOut(`${c.rose("✗")} ${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return failed ? 1 : 0;
    }
    const manager = new McpManager(config.mcpServers ?? {}, {
      cwd: config.cwd,
      fetchFn,
      sandbox: {
        mode: config.sandbox ?? "workspace",
        network: config.permissions?.network ?? "allow",
        envAllow: config.permissions?.env,
      },
      oauth: { authPath: config.mcpAuthPath },
    });
    try {
      const restartMatch = parsed.prompt.match(/^restart(?:\s+(.+))?$/i);
      if (restartMatch) {
        const target = restartMatch[1]?.trim();
        try {
          await manager.restart(target);
        } catch (err) {
          writeOut(`MCP restart failed: ${err instanceof Error ? err.message : String(err)}`);
          return 1;
        }
      } else {
        await manager.ensureStarted();
      }
      if (parsed.json) {
        writeOut(JSON.stringify({ servers: manager.getStatuses() }, null, 2));
      } else {
        writeOut(manager.formatStatus());
      }
      return 0;
    } finally {
      manager.dispose();
    }
  }

  if (parsed.command === "lsp") {
    const manager = new LspManager({
      cwd: config.cwd,
      servers: config.lspServers,
      envAllow: config.permissions?.env,
      allowWorkspaceBinaries: Boolean(config.workspaceTrusted),
    });
    try {
      const restartMatch = parsed.prompt.match(/^restart(?:\s+(.+))?$/i);
      if (restartMatch) {
        await manager.restart(restartMatch[1]?.trim());
      }
      if (parsed.json) {
        writeOut(JSON.stringify({ servers: manager.getStatuses() }, null, 2));
      } else {
        writeOut(manager.formatStatus());
      }
      return 0;
    } finally {
      manager.dispose();
    }
  }

  if (parsed.command === "hooks") {
    const runner = new HookRunner({
      cwd: config.cwd,
      config: config.hooks,
      envAllow: config.permissions?.env,
    });
    const customCommands = loadCustomCommands(config.cwd, {
      includeWorkspace: Boolean(config.workspaceTrusted),
    });
    if (parsed.json) {
      writeOut(
        JSON.stringify(
          {
            hooks: config.hooks ?? {},
            customCommands: customCommands.map((command) => ({
              name: command.name,
              description: command.description,
              scope: command.scope,
            })),
          },
          null,
          2,
        ),
      );
    } else {
      writeOut(runner.formatStatus());
      if (customCommands.length > 0) {
        writeOut("");
        writeOut(
          `Custom commands: ${customCommands.map((command) => `/${command.name}`).join(", ")}`,
        );
      }
    }
    return 0;
  }

  if (parsed.command === "plugins") {
    const tokens = parsed.prompt.trim().split(/\s+/).filter(Boolean);
    const sub = (tokens[0] ?? "list").toLowerCase();
    const targetName = tokens[1]?.trim() ?? "";

    if (sub === "init") {
      if (!targetName) {
        writeOut(
          "Usage: aivo plugins init <name> [--workspace] [--capabilities tools,hooks] [--force]",
        );
        return 1;
      }
      try {
        const created = scaffoldManifestPlugin({
          name: targetName,
          cwd: config.cwd,
          workspace: parsed.workspaceScope,
          capabilities: parsed.capabilities,
          force: parsed.force,
        });
        if (parsed.json) {
          writeOut(JSON.stringify(created, null, 2));
        } else {
          writeOut(
            [
              `${c.emerald("✓")} Created manifest plugin '${sanitizeTerminalText(created.name)}' at ${sanitizeTerminalText(created.dir)}`,
              `  • Manifest : ${sanitizeTerminalText(created.manifestPath)}`,
              `  • Entry    : ${sanitizeTerminalText(created.entryPath)}`,
              ...(parsed.workspaceScope
                ? [
                    `  • Enable   : ${c.cyan(`aivo plugins enable ${created.name}`)} (required for workspace plugins)`,
                  ]
                : []),
            ].join("\n"),
          );
        }
        return 0;
      } catch (err) {
        writeOut(
          `${c.rose("✗")} ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
        );
        return 1;
      }
    }

    if (sub === "enable" || sub === "disable") {
      if (!targetName) {
        writeOut(`Usage: aivo plugins ${sub} <plugin-name>`);
        return 1;
      }
      const nextPolicy = setPluginEnabledState(
        targetName,
        sub === "enable",
        config.globalConfigPath,
      );
      if (parsed.json) {
        writeOut(JSON.stringify({ plugin: targetName, enabled: sub === "enable", policy: nextPolicy }, null, 2));
      } else {
        writeOut(
          `${sub === "enable" ? c.emerald("✓") : c.amber("✓")} Plugin '${sanitizeTerminalText(targetName)}' ${sub === "enable" ? "enabled" : "disabled"} in ${config.globalConfigPath}.`,
        );
      }
      return 0;
    }

    const runtime = new PluginRuntime({
      cwd: config.cwd,
      allowWorkspacePlugins: Boolean(config.workspaceTrusted),
      pluginPolicy: config.plugins,
      onNotice: (message) => (parsed.json ? writeErr(message) : writeOut(message)),
    });
    try {
      await runtime.ensureLoaded();
      if (sub === "inspect") {
        if (!targetName) {
          writeOut("Usage: aivo plugins inspect <plugin-name>");
          return 1;
        }
        const rec = runtime.inspectPlugin(targetName);
        if (!rec) {
          writeOut(`Plugin '${sanitizeTerminalText(targetName)}' not found.`);
          return 1;
        }
        if (parsed.json) {
          writeOut(JSON.stringify(rec, null, 2));
        } else {
          writeOut(runtime.formatInspect(targetName));
        }
        return 0;
      }
      if (parsed.json) {
        writeOut(
          JSON.stringify(
            {
              loaded: runtime.loaded,
              discovered: runtime.listDiscovered(),
              tools: [...runtime.tools.keys()],
              hooks: runtime.hooks.map((hook) => ({
                event: hook.event,
                matcher: hook.matcher,
              })),
              skippedWorkspacePlugins: runtime.skippedWorkspacePlugins,
              errors: runtime.errors,
            },
            null,
            2,
          ),
        );
      } else {
        writeOut(runtime.formatStatus());
      }
      return 0;
    } finally {
      runtime.dispose();
    }
  }

  if (parsed.command === "ide") {
    const tokens = parsed.prompt.trim().split(/\s+/).filter(Boolean);
    const sub = (tokens[0] ?? "status").toLowerCase();
    const ideOpts = {
      cwd: config.cwd,
      workspace: parsed.workspaceScope,
      dryRun: parsed.dryRun,
      command: parsed.mcpCommand,
      homeDir: opts.homeDir,
      env: envRef,
    };

    if (sub === "status" || sub === "list") {
      const entries = inspectIdeIntegrations(ideOpts);
      if (parsed.json) {
        writeOut(JSON.stringify({ ides: entries }, null, 2));
      } else {
        writeOut(`${c.cyan("◆")} ${c.bold("AivoCode IDE ACP Integration Status")}`);
        for (const entry of entries) {
          const badge = entry.configured
            ? c.emerald("[configured]")
            : entry.configExists
              ? c.amber("[not configured]")
              : c.slate("[no config file]");
          writeOut(
            `  • ${c.white(entry.ide.padEnd(10))} ${badge}  ${c.slate(sanitizeTerminalText(entry.path))}`,
          );
        }
        writeOut("");
        writeOut(
          c.slate(
            "Configure: aivo ide setup <zed|vscode|cursor|jetbrains> [--workspace] [--dry-run]",
          ),
        );
      }
      return 0;
    }

    if (sub === "setup") {
      const targetRaw = tokens[1] ?? "";
      const ide = normalizeSupportedIde(targetRaw);
      if (!ide) {
        writeOut(
          `Usage: aivo ide setup <${SUPPORTED_IDES.join("|")}> [--workspace] [--dry-run] [--json]`,
        );
        return 1;
      }
      try {
        const res = setupIdeIntegration(ide, ideOpts);
        if (parsed.json) {
          writeOut(JSON.stringify(res, null, 2));
        } else {
          writeOut(
            `${c.emerald("✓")} ${c.bold(res.label)} (${res.scope}) — ${res.status}`,
          );
          writeOut(`  Path   : ${c.white(sanitizeTerminalText(res.path))}`);
          if (res.backupPath) {
            writeOut(`  Backup : ${c.slate(sanitizeTerminalText(res.backupPath))}`);
          }
          if (parsed.dryRun) {
            writeOut("");
            writeOut(res.content.trimEnd());
          }
          for (const note of res.notes) {
            writeOut(`  ${c.slate(note)}`);
          }
        }
        return 0;
      } catch (err) {
        writeErr(
          `Error: ${err instanceof Error ? err.message : String(err)}`,
        );
        return 1;
      }
    }

    writeOut(
      `Usage: aivo ide [status|setup <${SUPPORTED_IDES.join("|")}>] [--workspace] [--dry-run] [--json]`,
    );
    return 1;
  }

  if (parsed.command === "sessions") {
    return runSessionsSubcommand({
      cwd: config.cwd,
      prompt: parsed.prompt,
      sessionId: parsed.sessionId,
      json: Boolean(parsed.json),
      exportFormat: parsed.exportFormat,
      exportOutPath: parsed.exportOutPath,
      forkAtTurn: parsed.forkAtTurn,
      sessionsDir: opts.sessionsDir,
      writeOut,
    });
  }

  if (parsed.command === "acp") {
    if (!config.apiKey) {
      writeErr(
        "Error: AIVOKEY_API_KEY is not set. Run `aivo login <sk-aivo_...>` or pass `--api-key`.\n",
      );
      return 1;
    }
    const { runAcpServer } = await import("./acp.js");
    return runAcpServer({
      config,
      catalog: DEFAULT_AIVOKEY_CATALOG,
      sessionStore: new SessionStore(),
      fetchFn,
      writeErr,
    });
  }

  if (parsed.command === "trace" || parsed.command === "metrics") {
    const { readTraceFile, formatTraceSummary } = await import("./telemetry-cli.js");
    if (parsed.command === "metrics") {
      const { globalMetrics } = await import("./telemetry.js");
      const combined = loadPersistedMetrics();
      combined.mergeFromJSON(globalMetrics.toJSON());
      writeOut(parsed.json ? JSON.stringify(combined.toJSON(), null, 2) : combined.toPrometheus());
      return 0;
    }
    const tracePath = parsed.prompt.trim();
    if (!tracePath) {
      writeOut("Usage: aivo trace <trace.jsonl> [--json]");
      return 1;
    }
    const spans = readTraceFile(tracePath);
    if (spans === null) {
      writeOut(`Trace file not found or unreadable: ${tracePath}`);
      return 1;
    }
    if (parsed.json) {
      writeOut(JSON.stringify({ spans }, null, 2));
    } else {
      writeOut(formatTraceSummary(spans));
    }
    return 0;
  }

  if (parsed.command === "login") {
    let useBrowser = Boolean(parsed.browserLogin);
    let keyToSave = parsed.prompt || parsed.cliConfig.apiKey || "";

    if (!useBrowser && !keyToSave && stdin.isTTY && stdout.isTTY && !opts.writeOut) {
      const method = await interactiveSelect<"browser" | "manual">({
        title: "Sign in to AivoKey",
        initialValue: "browser",
        items: [
          {
            value: "browser",
            label: "Login via Browser",
            badge: "[Recommended]",
            detail: "Authorize safely in AivoKey Developer Console (RFC 8628 device flow)",
          },
          {
            value: "manual",
            label: "Enter API Key manually",
            detail: "Paste an existing AivoKey API key (avk-... / sk-...)",
          },
        ],
      });
      if (!method) {
        writeOut(c.slate("Login cancelled."));
        return 0;
      }
      if (method === "browser") {
        useBrowser = true;
      } else {
        const { createInterface } = await import("node:readline/promises");
        const rl = createInterface({ input: stdin, output: stdout });
        try {
          keyToSave = (await rl.question("Paste your AivoKey API key: ")).trim();
        } finally {
          rl.close();
        }
      }
    }

    if (useBrowser) {
      const ac = new AbortController();
      const onSigInt = () => ac.abort();
      process.once("SIGINT", onSigInt);
      try {
        const result = await runBrowserDeviceLogin({
          baseUrl: config.baseUrl,
          authOrigin: parsed.authUrl,
          fetchFn,
          openBrowser: !parsed.noOpenBrowser,
          openUrlFn: opts.openUrlFn,
          pollIntervalOverrideMs: opts.pollIntervalOverrideMs,
          signal: ac.signal,
          onPrompt: (info) => {
            writeOut(
              [
                "",
                `${c.cyan("╭─")} ${c.bold("AivoKey Browser Login")} ${c.cyan("─".repeat(49))}`,
                `${c.cyan("│")} ${info.openedBrowser ? c.emerald("Opened browser automatically.") : c.amber("Open this URL in your browser:")}`,
                `${c.cyan("│")}   ${c.cyan(sanitizeTerminalText(info.verificationUriComplete))}`,
                `${c.cyan("│")}`,
                `${c.cyan("│")} Verification code : ${c.bold(c.emerald(sanitizeTerminalText(info.userCode)))}`,
                `${c.cyan("│")} Expires in        : ${Math.ceil(info.expiresIn / 60)} minute(s)`,
                `${c.cyan("│")} ${c.slate("Waiting for browser approval (press Ctrl+C to cancel)...")}`,
                `${c.cyan("╰" + "─".repeat(72))}`,
              ].join("\n"),
            );
          },
        });
        keyToSave = result.apiKey;
        if (!parsed.cliConfig.baseUrl && result.gatewayOrigin) {
          config.baseUrl = result.gatewayOrigin;
        }
        writeOut(
          `${c.emerald("✓")} Browser authorization approved${result.scopes.length > 0 ? ` (scopes: ${result.scopes.join(", ")})` : ""}.`,
        );
      } catch (err) {
        const msg =
          err instanceof BrowserAuthError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        writeOut(`${c.rose("✗")} ${sanitizeTerminalText(msg)}`);
        return 1;
      } finally {
        process.removeListener("SIGINT", onSigInt);
      }
    }

    if (!keyToSave) {
      keyToSave = config.apiKey;
    }
    if (!keyToSave) {
      writeOut(
        "Usage: aivo login --browser [--no-open] | aivo login <api-key> [--base-url https://api.aivokey.dev]",
      );
      return 1;
    }
    if (!looksLikeApiKey(keyToSave)) {
      writeOut(
        `${c.amber("⚠")} This does not look like a standard AivoKey key (sk-...). Saving it anyway.`,
      );
    }

    let loginCatalog: AivoModelInfo[] = DEFAULT_AIVOKEY_CATALOG;
    let loginKeyStatus = null as KeyInspectStatus | null;
    let loginKeyErr: string | null = null;
    await Promise.all([
      fetchModels(config.baseUrl, fetchFn, undefined, keyToSave)
        .then((m) => {
          if (m.length > 0) loginCatalog = m;
        })
        .catch(() => {}),
      inspectKey(config.baseUrl, keyToSave, fetchFn)
        .then((k) => {
          loginKeyStatus = k;
        })
        .catch((err) => {
          loginKeyErr = err instanceof Error ? err.message : String(err);
        }),
    ]);

    const eligible = filterEligibleModelsForAccount(loginCatalog, loginKeyStatus, {
      toolsOnly: true,
    });
    const fallbackDefault = eligible.some((m) => m.id === DEFAULT_MODEL)
      ? DEFAULT_MODEL
      : (eligible[0]?.id ?? DEFAULT_MODEL);

    let chosenPrimary = parsed.cliConfig.model ?? fallbackDefault;
    let chosenFast = parsed.cliConfig.fastModel ?? DEFAULT_FAST_MODEL;
    if (!eligible.some((m) => m.id === chosenFast)) {
      chosenFast = chosenPrimary;
    }
    let chosenEffort: ReasoningEffort = parsed.cliConfig.reasoningEffort ?? "off";
    let chosenSubEffort: ReasoningEffort = "low";

    if (stdin.isTTY && stdout.isTTY && !opts.writeOut) {
      if (loginKeyStatus) {
        writeOut(
          `\n${c.emerald("✓")} Verified AivoKey Account: ${sanitizeTerminalText(formatKeyStatusSummary(loginKeyStatus))}`,
        );
      } else {
        writeOut(
          `\n${c.amber("⚠")} Could not verify API key against gateway${loginKeyErr ? ` (${sanitizeTerminalText(loginKeyErr)})` : ""}. Proceeding with offline defaults.`,
        );
      }
      writeOut(
        `  ${c.cyan("◆")} Detected ${c.bold(String(eligible.length))} eligible models for your account (${loginKeyStatus?.mode === "plan" && !loginKeyStatus.fallbackEnabled ? "Plan-filtered" : "All active models"}).\n`,
      );

      const pickedPrimary = await interactiveSelect({
        title: "Step 1/4: Select Default Primary Agent Model (Enter for deepseek-v4.1-flash)",
        initialValue: fallbackDefault,
        items: eligible.map((m) => ({
          value: m.id,
          label: m.id,
          badge: m.id === DEFAULT_MODEL ? "[Default]" : undefined,
          detail: `${Math.round(m.contextWindow / 1000)}K ctx`,
        })),
      });
      if (pickedPrimary) chosenPrimary = pickedPrimary;

      const pickedEffort = await interactiveSelect<ReasoningEffort>({
        title: "Step 2/4: Select Primary Reasoning Effort",
        initialValue: "off",
        items: [
          { value: "off", label: "off", detail: "Fastest direct streaming" },
          { value: "low", label: "low", detail: "Light thinking" },
          { value: "medium", label: "medium", detail: "Balanced reasoning" },
          { value: "high", label: "high", detail: "Deep architectural reasoning" },
          { value: "xhigh", label: "xhigh", detail: "Extended reasoning" },
          { value: "max", label: "max", detail: "Maximum thinking budget" },
        ],
      });
      if (pickedEffort) chosenEffort = pickedEffort;

      const pickedFast = await interactiveSelect({
        title: "Step 3/4: Select Default Subagent / Fast Model (Enter for deepseek-v4.1-flash)",
        initialValue: eligible.some((m) => m.id === DEFAULT_FAST_MODEL)
          ? DEFAULT_FAST_MODEL
          : chosenPrimary,
        items: eligible.map((m) => ({
          value: m.id,
          label: m.id,
          badge: m.id === DEFAULT_FAST_MODEL ? "[Default]" : undefined,
          detail: `${Math.round(m.contextWindow / 1000)}K ctx`,
        })),
      });
      if (pickedFast) chosenFast = pickedFast;

      const pickedSubEffort = await interactiveSelect<ReasoningEffort>({
        title: "Step 4/4: Select Subagent Reasoning Effort",
        initialValue: "low",
        items: [
          { value: "off", label: "off", detail: "No thinking delay on subagents" },
          { value: "low", label: "low", detail: "Light reasoning (Recommended)" },
          { value: "medium", label: "medium", detail: "Balanced reasoning" },
          { value: "high", label: "high", detail: "Deep reasoning" },
          { value: "max", label: "max", detail: "Maximum thinking budget" },
        ],
      });
      if (pickedSubEffort) chosenSubEffort = pickedSubEffort;
    }

    saveConfigForWorkspace(config, {
      apiKey: keyToSave,
      baseUrl: config.baseUrl,
      model: chosenPrimary,
      fastModel: chosenFast,
      reasoningEffort: chosenEffort,
      subagentEffort: chosenSubEffort,
      setupCompleted: true,
    });
    writeOut(
      `${c.emerald("✓")} Saved AivoKey configuration to ${config.globalConfigPath}\n` +
        `  • Key            : ${maskApiKey(keyToSave)}\n` +
        `  • Gateway        : ${config.baseUrl}\n` +
        `  • Primary Model  : ${c.bold(c.emerald(chosenPrimary))} (effort: ${chosenEffort})\n` +
        `  • Subagent Model : ${c.bold(c.teal(chosenFast))} (effort: ${chosenSubEffort})`,
    );
    return 0;
  }

  let catalog: AivoModelInfo[] = DEFAULT_AIVOKEY_CATALOG;
  let keyStatus = null as KeyInspectStatus | null;
  let catalogErr = null as string | null;
  let keyErr = null as string | null;

  const isFastRun =
    parsed.command === "run" &&
    DEFAULT_AIVOKEY_CATALOG.some((m) => m.id === config.model) &&
    !opts.fetchFn;

  if (!isFastRun) {
    const bootSpinner = new TerminalSpinner();
    if (!opts.writeOut) {
      bootSpinner.start("Connecting to AivoKey Gateway...");
    }

    await Promise.all([
      fetchModels(config.baseUrl, fetchFn, undefined, config.apiKey)
        .then((m) => {
          if (m.length > 0) catalog = m;
        })
        .catch((e) => {
          catalogErr = e instanceof Error ? e.message : String(e);
        }),
      config.apiKey
        ? inspectKey(config.baseUrl, config.apiKey, fetchFn)
            .then((k) => {
              keyStatus = k;
            })
            .catch((e) => {
              keyErr = e instanceof Error ? e.message : String(e);
            })
        : Promise.resolve(),
    ]);

    bootSpinner.stop();
  }

  if (!config.fastModel) {
    config.fastModel = DEFAULT_FAST_MODEL;
  }

  if (parsed.command === "models") {
    writeOut(formatModelsTable(catalog, config.model, keyStatus, parsed.filter));
    return 0;
  }

  if (parsed.command === "doctor") {
    const nodeMajor = Number(process.versions.node.split(".")[0] ?? 0);
    const gitCheck = spawnSync("git", ["--version"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    });
    const gitOk = gitCheck.status === 0;
    writeOut(`${c.cyan("╭─")} ${c.bold("AivoCode Doctor")} ${c.cyan("─".repeat(55))}`);
    writeOut(
      `${c.cyan("│")} Node.js        : ${nodeMajor >= 20 ? c.emerald(`OK (v${process.versions.node})`) : c.rose(`UNSUPPORTED (v${process.versions.node}; need >=20)`)}`,
    );
    writeOut(
      `${c.cyan("│")} Git            : ${gitOk ? c.emerald("OK") : c.amber("not found (optional, needed for /diff and branches)")}`,
    );
    const doctorSandbox = new ShellSandbox({
      cwd: config.cwd,
      mode: config.sandbox ?? "workspace",
      network: config.permissions?.network ?? "allow",
    });
    writeOut(`${c.cyan("│")} Sandbox        : ${c.white(doctorSandbox.describe())}`);
    const doctorLsp = new LspManager({
      cwd: config.cwd,
      servers: config.lspServers,
      envAllow: config.permissions?.env,
      allowWorkspaceBinaries: Boolean(config.workspaceTrusted),
    });
    const lspStatuses = doctorLsp.getStatuses();
    doctorLsp.dispose();
    writeOut(
      `${c.cyan("│")} LSP            : ${
        lspStatuses.length === 0
          ? c.amber("not configured (add lspServers to ~/.aivokey/config.json)")
          : c.emerald(
              `${lspStatuses.length} server(s): ${lspStatuses.map((status) => status.name).join(", ")}`,
            )
      }`,
    );
    writeOut(`${c.cyan("│")} Gateway Origin : ${c.white(sanitizeTerminalText(config.baseUrl))}`);
    writeOut(`${c.cyan("│")} API Key        : ${c.white(maskApiKey(config.apiKey))}`);
    writeOut(
      `${c.cyan("│")} Model Catalog  : ${catalogErr ? c.rose(`FAILED (${catalogErr})`) : c.emerald(`OK (${catalog.length} canonical models loaded)`)}`,
    );
    if (!config.apiKey) {
      writeOut(
        `${c.cyan("│")} Key Inspection : ${c.amber("MISSING (set AIVOKEY_API_KEY or run 'aivo login <key>')")}`,
      );
    } else if (keyErr) {
      writeOut(`${c.cyan("│")} Key Inspection : ${c.rose(`FAILED (${keyErr})`)}`);
    } else if (keyStatus) {
      writeOut(
        `${c.cyan("│")} Key Inspection : ${c.emerald(`OK (mode=${keyStatus.mode}, balance=${formatMicroUsd(keyStatus.balanceMicro)})`)}`,
      );
    }
    const rec = recommendCodingModels(catalog, keyStatus, config.model);
    writeOut(
      `${c.cyan("│")} Active Model   : ${c.emerald(config.model)} (recommended fast subagent: ${c.teal(rec.fastModel)})`,
    );
    writeOut(`${c.cyan("╰" + "─".repeat(73))}`);
    return catalogErr || keyErr || !config.apiKey || nodeMajor < 20 ? 1 : 0;
  }

  const sessionStore = new SessionStore();
  let initialSession = parsed.sessionId
    ? (sessionStore.loadSession(parsed.sessionId) ?? undefined)
    : undefined;
  if (!initialSession && parsed.continueLast) {
    const recent = sessionStore.listSessions(1)[0];
    if (recent) initialSession = sessionStore.loadSession(recent.id) ?? undefined;
  }

  let inThinkingBlock = false;
  let thinkingStartMs = 0;
  let streamedAnyText = false;
  const turnSpinner = new TerminalSpinner();
  const textSanitizer = createTerminalSanitizer();
  const reasoningSanitizer = createTerminalSanitizer();
  const closeThinkingBlock = () => {
    if (!inThinkingBlock) return;
    const tail = reasoningSanitizer.flush();
    if (tail) {
      process.stderr.write(c.dim(tail.replace(/\n/g, `\n${c.slate("│ ")}`)));
    }
    const secs = ((Date.now() - thinkingStartMs) / 1000).toFixed(1);
    process.stderr.write(
      `\n${c.slate(`╰─ Thought for ${secs}s ───────────────────────────────────────`)}\n\n`,
    );
    inThinkingBlock = false;
  };
  const suppressStdoutStream = Boolean(
    parsed.json ||
      parsed.outputSchema ||
      (parsed.command === "review" &&
        (parsed.reviewFormat === "sarif" || parsed.reviewFormat === "json")),
  );
  const flushTextStream = () => {
    closeThinkingBlock();
    const tail = textSanitizer.flush();
    if (tail && !suppressStdoutStream && !emitEvent) {
      streamedAnyText = true;
      process.stdout.write(tail);
    }
  };
  const emitEvent = parsed.eventsJson
    ? createJsonlEventSink((line) => writeOut(line.replace(/\n$/, "")))
    : null;
  const streamStartMs = Date.now();
  const otlpEndpoint = config.telemetry?.otlpEndpoint;
  const traceEnabled =
    Boolean(parsed.tracePath) ||
    Boolean(parsed.metricsJson) ||
    Boolean(parsed.metricsProm) ||
    Boolean(otlpEndpoint);
  const tracer = new Tracer({
    enabled: traceEnabled,
    jsonlPath: parsed.tracePath,
    ...(otlpEndpoint
      ? {
          otlp: {
            endpoint: otlpEndpoint,
            headers: config.telemetry?.otlpHeaders,
            serviceName: config.telemetry?.serviceName,
            fetchFn,
          },
        }
      : {}),
  });

  const isEphemeralCommand =
    parsed.command === "status" || parsed.command === "config" || parsed.command === "review";
  const agentConfig =
    parsed.command === "review"
      ? {
          ...config,
          mode: "plan" as const,
          model: config.reviewerModel || config.model,
        }
      : config;
  const agent = new AivoAgent({
    config: agentConfig,
    catalog,
    sessionStore,
    session: initialSession,
    ephemeralSession: isEphemeralCommand,
    readOnlyOnly: parsed.command === "review",
    allowSubagents: parsed.command !== "review",
    fetchFn,
    tracer,
    callbacks: {
      onReasoningDelta: (d) => {
        if (emitEvent) {
          emitEvent({ type: "reasoning", text: d });
          return;
        }
        if (suppressStdoutStream) return;
        turnSpinner.stop();
        const safe = reasoningSanitizer.push(d);
        if (!safe) return;
        if (!inThinkingBlock) {
          inThinkingBlock = true;
          thinkingStartMs = Date.now();
          process.stderr.write(
            `\n${c.slate(`╭─ 💭 Thinking (${agent.config.reasoningEffort}) ──────────────────────────────`)}\n${c.slate("│ ")}`,
          );
        }
        const formatted = safe.replace(/\n/g, `\n${c.slate("│ ")}`);
        process.stderr.write(c.dim(formatted));
      },
      onTextDelta: (d) => {
        if (emitEvent) {
          emitEvent({ type: "text", text: d });
          return;
        }
        if (suppressStdoutStream) return;
        turnSpinner.stop();
        closeThinkingBlock();
        const safe = textSanitizer.push(d);
        if (safe) {
          streamedAnyText = true;
          process.stdout.write(safe);
        }
      },
      onToolCall: (name, args) => {
        if (emitEvent) {
          emitEvent({ type: "tool_start", name, args });
          return;
        }
        if (suppressStdoutStream) return;
        turnSpinner.stop();
        closeThinkingBlock();
        turnSpinner.start(`Running ${name}...`);
        void args;
      },
      onTodoUpdate: (todos) => {
        if (emitEvent) {
          emitEvent(todoEvent(todos));
        }
      },
      onToolCallProgress: (target, bytes, lines, preview) => {
        if (emitEvent) {
          emitEvent({ type: "tool_progress", name: target, bytes, lines, preview });
          return;
        }
        if (parsed.json) return;
        const kb = (bytes / 1024).toFixed(1);
        turnSpinner.update(
          `Streaming ${sanitizeTerminalText(target)} · ${lines} lines (${kb} KB)...`,
        );
      },
      onToolResult: (name, output, isError, details, args) => {
        if (emitEvent) {
          const event = toolEndEvent(name, output, Boolean(isError), details);
          if (!parsed.fullOutput && event.type === "tool_end") {
            event.output = event.output.slice(0, 2_000);
          }
          emitEvent(event);
          return;
        }
        if (suppressStdoutStream) return;
        turnSpinner.stop();
        const card = renderToolCallCard({
          name,
          args: args ?? {},
          status: isError ? "error" : "ok",
          durationMs: details?.durationMs,
          summary: details?.summary,
        });
        process.stderr.write(`\n${card}\n`);
        if (!isError && details?.diff) {
          process.stderr.write(
            renderUnifiedDiff(
              details.diff.filePath,
              details.diff.before,
              details.diff.after,
            ) + "\n",
          );
        }
        if (!isError && name === "todo_write") {
          process.stderr.write(renderTodoBoard(agent.todos) + "\n");
        }
      },
      onNotice: (msg) => {
        if (emitEvent) {
          emitEvent({ type: "notice", message: msg, level: "info" });
          return;
        }
        if (!parsed.json) {
          turnSpinner.stop();
          process.stderr.write(`\n${c.amber(`⚡ ${sanitizeTerminalText(msg)}`)}\n`);
        }
      },
      onBudgetWarning: (warn) => {
        if (emitEvent) {
          emitEvent({
            type: "budget_warning",
            reason: warn.reason,
            pct: warn.pct,
            message: warn.message,
          });
        }
      },
      confirmAction: async (description) => {
        if (emitEvent || parsed.json || !stdin.isTTY) return false;
        turnSpinner.stop();
        const decision = await interactiveConfirmBar(description);
        return decision !== "no";
      },
      confirmActionChoice: async (description) => {
        if (emitEvent || parsed.json || !stdin.isTTY) return "no";
        turnSpinner.stop();
        return interactiveConfirmBar(description);
      },
      chooseStrategy: async ({ teamName, recommendedMode }) => {
        if (!stdin.isTTY || !stdout.isTTY || opts.writeOut) return recommendedMode;
        turnSpinner.stop();
        const picked = await interactiveSelect<"subagent-driven" | "native">({
          title: `Choose Execution Strategy — ${teamName}`,
          initialValue: recommendedMode,
          items: [
            {
              value: "subagent-driven",
              label: "Subagent-Driven Team Workflow",
              badge: "[Recommended]",
              detail: `Multi-stage specialist workflow (${teamName})`,
            },
            {
              value: "native",
              label: "Native Direct Execution",
              badge: "[Fast]",
              detail: "Implement directly in this session + review gate",
            },
          ],
        });
        return picked ?? recommendedMode;
      },
    },
  });

  if (parsed.command === "status") {
    writeOut(formatDetailedStatus(agent, keyStatus));
    agent.dispose();
    return 0;
  }

  if (parsed.command === "config") {
    const { handleSlashCommand } = await import("./repl.js");
    const cleanArg = parsed.prompt.replace(/^set\s+/i, "").trim();
    try {
      const res = await handleSlashCommand(
        cleanArg ? `/config ${cleanArg}` : "/config",
        agent,
        keyStatus,
        fetchFn,
        false,
      );
      writeOut(res.output);
      return 0;
    } finally {
      agent.dispose();
    }
  }

  if (parsed.command === "review") {
    return runReviewSubcommand(agent, {
      cwd: config.cwd,
      prompt: parsed.prompt,
      staged: parsed.staged,
      baseBranch: parsed.baseBranch,
      failOn: parsed.failOn,
      json: Boolean(parsed.json),
      format: parsed.reviewFormat,
      outPath: parsed.exportOutPath,
      comment: parsed.reviewComment,
      prNumber: parsed.reviewPrNumber,
      env: envRef,
      fetchFn,
      hasCustomWriteOut: Boolean(opts.writeOut),
      streamedAnyText: () => streamedAnyText,
      flushTextStream,
      stopSpinner: () => turnSpinner.stop(),
      closeThinkingBlock,
      writeOut,
      writeErr,
    });
  }

  if (parsed.command === "workflow") {
    if (!parsed.prompt.trim()) {
      writeOut('Usage: aivo workflow "<goal>" [--team <id>]');
      agent.dispose();
      return 1;
    }
    if (!config.apiKey) {
      writeOut(
        "Error: AIVOKEY_API_KEY is not set. Run `aivo login <sk-aivo_...>` or pass `--api-key`.",
      );
      agent.dispose();
      return 1;
    }
    try {
      const out = await agent.executeTeamWorkflow(parsed.prompt, config.team);
      flushTextStream();
      if (parsed.json) {
        writeOut(JSON.stringify({ sessionId: agent.session.id, text: out }));
      } else if (opts.writeOut || !streamedAnyText) {
        writeOut(out);
      } else {
        writeOut("");
      }
      return 0;
    } finally {
      turnSpinner.stop();
      closeThinkingBlock();
      await agent.tracer.flush();
      persistMetricsSnapshot(agent.metrics);
      agent.backgroundJobs.stopAll();
      agent.dispose();
    }
  }

  if (parsed.command === "run") {
    if (!parsed.prompt.trim()) {
      writeOut('Usage: aivo run "<prompt>" (or aivo -p "<prompt>")');
      agent.dispose();
      return 1;
    }
    if (!config.apiKey) {
      writeOut(
        "Error: AIVOKEY_API_KEY is not set. Run `aivo login <sk-aivo_...>` or pass `--api-key`.",
      );
      agent.dispose();
      return 1;
    }
    let loadedSchema: { schema: Record<string, unknown>; source: string } | null = null;
    if (parsed.outputSchema) {
      try {
        loadedSchema = loadOutputSchema(parsed.outputSchema, config.cwd);
      } catch (err) {
        writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`);
        agent.dispose();
        return 1;
      }
    }
    const agentT0 = Date.now();
    emitEvent?.({
      type: "start",
      version: EVENT_STREAM_VERSION,
      sessionId: agent.session.id,
      model: agent.config.model,
      cwd: agent.config.cwd,
    });
    try {
      const effectivePrompt = loadedSchema
        ? `${parsed.prompt}${buildStructuredOutputInstruction(loadedSchema.schema)}`
        : parsed.prompt;
      let res;
      try {
        res = await agent.runUserPrompt(effectivePrompt);
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          flushTextStream();
          emitEvent?.({
            type: "budget_exceeded",
            reason: err.info.reason,
            spentMicro: err.info.spentMicro.toString(),
            limitMicro: err.info.limitMicro?.toString() ?? null,
            steps: err.info.steps,
            maxTurns: err.info.maxTurns,
            message: err.message,
          });
          if (parsed.json && !parsed.eventsJson) {
            writeOut(
              JSON.stringify({
                error: err.message,
                code: err.code,
                reason: err.info.reason,
                spentMicro: err.info.spentMicro.toString(),
                limitMicro: err.info.limitMicro?.toString() ?? null,
                steps: err.info.steps,
                maxTurns: err.info.maxTurns,
              }),
            );
          } else if (!parsed.eventsJson) {
            writeErr(c.rose(`Budget exceeded: ${err.message}`));
          }
          return 2;
        }
        emitEvent?.({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }

      let validatedStructuredOutput: unknown = undefined;
      if (loadedSchema) {
        const maxRetries = parsed.schemaRetries ?? 1;
        let attempt = 0;
        let lastErrors: string[] = [];
        let passed = false;

        while (true) {
          const extracted = extractJsonCandidate(res.finalText);
          if (extracted.ok) {
            const check = validateAgainstJsonSchema(extracted.value, loadedSchema.schema);
            if (check.ok) {
              validatedStructuredOutput = extracted.value;
              passed = true;
              break;
            }
            lastErrors = check.errors;
          } else {
            lastErrors = [extracted.error];
          }

          if (attempt >= maxRetries) break;
          attempt++;
          res = await agent.runUserPrompt(
            buildSchemaCorrectionPrompt(loadedSchema.schema, lastErrors),
          );
        }

        if (!passed) {
          flushTextStream();
          emitEvent?.({
            type: "error",
            code: "schema_validation_failed",
            message: `Output did not match schema (${loadedSchema.source}).`,
            errors: lastErrors,
          });
          if (parsed.json && !parsed.eventsJson) {
            writeOut(
              JSON.stringify(
                {
                  error: `Output did not match schema (${loadedSchema.source}).`,
                  code: "schema_validation_failed",
                  errors: lastErrors,
                  text: res.finalText,
                },
                null,
                2,
              ),
            );
          } else if (!parsed.eventsJson) {
            writeErr(
              c.rose(
                `Schema validation failed (${loadedSchema.source}):\n${lastErrors.map((e) => `  • ${e}`).join("\n")}`,
              ),
            );
          }
          return 2;
        }
      }

      flushTextStream();
      const agentTimeMs = Math.max(1, Date.now() - agentT0);
      emitEvent?.({
        type: "result",
        text: res.finalText,
        steps: res.steps,
        usage: {
          inputTokens: res.turnUsage.inputTokens,
          outputTokens: res.turnUsage.outputTokens,
          cacheReadTokens: res.turnUsage.cacheReadTokens,
          cacheWriteTokens: res.turnUsage.cacheWriteTokens,
        },
        costMicro: res.turnCostMicro.toString(),
        cacheSavedMicro: res.turnCacheSavedMicro.toString(),
        elapsedMs: Date.now() - streamStartMs,
        ...(loadedSchema ? { structuredOutput: validatedStructuredOutput } : {}),
      });
      if (parsed.json && !parsed.eventsJson) {
        writeOut(
          JSON.stringify({
            sessionId: agent.session.id,
            model: agent.config.model,
            text: res.finalText,
            ...(loadedSchema ? { structuredOutput: validatedStructuredOutput } : {}),
            steps: res.steps,
            agentTimeMs,
            usage: res.turnUsage,
            costMicro: res.turnCostMicro.toString(),
            cacheSavedMicro: res.turnCacheSavedMicro.toString(),
          }),
        );
      } else if (loadedSchema && !parsed.eventsJson) {
        writeOut(JSON.stringify(validatedStructuredOutput, null, 2));
      } else if (!parsed.eventsJson) {
        writeOut("");
      }
      if (parsed.metricsProm || parsed.metricsJson) {
        const metrics = agent.metrics;
        if (parsed.metricsJson) {
          writeOut(JSON.stringify(metrics.toJSON(), null, 2));
        } else {
          writeOut(metrics.toPrometheus());
        }
      }
      if (parsed.tracePath) {
        writeErr(`Trace written to ${parsed.tracePath} (${agent.tracer.listSpans().length} spans)`);
      }
      return 0;
    } finally {
      turnSpinner.stop();
      closeThinkingBlock();
      await agent.tracer.flush();
      persistMetricsSnapshot(agent.metrics);
      agent.backgroundJobs.stopAll();
      agent.dispose();
    }
  }

  if (parsed.command === "mini" || parsed.mini) {
    if ((!stdin.isTTY || !stdout.isTTY) && !opts.writeOut) {
      writeOut(
        "`aivo mini` requires an interactive terminal. Use `aivo -p \"<prompt>\"` for one-shot runs.",
      );
      agent.backgroundJobs.stopAll();
      agent.dispose();
      return 1;
    }
    const updateNotice = await maybeUpdateNotice(parsed, {
      env: opts.env,
      fetchFn,
      globalConfigPath: opts.globalConfigPath,
    });
    if (updateNotice) writeErr(c.amber(`◆ ${updateNotice}`));
    try {
      await startInteractiveRepl(
        agent,
        keyStatus,
        fetchFn,
        (label) => turnSpinner.start(label),
        () => turnSpinner.stop(),
      );
      return 0;
    } finally {
      turnSpinner.stop();
      await agent.tracer.flush();
      persistMetricsSnapshot(agent.metrics);
      agent.backgroundJobs.stopAll();
      agent.dispose();
    }
  }

  if (parsed.command === "repl" && (!stdin.isTTY || !stdout.isTTY)) {
    writeOut(
      "AivoCode TUI requires an interactive terminal. Use `aivo -p \"<prompt>\"` for one-shot runs or `aivo mini` in a TTY.",
    );
    agent.backgroundJobs.stopAll();
    agent.dispose();
    return 1;
  }

  const noKeyNotice = !config.apiKey
    ? "No AivoKey API key configured. Run `aivo login <key>` or use /login inside the TUI."
    : null;
  // Launch update check asynchronously in the background so TUI startup is instant!
  const checkUpdatePromise = checkAvailableUpdateVersion(parsed, {
    env: opts.env,
    fetchFn,
    globalConfigPath: opts.globalConfigPath,
  });
  try {
    await startFullScreenTui(
      agent,
      keyStatus,
      fetchFn,
      parsed.prompt,
      noKeyNotice,
      { checkUpdatePromise },
    );
    return 0;
  } finally {
    turnSpinner.stop();
    await agent.tracer.flush();
    persistMetricsSnapshot(agent.metrics);
    agent.backgroundJobs.stopAll();
    agent.dispose();
  }
}
