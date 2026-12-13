import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { endpointUrl, normalizeModelId } from "../config.js";
import { clientHeaders } from "../client-identity.js";
import {
  ClientWebSearchRouter,
  clientWebFetch,
  isPrivateOrLocalHost,
  privateFetchAllowed,
} from "../web.js";
import { detectImageMagic, isImageFilePath, loadImageAttachment } from "../vision.js";
import { executeComputerUse, type ComputerUseAction, type ViewportPresetName } from "../computer-use.js";
import { SelfLearningMemory, type MemoryCategory } from "../memory.js";
import { SkillRegistry } from "../skills.js";
import { auditCodeForSlop } from "../anti-slop.js";
import type { TeamId } from "../teams.js";
import {
  formatLspLocation,
  severityLabel,
  type LspDocumentSymbol,
  type LspManager,
  type LspWorkspaceSymbol,
} from "../lsp.js";
import type { PermissionKind } from "../permissions.js";
import { isPathInside } from "../path-utils.js";
import { buildChildEnv } from "../env-utils.js";
import { BrowserSession } from "../browser.js";
import {
  NotebookError,
  deleteNotebookCell,
  editNotebookCell,
  formatNotebook,
  insertNotebookCell,
  readNotebook,
} from "../notebook.js";
import { killProcessTree } from "../shared/process-tree.js";
import { writeSpillFile } from "../shared/spill-store.js";
import {
  DANGEROUS_SHELL_PATTERNS,
  detectWindowsPowerShellBin,
  extractShellPathCandidates,
  normalizeWindowsShellCommand,
  resolveShellPathCandidate,
} from "./shell-normalize.js";
import {
  expandGlobBraces,
  globToRegExp,
  resolveWorkspacePath,
  walkFiles,
  walkWorkspaceFiles,
} from "./glob-walk.js";
import { applyPatchToWorkspace, stripLineNumberPrefixes } from "./patch-tool.js";
import {
  buildBuiltinToolSpecs,
  formatTodoList,
  type HostCapabilitiesBridge,
  type HostTerminalResult,
  type TodoItem,
  type ToolExecutionDiff,
  type ToolExecutionResult,
  type ToolsetOptions,
} from "./specs.js";

export {
  expandGlobBraces,
  extractShellPathCandidates,
  formatTodoList,
  normalizeWindowsShellCommand,
  stripLineNumberPrefixes,
  walkWorkspaceFiles,
};
export type {
  HostCapabilitiesBridge,
  HostTerminalResult,
  TodoItem,
  ToolExecutionDiff,
  ToolExecutionResult,
  ToolsetOptions,
};

const MAX_INLINE_OUTPUT_CHARS = 32_000;
const MAX_SHELL_CAPTURE_CHARS = 1_000_000;

const LSP_SYMBOL_KINDS: Record<number, string> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enumMember",
  23: "struct",
  24: "event",
  25: "operator",
  26: "typeParameter",
};

function lspSymbolKind(kind: number): string {
  return LSP_SYMBOL_KINDS[kind] ?? `kind:${kind}`;
}

function formatDocumentSymbols(
  symbols: LspDocumentSymbol[],
  relativePath: string,
  depth = 0,
): string[] {
  const lines: string[] = [];
  for (const symbol of symbols) {
    const position = symbol.selectionRange ?? symbol.range;
    lines.push(
      `${"  ".repeat(depth)}${lspSymbolKind(symbol.kind)} ${symbol.name} — ${relativePath}:${position.start.line + 1}:${position.start.character + 1}`,
    );
    if (symbol.children && symbol.children.length > 0) {
      lines.push(...formatDocumentSymbols(symbol.children, relativePath, depth + 1));
    }
  }
  return lines;
}

function formatWorkspaceSymbols(symbols: LspWorkspaceSymbol[], cwd: string): string[] {
  return symbols.map((symbol) => {
    const location = formatLspLocation(
      {
        uri: symbol.location.uri,
        range:
          "range" in symbol.location && symbol.location.range
            ? symbol.location.range
            : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      },
      cwd,
    );
    const container = symbol.containerName ? ` — ${symbol.containerName}` : "";
    return `${lspSymbolKind(symbol.kind)} ${symbol.name}${container} — ${location}`;
  });
}

const AUTO_DIAGNOSTICS_TIMEOUT_MS = 1_500;
const AUTO_DIAGNOSTICS_MAX_ITEMS = 8;

/**
 * Runs a fast post-edit LSP diagnostics pass and returns a compact summary to
 * append to the tool output. Never throws: a missing or slow language server
 * must not fail the edit itself.
 */
async function collectDiagnosticsSummary(
  lspManager: LspManager | undefined,
  absPath: string,
  cwd: string,
): Promise<string> {
  if (!lspManager?.hasServers() || !lspManager.getServerForFile(absPath)) return "";
  try {
    let diagTimer: ReturnType<typeof setTimeout> | undefined;
    const { server, diagnostics } = await Promise.race([
      lspManager.diagnostics(absPath, AUTO_DIAGNOSTICS_TIMEOUT_MS),
      new Promise<{ server: string; diagnostics: never[] }>((resolvePromise) => {
        diagTimer = setTimeout(
          () => resolvePromise({ server: "", diagnostics: [] }),
          AUTO_DIAGNOSTICS_TIMEOUT_MS + 250,
        );
        diagTimer.unref?.();
      }),
    ]).finally(() => {
      if (diagTimer) clearTimeout(diagTimer);
    });
    if (!server || diagnostics.length === 0) return "";
    const relativePath = relative(cwd, absPath).replace(/\\/g, "/") || absPath;
    const lines = diagnostics.slice(0, AUTO_DIAGNOSTICS_MAX_ITEMS).map((diagnostic) => {
      const start = diagnostic.range?.start ?? { line: 0, character: 0 };
      return `${relativePath}:${start.line + 1}:${start.character + 1} [${severityLabel(diagnostic.severity)}] ${diagnostic.message}`;
    });
    const remaining = diagnostics.length - lines.length;
    return `\n\nLSP diagnostics (${server}): ${diagnostics.length}\n${lines.join("\n")}${remaining > 0 ? `\n… ${remaining} more` : ""}`;
  } catch {
    return "";
  }
}

export function createToolset(opts: ToolsetOptions) {
  const memory = opts.memory ?? new SelfLearningMemory();
  const skills = opts.skills ?? new SkillRegistry({ cwd: opts.cwd });
  const webSearchRouter =
    opts.webSearchRouter ??
    new ClientWebSearchRouter({
      loadLocalDshCredentials: opts.fetchFn === undefined,
      fetchFn: opts.fetchFn,
    });
  const extraToolHandlers = new Map<
    string,
    { handler: (args: Record<string, unknown>) => Promise<ToolExecutionResult>; readOnly: boolean }
  >();
  let browserSession: BrowserSession | null = null;
  const getBrowserSession = (): BrowserSession => {
    if (!browserSession) {
      browserSession = new BrowserSession({
        cwd: opts.cwd,
        network: opts.network ?? "allow",
      });
    }
    return browserSession;
  };

  const specs = buildBuiltinToolSpecs(opts);

  // Plugin tools are additional model-callable tools with their own handler.
  if (opts.extraTools && opts.extraTools.length > 0) {
    for (const tool of opts.extraTools) {
      const readOnly = tool.spec.annotations?.readOnlyHint === true;
      // Do not advertise mutating plugin tools in plan/read-only mode.
      if (!readOnly && (opts.readOnlyOnly || opts.mode === "plan")) continue;
      specs.push(tool.spec);
      extraToolHandlers.set(tool.spec.name, { handler: tool.handler, readOnly });
    }
  }

  if (opts.mcpManager) {
    specs.push(
      ...opts.mcpManager.getToolSpecs({
        mode: opts.mode,
        readOnlyOnly: opts.readOnlyOnly ?? false,
      }),
    );
  }

  async function authorizeTool(
    kind: PermissionKind,
    subject: string,
    extra: { absPath?: string; outsideWorkspace?: boolean; label?: string } = {},
  ): Promise<ToolExecutionResult | null> {
    if (opts.permissionEngine) {
      const result = await opts.permissionEngine.authorize(kind, subject, extra);
      if (!result.allowed) {
        return { isError: true, output: `Blocked: ${result.reason ?? `${kind} not allowed`}` };
      }
      return null;
    }
    // Legacy fallback for callers that construct a toolset without a PermissionEngine.
    if (kind === "read" || kind === "webfetch") return null;
    if (opts.mode === "plan" || opts.readOnlyOnly) {
      return {
        isError: true,
        output: `Blocked: '${subject}' is not allowed in plan mode (read-only). Formulate your plan using read/search tools only.`,
      };
    }
    if (opts.mode === "safe") {
      if (!opts.confirmAction) {
        return {
          isError: true,
          output: `Blocked: '${subject}' requires confirmation in safe mode, but no interactive prompt is available.`,
        };
      }
      const ok = await opts.confirmAction(extra.label ?? subject);
      if (!ok) return { isError: true, output: `User declined action: ${subject}` };
    }
    return null;
  }

  async function checkMutationAllowed(actionLabel: string): Promise<ToolExecutionResult | null> {
    return authorizeTool("write", actionLabel, { label: actionLabel });
  }

  async function executeCore(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolExecutionResult> {
    try {
      if (opts.signal?.aborted) {
        return { isError: true, output: `Tool ${name} cancelled by user (turn aborted).` };
      }

      const extraTool = extraToolHandlers.get(name);
      if (extraTool) {
        // Plugin tools run in-process with full Node privileges, so they must obey
        // the same permission gate as built-in mutating tools.
        if ((opts.mode === "plan" || opts.readOnlyOnly) && !extraTool.readOnly) {
          return {
            isError: true,
            output: `Blocked: plugin tool '${name}' is not marked read-only (annotations.readOnlyHint) and plan/read-only mode is active.`,
          };
        }
        if (!extraTool.readOnly) {
          const guard = await checkMutationAllowed(`plugin tool ${name}`);
          if (guard) return guard;
        }
        return await extraTool.handler(args);
      }

      if (opts.mcpManager) {
        const binding = opts.mcpManager.resolveTool(name);
        if (binding) {
          if (binding.approval === "deny") {
            return {
              isError: true,
              output: `Blocked: MCP tool '${binding.server}/${binding.toolName}' is denied by this server's approval policy.`,
            };
          }
          if ((opts.mode === "plan" || opts.readOnlyOnly) && !binding.readOnlyHint) {
            return {
              isError: true,
              output: `Blocked: MCP tool '${binding.server}/${binding.toolName}' is not marked read-only and plan mode is active.`,
            };
          }
          const requiresApproval =
            opts.mode === "safe" ||
            (opts.mode === "auto" && !binding.readOnlyHint && binding.approval !== "auto");
          const description = `MCP tool ${binding.server}/${binding.toolName}(${JSON.stringify(args).slice(0, 120)})`;
          if (opts.permissionEngine) {
            const permKind: PermissionKind = binding.readOnlyHint ? "read" : "shell";
            const evalDecision = opts.permissionEngine.evaluate(
              permKind,
              `mcp:${binding.exposedName}`,
            );
            if (evalDecision.action === "deny") {
              return {
                isError: true,
                output: `Blocked: ${evalDecision.reason}`,
              };
            }
            if (evalDecision.action === "ask" || requiresApproval) {
              if (evalDecision.action === "ask") {
                const decision = await opts.permissionEngine.authorize(
                  permKind,
                  `mcp:${binding.exposedName}`,
                  { label: description },
                );
                if (!decision.allowed) {
                  return {
                    isError: true,
                    output: `Blocked: ${decision.reason ?? `User declined MCP tool: ${binding.server}/${binding.toolName}`}`,
                  };
                }
              } else if (opts.confirmAction) {
                const ok = await opts.confirmAction(description);
                if (!ok) {
                  return {
                    isError: true,
                    output: `User declined MCP tool: ${binding.server}/${binding.toolName}`,
                  };
                }
              } else {
                return {
                  isError: true,
                  output: `Blocked: MCP tool '${binding.server}/${binding.toolName}' requires approval, but no confirmation prompt is available. Set mcpServers.${binding.server}.approval to "auto" to trust this server.`,
                };
              }
            }
          } else if (requiresApproval) {
            if (opts.confirmAction) {
              const ok = await opts.confirmAction(description);
              if (!ok) {
                return {
                  isError: true,
                  output: `User declined MCP tool: ${binding.server}/${binding.toolName}`,
                };
              }
            } else {
              return {
                isError: true,
                output: `Blocked: MCP tool '${binding.server}/${binding.toolName}' requires approval, but no confirmation prompt is available. Set mcpServers.${binding.server}.approval to "auto" to trust this server.`,
              };
            }
          }
          const startedAt = Date.now();
          const result = await opts.mcpManager.callTool(name, args, opts.signal);
          return { ...result, durationMs: Date.now() - startedAt };
        }

        if (name === "mcp_list_resources") {
          const startedAt = Date.now();
          const server = typeof args.server === "string" ? args.server : undefined;
          const output = await opts.mcpManager.listResources(server, opts.signal);
          return {
            output,
            summary: server ? `resources:${server}` : "resources",
            durationMs: Date.now() - startedAt,
          };
        }

        if (name === "mcp_read_resource") {
          const server = typeof args.server === "string" ? args.server.trim() : "";
          const uri = typeof args.uri === "string" ? args.uri.trim() : "";
          if (!server || !uri) {
            return { isError: true, output: "mcp_read_resource requires 'server' and 'uri'." };
          }
          const startedAt = Date.now();
          const result = await opts.mcpManager.readResource(server, uri, opts.signal);
          return { ...result, durationMs: Date.now() - startedAt };
        }

        if (name === "mcp_list_prompts") {
          const startedAt = Date.now();
          const server = typeof args.server === "string" ? args.server : undefined;
          const output = await opts.mcpManager.listPrompts(server, opts.signal);
          return {
            output,
            summary: server ? `prompts:${server}` : "prompts",
            durationMs: Date.now() - startedAt,
          };
        }

        if (name === "mcp_get_prompt") {
          const server = typeof args.server === "string" ? args.server.trim() : "";
          const promptName = typeof args.name === "string" ? args.name.trim() : "";
          if (!server || !promptName) {
            return { isError: true, output: "mcp_get_prompt requires 'server' and 'name'." };
          }
          const rawArgs =
            typeof args.arguments === "object" && args.arguments !== null
              ? (args.arguments as Record<string, unknown>)
              : {};
          const promptArgs: Record<string, string> = {};
          for (const [key, value] of Object.entries(rawArgs)) {
            if (typeof value === "string") promptArgs[key] = value;
            else if (value !== undefined && value !== null) promptArgs[key] = String(value);
          }
          const startedAt = Date.now();
          const result = await opts.mcpManager.getPromptResult(
            server,
            promptName,
            promptArgs,
            opts.signal,
          );
          return { ...result, durationMs: Date.now() - startedAt };
        }
      }

      switch (name) {
        case "read_file": {
          const startedAt = Date.now();
          const rawPath = typeof args.path === "string" ? args.path.trim() : "";
          if (!rawPath) {
            return {
              isError: true,
              output: "read_file error: 'path' parameter is required (must be a non-empty file path).",
            };
          }
          const absPath = resolveWorkspacePath(opts.cwd, rawPath);
          const readDenied = await authorizeTool("read", rawPath, {
            absPath,
            label: `read_file(${rawPath})`,
          });
          if (readDenied) return readDenied;

          let content: string | null = null;
          const diskExists = existsSync(absPath);
          const diskStat = diskExists ? statSync(absPath) : null;
          if (diskStat?.isDirectory()) {
            const entries = readdirSync(absPath, { withFileTypes: true }).map((e) =>
              e.isDirectory() ? `${e.name}/` : e.name,
            );
            return {
              output: `Directory ${rawPath}:\n${entries.join("\n")}`,
              summary: `${entries.length} entries`,
              durationMs: Date.now() - startedAt,
            };
          }

          if (diskExists && isImageFilePath(absPath)) {
            const img = loadImageAttachment(absPath);
            return {
              output: `Loaded image ${rawPath} (${img.mimeType}, ${img.width}x${img.height}, ${Math.round(img.byteSize / 1024)} KB) for visual analysis.`,
              summary: `${img.width}x${img.height} ${img.mimeType}`,
              durationMs: Date.now() - startedAt,
              imageAttachment: img,
            };
          }

          if (opts.hostBridge?.readTextFile && !isImageFilePath(absPath)) {
            const hostContent = await opts.hostBridge
              .readTextFile({ absPath })
              .catch(() => null);
            if (hostContent !== null) {
              if (hostContent.length > 10 * 1024 * 1024) {
                return {
                  isError: true,
                  output: `read_file error: '${rawPath}' exceeds 10 MB; read it in smaller ranges or use grep_search.`,
                };
              }
              if (hostContent.includes("\0")) {
                return {
                  isError: true,
                  output: `read_file error: '${rawPath}' is a binary file. Use vision_analyze for images or run_shell for binary tooling.`,
                };
              }
              content = hostContent;
            }
          }

          if (content === null) {
            if (!diskExists || !diskStat) {
              return { isError: true, output: `File not found: ${rawPath}` };
            }
            if (diskStat.size > 10 * 1024 * 1024) {
              return {
                isError: true,
                output: `read_file error: '${rawPath}' is ${(diskStat.size / (1024 * 1024)).toFixed(1)} MB; read it in smaller ranges or use grep_search.`,
              };
            }
            const rawBuffer = readFileSync(absPath);
            if (rawBuffer.includes(0)) {
              return {
                isError: true,
                output: `read_file error: '${rawPath}' is a binary file. Use vision_analyze for images or run_shell for binary tooling.`,
              };
            }
            content = rawBuffer.toString("utf8");
          }
          const lines = content.split(/\r?\n/);
          const offset = Math.max(1, typeof args.offset === "number" ? Math.floor(args.offset) : 1);
          const limit = Math.max(
            1,
            Math.min(2000, typeof args.limit === "number" ? Math.floor(args.limit) : 2000),
          );
          const slice = lines.slice(offset - 1, offset - 1 + limit);
          let numbered = slice.map((line, i) => `${offset + i}: ${line}`).join("\n");
          const MAX_READ_CHARS = 160_000;
          if (numbered.length > MAX_READ_CHARS) {
            numbered =
              numbered.slice(0, MAX_READ_CHARS) +
              `\n... [Truncated at ${MAX_READ_CHARS} chars; use smaller offset/limit or grep_search]`;
          }
          const footer =
            offset - 1 + limit < lines.length
              ? `\n... (${lines.length - (offset - 1 + limit)} more lines; use offset=${offset + limit})`
              : "";
          return {
            output: numbered + footer,
            summary: `${slice.length} lines`,
            durationMs: Date.now() - startedAt,
          };
        }

        case "vision_analyze": {
          const startedAt = Date.now();
          const rawPath = String(args.path ?? "");
          const absPath = resolveWorkspacePath(opts.cwd, rawPath);
          const readDenied = await authorizeTool("read", rawPath, {
            absPath,
            label: `vision_analyze(${rawPath})`,
          });
          if (readDenied) return readDenied;
          const img = loadImageAttachment(absPath);
          return {
            output: `Attached image ${rawPath} (${img.mimeType}, ${img.width}x${img.height}) for vision inspection.`,
            summary: `${img.width}x${img.height}`,
            durationMs: Date.now() - startedAt,
            imageAttachment: img,
          };
        }

        case "write_file": {
          const startedAt = Date.now();
          const rawPath = typeof args.path === "string" ? args.path.trim() : "";
          if (!rawPath) {
            return {
              isError: true,
              output: "write_file error: 'path' parameter is required (must be a non-empty file path).",
            };
          }
          if (typeof args.content !== "string") {
            return {
              isError: true,
              output: "write_file error: 'content' parameter must be a string (refusing to truncate file on missing content).",
            };
          }
          const content = args.content;
          const absPath = resolveWorkspacePath(opts.cwd, rawPath);
          const guard = await authorizeTool("write", rawPath, {
            absPath,
            label: `write_file(${rawPath})`,
          });
          if (guard) return guard;
          if (existsSync(absPath) && statSync(absPath).isDirectory()) {
            return {
              isError: true,
              output: `write_file error: '${rawPath}' is a directory, not a file.`,
            };
          }
          const hostBefore = opts.hostBridge?.readTextFile
            ? await opts.hostBridge.readTextFile({ absPath }).catch(() => null)
            : null;
          const before =
            hostBefore !== null
              ? hostBefore
              : existsSync(absPath)
                ? readFileSync(absPath, "utf8")
                : "";
          opts.checkpoints.snapshotBeforeWrite(absPath);
          const wroteViaHost = opts.hostBridge?.writeTextFile
            ? await opts.hostBridge.writeTextFile({ absPath, content }).catch(() => false)
            : false;
          if (!wroteViaHost) {
            mkdirSync(dirname(absPath), { recursive: true });
            writeFileSync(absPath, content, "utf8");
          }
          const lineCount = content.split(/\r?\n/).length;
          const lspSummary = await collectDiagnosticsSummary(opts.lspManager, absPath, opts.cwd);
          return {
            output: `Wrote ${rawPath} (${lineCount} lines)${lspSummary}`,
            summary: `${lineCount} lines`,
            durationMs: Date.now() - startedAt,
            diff: { filePath: rawPath, before, after: content },
          };
        }

        case "image_generate": {
          const startedAt = Date.now();
          const prompt = String(args.prompt ?? "").trim();
          if (!prompt) {
            return { isError: true, output: "image_generate error: 'prompt' is required." };
          }
          const rawOut =
            typeof args.outputPath === "string" && args.outputPath.trim()
              ? args.outputPath.trim()
              : "generated-image.png";
          const guard = await authorizeTool("write", rawOut, {
            absPath: resolveWorkspacePath(opts.cwd, rawOut),
            label: `image_generate(${rawOut})`,
          });
          if (guard) return guard;

          const apiKey = (opts.apiKey || process.env.AIVOKEY_API_KEY || "").trim();
          if (!apiKey) {
            return {
              isError: true,
              output: "image_generate error: AivoKey API key is not configured.",
            };
          }
          const baseUrl = opts.baseUrl || "https://api.aivokey.dev";
          const requestedModel = normalizeModelId(
            typeof args.model === "string" && args.model.trim()
              ? args.model
              : opts.defaultImageModel || "gemini-2.5-flash-image",
          );
          const size =
            typeof args.size === "string" && args.size.trim() ? args.size.trim() : "1024x1024";
          const sourceRel =
            typeof args.sourceImagePath === "string" ? args.sourceImagePath.trim() : "";
          if (sourceRel) {
            const readDenied = await authorizeTool("read", sourceRel, {
              absPath: resolveWorkspacePath(opts.cwd, sourceRel),
              label: `image_generate(source=${sourceRel})`,
            });
            if (readDenied) return readDenied;
          }

          const fetchImpl = opts.fetchFn ?? fetch;
          const isEdit = sourceRel.length > 0;
          const url = isEdit
            ? `${endpointUrl(baseUrl, "images").replace(/\/generations$/, "")}/edits`
            : endpointUrl(baseUrl, "images");

          let apiHost = "";
          try {
            apiHost = new URL(url).hostname;
          } catch {
            /* ignore */
          }
          const apiNetDenied = await authorizeTool("webfetch", apiHost || url, {
            label: `image_generate(${apiHost || url})`,
          });
          if (apiNetDenied) return apiNetDenied;

          const reqBody: Record<string, unknown> = {
            model: requestedModel,
            prompt,
            size,
            n: 1,
          };
          if (isEdit) {
            const srcAttachment = loadImageAttachment(resolveWorkspacePath(opts.cwd, sourceRel));
            reqBody.image = srcAttachment.dataUrl;
          }

          const res = await fetchImpl(url, {
            method: "POST",
            headers: {
              ...clientHeaders(),
              "content-type": "application/json",
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(reqBody),
            signal: opts.signal,
          });

          const rawText = await res.text();
          if (!res.ok) {
            return {
              isError: true,
              output: `image_generate failed (${res.status}): ${rawText.slice(0, 500)}`,
            };
          }

          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(rawText) as Record<string, unknown>;
          } catch {
            return {
              isError: true,
              output: `image_generate returned invalid JSON: ${rawText.slice(0, 300)}`,
            };
          }

          const dataArr = Array.isArray(parsed.data) ? parsed.data : [];
          const firstItem =
            dataArr.length > 0 && typeof dataArr[0] === "object" && dataArr[0] !== null
              ? (dataArr[0] as Record<string, unknown>)
              : {};

          const MAX_GENERATED_IMAGE_BYTES = 20 * 1024 * 1024;
          let imgBuffer: Buffer | null = null;
          if (typeof firstItem.b64_json === "string" && firstItem.b64_json.length > 0) {
            imgBuffer = Buffer.from(firstItem.b64_json, "base64");
          } else if (typeof firstItem.url === "string" && firstItem.url.length > 0) {
            let dlUrl: URL;
            try {
              dlUrl = new URL(firstItem.url);
            } catch {
              return { isError: true, output: `image_generate returned invalid image URL.` };
            }
            if (dlUrl.protocol !== "http:" && dlUrl.protocol !== "https:") {
              return {
                isError: true,
                output: `image_generate refused disallowed URL protocol '${dlUrl.protocol}'.`,
              };
            }
            if (!privateFetchAllowed() && isPrivateOrLocalHost(dlUrl.hostname)) {
              return {
                isError: true,
                output: `image_generate refused local/private image download host '${dlUrl.hostname}'.`,
              };
            }
            const dlGuard = await authorizeTool("webfetch", dlUrl.hostname, {
              label: `image_generate download(${dlUrl.hostname})`,
            });
            if (dlGuard) return dlGuard;

            const dlTimeout = AbortSignal.timeout(60_000);
            const dlSignal = opts.signal
              ? typeof AbortSignal.any === "function"
                ? AbortSignal.any([opts.signal, dlTimeout])
                : opts.signal
              : dlTimeout;
            const dl = await fetchImpl(dlUrl.href, { redirect: "manual", signal: dlSignal });
            if (!dl.ok) {
              await dl.body?.cancel().catch(() => {});
              return {
                isError: true,
                output: `image_generate failed downloading generated image (${dl.status}).`,
              };
            }
            const chunks: Uint8Array[] = [];
            let totalBytes = 0;
            if (dl.body) {
              const reader = dl.body.getReader();
              try {
                while (true) {
                  const { value, done } = await reader.read();
                  if (done) break;
                  if (!value) continue;
                  totalBytes += value.byteLength;
                  if (totalBytes > MAX_GENERATED_IMAGE_BYTES) {
                    await reader.cancel().catch(() => {});
                    return {
                      isError: true,
                      output: `image_generate error: downloaded image exceeded 20 MiB limit.`,
                    };
                  }
                  chunks.push(value);
                }
              } finally {
                reader.releaseLock();
              }
              imgBuffer = Buffer.concat(chunks);
            } else {
              const arr = await dl.arrayBuffer();
              if (arr.byteLength > MAX_GENERATED_IMAGE_BYTES) {
                return {
                  isError: true,
                  output: `image_generate error: downloaded image exceeded 20 MiB limit.`,
                };
              }
              imgBuffer = Buffer.from(arr);
            }
          }

          if (!imgBuffer || imgBuffer.length === 0) {
            return {
              isError: true,
              output: `image_generate response contained no image payload: ${rawText.slice(0, 300)}`,
            };
          }
          const magic = detectImageMagic(imgBuffer);
          if (!magic) {
            return {
              isError: true,
              output: `image_generate error: response payload was not a valid PNG, JPEG, GIF, or WebP image.`,
            };
          }

          const absOut = resolveWorkspacePath(opts.cwd, rawOut);
          opts.checkpoints.snapshotBeforeWrite(absOut);
          mkdirSync(dirname(absOut), { recursive: true });
          writeFileSync(absOut, imgBuffer);

          const dimInfo = `${magic.width}x${magic.height} ${magic.mimeType}`;
          const kb = Math.max(1, Math.round(imgBuffer.length / 1024));
          return {
            output: `Generated image using '${requestedModel}' and saved to ${rawOut} (${dimInfo}, ${kb} KB).`,
            summary: `${rawOut} (${dimInfo}, ${kb} KB)`,
            durationMs: Date.now() - startedAt,
          };
        }

        case "edit_file": {
          const startedAt = Date.now();
          const rawPath = typeof args.path === "string" ? args.path.trim() : "";
          if (!rawPath) {
            return {
              isError: true,
              output: "edit_file error: 'path' parameter is required (e.g. path: 'src/index.ts').",
            };
          }
          if (typeof args.oldString !== "string" || args.oldString.length === 0) {
            return {
              isError: true,
              output:
                "edit_file error: 'oldString' must be a non-empty exact snippet. Use write_file for new files.",
            };
          }
          if (typeof args.newString !== "string") {
            return {
              isError: true,
              output:
                "edit_file error: 'newString' parameter must be a string (pass \"\" explicitly to delete code).",
            };
          }
          const rawOld = args.oldString;
          const rawNew = args.newString;
          const replaceAll = args.replaceAll === true;

          const absPath = resolveWorkspacePath(opts.cwd, rawPath);
          const guard = await authorizeTool("write", rawPath, {
            absPath,
            label: `edit_file(${rawPath})`,
          });
          if (guard) return guard;
          if (existsSync(absPath) && statSync(absPath).isDirectory()) {
            return {
              isError: true,
              output: `edit_file error: '${rawPath}' is a directory, not a file. Specify a file path.`,
            };
          }
          const hostOriginal = opts.hostBridge?.readTextFile
            ? await opts.hostBridge.readTextFile({ absPath }).catch(() => null)
            : null;
          if (hostOriginal === null && !existsSync(absPath)) {
            return { isError: true, output: `File not found: ${rawPath}` };
          }
          const original = hostOriginal !== null ? hostOriginal : readFileSync(absPath, "utf8");
          const usesCrlf = original.includes("\r\n");
          const normOriginal = original.replace(/\r\n/g, "\n");

          let targetOld = rawOld.replace(/\r\n/g, "\n");
          let targetNew = rawNew.replace(/\r\n/g, "\n");

          if (!normOriginal.includes(targetOld)) {
            const strippedOld = stripLineNumberPrefixes(targetOld);
            if (strippedOld !== targetOld && normOriginal.includes(strippedOld)) {
              targetOld = strippedOld;
              targetNew = stripLineNumberPrefixes(targetNew);
            }
          }

          let updatedLf: string;
          let replacedCount: number;

          if (normOriginal.includes(targetOld)) {
            const occurrences = normOriginal.split(targetOld).length - 1;
            if (occurrences > 1 && !replaceAll) {
              return {
                isError: true,
                output: `edit_file failed: oldString matched ${occurrences} locations in ${rawPath}. Include more surrounding context or set replaceAll: true.`,
              };
            }
            updatedLf = replaceAll
              ? normOriginal.split(targetOld).join(targetNew)
              : normOriginal.replace(targetOld, () => targetNew);
            replacedCount = replaceAll ? occurrences : 1;
          } else {
            const origLines = normOriginal.split("\n");
            const oldLines = targetOld.split("\n");
            const matchedStarts: number[] = [];
            if (oldLines.length > 0 && oldLines.length <= origLines.length) {
              for (let start = 0; start <= origLines.length - oldLines.length; start++) {
                let allMatch = true;
                for (let k = 0; k < oldLines.length; k++) {
                  if (origLines[start + k]!.trim() !== oldLines[k]!.trim()) {
                    allMatch = false;
                    break;
                  }
                }
                if (allMatch) {
                  matchedStarts.push(start);
                  start += oldLines.length - 1;
                }
              }
            }
            if (matchedStarts.length === 0) {
              return {
                isError: true,
                output: `edit_file failed: oldString not found in ${rawPath}. Read the file again to verify exact contents.`,
              };
            }
            if (matchedStarts.length > 1 && !replaceAll) {
              return {
                isError: true,
                output: `edit_file failed: oldString matched ${matchedStarts.length} locations in ${rawPath}. Include more surrounding context or set replaceAll: true.`,
              };
            }
            const newLines = targetNew.split("\n");
            const nextLines = [...origLines];
            for (let idx = matchedStarts.length - 1; idx >= 0; idx--) {
              nextLines.splice(matchedStarts[idx]!, oldLines.length, ...newLines);
            }
            updatedLf = nextLines.join("\n");
            replacedCount = matchedStarts.length;
          }

          const finalContent = usesCrlf ? updatedLf.replace(/\n/g, "\r\n") : updatedLf;
          opts.checkpoints.snapshotBeforeWrite(absPath);
          const wroteViaHost = opts.hostBridge?.writeTextFile
            ? await opts.hostBridge
                .writeTextFile({ absPath, content: finalContent })
                .catch(() => false)
            : false;
          if (!wroteViaHost) {
            writeFileSync(absPath, finalContent, "utf8");
          }
          const lspSummary = await collectDiagnosticsSummary(opts.lspManager, absPath, opts.cwd);
          return {
            output: `Edited ${rawPath} (${replacedCount} replacement${replacedCount > 1 ? "s" : ""})${lspSummary}`,
            summary: `${replacedCount} replacement${replacedCount > 1 ? "s" : ""}`,
            durationMs: Date.now() - startedAt,
            diff: { filePath: rawPath, before: normOriginal, after: updatedLf },
          };
        }

        case "apply_patch": {
          const bridge = opts.hostBridge;
          return applyPatchToWorkspace({
            cwd: opts.cwd,
            patchText: String(args.patchText ?? ""),
            checkpoints: opts.checkpoints,
            authorizeWrite: (relPath, absPath) =>
              authorizeTool("write", relPath, {
                absPath,
                label: `apply_patch(${relPath})`,
              }),
            collectDiagnostics: (absPath) =>
              collectDiagnosticsSummary(opts.lspManager, absPath, opts.cwd),
            ...(bridge?.readTextFile
              ? { readTextFile: (absPath: string) => bridge.readTextFile!({ absPath }) }
              : {}),
            ...(bridge?.writeTextFile
              ? {
                  writeTextFile: (absPath: string, content: string) =>
                    bridge.writeTextFile!({ absPath, content }),
                }
              : {}),
          });
        }

        case "glob_files": {
          const startedAt = Date.now();
          const pattern = String(args.pattern ?? "**/*");
          const searchRoot = args.path
            ? resolveWorkspacePath(opts.cwd, String(args.path))
            : opts.cwd;
          const includeHidden = args.hidden === true;
          const readDenied = await authorizeTool("read", String(args.path ?? "."), {
            absPath: searchRoot,
            label: `glob_files(${String(args.path ?? ".")})`,
          });
          if (readDenied) return readDenied;
          const allFiles = walkFiles(searchRoot, includeHidden);
          const rx = globToRegExp(pattern);
          const matched = allFiles
            .map((abs) => relative(searchRoot, abs).replace(/\\/g, "/"))
            .filter((rel) => rx.test(rel) || rx.test(rel.split("/").pop() ?? ""));
          const shown = matched.slice(0, 200);
          return {
            output:
              matched.length > 0
                ? shown.join("\n") +
                  (matched.length > shown.length
                    ? `\n... (${matched.length - shown.length} more matches truncated; narrow the pattern or path)`
                    : "")
                : `No files matched pattern: ${pattern}`,
            summary: `${matched.length} files`,
            durationMs: Date.now() - startedAt,
          };
        }

        case "grep_search": {
          const startedAt = Date.now();
          const pattern = String(args.pattern ?? "");
          if (!pattern) return { isError: true, output: "pattern is required" };
          const searchTarget = args.path
            ? resolveWorkspacePath(opts.cwd, String(args.path))
            : opts.cwd;
          const readDenied = await authorizeTool("read", String(args.path ?? "."), {
            absPath: searchTarget,
            label: `grep_search(${String(args.path ?? ".")})`,
          });
          if (readDenied) return readDenied;
          const literal = args.literal === true;
          const caseSensitive = args.caseSensitive !== false;
          const flags = caseSensitive ? "" : "i";
          const rx = literal
            ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags)
            : new RegExp(pattern, flags);

          const includeRx =
            typeof args.include === "string" && args.include.trim()
              ? globToRegExp(args.include.trim())
              : null;

          const files =
            existsSync(searchTarget) && statSync(searchTarget).isFile()
              ? [searchTarget]
              : walkFiles(searchTarget, false);

          const matches: string[] = [];
          let truncated = false;
          let scanned = 0;
          for (const file of files) {
            if (opts.signal?.aborted) {
              return { isError: true, output: "grep_search cancelled by user." };
            }
            if (matches.length >= 100) {
              truncated = true;
              break;
            }
            const rel = relative(opts.cwd, file).replace(/\\/g, "/");
            if (includeRx && !includeRx.test(rel) && !includeRx.test(rel.split("/").pop() ?? "")) {
              continue;
            }
            try {
              if (statSync(file).size > 5 * 1024 * 1024) continue;
            } catch {
              continue;
            }
            let text: string;
            try {
              text = await readFile(file, "utf8");
            } catch {
              continue;
            }
            if (text.includes("\0")) continue;
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (rx.test(lines[i]!)) {
                matches.push(`${rel}:${i + 1}: ${lines[i]!.slice(0, 240)}`);
                if (matches.length >= 100) {
                  truncated = true;
                  break;
                }
              }
            }
            scanned++;
            // Give the TUI spinner / key handling a chance on large repositories.
            if (scanned % 25 === 0) {
              await new Promise<void>((resolveYield) => setImmediate(resolveYield));
            }
          }

          return {
            output:
              matches.length > 0
                ? matches.join("\n") +
                  (truncated ? "\n... (results capped at 100 matches; narrow the search)" : "")
                : `No matches found for: ${pattern}`,
            summary: `${matches.length} matches`,
            durationMs: Date.now() - startedAt,
          };
        }

        case "code_search":
        case "web_search": {
          if (opts.webSearchEnabled === false) {
            return {
              isError: true,
              output: "Web search is currently disabled in settings (enable with `/web on`).",
            };
          }
          const startedAt = Date.now();
          const query = String(args.query ?? "").trim();
          if (!query) return { isError: true, output: "query is required" };
          const networkDenied = await authorizeTool("webfetch", `search:${query}`, {
            label: "web_search",
          });
          if (networkDenied) return networkDenied;
          const maxResults = typeof args.maxResults === "number" ? args.maxResults : 8;
          const searchType =
            name === "code_search"
              ? "code"
              : args.type === "fast" || args.type === "deep" || args.type === "code"
                ? args.type
                : "auto";
          const livecrawl = args.livecrawl === "preferred" ? "preferred" : "fallback";
          const res = await webSearchRouter.search({
            query,
            maxResults,
            type: searchType,
            livecrawl,
            signal: opts.signal,
          });
          const formatted = res.sources
            .map(
              (s, idx) =>
                `${idx + 1}. **${s.title}**\n   URL: ${s.url}${s.publishedAt ? `\n   Published: ${s.publishedAt}` : ""}${s.snippet ? `\n   Highlights: ${s.snippet}` : ""}`,
            )
            .join("\n\n");
          return {
            output:
              res.sources.length > 0
                ? `Search results via ${res.provider} (${res.sources.length} sources):\n\n${formatted}`
                : `No web search results found for: ${query}`,
            summary: `${res.sources.length} results via ${res.provider}`,
            durationMs: Date.now() - startedAt,
          };
        }

        case "web_fetch": {
          const startedAt = Date.now();
          const url = String(args.url ?? "").trim();
          const format =
            args.format === "text" || args.format === "html" ? args.format : "markdown";
          let host = "";
          try {
            host = new URL(url).hostname;
          } catch {
            /* clientWebFetch will return a clearer invalid-URL error */
          }
          const networkDenied = await authorizeTool("webfetch", host || url, {
            label: `web_fetch(${url})`,
          });
          if (networkDenied) return networkDenied;
          const res = await clientWebFetch({
            url,
            format,
            fetchFn: opts.fetchFn,
            signal: opts.signal,
            authorizeHost: async (targetHost, targetUrl) => {
              const hopDenied = await authorizeTool("webfetch", targetHost || targetUrl, {
                label: `web_fetch(${targetUrl})`,
              });
              if (hopDenied) {
                throw new Error(hopDenied.output);
              }
            },
          });
          return {
            output: res.content,
            summary: `${res.contentType.split(";")[0]} (${res.content.length} chars)`,
            durationMs: Date.now() - startedAt,
          };
        }

        case "run_shell": {
          const startedAt = Date.now();
          let command = String(args.command ?? "").trim();
          if (!command) return { isError: true, output: "Empty command" };

          for (const bad of DANGEROUS_SHELL_PATTERNS) {
            if (bad.test(command)) {
              return {
                isError: true,
                output: `Blocked dangerous command pattern: ${command}`,
              };
            }
          }

          const guard = await authorizeTool("shell", command, {
            label: `run_shell: ${command}`,
          });
          if (guard) return guard;

          // Translate cmd.exe / POSIX idioms on Windows PowerShell
          const winShellBin = detectWindowsPowerShellBin();
          if (process.platform === "win32") {
            command = normalizeWindowsShellCommand(command, winShellBin === "pwsh.exe");
          }

          const workdir = args.workdir
            ? resolveWorkspacePath(opts.cwd, String(args.workdir))
            : opts.cwd;

          if (opts.permissionEngine && !opts.permissionEngine.isWithinWorkspace(workdir)) {
            const workdirGuard = await authorizeTool("write", workdir, {
              absPath: workdir,
              label: `run_shell workdir ${workdir}`,
            });
            if (workdirGuard) return workdirGuard;
          }

          // With no OS sandbox (notably Windows), inspect explicit path tokens so a shell
          // command cannot silently read/write outside the workspace. This is advisory,
          // not a security boundary, but it catches the common accidental case.
          if (opts.permissionEngine && !opts.shellSandbox?.enforced) {
            for (const candidate of extractShellPathCandidates(command)) {
              const absCandidate = resolveShellPathCandidate(candidate, workdir);
              if (!absCandidate) continue;
              if (opts.permissionEngine.isWithinWorkspace(absCandidate)) continue;
              if (isPathInside(tmpdir(), absCandidate)) continue;
              if (["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr"].includes(candidate)) {
                continue;
              }
              const pathGuard = await authorizeTool("write", candidate, {
                absPath: absCandidate,
                label: `run_shell path ${candidate}`,
              });
              if (pathGuard) return pathGuard;
            }
          }

          if (opts.signal?.aborted) {
            return { isError: true, output: "Command cancelled by user before it started." };
          }

          const baseShellBin = process.platform === "win32" ? winShellBin : "/bin/sh";
          const baseShellArgs =
            process.platform === "win32"
              ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]
              : ["-c", command];
          const sandboxed = opts.shellSandbox
            ? opts.shellSandbox.wrap(command, baseShellBin, baseShellArgs, workdir)
            : {
                bin: baseShellBin,
                args: baseShellArgs,
                enforced: false,
                description: "no OS sandbox",
              };
          const sandboxTag = sandboxed.enforced ? ` [sandbox: ${sandboxed.description}]` : "";
          const childEnv = buildChildEnv({
            allow: opts.envAllow,
            extra: {
              GIT_TERMINAL_PROMPT: "0",
              GIT_EDITOR: "true",
              GIT_MERGE_AUTOEDIT: "no",
              GCM_INTERACTIVE: "never",
              NO_COLOR: "1",
              TERM: "dumb",
              CI: "true",
            },
          });

          if (args.background === true) {
            if (opts.backgroundJobs) {
              const job = opts.backgroundJobs.startJob({
                command,
                cwd: workdir,
                shellBin: sandboxed.bin,
                shellArgs: sandboxed.args,
                env: childEnv,
              });
              return {
                output: `Started background job ${job.id} (PID: ${job.pid ?? "running"}): ${command}${sandboxTag}\nUse /jobs or /logs ${job.id} to view output.`,
                summary: `${job.id} (PID ${job.pid ?? "ok"})`,
                durationMs: Date.now() - startedAt,
              };
            }
            if (!existsSync(workdir)) {
              return { isError: true, output: `run_shell error: working directory does not exist: ${workdir}` };
            }
            const child = spawn(sandboxed.bin, sandboxed.args, {
              cwd: workdir,
              env: childEnv,
              detached: process.platform !== "win32",
              stdio: "ignore",
              windowsHide: true,
            });
            child.on("error", () => {
              /* prevent unhandled 'error' event crashing the CLI process */
            });
            child.unref();
            return {
              output: `Started background command (PID: ${child.pid ?? "detached"}): ${command}${sandboxTag}`,
              summary: `background PID ${child.pid ?? "ok"}`,
              durationMs: Date.now() - startedAt,
            };
          }

          const timeoutMs =
            typeof args.timeoutMs === "number" && args.timeoutMs > 0
              ? Math.min(args.timeoutMs, 300_000)
              : 60_000;

          let hostTermResult: HostTerminalResult | null = null;
          if (opts.hostBridge?.runTerminal) {
            const cleanHostEnv: Record<string, string> = {};
            for (const [k, v] of Object.entries(childEnv)) {
              if (typeof v === "string") cleanHostEnv[k] = v;
            }
            hostTermResult = await opts.hostBridge
              .runTerminal({
                command: sandboxed.bin,
                args: sandboxed.args,
                cwd: workdir,
                env: cleanHostEnv,
                timeoutMs,
                signal: opts.signal,
              })
              .catch(() => null);
          }

          const output =
            hostTermResult !== null
              ? {
                  text:
                    [hostTermResult.stdout, hostTermResult.stderr]
                      .filter(Boolean)
                      .join("\n")
                      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
                      .trim() ||
                    (hostTermResult.exitCode === 0
                      ? "(no output)"
                      : hostTermResult.aborted
                        ? "Command cancelled by user"
                        : hostTermResult.timedOut
                          ? "Command timed out"
                          : "Command failed"),
                  code: hostTermResult.exitCode,
                }
              : await new Promise<{ text: string; code: number }>((resPromise) => {
            const child = spawn(sandboxed.bin, sandboxed.args, {
              cwd: workdir,
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
              detached: process.platform !== "win32",
              env: childEnv,
            });
            const outDec = new StringDecoder("utf8");
            const errDec = new StringDecoder("utf8");
            let outBuf = "";
            let errBuf = "";
            let captureTruncated = false;
            let settled = false;
            let aborted = false;
            let exitFallbackTimer: ReturnType<typeof setTimeout> | undefined;

            const detachAbort = () => {
              opts.signal?.removeEventListener("abort", onAbort);
            };

            const finish = (code: number, timedOut = false) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
              detachAbort();
              outBuf += outDec.end();
              errBuf += errDec.end();
              try {
                child.stdout?.destroy();
                child.stderr?.destroy();
              } catch {
                /* ignore */
              }
              const rawCombined = [outBuf, errBuf]
                .filter(Boolean)
                .join("\n")
                .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
                .trim();
              const capNote = captureTruncated
                ? `\n[Note: output capture exceeded ${MAX_SHELL_CAPTURE_CHARS} chars; later output was dropped]`
                : "";
              resPromise({
                text:
                  (rawCombined ? rawCombined + capNote : "") ||
                  (code === 0
                    ? "(no output)"
                    : aborted
                      ? "Command cancelled by user"
                      : timedOut
                        ? "Command timed out"
                        : "Command failed"),
                code,
              });
            };

            child.stdout.on("data", (d: Buffer) => {
              if (outBuf.length < MAX_SHELL_CAPTURE_CHARS) outBuf += outDec.write(d);
              else captureTruncated = true;
            });
            child.stderr.on("data", (d: Buffer) => {
              if (errBuf.length < MAX_SHELL_CAPTURE_CHARS) errBuf += errDec.write(d);
              else captureTruncated = true;
            });

            const onAbort = () => {
              aborted = true;
              errBuf += "\n[Command cancelled by user]";
              killProcessTree(child, { sync: true });
              finish(130);
            };

            const timer = setTimeout(() => {
              killProcessTree(child, { sync: true });
              finish(124, true);
            }, timeoutMs);

            if (opts.signal) {
              if (opts.signal.aborted) {
                onAbort();
              } else {
                opts.signal.addEventListener("abort", onAbort, { once: true });
              }
            }

            const computeExitCode = (code: number | null, signal: NodeJS.Signals | null): number => {
              if (typeof code === "number") return code;
              if (signal) {
                errBuf += `\n[Process terminated by signal ${signal}]`;
                return 128;
              }
              return 1;
            };

            child.on("close", (code, signal) => {
              finish(computeExitCode(code, signal));
            });
            child.on("exit", (code, signal) => {
              if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
              exitFallbackTimer = setTimeout(() => {
                finish(computeExitCode(code, signal));
              }, 300);
              exitFallbackTimer.unref?.();
            });
            child.on("error", (err) => {
              errBuf += `\n${err.message}`;
              finish(1);
            });
          });

          let formatted = output.text;
          if (formatted.length > MAX_INLINE_OUTPUT_CHARS) {
            const spillFile = writeSpillFile("shell", "cmd", "log", formatted);
            formatted =
              formatted.slice(0, MAX_INLINE_OUTPUT_CHARS) +
              `\n\n... [Output truncated (${formatted.length} chars captured). Captured output saved to ${spillFile}]`;
          }

          if (output.code !== 0) {
            return {
              isError: true,
              output: `Exit code ${output.code}:\n${formatted}`,
              summary: `exit ${output.code}`,
              durationMs: Date.now() - startedAt,
            };
          }
          return {
            output: formatted,
            summary: "exit 0",
            durationMs: Date.now() - startedAt,
          };
        }

        case "lsp_diagnostics": {
          const startedAt = Date.now();
          if (!opts.lspManager) {
            return { isError: true, output: "LSP is not configured for this session." };
          }
          const rawPath = String(args.path ?? "").trim();
          if (!rawPath) return { isError: true, output: "lsp_diagnostics error: 'path' is required." };
          const absPath = resolveWorkspacePath(opts.cwd, rawPath);
          const readDenied = await authorizeTool("read", rawPath, { absPath });
          if (readDenied) return readDenied;
          try {
            const result = await opts.lspManager.diagnostics(absPath);
            const relativePath = relative(opts.cwd, absPath).replace(/\\/g, "/") || rawPath;
            if (result.diagnostics.length === 0) {
              return {
                output: `No diagnostics for ${relativePath} (${result.server}).`,
                summary: "0 diagnostics",
                durationMs: Date.now() - startedAt,
              };
            }
            const lines = result.diagnostics.map((diagnostic) => {
              const start = diagnostic.range?.start ?? { line: 0, character: 0 };
              return `${relativePath}:${start.line + 1}:${start.character + 1} [${severityLabel(diagnostic.severity)}] ${diagnostic.message}${diagnostic.source ? ` (${diagnostic.source})` : ""}`;
            });
            return {
              output: `${lines.join("\n")}\n\n${result.diagnostics.length} diagnostic(s) from ${result.server}.`,
              summary: `${result.diagnostics.length} diagnostics`,
              durationMs: Date.now() - startedAt,
            };
          } catch (err) {
            return {
              isError: true,
              output: `lsp_diagnostics error: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }
        case "lsp_hover":
        case "lsp_definition":
        case "lsp_references": {
          const startedAt = Date.now();
          if (!opts.lspManager) {
            return { isError: true, output: "LSP is not configured for this session." };
          }
          const rawPath = String(args.path ?? "").trim();
          const line = Number(args.line);
          const character = Number(args.character);
          if (!rawPath || !Number.isInteger(line) || line < 1 || !Number.isInteger(character) || character < 1) {
            return {
              isError: true,
              output: `${name} error: 'path', 1-based 'line', and 1-based 'character' are required.`,
            };
          }
          const absPath = resolveWorkspacePath(opts.cwd, rawPath);
          const readDenied = await authorizeTool("read", rawPath, { absPath });
          if (readDenied) return readDenied;
          const position = { line: line - 1, character: character - 1 };
          try {
            if (name === "lsp_hover") {
              const result = await opts.lspManager.hover(absPath, position);
              const text = result.hover?.contents?.trim();
              return {
                output: text
                  ? `${text}\n\n(${result.server})`
                  : `No hover information at ${rawPath}:${line}:${character}.`,
                summary: result.server,
                durationMs: Date.now() - startedAt,
              };
            }
            const result =
              name === "lsp_definition"
                ? await opts.lspManager.definition(absPath, position)
                : await opts.lspManager.references(absPath, position);
            if (result.locations.length === 0) {
              return {
                output: `No ${name === "lsp_definition" ? "definition" : "references"} found at ${rawPath}:${line}:${character}.`,
                summary: result.server,
                durationMs: Date.now() - startedAt,
              };
            }
            return {
              output: `${result.locations.map((location) => formatLspLocation(location, opts.cwd)).join("\n")}\n\n${result.locations.length} location(s) from ${result.server}.`,
              summary: `${result.locations.length} locations`,
              durationMs: Date.now() - startedAt,
            };
          } catch (err) {
            return {
              isError: true,
              output: `${name} error: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }
        case "lsp_document_symbols": {
          const startedAt = Date.now();
          if (!opts.lspManager) {
            return { isError: true, output: "LSP is not configured for this session." };
          }
          const rawPath = String(args.path ?? "").trim();
          if (!rawPath) {
            return { isError: true, output: "lsp_document_symbols error: 'path' is required." };
          }
          const absPath = resolveWorkspacePath(opts.cwd, rawPath);
          const readDenied = await authorizeTool("read", rawPath, { absPath });
          if (readDenied) return readDenied;
          try {
            const result = await opts.lspManager.documentSymbols(absPath);
            const relativePath = relative(opts.cwd, absPath).replace(/\\/g, "/") || rawPath;
            const lines = formatDocumentSymbols(result.symbols, relativePath);
            return {
              output:
                lines.length > 0
                  ? `${lines.join("\n")}\n\n${result.symbols.length} symbol(s) from ${result.server}.`
                  : `No symbols found in ${relativePath} (${result.server}).`,
              summary: `${result.symbols.length} symbols`,
              durationMs: Date.now() - startedAt,
            };
          } catch (err) {
            return {
              isError: true,
              output: `lsp_document_symbols error: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }
        case "lsp_workspace_symbols": {
          const startedAt = Date.now();
          if (!opts.lspManager) {
            return { isError: true, output: "LSP is not configured for this session." };
          }
          const query = String(args.query ?? "").trim();
          if (!query) {
            return { isError: true, output: "lsp_workspace_symbols error: 'query' is required." };
          }
          try {
            const results = await opts.lspManager.workspaceSymbols(query);
            const lines: string[] = [];
            for (const result of results) {
              if (result.symbols.length === 0) continue;
              lines.push(`[${result.server}]`);
              lines.push(...formatWorkspaceSymbols(result.symbols, opts.cwd));
            }
            return {
              output: lines.length > 0 ? lines.join("\n") : `No workspace symbols matched '${query}'.`,
              summary: `${results.reduce((total, item) => total + item.symbols.length, 0)} symbols`,
              durationMs: Date.now() - startedAt,
            };
          } catch (err) {
            return {
              isError: true,
              output: `lsp_workspace_symbols error: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }
        case "todo_write": {
          const incoming = Array.isArray(args.todos) ? args.todos : [];
          opts.todos.length = 0;
          for (const raw of incoming) {
            if (typeof raw !== "object" || raw === null) continue;
            const item = raw as Record<string, unknown>;
            const status =
              item.status === "completed" || item.status === "in_progress"
                ? item.status
                : "pending";
            opts.todos.push({
              id: String(item.id ?? opts.todos.length + 1),
              content: String(item.content ?? ""),
              status,
            });
          }
          const done = opts.todos.filter((t) => t.status === "completed").length;
          return {
            output: `Updated todos:\n${formatTodoList(opts.todos)}`,
            summary: `${done}/${opts.todos.length} completed`,
          };
        }

        case "memory_remember": {
          const guard = await authorizeTool("write", memory.filePath, {
            absPath: memory.filePath,
            label: "memory_remember",
          });
          if (guard) return guard;
          const validCats: MemoryCategory[] = [
            "preference",
            "architecture",
            "bug_lesson",
            "workflow",
            "skill_insight",
          ];
          const rawCat = String(args.category ?? "workflow") as MemoryCategory;
          const category: MemoryCategory = validCats.includes(rawCat) ? rawCat : "workflow";
          const title = String(args.title ?? "").trim();
          const content = String(args.content ?? "").trim();
          if (!title || !content) {
            return { isError: true, output: "memory_remember error: 'title' and 'content' are required." };
          }
          const tags = Array.isArray(args.tags) ? args.tags.map(String) : [];
          const entry = memory.remember({
            category,
            title,
            content,
            tags,
            projectScope: opts.cwd,
          });
          return {
            output: `Saved to self-learning memory [${entry.category}] (${entry.id}): ${entry.title}`,
            summary: entry.title,
          };
        }

        case "memory_forget": {
          const guard = await authorizeTool("write", memory.filePath, {
            absPath: memory.filePath,
            label: "memory_forget",
          });
          if (guard) return guard;
          const id = String(args.id ?? "").trim();
          if (!id) {
            return { isError: true, output: "memory_forget error: 'id' is required." };
          }
          const removed = memory.forget(id);
          return removed
            ? { output: `Deleted memory entry '${id}'.`, summary: id }
            : { isError: true, output: `Memory entry '${id}' not found.` };
        }

        case "memory_search": {
          const query = String(args.query ?? "");
          const hits = memory.recall(query, opts.cwd, 8);
          if (hits.length === 0) {
            return { output: `No memories found matching: ${query}` };
          }
          return {
            output: hits
              .map((m) => `- [${m.category}] **${m.title}**: ${m.content}`)
              .join("\n"),
            summary: `${hits.length} memories`,
          };
        }

        case "skill_load": {
          const id = String(args.id ?? "").trim();
          if (id === "list" || !id) {
            const list = skills.listSkills();
            if (list.length === 0) return { output: "No skills discovered." };
            return {
              output: list.map((s) => `- **${s.id}** (${s.name}): ${s.description}`).join("\n"),
              summary: `${list.length} skills`,
            };
          }
          const loaded = skills.loadSkill(id);
          if (!loaded) {
            return {
              isError: true,
              output: `Skill '${id}' not found. Call skill_load with id='list' to see available skills.`,
            };
          }
          const supporting =
            loaded.supportingFiles.length > 0
              ? `\n\nSupporting files:\n${loaded.supportingFiles.map((f) => `- ${f}`).join("\n")}`
              : "";
          return {
            output: `<skill name="${loaded.id}">\n# ${loaded.name}\n\n${loaded.body}${supporting}\n</skill>`,
            summary: loaded.name,
          };
        }

        case "skill_create": {
          const id = String(args.id ?? "").trim();
          const skillName = String(args.name ?? id).trim();
          const description = String(args.description ?? "").trim();
          const body = String(args.body ?? "").trim();
          if (!id || !description) {
            return {
              isError: true,
              output: "skill_create error: 'id' and non-empty 'description' are required.",
            };
          }
          const scope = args.scope === "project" ? "project" : "global";
          const cleanId = id
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "");
          const destRoot =
            scope === "project" ? join(opts.cwd, ".aivokey", "skills") : skills.globalSkillsDir;
          const destPath = join(destRoot, cleanId || "skill", "SKILL.md");
          const guard = await authorizeTool("write", destPath, {
            absPath: destPath,
            label: `skill_create(${cleanId || id}, scope=${scope})`,
          });
          if (guard) return guard;
          const created = skills.createOrEvolveSkill({
            id,
            name: skillName,
            description,
            body,
            scope,
          });
          return {
            output: `Created/evolved skill '${created.id}' at ${created.sourcePath}`,
            summary: created.id,
          };
        }

        case "anti_slop_audit": {
          const targetRel = typeof args.path === "string" ? args.path.trim() : "";
          const filesToAudit = targetRel
            ? [resolveWorkspacePath(opts.cwd, targetRel)]
            : opts.checkpoints.listModifiedFiles();

          if (targetRel) {
            const readDenied = await authorizeTool("read", targetRel, {
              absPath: filesToAudit[0],
              label: `anti_slop_audit(${targetRel})`,
            });
            if (readDenied) return readDenied;
          }

          if (filesToAudit.length === 0) {
            return { output: "No files to audit (clean)." };
          }

          const reports = filesToAudit
            .filter((f) => existsSync(f) && statSync(f).isFile())
            .map((f) => auditCodeForSlop(relative(opts.cwd, f), readFileSync(f, "utf8")));

          const allIssues = reports.flatMap((r) =>
            r.issues.map((iss) => `${r.filePath}:${iss.line} [${iss.severity}] ${iss.message}: ${iss.excerpt}`),
          );

          if (allIssues.length === 0) {
            return {
              output: `Anti-AI-Slop Audit passed: ${reports.length} file(s) clean.`,
              summary: "clean",
            };
          }
          return {
            output: `Anti-AI-Slop Audit found ${allIssues.length} issue(s):\n${allIssues.join("\n")}`,
            summary: `${allIssues.length} issues`,
          };
        }

        case "browser_navigate":
        case "browser_snapshot":
        case "browser_interact":
        case "browser_screenshot": {
          const startedAt = Date.now();
          if (opts.mode === "plan" || opts.readOnlyOnly) {
            return {
              isError: true,
              output: `Blocked: ${name} mutates or navigates a live browser and is not available in plan/read-only mode.`,
            };
          }
          const isReadOnlyAction =
            name === "browser_snapshot" || name === "browser_screenshot";
          if (!isReadOnlyAction) {
            const guard = await checkMutationAllowed(name);
            if (guard) return guard;
          }
          const browser = getBrowserSession();
          try {
            if (name === "browser_navigate") {
              const url = String(args.url ?? "").trim();
              if (!url) {
                return { isError: true, output: "browser_navigate error: 'url' is required." };
              }
              if (/^https?:\/\//i.test(url)) {
                let host = "";
                try {
                  host = new URL(url).hostname;
                } catch {
                  /* open() reports invalid URL */
                }
                const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1";
                if (!isLocal) {
                  const netGuard = await authorizeTool("webfetch", host || url, {
                    label: `browser_navigate(${url})`,
                  });
                  if (netGuard) return netGuard;
                }
              } else if (/^file:\/\//i.test(url)) {
                let absFile: string;
                try {
                  absFile = fileURLToPath(url);
                } catch {
                  return { isError: true, output: `Invalid file URL: ${url}` };
                }
                const readGuard = await authorizeTool("read", absFile, {
                  absPath: absFile,
                  label: `browser_navigate(${url})`,
                });
                if (readGuard) return readGuard;
              } else if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
                const absFile = resolveWorkspacePath(opts.cwd, url);
                const readGuard = await authorizeTool("read", url, {
                  absPath: absFile,
                  label: `browser_navigate(${url})`,
                });
                if (readGuard) return readGuard;
              }
              const result = await browser.open(url);
              return {
                output: result.snapshot ? browser.formatSnapshot(result.snapshot) : result.output,
                isError: result.isError,
                summary: "navigate",
                durationMs: Date.now() - startedAt,
              };
            }
            if (name === "browser_snapshot") {
              const snapshot = await browser.snapshot();
              return {
                output: browser.formatSnapshot(snapshot),
                summary: "snapshot",
                durationMs: Date.now() - startedAt,
              };
            }
            if (name === "browser_screenshot") {
              const fullPage = args.fullPage !== false;
              const result = await browser.screenshot(fullPage);
              return {
                output: result.output,
                isError: result.isError,
                summary: fullPage ? "full-page" : "viewport",
                durationMs: Date.now() - startedAt,
                imageAttachment: result.screenshot,
              };
            }
            const action = String(args.action ?? "");
            const selector = String(args.selector ?? "").trim();
            const value = typeof args.value === "string" ? args.value : "";
            let result;
            if (action === "click") {
              if (!selector) {
                return { isError: true, output: "browser_interact click error: 'selector' is required." };
              }
              result = await browser.click(selector);
            } else if (action === "fill") {
              if (!selector) {
                return { isError: true, output: "browser_interact fill error: 'selector' is required." };
              }
              result = await browser.fill(selector, value);
            } else if (action === "press") {
              if (!value) {
                return { isError: true, output: "browser_interact press error: 'value' key is required." };
              }
              result = await browser.pressKey(value);
            } else if (action === "wait") {
              if (!selector) {
                return { isError: true, output: "browser_interact wait error: 'selector' is required." };
              }
              result = await browser.waitFor(
                selector,
                typeof args.timeoutMs === "number" && args.timeoutMs > 0
                  ? Math.min(120_000, args.timeoutMs)
                  : undefined,
              );
            } else if (action === "eval") {
              if (!value) {
                return { isError: true, output: "browser_interact eval error: 'value' JS is required." };
              }
              result = await browser.evaluateExpression(value);
            } else {
              return {
                isError: true,
                output: `browser_interact error: action must be one of click, fill, press, wait, eval.`,
              };
            }
            const snapshot = action === "click" || action === "fill" || action === "press"
              ? await browser.snapshot()
              : undefined;
            return {
              output: snapshot ? `${result.output}\n\n${browser.formatSnapshot(snapshot)}` : result.output,
              isError: result.isError,
              summary: action,
              durationMs: Date.now() - startedAt,
            };
          } catch (err) {
            return {
              isError: true,
              output: `${name} error: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }

        case "notebook_read":
        case "notebook_edit": {
          const startedAt = Date.now();
          const rawPath = String(args.path ?? "").trim();
          if (!rawPath) {
            return { isError: true, output: `${name} error: 'path' is required.` };
          }
          const absPath = resolveWorkspacePath(opts.cwd, rawPath);
          const isEdit = name === "notebook_edit";
          const guard = await authorizeTool(isEdit ? "write" : "read", rawPath, {
            absPath,
            label: `${name}(${rawPath})`,
          });
          if (guard) return guard;
          try {
            if (!isEdit) {
              const doc = readNotebook(absPath);
              return {
                output: formatNotebook(doc),
                summary: `${doc.cells.length} cells`,
                durationMs: Date.now() - startedAt,
              };
            }
            const action = String(args.action ?? "edit");
            if (action !== "edit" && action !== "insert" && action !== "delete") {
              return {
                isError: true,
                output: "notebook_edit error: action must be edit, insert, or delete.",
              };
            }
            const before = readNotebook(absPath);
            const beforeText = formatNotebook(before, 0);
            opts.checkpoints.snapshotBeforeWrite(absPath);
            let message: string;
            if (action === "insert") {
              const index = Number(args.index ?? before.cells.length + 1);
              if (!Number.isFinite(index)) {
                return { isError: true, output: "notebook_edit insert error: 'index' must be a number." };
              }
              message = insertNotebookCell(absPath, {
                index,
                source: String(args.source ?? ""),
                cellType:
                  args.cellType === "markdown" || args.cellType === "raw"
                    ? args.cellType
                    : "code",
              });
            } else if (action === "delete") {
              const cell = Number(args.cell);
              if (!Number.isFinite(cell)) {
                return { isError: true, output: "notebook_edit delete error: 'cell' must be a number." };
              }
              message = deleteNotebookCell(absPath, cell);
            } else {
              const cell = Number(args.cell);
              if (!Number.isFinite(cell)) {
                return { isError: true, output: "notebook_edit edit error: 'cell' must be a number." };
              }
              message = editNotebookCell(absPath, {
                cell,
                source: typeof args.source === "string" ? args.source : undefined,
                cellType:
                  args.cellType === "code" || args.cellType === "markdown" || args.cellType === "raw"
                    ? args.cellType
                    : undefined,
              });
            }
            const after = readNotebook(absPath);
            const afterText = formatNotebook(after, 0);
            return {
              output: message,
              summary: action,
              durationMs: Date.now() - startedAt,
              diff: { filePath: rawPath, before: beforeText, after: afterText },
            };
          } catch (err) {
            const message =
              err instanceof NotebookError || err instanceof Error
                ? err.message
                : String(err);
            return { isError: true, output: `${name} error: ${message}` };
          }
        }

        case "computer_use": {
          const startedAt = Date.now();
          const action = String(args.action ?? "window_list") as ComputerUseAction;
          const isInspectionOnly = action === "window_list" || action === "screenshot";
          if (opts.mode === "plan" || opts.readOnlyOnly) {
            return {
              isError: true,
              output: `Blocked: computer_use(${action}) is not allowed in plan/read-only mode.`,
            };
          }
          if (!isInspectionOnly) {
            const guard = await authorizeTool("shell", `computer_use:${action}`, {
              label: `computer_use(${action})`,
            });
            if (guard) return guard;
          } else if (opts.mode === "safe") {
            const guard = await authorizeTool("shell", `computer_use:${action}`, {
              label: `computer_use(${action})`,
            });
            if (guard) return guard;
          }
          const rawTargetUrl = typeof args.url === "string" ? args.url.trim() : "";
          if (rawTargetUrl && /^https?:\/\//i.test(rawTargetUrl)) {
            let host = "";
            try {
              host = new URL(rawTargetUrl).hostname;
            } catch {
              /* executeComputerUse will reject invalid URL */
            }
            const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1";
            if (!isLocal) {
              if (!privateFetchAllowed() && isPrivateOrLocalHost(host)) {
                return {
                  isError: true,
                  output: `Blocked: computer_use(${action}) refused private/local host '${host}'.`,
                };
              }
              const netGuard = await authorizeTool("webfetch", host || rawTargetUrl, {
                label: `computer_use(${action}, ${rawTargetUrl})`,
              });
              if (netGuard) return netGuard;
            }
          }
          const viewports = Array.isArray(args.viewports)
            ? (args.viewports.filter((v) =>
                ["desktop", "tablet", "mobile"].includes(String(v)),
              ) as ViewportPresetName[])
            : undefined;
          const res = await executeComputerUse(
            {
              action,
              cwd: opts.cwd,
              viewports,
              x: typeof args.x === "number" ? args.x : undefined,
              y: typeof args.y === "number" ? args.y : undefined,
              button:
                args.button === "right" || args.button === "double" ? args.button : "left",
              text: typeof args.text === "string" ? args.text : undefined,
              key: typeof args.key === "string" ? args.key : undefined,
              url: typeof args.url === "string" ? args.url : undefined,
            },
            { cwd: opts.cwd },
          );
          return {
            output: res.output,
            isError: res.isError,
            summary: action,
            durationMs: Date.now() - startedAt,
            imageAttachment: res.screenshotAttachment,
            imageAttachments: res.screenshotAttachments,
          };
        }

        case "subagent": {
          if (!opts.onSubagent) {
            return { isError: true, output: "Subagent execution is not enabled in this context." };
          }
          const agent = args.agent === "explore" ? "explore" : "general";
          const description = String(args.description ?? "subtask");
          const prompt = String(args.prompt ?? "");
          const subResult = await opts.onSubagent({ agent, description, prompt });
          return { output: subResult, summary: `${agent}: ${description}` };
        }

        case "team_workflow": {
          if (!opts.onTeamWorkflow) {
            return { isError: true, output: "Team workflow execution is not enabled in this context." };
          }
          const teamId = (args.team ?? "fullstack") as TeamId;
          const goal = String(args.goal ?? "");
          const out = await opts.onTeamWorkflow({ teamId, goal });
          return { output: out, summary: `team: ${teamId}` };
        }

        default:
          return { isError: true, output: `Unknown tool: ${name}` };
      }
    } catch (err) {
      return {
        isError: true,
        output: `Tool ${name} error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /** Runs PreToolUse/PostToolUse hooks around the tool implementation. */
  async function execute(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolExecutionResult> {
    const hooks = opts.hooks;
    if (!hooks?.hasHooks("PreToolUse") && !hooks?.hasHooks("PostToolUse")) {
      return executeCore(name, args);
    }

    let effectiveArgs = args;
    if (hooks.hasHooks("PreToolUse")) {
      const pre = await hooks.run("PreToolUse", {
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        mode: opts.mode,
        tool: { name, args },
      });
      if (pre.blocked) {
        return {
          isError: true,
          output: `Blocked by PreToolUse hook: ${pre.reason ?? "no reason given"}`,
        };
      }
      if (pre.args && typeof pre.args === "object") effectiveArgs = pre.args;
      for (const context of pre.additionalContext) {
        opts.onHookContext?.(name, context);
      }
    }

    const result = await executeCore(name, effectiveArgs);

    if (hooks.hasHooks("PostToolUse")) {
      const post = await hooks.run("PostToolUse", {
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        mode: opts.mode,
        tool: { name, args: effectiveArgs },
        result: { output: result.output, isError: result.isError },
      });
      for (const context of post.additionalContext) {
        opts.onHookContext?.(name, context);
      }
    }

    return result;
  }

  return { specs, execute, memory, skills, webSearchRouter, browser: () => browserSession, disposeBrowser: () => browserSession?.close() };
}
