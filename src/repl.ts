import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { emitKeypressEvents } from "node:readline";
import { stdin, stdout } from "node:process";
import { execShellCapture } from "./shell-util.js";
import { AIVO_CLIENT_VERSION } from "./client-identity.js";
import { BrowserAuthError, runBrowserDeviceLogin } from "./browser-auth.js";
import {
  coerceAndValidateElicitation,
  initialElicitationValues,
  type McpElicitationFormRequest,
  type McpElicitationFormResult,
} from "./mcp-elicitation.js";
import { checkForUpdate, formatUpdateNotice } from "./update.js";
import {
  isWorkspaceTrusted,
  listTrustedWorkspaces,
  maskApiKey,
  matchCatalogModelId,
  normalizeGatewayOrigin,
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
  type ExecutionStrategy,
  type PermissionMode,
  type ReasoningEffort,
} from "./config.js";
import { AGENT_TEAMS, getAgentTeam, type TeamId } from "./teams.js";
import { auditCodeForSlop } from "./anti-slop.js";
import { executeComputerUse, findHeadlessBrowserBinary } from "./computer-use.js";
import { defaultCheckpointDir } from "./checkpoint.js";
import { countUserTurns, truncateMessagesByUserTurns } from "./session.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { writeFileAtomic } from "./fs-util.js";
import {
  defaultSessionExportPath,
  exportSessionToHtml,
  exportSessionToMarkdown,
  type SessionExportFormat,
} from "./session-export.js";
import {
  buildCommitPrompt,
  buildPrPrompt,
  collectCommitContext,
  collectPrContext,
} from "./git-workflow.js";
import { runWorkspaceInit } from "./init.js";
import { buildStructuredReviewPrompt, collectReviewDiff } from "./review.js";
import {
  CURATED_MCP_PRESETS,
  scaffoldManifestPlugin,
} from "./scaffolding.js";
import {
  DEFAULT_AIVOKEY_CATALOG,
  fetchModels,
  filterEligibleModelsForAccount,
  formatKeyStatusSummary,
  formatMicroUsd,
  inspectKey,
  isModelUsableByKey,
  recommendCodingModels,
  type AivoModelInfo,
  type KeyInspectStatus,
} from "./aivokey-client.js";
import { walkWorkspaceFiles } from "./tools/index.js";
import { buildSystemPrompt, estimateConversationTokens } from "./context.js";
import type { AivoAgent } from "./agent.js";
import {
  c,
  formatCompactTokens,
  getGitBranchLabel,
  renderHeaderBanner,
  renderTodoBoard,
  sanitizeTerminalText,
  TerminalSpinner,
} from "./ui/theme.js";
import { interactiveSelect, SLASH_COMMANDS } from "./ui/select.js";
import { readInteractiveComposerLine } from "./ui/composer.js";

export interface SlashCommandResult {
  output: string;
  shouldExit?: boolean;
  updatedKeyStatus?: KeyInspectStatus | null;
  /** When set, the caller should run this expanded prompt as a normal agent turn. */
  prompt?: string;
}

export function formatModelsTable(
  models: AivoModelInfo[],
  activeModel: string,
  keyStatus: KeyInspectStatus | null,
  filter?: string,
): string {
  const q = (filter ?? "").trim().toLowerCase();
  const filtered = models.filter((m) => {
    if (!q) return true;
    if (q === "--tools" || q === "tools") return m.supportsTools;
    if (q === "--free" || q === "free") {
      return keyStatus?.freeTokens.some((f) => f.model === m.id && f.remainingTokens > 0n) ?? false;
    }
    return m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q);
  });

  if (filtered.length === 0) {
    return c.amber(`No models matched '${sanitizeTerminalText(filter ?? "")}'.`);
  }

  const lines: string[] = [
    `${c.cyan("╭─")} ${c.bold(`AivoKey Live Model Catalog (${filtered.length})`)} ${c.cyan("─".repeat(42))}`,
    `${c.cyan("│")} ${c.slate("Model ID                  Ctx / Out      In / Out ($/1M)   Capabilities & Quota")}`,
    `${c.cyan("├" + "─".repeat(80))}`,
  ];

  for (const m of filtered) {
    const isCurrent = m.id === activeModel;
    const marker = isCurrent ? c.emerald("❯ ") : "  ";
    const idPadded = sanitizeTerminalText(m.id).padEnd(23).slice(0, 23);
    const idCol = isCurrent ? c.bold(c.emerald(idPadded)) : c.white(idPadded);
    const ctxCol = `${formatCompactTokens(m.contextWindow)}/${formatCompactTokens(m.maxOutputTokens)}`.padEnd(14);
    const inUsd = (Number(m.inputMicroPer1M) / 1_000_000).toFixed(2);
    const outUsd = (Number(m.outputMicroPer1M) / 1_000_000).toFixed(2);
    const priceCol = `$${inUsd} / $${outUsd}`.padEnd(17);

    const badges: string[] = [];
    if (m.supportsTools) badges.push(c.cyan("tools"));
    if (m.supportsReasoning) badges.push(c.violet("reasoning"));
    if (m.supportsPromptCache) badges.push(c.teal("cache"));
    if (m.supportsVision) badges.push(c.blue("vision"));
    const free = keyStatus?.freeTokens.find((f) => f.model === m.id && f.remainingTokens > 0n);
    if (free) {
      badges.push(c.amber(`FREE:${Number(free.remainingTokens).toLocaleString("en-US")}`));
    }
    if (keyStatus && !isModelUsableByKey(m.id, keyStatus)) {
      badges.push(c.rose("locked"));
    }

    lines.push(
      `${c.cyan("│")} ${marker}${idCol} ${c.slate(ctxCol)} ${c.slate(priceCol)} ${badges.join(c.slate(" · "))}`,
    );
  }

  lines.push(`${c.cyan("╰" + "─".repeat(74))}`);
  return lines.join("\n");
}

function renderProgressBar(used: bigint, limit: bigint, width: number = 16): string {
  if (limit <= 0n) return c.slate("─".repeat(width));
  const ratio = Math.min(1, Math.max(0, Number(used) / Number(limit)));
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const barColor = ratio >= 0.9 ? c.rose : ratio >= 0.7 ? c.amber : c.emerald;
  return `${barColor("█".repeat(filled))}${c.slate("░".repeat(empty))} ${Math.round(ratio * 100)}%`;
}

export function formatDetailedStatus(
  agent: AivoAgent,
  keyStatus: KeyInspectStatus | null,
): string {
  const s = agent.session;
  const totalPrompt = s.totalInputTokens + s.totalCacheReadTokens;
  const cacheHitPct =
    totalPrompt > 0 ? Math.round((s.totalCacheReadTokens / totalPrompt) * 100) : 0;

  const lines: string[] = [
    `${c.cyan("╭─")} ${c.bold("AivoCode Telemetry & Quota Inspector")} ${c.cyan("─".repeat(36))}`,
    `${c.cyan("│")} ${c.slate("Gateway     :")} ${c.white(sanitizeTerminalText(agent.config.baseUrl))}`,
    `${c.cyan("│")} ${c.slate("Session ID  :")} ${c.white(sanitizeTerminalText(s.id))} ${c.teal("(sticky prompt-cache affinity)")}`,
    `${c.cyan("│")} ${c.slate("Active Model:")} ${c.emerald(c.bold(sanitizeTerminalText(agent.config.model)))}${agent.config.fastModel ? c.slate(` (subagent explorer: ${c.teal(sanitizeTerminalText(agent.config.fastModel))})`) : ""}`,
    `${c.cyan("│")} ${c.slate("Config      :")} wire=${c.cyan(agent.config.wire)} · mode=${c.amber(agent.config.mode)} · effort=${c.violet(agent.config.reasoningEffort)} · webSearch=${agent.config.webSearch ? c.emerald("on") : c.slate("off")}`,
    `${c.cyan("│")} ${c.slate("Session Use :")} in=${s.totalInputTokens.toLocaleString("en-US")} · cache_read=${s.totalCacheReadTokens.toLocaleString("en-US")} (${c.teal(`${cacheHitPct}% hit`)}) · out=${s.totalOutputTokens.toLocaleString("en-US")} · cost=${c.emerald(formatMicroUsd(BigInt(s.totalCostMicro || "0")))}`,
  ];

  if (keyStatus) {
    lines.push(`${c.cyan("├" + "─".repeat(74))}`);
    lines.push(
      `${c.cyan("│")} ${c.slate("Account     :")} ${sanitizeTerminalText(formatKeyStatusSummary(keyStatus))}`,
    );
    if (keyStatus.mode === "plan" && keyStatus.models.length > 0) {
      lines.push(`${c.cyan("│")} ${c.bold("Per-Model Plan Windows:")}`);
      for (const m of keyStatus.models) {
        const bar5h = renderProgressBar(m.w5h.usedMicro, m.w5h.limitMicro, 12);
        const barMo = renderProgressBar(m.month.usedMicro, m.month.limitMicro, 12);
        lines.push(
          `${c.cyan("│")}   • ${c.bold(sanitizeTerminalText(m.model).padEnd(20))} 5h [${bar5h}] ${formatMicroUsd(m.w5h.usedMicro)}/${formatMicroUsd(m.w5h.limitMicro)} · 30d [${barMo}] ${formatMicroUsd(m.month.usedMicro)}/${formatMicroUsd(m.month.limitMicro)}`,
        );
      }
    }
    if (keyStatus.mode === "plan" && keyStatus.global) {
      const g = keyStatus.global;
      const bar5h = renderProgressBar(g.w5h.usedMicro, g.w5h.limitMicro, 12);
      const barMo = renderProgressBar(g.month.usedMicro, g.month.limitMicro, 12);
      lines.push(
        `${c.cyan("│")} ${c.bold("Global Pool :")} 5h [${bar5h}] ${formatMicroUsd(g.w5h.usedMicro)}/${formatMicroUsd(g.w5h.limitMicro)} · 30d [${barMo}] ${formatMicroUsd(g.month.usedMicro)}/${formatMicroUsd(g.month.limitMicro)}`,
      );
    }
  } else {
    lines.push(
      `${c.cyan("│")} ${c.amber("Account     : API key not verified yet. Run /login <sk-aivo_...> to connect.")}`,
    );
  }

  lines.push(`${c.cyan("╰" + "─".repeat(74))}`);
  return lines.join("\n");
}

export async function handleSlashCommand(
  line: string,
  agent: AivoAgent,
  keyStatus: KeyInspectStatus | null,
  fetchFn: typeof fetch = fetch,
  interactive: boolean = false,
): Promise<SlashCommandResult> {
  const parts = line.trim().split(/\s+/);
  const cmd = parts[0]!.toLowerCase();
  const arg = parts.slice(1).join(" ").trim();

  switch (cmd) {
    case "/help":
      return {
        output: [
          `${c.cyan("╭─")} ${c.bold("AivoCode Command & Hotkey Reference")} ${c.cyan("─".repeat(38))}`,
          `${c.cyan("│")} ${c.bold("Live Hotkeys (inside Composer):")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Shift+Tab / Ctrl+T"))} ${c.slate("Cycle Mode live: AUTO (Build) → PLAN (Architect) → SAFE (Confirm)")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+K / F2"))}        ${c.slate("Open Model Switcher Modal (Ctrl+K) or cycle models (F2)")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+G"))}             ${c.slate("Pick the subagent & specialist-role models")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+R"))}             ${c.slate("Open the Session Switcher (resume any saved session)")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Alt+U / Alt+J"))}      ${c.slate("Inspect subagent runs (Alt+U) or background terminal jobs (Alt+J)")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+P"))}             ${c.slate("Open the full command palette")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+O"))}             ${c.slate("Toggle expanded tool-call outputs / thinking view")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+F"))}             ${c.slate("Search transcript live (Enter next · Shift+Enter prev · Esc close)")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+Y / Alt+C"))}     ${c.slate("Copy last answer (Ctrl+Y) or last code block (Alt+C)")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+X / Ctrl+U"))}    ${c.slate("Cut input (Ctrl+X) or clear input line (Ctrl+U)")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+B"))}             ${c.slate("Toggle the telemetry sidebar")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+E"))}             ${c.slate("Cycle Reasoning Effort live: off → minimal → low → medium → high → xhigh → max")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+W"))}             ${c.slate("Cycle AivoKey Wire live: chat → messages → responses")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Ctrl+S"))}             ${c.slate("Open Live AivoKey Telemetry & Quota Inspector")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("PgUp / PgDn"))}        ${c.slate("Scroll conversation history up / down")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Type /"))}             ${c.slate("Opens Live Floating Slash Command Palette immediately")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Type @"))}             ${c.slate("Opens Live Fuzzy File Finder immediately")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("!<command>"))}         ${c.slate("Execute shell command directly without spending LLM tokens")}`,
          `${c.cyan("│")}  ${c.bold(c.amber("Esc (while busy)"))}   ${c.slate("Interrupt active LLM stream or tool execution cleanly")}`,
          `${c.cyan("├" + "─".repeat(74))}`,
          `${c.cyan("│")} ${c.bold(`Slash Commands (${SLASH_COMMANDS.length}):`)}`,
          ...SLASH_COMMANDS.map(
            (s) => `${c.cyan("│")}  ${c.bold(c.emerald(s.cmd.padEnd(16)))} ${c.slate(s.description)}`,
          ),
          `${c.cyan("╰" + "─".repeat(74))}`,
        ].join("\n"),
      };

    case "/models":
      return {
        output: formatModelsTable(agent.catalog, agent.config.model, keyStatus, arg),
      };

    case "/model": {
      const availableCatalog =
        agent.catalog.length > 0 ? agent.catalog : DEFAULT_AIVOKEY_CATALOG;
      let chosenId = arg
        ? matchCatalogModelId(
            arg,
            availableCatalog.map((m) => m.id),
          )
        : "";
      if (!chosenId && interactive) {
        const picked = await interactiveSelect({
          title: "Select Active Primary Model",
          initialValue: agent.config.model,
          items: availableCatalog.map((m) => {
            const inUsd = (Number(m.inputMicroPer1M) / 1_000_000).toFixed(2);
            const outUsd = (Number(m.outputMicroPer1M) / 1_000_000).toFixed(2);
            const badges: string[] = [];
            if (m.supportsTools) badges.push("tools");
            if (m.supportsReasoning) badges.push("reasoning");
            if (m.supportsPromptCache) badges.push("cache");
            const free = keyStatus?.freeTokens.find(
              (f) => f.model === m.id && f.remainingTokens > 0n,
            );
            if (free) badges.push(`FREE:${formatCompactTokens(Number(free.remainingTokens))}`);
            return {
              value: m.id,
              label: sanitizeTerminalText(m.id),
              badge: `[${badges.join("·")}]`,
              detail: `${formatCompactTokens(m.contextWindow)} ctx · $${inUsd}/$${outUsd}`,
            };
          }),
        });
        if (!picked) return { output: c.slate("Model selection cancelled.") };
        chosenId = picked;
      }

      if (!chosenId) {
        return {
          output: `Current primary model: ${c.emerald(c.bold(agent.config.model))}. Usage: ${c.cyan("/model <canonical-id>")}`,
        };
      }

      const found = availableCatalog.find((m) => m.id === chosenId);
      const warnings: string[] = [];
      if (found && !found.supportsTools) {
        warnings.push(
          c.amber(
            `  ⚠ '${chosenId}' does not advertise tool calling; agentic file edits may not work.`,
          ),
        );
      }
      if (keyStatus && !isModelUsableByKey(chosenId, keyStatus)) {
        warnings.push(
          c.amber(
            `  ⚠ '${chosenId}' may not be covered by your active plan/free tokens unless balance fallback is on.`,
          ),
        );
      }
      agent.config.model = chosenId;
      agent.session.model = chosenId;
      saveConfigForWorkspace(agent.config, { model: chosenId });
      return {
        output: [
          `${c.emerald("✓")} Switched active primary model to ${c.bold(c.emerald(chosenId))}`,
          ...warnings,
        ].join("\n"),
      };
    }

    case "/subagent":
    case "/subagent-model":
    case "/fast-model": {
      const availableCatalog =
        agent.catalog.length > 0 ? agent.catalog : DEFAULT_AIVOKEY_CATALOG;
      const catalogIds = availableCatalog.map((m) => m.id);
      const tokens = arg.split(/\s+/).filter(Boolean);

      type SubRole = "explore" | "architect" | "builder" | "reviewer" | "all";
      const roleKeywords = new Set<SubRole>(["explore", "architect", "builder", "reviewer", "all"]);

      let roleTarget: SubRole = "explore";
      let rawModelArg = "";

      if (tokens.length === 1) {
        if (roleKeywords.has(tokens[0]!.toLowerCase() as SubRole)) {
          roleTarget = tokens[0]!.toLowerCase() as SubRole;
        } else {
          rawModelArg = tokens[0]!;
        }
      } else if (tokens.length >= 2) {
        const firstTok = tokens[0]!.toLowerCase() as SubRole;
        if (roleKeywords.has(firstTok)) {
          roleTarget = firstTok;
          rawModelArg = tokens.slice(1).join(" ");
        } else {
          rawModelArg = tokens.join(" ");
        }
      }

      if (!rawModelArg && interactive) {
        if (tokens.length === 0) {
          const pickedRole = await interactiveSelect<SubRole>({
            title: "Select Subagent / Role to Configure",
            initialValue: "explore",
            items: [
              {
                value: "explore",
                label: "Explore / Fast Subagent",
                badge: `[current: ${agent.config.fastModel ?? agent.config.model}]`,
                detail: "Used by fast read-only explore subagents",
              },
              {
                value: "architect",
                label: "Architect Role",
                badge: `[current: ${agent.config.architectModel ?? agent.config.model}]`,
                detail: "Used by Team Stage 1 (System / UX / 3D / Mobile Architect)",
              },
              {
                value: "builder",
                label: "Builder / Implementer Role",
                badge: `[current: ${agent.config.builderModel ?? agent.config.model}]`,
                detail: "Used by Team Stage 2 (Backend / Frontend / Kotlin / BPY / Gameplay Builder)",
              },
              {
                value: "reviewer",
                label: "QA & Reviewer Role",
                badge: `[current: ${agent.config.reviewerModel ?? agent.config.model}]`,
                detail: "Used by Team Stage 3/4 (Security / A11y / QA / Anti-Slop Reviewer)",
              },
              {
                value: "all",
                label: "All Subagent Roles",
                badge: "[sync all]",
                detail: "Set the same model for Explore, Architect, Builder, and Reviewer",
              },
            ],
          });
          if (!pickedRole) return { output: c.slate("Subagent configuration cancelled.") };
          roleTarget = pickedRole;
        }

        const pickedModel = await interactiveSelect({
          title: `Select Model for ${roleTarget.toUpperCase()} Subagent`,
          initialValue: agent.config.fastModel ?? agent.config.model,
          items: availableCatalog.map((m) => {
            const inUsd = (Number(m.inputMicroPer1M) / 1_000_000).toFixed(2);
            const outUsd = (Number(m.outputMicroPer1M) / 1_000_000).toFixed(2);
            return {
              value: m.id,
              label: sanitizeTerminalText(m.id),
              badge: `[${formatCompactTokens(m.contextWindow)} ctx]`,
              detail: `$${inUsd}/$${outUsd} per 1M`,
            };
          }),
        });
        if (!pickedModel) return { output: c.slate("Subagent model selection cancelled.") };
        rawModelArg = pickedModel;
      }

      if (!rawModelArg) {
        return {
          output: [
            `${c.cyan("◆")} ${c.bold("Current Subagent & Role Models:")}`,
            `  • ${c.bold("explore  ")} (Fast Subagent) : ${c.emerald(agent.config.fastModel ?? `${agent.config.model} (inherited)`)}`,
            `  • ${c.bold("architect")} (Stage 1 Design): ${c.emerald(agent.config.architectModel ?? `${agent.config.model} (inherited)`)}`,
            `  • ${c.bold("builder  ")} (Stage 2 Code)  : ${c.emerald(agent.config.builderModel ?? `${agent.config.model} (inherited)`)}`,
            `  • ${c.bold("reviewer ")} (Stage 3/4 QA)  : ${c.emerald(agent.config.reviewerModel ?? `${agent.config.model} (inherited)`)}`,
            `  • ${c.bold("effort   ")} (Subagent)      : ${c.violet(agent.config.subagentEffort ?? "low")}`,
            "",
            `Usage: ${c.cyan("/subagent <model-id>")} or ${c.cyan("/subagent <explore|architect|builder|reviewer|all> <model-id>")}`,
          ].join("\n"),
        };
      }

      const resolvedModel = matchCatalogModelId(rawModelArg, catalogIds);
      if (roleTarget === "explore") {
        agent.config.fastModel = resolvedModel;
        saveConfigForWorkspace(agent.config, { fastModel: resolvedModel });
      } else if (roleTarget === "architect") {
        agent.config.architectModel = resolvedModel;
        saveConfigForWorkspace(agent.config, { architectModel: resolvedModel });
      } else if (roleTarget === "builder") {
        agent.config.builderModel = resolvedModel;
        saveConfigForWorkspace(agent.config, { builderModel: resolvedModel });
      } else if (roleTarget === "reviewer") {
        agent.config.reviewerModel = resolvedModel;
        saveConfigForWorkspace(agent.config, { reviewerModel: resolvedModel });
      } else if (roleTarget === "all") {
        agent.config.fastModel = resolvedModel;
        agent.config.architectModel = resolvedModel;
        agent.config.builderModel = resolvedModel;
        agent.config.reviewerModel = resolvedModel;
        saveConfigForWorkspace(agent.config, {
          fastModel: resolvedModel,
          architectModel: resolvedModel,
          builderModel: resolvedModel,
          reviewerModel: resolvedModel,
        });
      }

      return {
        output: `${c.emerald("✓")} Set ${c.bold(roleTarget)} subagent model to ${c.bold(c.emerald(resolvedModel))}`,
      };
    }

    case "/strategy": {
      let strat = arg.toLowerCase() as ExecutionStrategy;
      if (!arg && interactive) {
        const picked = await interactiveSelect<ExecutionStrategy>({
          title: "Select Execution Strategy",
          initialValue: agent.config.strategy ?? "auto",
          items: [
            {
              value: "auto",
              label: "auto",
              detail: "Automatically detect team, seed live tasks, and run build + Review-Fix gate",
            },
            {
              value: "subagent-driven",
              label: "subagent-driven",
              detail: "Always run multi-stage specialist workflow (Architect → Builder → QA Reviewer)",
            },
            {
              value: "native",
              label: "native",
              detail: "Always run fast single-session build + automated Review-Fix gate",
            },
            {
              value: "ask",
              label: "ask",
              detail: "Prompt me to choose Subagent-Driven vs Native before substantial builds",
            },
          ],
        });
        if (!picked) return { output: c.slate("Strategy selection cancelled.") };
        strat = picked;
      }
      if (!VALID_STRATEGIES.has(strat)) {
        return {
          output: `Current strategy: ${c.cyan(agent.config.strategy ?? "auto")}. Valid strategies: auto, subagent-driven, native, ask`,
        };
      }
      agent.config.strategy = strat;
      saveConfigForWorkspace(agent.config, { strategy: strat });
      return {
        output: `${c.emerald("✓")} Execution strategy set to: ${c.bold(c.cyan(strat))}`,
      };
    }

    case "/config":
    case "/settings": {
      const tokens = arg.split(/\s+/).filter(Boolean);
      if (tokens.length >= 2) {
        const keyName = tokens[0]!;
        const val = tokens.slice(1).join(" ").trim();
        const availableIds = (
          agent.catalog.length > 0 ? agent.catalog : DEFAULT_AIVOKEY_CATALOG
        ).map((m) => m.id);

        switch (keyName) {
          case "model": {
            const m = matchCatalogModelId(val, availableIds);
            agent.config.model = m;
            agent.session.model = m;
            saveConfigForWorkspace(agent.config, { model: m });
            return { output: `${c.emerald("✓")} Set config.model = ${c.bold(c.emerald(m))}` };
          }
          case "fastModel":
          case "subagentModel": {
            const m = matchCatalogModelId(val, availableIds);
            agent.config.fastModel = m;
            saveConfigForWorkspace(agent.config, { fastModel: m });
            return { output: `${c.emerald("✓")} Set config.fastModel = ${c.bold(c.emerald(m))}` };
          }
          case "architectModel": {
            const m = matchCatalogModelId(val, availableIds);
            agent.config.architectModel = m;
            saveConfigForWorkspace(agent.config, { architectModel: m });
            return { output: `${c.emerald("✓")} Set config.architectModel = ${c.bold(c.emerald(m))}` };
          }
          case "builderModel": {
            const m = matchCatalogModelId(val, availableIds);
            agent.config.builderModel = m;
            saveConfigForWorkspace(agent.config, { builderModel: m });
            return { output: `${c.emerald("✓")} Set config.builderModel = ${c.bold(c.emerald(m))}` };
          }
          case "reviewerModel": {
            const m = matchCatalogModelId(val, availableIds);
            agent.config.reviewerModel = m;
            saveConfigForWorkspace(agent.config, { reviewerModel: m });
            return { output: `${c.emerald("✓")} Set config.reviewerModel = ${c.bold(c.emerald(m))}` };
          }
          case "reasoningEffort":
          case "effort": {
            if (!VALID_EFFORTS.has(val as ReasoningEffort)) {
              return { output: c.rose(`Invalid effort '${val}'. Valid: ${[...VALID_EFFORTS].join(", ")}`) };
            }
            agent.config.reasoningEffort = val as ReasoningEffort;
            saveConfigForWorkspace(agent.config, { reasoningEffort: val as ReasoningEffort });
            return { output: `${c.emerald("✓")} Set config.reasoningEffort = ${c.bold(c.violet(val))}` };
          }
          case "subagentEffort": {
            if (!VALID_EFFORTS.has(val as ReasoningEffort)) {
              return { output: c.rose(`Invalid effort '${val}'. Valid: ${[...VALID_EFFORTS].join(", ")}`) };
            }
            agent.config.subagentEffort = val as ReasoningEffort;
            saveConfigForWorkspace(agent.config, { subagentEffort: val as ReasoningEffort });
            return { output: `${c.emerald("✓")} Set config.subagentEffort = ${c.bold(c.violet(val))}` };
          }
          case "strategy": {
            if (!VALID_STRATEGIES.has(val as ExecutionStrategy)) {
              return { output: c.rose(`Invalid strategy '${val}'. Valid: auto, subagent-driven, native, ask`) };
            }
            agent.config.strategy = val as ExecutionStrategy;
            saveConfigForWorkspace(agent.config, { strategy: val as ExecutionStrategy });
            return { output: `${c.emerald("✓")} Set config.strategy = ${c.bold(c.cyan(val))}` };
          }
          case "team": {
            if (!VALID_TEAMS.has(val as TeamId)) {
              return { output: c.rose(`Invalid team '${val}'. Valid: ${[...VALID_TEAMS].join(", ")}`) };
            }
            agent.config.team = val as TeamId;
            saveConfigForWorkspace(agent.config, { team: val as TeamId });
            return { output: `${c.emerald("✓")} Set config.team = ${c.bold(c.amber(val))}` };
          }
          case "mode": {
            if (!VALID_MODES.has(val as PermissionMode)) {
              return { output: c.rose(`Invalid mode '${val}'. Valid: auto, plan, safe`) };
            }
            agent.config.mode = val as PermissionMode;
            saveConfigForWorkspace(agent.config, { mode: val as PermissionMode });
            return { output: `${c.emerald("✓")} Set config.mode = ${c.bold(c.amber(val))}` };
          }
          case "sandbox": {
            if (!["workspace", "read-only", "danger-full-access"].includes(val)) {
              return {
                output: c.rose(
                  `Invalid sandbox '${val}'. Valid: workspace, read-only, danger-full-access`,
                ),
              };
            }
            agent.config.sandbox = val as "workspace" | "read-only" | "danger-full-access";
            saveConfigForWorkspace(agent.config, {
              sandbox: val as "workspace" | "read-only" | "danger-full-access",
            });
            return { output: `${c.emerald("✓")} Set config.sandbox = ${c.bold(c.amber(val))}` };
          }
          case "wire": {
            if (!VALID_WIRES.has(val as AivoWire)) {
              return { output: c.rose(`Invalid wire '${val}'. Valid: chat, messages, responses`) };
            }
            agent.config.wire = val as AivoWire;
            agent.session.wire = val as AivoWire;
            saveConfigForWorkspace(agent.config, { wire: val as AivoWire });
            return { output: `${c.emerald("✓")} Set config.wire = ${c.bold(c.cyan(val))}` };
          }
          case "autoReviewFix": {
            const b = val === "true" || val === "on" || val === "1";
            agent.config.autoReviewFix = b;
            saveConfigForWorkspace(agent.config, { autoReviewFix: b });
            return { output: `${c.emerald("✓")} Set config.autoReviewFix = ${b}` };
          }
          case "baseUrl": {
            const norm = normalizeGatewayOrigin(val);
            agent.config.baseUrl = norm;
            saveConfigForWorkspace(agent.config, { baseUrl: norm });
            return { output: `${c.emerald("✓")} Set config.baseUrl = ${norm}` };
          }
          case "apiKey": {
            agent.config.apiKey = val;
            saveConfigForWorkspace(agent.config, { apiKey: val });
            return { output: `${c.emerald("✓")} Set config.apiKey = ${maskApiKey(val)}` };
          }
          default:
            return { output: c.amber(`Unknown config key '${keyName}'.`) };
        }
      }

      const cfg = agent.config;
      return {
        output: [
          `${c.cyan("╭─")} ${c.bold("AivoCode Configuration & Subagent Routing")} ${c.cyan("─".repeat(31))}`,
          `${c.cyan("│")} ${c.slate("Config File     :")} ${c.white(cfg.globalConfigPath)}`,
          `${c.cyan("│")} ${c.slate("Gateway Base URL:")} ${c.white(cfg.baseUrl)} · Key: ${c.white(maskApiKey(cfg.apiKey))}`,
          `${c.cyan("├" + "─".repeat(74))}`,
          `${c.cyan("│")} ${c.bold("Models & Subagents:")}`,
          `${c.cyan("│")}   • ${c.bold("model          ")} (Primary Agent)   : ${c.emerald(c.bold(cfg.model))}`,
          `${c.cyan("│")}   • ${c.bold("fastModel      ")} (Explore Subagent): ${c.teal(cfg.fastModel ?? `${cfg.model} (inherited)`)}`,
          `${c.cyan("│")}   • ${c.bold("architectModel ")} (Stage 1 Design)  : ${c.teal(cfg.architectModel ?? `${cfg.model} (inherited)`)}`,
          `${c.cyan("│")}   • ${c.bold("builderModel   ")} (Stage 2 Builder) : ${c.teal(cfg.builderModel ?? `${cfg.model} (inherited)`)}`,
          `${c.cyan("│")}   • ${c.bold("reviewerModel  ")} (Stage 3/4 QA)    : ${c.teal(cfg.reviewerModel ?? `${cfg.model} (inherited)`)}`,
          `${c.cyan("├" + "─".repeat(74))}`,
          `${c.cyan("│")} ${c.bold("Execution & Behavior:")}`,
          `${c.cyan("│")}   • ${c.bold("strategy       ")} (Workflow Mode)   : ${c.cyan(cfg.strategy ?? "auto")} ${c.slate("(auto | subagent-driven | native | ask)")}`,
          `${c.cyan("│")}   • ${c.bold("team           ")} (Specialist Team) : ${c.amber(cfg.team ?? "fullstack")}`,
          `${c.cyan("│")}   • ${c.bold("mode           ")} (Permissions)     : ${c.amber(cfg.mode)} ${c.slate("(auto | plan | safe)")}`,
          `${c.cyan("│")}   • ${c.bold("sandbox        ")} (FS/Shell)        : ${c.cyan(cfg.sandbox ?? "workspace")} ${c.slate("(workspace | read-only | danger-full-access)")}`,
          `${c.cyan("│")}   • ${c.bold("network        ")} (Web/Shell)       : ${c.cyan(cfg.permissions?.network ?? "allow")}`,
          `${c.cyan("│")}   • ${c.bold("outsideWorkspace")}               : ${cfg.permissions?.allowOutsideWorkspace ? c.amber("allow") : c.slate("ask")}`,
          `${c.cyan("│")}   • ${c.bold("wire           ")} (Protocol Wire)   : ${c.cyan(cfg.wire)} ${c.slate("(chat | messages | responses)")}`,
          `${c.cyan("│")}   • ${c.bold("reasoningEffort")} (Primary Effort)  : ${c.violet(cfg.reasoningEffort)}`,
          `${c.cyan("│")}   • ${c.bold("subagentEffort ")} (Subagent Effort) : ${c.violet(cfg.subagentEffort ?? "low")}`,
          `${c.cyan("│")}   • ${c.bold("autoReviewFix  ")} (Review-Fix Gate) : ${cfg.autoReviewFix !== false ? c.emerald("true") : c.slate("false")}`,
          `${c.cyan("├" + "─".repeat(74))}`,
          `${c.cyan("│")} ${c.slate("Quick Commands:")}`,
          `${c.cyan("│")}   ${c.cyan("/model <id>")} · ${c.cyan("/subagent <explore|architect|builder|reviewer|all> <id>")}`,
          `${c.cyan("│")}   ${c.cyan("/strategy <auto|subagent-driven|native|ask>")} · ${c.cyan("/config <key> <value>")}`,
          `${c.cyan("╰" + "─".repeat(74))}`,
        ].join("\n"),
      };
    }

    case "/effort": {
      let level = arg.toLowerCase() as ReasoningEffort;
      if (!arg && interactive) {
        const picked = await interactiveSelect<ReasoningEffort>({
          title: "Select Reasoning Effort Level",
          initialValue: agent.config.reasoningEffort,
          items: [
            { value: "minimal", label: "minimal", detail: "Fastest responses, minimal thinking tokens" },
            { value: "low", label: "low", detail: "Light reasoning for quick edits" },
            { value: "medium", label: "medium", detail: "Balanced reasoning for daily coding (default)" },
            { value: "high", label: "high", detail: "Deep multi-file architectural reasoning" },
            { value: "xhigh", label: "xhigh", detail: "Extended reasoning for complex debugging" },
            { value: "max", label: "max", detail: "Maximum thinking budget supported by model" },
            { value: "off", label: "off", detail: "Disable reasoning / thinking blocks" },
          ],
        });
        if (!picked) return { output: c.slate("Effort selection cancelled.") };
        level = picked;
      }
      if (!VALID_EFFORTS.has(level)) {
        return {
          output: `Current effort: ${c.violet(agent.config.reasoningEffort)}. Valid levels: ${[...VALID_EFFORTS].join(", ")}`,
        };
      }
      agent.config.reasoningEffort = level;
      saveConfigForWorkspace(agent.config, { reasoningEffort: level });
      return { output: `${c.emerald("✓")} Reasoning effort set to: ${c.bold(c.violet(level))}` };
    }

    case "/wire": {
      let w = arg.toLowerCase() as AivoWire;
      if (!arg && interactive) {
        const picked = await interactiveSelect<AivoWire>({
          title: "Select AivoKey Protocol Wire",
          initialValue: agent.config.wire,
          items: [
            { value: "chat", label: "chat", detail: "POST /v1/chat/completions (OpenAI Chat Completions)" },
            { value: "messages", label: "messages", detail: "POST /v1/messages (Anthropic Messages + ephemeral cache + server web tools)" },
            { value: "responses", label: "responses", detail: "POST /v1/responses (OpenAI Responses + hosted web_search)" },
          ],
        });
        if (!picked) return { output: c.slate("Wire selection cancelled.") };
        w = picked;
      }
      if (!VALID_WIRES.has(w)) {
        return {
          output: `Current wire: ${c.cyan(agent.config.wire)}. Valid wires: chat, messages, responses`,
        };
      }
      agent.config.wire = w;
      agent.session.wire = w;
      saveConfigForWorkspace(agent.config, { wire: w });
      return { output: `${c.emerald("✓")} Switched AivoKey wire protocol to: ${c.bold(c.cyan(w))}` };
    }

    case "/mode": {
      let m = arg.toLowerCase() as PermissionMode;
      if (!arg && interactive) {
        const picked = await interactiveSelect<PermissionMode>({
          title: "Select Agent Permission Mode",
          initialValue: agent.config.mode,
          items: [
            { value: "auto", label: "auto", detail: "Full autonomous coding agent (read, edit, write, shell)" },
            { value: "safe", label: "safe", detail: "Ask confirmation before file mutations or shell commands" },
            { value: "plan", label: "plan", detail: "Read-only Architect Mode (explores & plans without touching files)" },
          ],
        });
        if (!picked) return { output: c.slate("Mode selection cancelled.") };
        m = picked;
      }
      if (!VALID_MODES.has(m)) {
        return {
          output: `Current mode: ${c.amber(agent.config.mode)}. Valid modes: auto, safe, plan`,
        };
      }
      agent.config.mode = m;
      saveConfigForWorkspace(agent.config, { mode: m });
      return { output: `${c.emerald("✓")} Permission mode set to: ${c.bold(c.amber(m))}` };
    }

    case "/sandbox": {
      const mode = arg.toLowerCase() as "workspace" | "read-only" | "danger-full-access";
      if (arg && !["workspace", "read-only", "danger-full-access"].includes(mode)) {
        return {
          output: `Current sandbox: ${c.cyan(agent.config.sandbox ?? "workspace")}. Valid: workspace, read-only, danger-full-access`,
        };
      }
      if (!arg) {
        return { output: `${c.cyan("◆")} Sandbox policy: ${c.bold(c.amber(agent.config.sandbox ?? "workspace"))}\n${agent.describePermissions()}` };
      }
      agent.config.sandbox = mode;
      saveConfigForWorkspace(agent.config, { sandbox: mode });
      return { output: `${c.emerald("✓")} Sandbox set to ${c.bold(c.cyan(mode))}` };
    }

    case "/permissions": {
      const tokens = arg.split(/\s+/).filter(Boolean);
      const action = tokens[0]?.toLowerCase();
      const kind = tokens[1]?.toLowerCase();
      const validKinds = new Set(["read", "write", "shell", "webfetch"]);
      if (
        (action === "allow" || action === "ask" || action === "deny") &&
        kind &&
        validKinds.has(kind) &&
        tokens.length >= 3
      ) {
        const pattern = tokens.slice(2).join(" ");
        const current = agent.config.permissions ?? {};
        const rules = [...(current[kind as "read" | "write" | "shell" | "webfetch"] ?? [])];
        rules.push({ pattern, action });
        agent.config.permissions = { ...current, [kind]: rules };
        saveConfigForWorkspace(agent.config, { permissions: agent.config.permissions });
        return {
          output: `${c.emerald("✓")} Added ${kind} rule: ${c.cyan(pattern)} → ${c.bold(action)}`,
        };
      }
      if (action === "clear") {
        const prev = agent.config.permissions ?? {};
        const preserved = {
          ...(prev.network !== undefined ? { network: prev.network } : {}),
          ...(prev.allowOutsideWorkspace !== undefined
            ? { allowOutsideWorkspace: prev.allowOutsideWorkspace }
            : {}),
          ...(prev.defaults !== undefined ? { defaults: prev.defaults } : {}),
          ...(prev.env !== undefined ? { env: prev.env } : {}),
        };
        agent.config.permissions = preserved;
        saveConfigForWorkspace(agent.config, { permissions: preserved });
        return { output: `${c.emerald("✓")} Cleared custom read/write/shell/webfetch permission rules (preserved network/sandbox settings).` };
      }
      return {
        output: [
          `${c.cyan("◆")} ${c.bold("Permission & Sandbox Policy")}`,
          agent.describePermissions(),
          "",
          `Tambahkan rule: ${c.cyan("/permissions <allow|ask|deny> <read|write|shell|webfetch> <pattern>")}`,
          `Hapus rule  : ${c.cyan("/permissions clear")} · Sandbox: ${c.cyan("/sandbox <mode>")}`,
        ].join("\n"),
      };
    }

    case "/web": {
      const toggle = arg.toLowerCase();
      agent.config.webSearch =
        toggle === "on" || toggle === "true" || toggle === "1"
          ? true
          : toggle === "off" || toggle === "false" || toggle === "0"
            ? false
            : !agent.config.webSearch;
      saveConfigForWorkspace(agent.config, { webSearch: agent.config.webSearch });
      return {
        output: `${c.emerald("✓")} AivoKey server web search: ${agent.config.webSearch ? c.emerald("ON") : c.slate("OFF")}`,
      };
    }

    case "/login": {
      if (!arg) {
        return {
          output: `Usage: ${c.cyan("/login --browser")} (recommended) or ${c.cyan("/login <api-key>")} — authorizes via browser or verifies your API key and configures default models.`,
        };
      }
      const tokens = arg.trim().split(/\s+/).filter(Boolean);
      const isBrowser =
        tokens[0]?.toLowerCase() === "--browser" || tokens[0]?.toLowerCase() === "browser";
      let cleanKey = arg.trim();
      if (isBrowser) {
        const noOpen = tokens.includes("--no-open");
        const authIdx = tokens.indexOf("--auth-url");
        const authOrigin = authIdx >= 0 ? tokens[authIdx + 1] : undefined;
        try {
          const result = await runBrowserDeviceLogin({
            baseUrl: agent.config.baseUrl,
            authOrigin,
            fetchFn,
            openBrowser: !noOpen,
            onPrompt: (info) => {
              agent.callbacks.onNotice?.(
                `Open ${info.verificationUriComplete} and confirm code ${info.userCode} (waiting for approval...)`,
              );
            },
          });
          cleanKey = result.apiKey;
          if (result.gatewayOrigin) {
            agent.config.baseUrl = result.gatewayOrigin;
          }
        } catch (err) {
          const msg =
            err instanceof BrowserAuthError
              ? err.message
              : err instanceof Error
                ? err.message
                : String(err);
          return { output: `${c.rose("✗")} ${sanitizeTerminalText(msg)}` };
        }
      }
      agent.config.apiKey = cleanKey;
      try {
        const [models, verified] = await Promise.all([
          fetchModels(agent.config.baseUrl, fetchFn, undefined, cleanKey).catch(() => agent.catalog),
          inspectKey(agent.config.baseUrl, cleanKey, fetchFn),
        ]);
        if (models.length > 0) agent.catalog = models;
        const eligible = filterEligibleModelsForAccount(
          agent.catalog.length > 0 ? agent.catalog : DEFAULT_AIVOKEY_CATALOG,
          verified,
          { toolsOnly: true },
        );
        const defaultModelId = eligible.some((m) => m.id === "deepseek-v4.1-flash")
          ? "deepseek-v4.1-flash"
          : (eligible[0]?.id ?? "deepseek-v4.1-flash");

        agent.config.model = defaultModelId;
        agent.session.model = defaultModelId;
        agent.config.fastModel = defaultModelId;
        saveConfigForWorkspace(agent.config, {
          apiKey: cleanKey,
          baseUrl: agent.config.baseUrl,
          model: agent.config.model,
          fastModel: agent.config.fastModel,
          setupCompleted: true,
        });
        return {
          output: [
            `${c.emerald("✓")} API key verified: ${sanitizeTerminalText(formatKeyStatusSummary(verified))}`,
            `${c.emerald("✓")} Eligible models for your account: ${c.bold(String(eligible.length))} models (${verified.mode === "plan" && !verified.fallbackEnabled ? "filtered to active plan & free tokens" : "all active catalog models"})`,
            `${c.emerald("✓")} Primary & Subagent default model set to: ${c.bold(c.emerald(defaultModelId))} (use /model, /subagent, or Ctrl+O to customize)`,
          ].join("\n"),
          updatedKeyStatus: verified,
        };
      } catch (err) {
        saveConfigForWorkspace(agent.config, { apiKey: cleanKey });
        return {
          output: `${c.amber("⚠")} Saved key (${maskApiKey(cleanKey)}), but verification failed: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
        };
      }
    }

    case "/subagents":
    case "/inspect": {
      const runs = agent.subagentRuns;
      if (runs.length === 0) {
        return { output: c.slate("No subagent runs recorded in this session yet.") };
      }
      if (arg) {
        const target = runs.find((r) => r.id === arg.trim());
        if (!target) {
          return { output: c.amber(`Subagent '${arg}' not found. Available: ${runs.map((r) => r.id).join(", ")}`) };
        }
        return {
          output: [
            `${c.cyan("╭─")} ${c.bold(`Subagent ${target.id}: ${target.name} (${target.model} · ${target.status})`)}`,
            ...target.logs.map((l) => `${c.cyan("│")} ${sanitizeTerminalText(l)}`),
            `${c.cyan("╰" + "─".repeat(72))}`,
          ].join("\n"),
        };
      }
      return {
        output: [
          `${c.cyan("◆")} ${c.bold(`Session Subagents (${runs.length}) — run '/inspect <id>' to view full work:`)}`,
          ...runs.map(
            (r) =>
              `  • ${c.bold(c.cyan(r.id.padEnd(8)))} [${r.status}] ${c.white(r.name)} (${c.emerald(r.model)}) — ${c.slate(r.description)}`,
          ),
        ].join("\n"),
      };
    }

    case "/jobs":
    case "/ps": {
      const jobs = agent.backgroundJobs.listJobs();
      if (jobs.length === 0) {
        return { output: c.slate("No background terminal jobs. Start one with '/bg <command>' or run_shell(background:true).") };
      }
      const restartArg = arg.match(/^restart\s+(\S+)$/i);
      if (restartArg) {
        const restarted = agent.backgroundJobs.restartJob(restartArg[1]!);
        if (!restarted) {
          return { output: c.amber(`Background job '${restartArg[1]}' not found.`) };
        }
        return {
          output: `${c.emerald("✓")} Relaunched ${c.bold(restarted.id)} (PID ${restarted.pid ?? "-"}): ${sanitizeTerminalText(restarted.command)}`,
        };
      }
      return {
        output: [
          `${c.cyan("◆")} ${c.bold(`Background Terminal Jobs (${jobs.length}):`)}`,
          ...jobs.map(
            (j) =>
              `  • ${c.bold(c.cyan(j.id.padEnd(7)))} [PID ${j.pid ?? "-"} · ${j.status}] ${c.white(sanitizeTerminalText(j.command))}${j.detectedUrl ? ` → ${c.emerald(sanitizeTerminalText(j.detectedUrl))}` : ""}`,
          ),
          "",
          c.slate("Use /jobs restart <id> to relaunch a job that was lost after a restart."),
        ].join("\n"),
      };
    }

    case "/bg": {
      if (!arg) {
        return { output: `Usage: ${c.cyan("/bg <command>")} — starts a background terminal job.` };
      }
      const job = agent.startBackgroundJob(arg);
      return {
        output: `${c.emerald("✓")} Started background terminal ${c.bold(c.cyan(job.id))} (PID ${job.pid ?? "-"}): ${arg}`,
      };
    }

    case "/logs": {
      if (!arg) {
        return { output: `Usage: ${c.cyan("/logs <job_id>")} — displays captured stdout/stderr for a background job.` };
      }
      const job = agent.backgroundJobs.getJob(arg.trim());
      if (!job) {
        return { output: c.amber(`Background job '${arg}' not found.`) };
      }
      return {
        output: [
          `${c.cyan("╭─")} ${c.bold(`Logs for ${sanitizeTerminalText(job.id)} (${job.status}) — ${sanitizeTerminalText(job.command)}`)}`,
          ...(job.logs.length > 0
            ? job.logs.slice(-40).map((l) => `${c.cyan("│")} ${sanitizeTerminalText(l)}`)
            : [`${c.cyan("│")} (no output yet)`]),
          `${c.cyan("╰" + "─".repeat(72))}`,
        ].join("\n"),
      };
    }

    case "/kill": {
      if (!arg) {
        return { output: `Usage: ${c.cyan("/kill <job_id>")} — terminates a background terminal job.` };
      }
      const ok = agent.backgroundJobs.killJob(arg.trim());
      return {
        output: ok
          ? `${c.emerald("✓")} Stopped background job ${c.bold(arg.trim())}.`
          : c.amber(`Background job '${arg}' not found.`),
      };
    }

    case "/hooks": {
      return { output: agent.hookRunner.formatStatus() };
    }

    case "/browser": {
      const binary = findHeadlessBrowserBinary();
      return {
        output: [
          `${c.bold("Browser automation")}`,
          binary ? `  Binary: ${c.emerald(binary)}` : `  Binary: ${c.rose("not found (install Chrome or Edge)")}`,
          `  Network: ${agent.config.permissions?.network ?? "allow"}`,
          "",
          "Tools: browser_navigate · browser_snapshot · browser_interact · browser_screenshot",
          "Actions (browser_interact): click · fill · press · wait · eval",
          "",
          "Notebook tools: notebook_read · notebook_edit (edit/insert/delete cells)",
        ].join("\n"),
      };
    }

    case "/acp": {
      return {
        output: [
          `${c.bold("Agent Client Protocol (ACP)")}`,
          "",
          "Start the ACP server (stdio, JSON-RPC v1) and let your editor spawn it:",
          `  ${c.cyan("aivo acp")}`,
          "",
          "Editor configuration (example):",
          '  command: "aivo", args: ["acp"],',
          "",
          "Headless integrations can use the JSONL event stream instead:",
          `  ${c.cyan('aivo run "<prompt>" --events-json')}`,
        ].join("\n"),
      };
    }

    case "/telemetry": {
      const spans = agent.tracer.listSpans();
      const summary = agent.tracer.summary();
      return {
        output: [
          `${c.cyan("◆")} ${c.bold("Telemetry")}`,
          `  Tracing   : ${agent.tracer.enabled ? c.emerald("ON") : c.slate("off (use --trace <file>)")}`,
          `  Spans     : ${c.white(String(spans.length))}`,
          ...summary.map(
            (row) =>
              `    • ${row.kind.padEnd(9)} ${String(row.count).padStart(3)} spans · ${row.totalMs}ms${row.errors > 0 ? ` · ${c.rose(`${row.errors} error(s)`)}` : ""}`,
          ),
          `  Metrics   : ${c.white(`${Object.keys(agent.metrics.toJSON()).length} series`)}`,
          "",
          c.slate("CLI: aivo run ... --trace trace.jsonl --metrics-prom"),
          c.slate("     aivo trace trace.jsonl · aivo metrics [--json]"),
        ].join("\n"),
      };
    }

    case "/plugins": {
      const tokens = arg.trim().split(/\s+/).filter(Boolean);
      const sub = (tokens[0] ?? "list").toLowerCase();
      const targetName = tokens[1]?.trim() ?? "";
      if (sub === "init") {
        if (!targetName) {
          return {
            output: `Usage: ${c.cyan("/plugins init <name> [--workspace] [--force]")}`,
          };
        }
        try {
          const created = scaffoldManifestPlugin({
            name: targetName,
            cwd: agent.config.cwd,
            workspace: tokens.includes("--workspace"),
            force: tokens.includes("--force"),
          });
          return {
            output: [
              `${c.emerald("✓")} Created manifest plugin '${sanitizeTerminalText(created.name)}' at ${sanitizeTerminalText(created.dir)}`,
              `  • Manifest : ${sanitizeTerminalText(created.manifestPath)}`,
              `  • Entry    : ${sanitizeTerminalText(created.entryPath)}`,
              ...(tokens.includes("--workspace")
                ? [`  • Enable   : ${c.cyan(`/plugins enable ${created.name}`)} (required for workspace plugins)`]
                : []),
            ].join("\n"),
          };
        } catch (err) {
          return {
            output: `${c.rose("✗")} ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
          };
        }
      }
      if (sub === "enable" || sub === "disable") {
        if (!targetName) {
          return { output: `Usage: ${c.cyan(`/plugins ${sub} <plugin-name>`)}` };
        }
        const nextPolicy = setPluginEnabledState(
          targetName,
          sub === "enable",
          agent.config.globalConfigPath,
        );
        agent.config.plugins = nextPolicy;
        return {
          output: `${sub === "enable" ? c.emerald("✓") : c.amber("✓")} Plugin '${sanitizeTerminalText(targetName)}' ${sub === "enable" ? "enabled" : "disabled"} in ${agent.config.globalConfigPath}. Restart AivoCode to reload plugin workers.`,
        };
      }
      await agent.plugins.ensureLoaded();
      if (sub === "inspect") {
        if (!targetName) {
          return { output: `Usage: ${c.cyan("/plugins inspect <plugin-name>")}` };
        }
        return { output: sanitizeTerminalText(agent.plugins.formatInspect(targetName)) };
      }
      return { output: agent.plugins.formatStatus() };
    }

    case "/commands": {
      if (agent.customCommands.length === 0) {
        return {
          output: [
            "No custom commands found.",
            "",
            "Create Markdown files in .aivokey/commands/<name>.md (or ~/.aivokey/commands):",
            "  ---",
            "  description: Review the current diff",
            "  ---",
            "  Review the staged diff and list concrete risks. $ARGUMENTS",
          ].join("\n"),
        };
      }
      return {
        output: [
          `${c.bold("Custom commands:")}`,
          ...agent.customCommands.map(
            (command) =>
              `  ${c.cyan(`/${command.name}`)}${command.argumentHint ? ` ${c.slate(command.argumentHint)}` : ""} — ${command.description} ${c.slate(`[${command.scope}]`)}`,
          ),
        ].join("\n"),
      };
    }

    case "/lsp": {
      const restartMatch = arg.match(/^restart(?:\s+(.+))?$/i);
      if (restartMatch) {
        await agent.lspManager.restart(restartMatch[1]?.trim());
        return { output: c.emerald("LSP server(s) restarted.") };
      }
      return { output: agent.lspManager.formatStatus() };
    }
    case "/mcp": {
      if (arg.trim().toLowerCase() === "presets") {
        return {
          output: [
            `${c.cyan("◆")} ${c.bold("Curated MCP Server Presets:")}`,
            ...CURATED_MCP_PRESETS.map(
              (p) =>
                `  • ${c.bold(c.cyan(p.id.padEnd(12)))} ${p.description}${p.notes ? `\n    ${c.slate(p.notes)}` : ""}`,
            ),
            "",
            c.slate("Install from CLI: aivo mcp add <name> --preset <id> (or --url / --command)"),
          ].join("\n"),
        };
      }
      const restartMatch = arg.match(/^restart(?:\s+(.+))?$/i);
      if (restartMatch) {
        try {
          await agent.mcpManager.restart(restartMatch[1]?.trim());
        } catch (err) {
          return {
            output: c.rose(
              `MCP restart failed: ${err instanceof Error ? err.message : String(err)}`,
            ),
          };
        }
      } else {
        await agent.mcpManager.ensureStarted();
      }
      return { output: agent.mcpManager.formatStatus() };
    }

    case "/status":
    case "/usage":
    case "/key": {
      let liveKey = keyStatus;
      if (agent.config.apiKey && (!liveKey || interactive)) {
        try {
          liveKey = await inspectKey(agent.config.baseUrl, agent.config.apiKey, fetchFn);
        } catch {
          /* fall back to cached keyStatus */
        }
      }
      return {
        output: formatDetailedStatus(agent, liveKey),
        updatedKeyStatus: liveKey,
      };
    }

    case "/compact": {
      const res = agent.compactNow();
      return {
        output: `${c.emerald("✓")} Compacted session history: ${res.beforeTokens.toLocaleString("en-US")} → ${res.afterTokens.toLocaleString("en-US")} estimated tokens.`,
      };
    }

    case "/undo": {
      const res = agent.checkpoints.undoLastTurn();
      if (res.restoredFiles.length === 0) {
        return { output: c.slate("Nothing to undo.") };
      }
      return {
        output: `${c.emerald("✓")} Reverted ${res.restoredFiles.length} file(s) from ${res.turnId} (use /redo to restore):\n${res.restoredFiles.map((f) => `  • ${c.white(f)}`).join("\n")}`,
      };
    }

    case "/redo": {
      const res = agent.checkpoints.redoLastUndo();
      if (res.restoredFiles.length === 0) {
        return { output: c.slate("Nothing to redo.") };
      }
      return {
        output: `${c.emerald("✓")} Restored ${res.restoredFiles.length} file(s) from ${res.turnId}:\n${res.restoredFiles.map((f) => `  • ${c.white(f)}`).join("\n")}`,
      };
    }

    case "/rewind": {
      const tokens = arg.trim().split(/\s+/).filter(Boolean);
      let filesOnly = false;
      let messagesOnly = false;
      let targetToken = "";
      for (const tok of tokens) {
        const lower = tok.toLowerCase();
        if (lower === "--files-only") filesOnly = true;
        else if (lower === "--messages-only") messagesOnly = true;
        else if (!targetToken) targetToken = tok;
      }

      if (filesOnly && messagesOnly) {
        return { output: c.rose("Cannot combine --files-only and --messages-only.") };
      }

      const turns = agent.checkpoints.listTurns();
      const userTurnCount = countUserTurns(agent.session.messages);

      if (!targetToken) {
        const recent = turns.slice(-8).reverse();
        return {
          output: [
            `${c.cyan("◆")} ${c.bold("Session Time-Travel (/rewind)")}`,
            `  User turns in session : ${c.white(String(userTurnCount))}`,
            `  Undoable checkpoints  : ${c.white(String(turns.length))}`,
            ...(recent.length > 0
              ? [
                  "",
                  "  Recent checkpoints (newest first):",
                  ...recent.map(
                    (t, i) =>
                      `    ${i + 1}. ${c.cyan(t.turnId)} (${t.fileCount} file(s), ${new Date(t.createdAt).toLocaleTimeString()})`,
                  ),
                ]
              : []),
            "",
            c.slate("Usage: /rewind <n|turnId> [--files-only|--messages-only]"),
          ].join("\n"),
        };
      }

      const isStepCount = /^\d+$/.test(targetToken);
      const parsedSteps = isStepCount ? Number.parseInt(targetToken, 10) : 0;
      if (isStepCount && parsedSteps < 1) {
        return { output: c.rose("Usage: /rewind <n|turnId> (N must be >= 1).") };
      }

      let rewoundFiles: string[] = [];
      let rewoundFileTurns = 0;
      let rewoundTurnIds: string[] = [];
      if (!messagesOnly) {
        const cpRes = agent.checkpoints.rewindTurns(isStepCount ? parsedSteps : targetToken);
        rewoundFiles = cpRes.restoredFiles;
        rewoundFileTurns = cpRes.turnsRewound;
        rewoundTurnIds = cpRes.turnIds;
        if (!isStepCount && rewoundFileTurns === 0) {
          return {
            output: c.rose(
              `Checkpoint '${sanitizeTerminalText(targetToken)}' not found. Run /checkpoints to see available turn IDs.`,
            ),
          };
        }
      }

      let droppedTurns = 0;
      let droppedMessages = 0;
      let backupSessionId: string | null = null;
      if (!filesOnly) {
        const dropSteps = isStepCount ? parsedSteps : Math.max(0, rewoundFileTurns);
        if (dropSteps > 0 && userTurnCount > 0) {
          agent.sessionStore.saveSession(agent.session);
          const backup = agent.sessionStore.forkSession(agent.session.id);
          backupSessionId = backup?.id ?? null;
          const trunc = truncateMessagesByUserTurns(agent.session.messages, dropSteps);
          agent.session.messages = trunc.kept;
          droppedTurns = trunc.droppedTurns;
          droppedMessages = trunc.droppedCount;
          agent.sessionStore.saveSession(agent.session);
        }
      }

      if (rewoundFileTurns === 0 && droppedTurns === 0) {
        return { output: c.slate("Nothing to rewind.") };
      }

      const lines = [
        `${c.emerald("✓")} Rewound session${rewoundFileTurns > 0 ? ` (${rewoundFileTurns} file checkpoint(s), ${rewoundFiles.length} file(s))` : ""}${droppedTurns > 0 ? ` (${droppedTurns} conversation turn(s), ${droppedMessages} message(s))` : ""}.`,
      ];
      if (rewoundTurnIds.length > 0) {
        lines.push(`  Checkpoints : ${c.slate(rewoundTurnIds.join(", "))} (reversible via /redo)`);
      }
      if (rewoundFiles.length > 0) {
        lines.push(...rewoundFiles.map((f) => `  • ${c.white(f)}`));
      }
      if (backupSessionId) {
        lines.push(`  Safety fork : ${c.cyan(backupSessionId)} (resume anytime with aivo -s ${backupSessionId})`);
      }
      return { output: lines.join("\n") };
    }

    case "/checkpoints": {
      const turns = agent.checkpoints.listTurns();
      const recent = turns.slice(-10).reverse();
      return {
        output: [
          `${c.cyan("◆")} ${c.bold("Checkpoint history")}`,
          `  Undoable turns : ${c.white(String(agent.checkpoints.undoCount()))}`,
          `  Redoable turns : ${c.white(String(agent.checkpoints.redoCount()))}`,
          `  Session dir    : ${c.slate(defaultCheckpointDir(agent.session.id))}`,
          ...(recent.length > 0
            ? [
                "",
                "  Recent turns (newest first):",
                ...recent.map(
                  (t, i) =>
                    `    ${i + 1}. ${c.cyan(t.turnId)} — ${t.fileCount} file(s) (${new Date(t.createdAt).toLocaleTimeString()})`,
                ),
              ]
            : []),
          "",
          c.slate("History survives a restart. Use /undo, /redo, or /rewind <n|turnId>."),
        ].join("\n"),
      };
    }

    case "/team":
    case "/agents": {
      let chosenTeam = arg.toLowerCase() as TeamId;
      if (!arg && interactive) {
        const picked = await interactiveSelect<TeamId>({
          title: "Select Specialist Agent Team & Workflow",
          initialValue: agent.config.team ?? "fullstack",
          items: AGENT_TEAMS.map((t) => ({
            value: t.id,
            label: t.id,
            badge: `[${t.roles.map((r) => r.badge).join("→")}]`,
            detail: `${t.name} — ${t.description.slice(0, 56)}`,
          })),
        });
        if (!picked) return { output: c.slate("Team selection cancelled.") };
        chosenTeam = picked;
      }
      if (!VALID_TEAMS.has(chosenTeam)) {
        const list = AGENT_TEAMS.map(
          (t) =>
            `  ${t.id === (agent.config.team ?? "fullstack") ? c.emerald("❯") : " "} ${c.bold(c.cyan(t.id.padEnd(12)))} ${c.white(t.name)} ${c.slate(`[${t.roles.map((r) => r.badge).join(" → ")}]`)}`,
        ).join("\n");
        return {
          output: `Active team: ${c.emerald(agent.config.team ?? "fullstack")}\nAvailable Specialist Teams:\n${list}\nUsage: ${c.cyan("/team <fullstack|backend|frontend|android|blender3d|gamedev|autopilot>")}`,
        };
      }
      agent.config.team = chosenTeam;
      saveConfigForWorkspace(agent.config, { team: chosenTeam });
      const t = getAgentTeam(chosenTeam)!;
      return {
        output: [
          `${c.emerald("✓")} Activated Specialist Team: ${c.bold(c.emerald(t.name))} (${t.id})`,
          `  Roles   : ${t.roles.map((r) => `${c.cyan(r.name)} [${r.badge}]`).join(" → ")}`,
          `  Workflow: ${t.workflowStages.map((s) => s.title).join(" → ")}`,
        ].join("\n"),
      };
    }

    case "/workflow": {
      if (!arg) {
        return {
          output: `Usage: ${c.cyan("/workflow <goal>")} — runs the active team's (${agent.config.team ?? "fullstack"}) multi-stage Architect → Builder → QA workflow.`,
        };
      }
      const summary = await agent.executeTeamWorkflow(arg, agent.config.team);
      return { output: sanitizeTerminalText(summary) };
    }

    case "/btw": {
      if (!arg) {
        return {
          output: `Usage: ${c.cyan("/btw <question>")} — asks a quick side question without adding to session history.`,
        };
      }
      const prevOnTextDelta = agent.callbacks.onTextDelta;
      agent.callbacks.onTextDelta = undefined;
      let answer: string;
      try {
        answer = await agent.askSideQuestion(arg);
      } finally {
        agent.callbacks.onTextDelta = prevOnTextDelta;
      }
      return {
        output: `${c.cyan("╭─ /btw Side Answer ───────────────────────────────────────────────────────")}\n${sanitizeTerminalText(answer)}\n${c.cyan("╰──────────────────────────────────────────────────────────────────────────")}`,
      };
    }

    case "/skills": {
      agent.skills.refresh();
      const list = agent.skills.listSkills();
      if (list.length === 0) {
        return { output: c.slate("No skills discovered in .aivokey, .opencode, .dsh, or .claude.") };
      }
      return {
        output: [
          `${c.cyan("◆")} ${c.bold(`Discovered Skills (${list.length}):`)}`,
          ...list.map(
            (s) =>
              `  • ${c.bold(c.emerald(sanitizeTerminalText(s.id).padEnd(28)))} ${c.slate(sanitizeTerminalText(s.description.slice(0, 72)))}`,
          ),
        ].join("\n"),
      };
    }

    case "/memory": {
      const delMatch = arg.match(/^(?:delete|forget|rm)\s+(\S+)$/i);
      if (delMatch) {
        const removed = agent.memory.forget(delMatch[1]!);
        return {
          output: removed
            ? `${c.emerald("✓")} Deleted memory '${sanitizeTerminalText(delMatch[1]!)}'.`
            : c.amber(`Memory '${sanitizeTerminalText(delMatch[1]!)}' not found.`),
        };
      }
      const editMatch = arg.match(/^edit\s+(\S+)\s+([\s\S]+)$/i);
      if (editMatch) {
        const updated = agent.memory.edit(editMatch[1]!, { content: editMatch[2]!.trim() });
        return {
          output: updated
            ? `${c.emerald("✓")} Updated memory '${sanitizeTerminalText(updated.id)}' (${sanitizeTerminalText(updated.title)}).`
            : c.amber(`Memory '${sanitizeTerminalText(editMatch[1]!)}' not found.`),
        };
      }
      const pruneMatch = arg.match(/^prune(?:\s+(.*))?$/i);
      if (pruneMatch) {
        const tokens = (pruneMatch[1] ?? "").trim().split(/\s+/).filter(Boolean);
        let maxAgeDays: number | undefined;
        let maxEntries: number | undefined;
        let dryRun = false;
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i]!;
          if (tok === "--dry-run") {
            dryRun = true;
          } else if ((tok === "--days" || tok === "--max-age") && tokens[i + 1]) {
            const n = Number(tokens[++i]);
            if (Number.isFinite(n) && n >= 0) maxAgeDays = n;
          } else if ((tok === "--max" || tok === "--keep") && tokens[i + 1]) {
            const n = Number.parseInt(tokens[++i]!, 10);
            if (Number.isInteger(n) && n >= 0) maxEntries = n;
          }
        }
        if (maxAgeDays === undefined && maxEntries === undefined) {
          maxAgeDays = 90;
        }
        const res = agent.memory.prune({ maxAgeDays, maxEntries, dryRun });
        if (res.removed.length === 0) {
          return {
            output: c.slate(
              `No memories matched prune criteria (${res.remaining} remaining).`,
            ),
          };
        }
        return {
          output: `${dryRun ? c.amber("◆ [dry-run]") : c.emerald("✓")} ${dryRun ? "Would prune" : "Pruned"} ${res.removed.length} memory entry(ies); ${res.remaining} remaining.`,
        };
      }
      const isListAll = arg.trim().toLowerCase() === "list";
      const entries =
        arg && !isListAll
          ? agent.memory.recall(arg, agent.config.cwd, 10)
          : agent.memory.listAll().slice(-10);
      if (entries.length === 0) {
        return {
          output: c.slate(
            arg && !isListAll
              ? `No memories matched '${sanitizeTerminalText(arg)}'.`
              : "No self-learning memories recorded yet.",
          ),
        };
      }
      return {
        output: [
          `${c.cyan("◆")} ${c.bold(`Self-Learning Memory (${entries.length}):`)}`,
          ...entries.map(
            (m) =>
              `  • ${c.slate(m.id)} [${c.violet(m.category)}] ${c.bold(c.white(sanitizeTerminalText(m.title)))}: ${c.slate(sanitizeTerminalText(m.content))}`,
          ),
          "",
          c.slate(
            "Commands: /memory <query> · /memory edit <id> <text> · /memory delete <id> · /memory prune [--days 90] [--max 50] [--dry-run]",
          ),
        ].join("\n"),
      };
    }

    case "/trust": {
      const sub = arg.toLowerCase();
      if (sub === "allow" || sub === "yes" || sub === "add") {
        trustWorkspace(agent.config.cwd, agent.config.globalConfigPath);
        agent.config.workspaceTrusted = true;
        agent.config.untrustedWorkspaceItems = [];
        return {
          output: `${c.emerald("✓")} Trusted workspace ${c.white(sanitizeTerminalText(agent.config.cwd))}. Restart AivoCode to load project hooks, plugins, MCP/LSP servers, and custom settings.`,
        };
      }
      if (sub === "revoke" || sub === "remove" || sub === "deny") {
        untrustWorkspace(agent.config.cwd, agent.config.globalConfigPath);
        agent.config.workspaceTrusted = false;
        return {
          output: `${c.amber("✓")} Revoked trust for ${c.white(sanitizeTerminalText(agent.config.cwd))}. Restart AivoCode for changes to take full effect.`,
        };
      }
      if (sub === "list") {
        const list = listTrustedWorkspaces(agent.config.globalConfigPath);
        return {
          output:
            list.length === 0
              ? c.slate("No trusted workspaces configured.")
              : `${c.cyan("◆")} ${c.bold(`Trusted Workspaces (${list.length}):`)}\n${list.map((p) => `  • ${sanitizeTerminalText(p)}`).join("\n")}`,
        };
      }
      const trusted =
        Boolean(agent.config.workspaceTrusted) ||
        isWorkspaceTrusted(agent.config.cwd, agent.config.globalConfigPath);
      return {
        output: [
          `${c.cyan("◆")} Workspace Trust: ${trusted ? c.emerald("TRUSTED") : c.amber("UNTRUSTED")} (${sanitizeTerminalText(agent.config.cwd)})`,
          ...(agent.config.untrustedWorkspaceItems?.length
            ? [
                `  Blocked workspace items: ${agent.config.untrustedWorkspaceItems.join(", ")}`,
              ]
            : []),
          c.slate("  Commands: /trust allow · /trust revoke · /trust list"),
        ].join("\n"),
      };
    }

    case "/audit": {
      const files = agent.checkpoints.listModifiedFiles();
      if (files.length === 0) {
        return { output: c.emerald("✓ No modified files in session (clean).") };
      }
      const issues = files
        .filter((f) => existsSync(f) && statSync(f).isFile())
        .flatMap((f) => {
          const rep = auditCodeForSlop(relative(agent.config.cwd, f), readFileSync(f, "utf8"));
          return rep.issues.map(
            (i) =>
              `  • ${sanitizeTerminalText(rep.filePath)}:${i.line} [${i.severity}] ${i.message}`,
          );
        });
      if (issues.length === 0) {
        return { output: c.emerald(`✓ Anti-AI-Slop Audit passed (${files.length} file(s) clean).`) };
      }
      return {
        output: `${c.amber(`⚠ Anti-AI-Slop Audit found ${issues.length} issue(s):`)}\n${issues.join("\n")}`,
      };
    }

    case "/screenshot": {
      const res = await executeComputerUse({ action: "screenshot" });
      if (res.isError) {
        return { output: `${c.rose("✗")} ${sanitizeTerminalText(res.output)}` };
      }
      if (res.screenshotAttachment) {
        agent.session.messages.push({
          role: "user",
          content: "Desktop screenshot attached by user via /screenshot:",
          images: [res.screenshotAttachment],
        });
      }
      return { output: `${c.emerald("✓")} ${sanitizeTerminalText(res.output)}` };
    }

    case "/diff": {
      try {
        const { stdout: diffOut } = await execShellCapture("git status -s", {
          cwd: agent.config.cwd,
          timeoutMs: 15_000,
        });
        const diff = sanitizeTerminalText(diffOut).trim();
        const touched = agent.checkpoints.listModifiedFiles();
        return {
          output: [
            `${c.cyan("◆")} ${c.bold(`Session Checkpointed Files (${touched.length}):`)}`,
            ...(touched.length > 0
              ? touched.map((f) => `  • ${c.white(sanitizeTerminalText(f))}`)
              : [`  ${c.slate("(none)")}`]),
            "",
            `${c.cyan("◆")} ${c.bold("Git Working Tree:")}`,
            diff ? diff.split("\n").map((l) => `  ${l}`).join("\n") : `  ${c.slate("(clean)")}`,
          ].join("\n"),
        };
      } catch {
        return { output: c.amber("Unable to run git status in this directory.") };
      }
    }

    case "/todo":
      return { output: renderTodoBoard(agent.todos) };

    case "/fork": {
      let upToUserTurn: number | undefined;
      if (arg.trim()) {
        const parsedTurn = Number.parseInt(arg.trim(), 10);
        if (!/^\d+$/.test(arg.trim()) || parsedTurn < 1) {
          return { output: c.rose("Usage: /fork [turn] (positive integer user turn, e.g. /fork 2)") };
        }
        upToUserTurn = parsedTurn;
      }
      agent.sessionStore.saveSession(agent.session);
      const forked = agent.sessionStore.forkSession(agent.session.id, {
        ...(upToUserTurn !== undefined ? { upToUserTurn } : {}),
      });
      if (!forked) {
        return { output: c.rose("Failed to fork session.") };
      }
      agent.switchSession(forked);
      return {
        output: `${c.emerald("✓")} Forked conversation into new sticky session: ${c.bold(c.cyan(forked.id))}${upToUserTurn !== undefined ? ` (up to user turn ${upToUserTurn}, ${forked.messages.length} messages)` : ""}`,
      };
    }

    case "/clear":
    case "/new": {
      agent.switchSession(
        agent.sessionStore.createSession({
          model: agent.config.model,
          wire: agent.config.wire,
          cwd: agent.config.cwd,
        }),
      );
      return { output: `${c.emerald("✓")} Started fresh session: ${c.bold(c.cyan(agent.session.id))}` };
    }

    case "/sessions": {
      const searchMatch = arg.match(/^search\s+([\s\S]+)$/i);
      if (searchMatch) {
        const query = searchMatch[1]!.trim();
        const hits = agent.sessionStore.searchSessions(query, { limit: 15 });
        if (hits.length === 0) {
          return { output: c.slate(`No saved sessions matched '${sanitizeTerminalText(query)}'.`) };
        }
        return {
          output: [
            `${c.cyan("◆")} ${c.bold(`Session Search: "${sanitizeTerminalText(query)}" (${hits.length} hit(s))`)}`,
            ...hits.map(
              (h) =>
                `  • ${c.cyan(sanitizeTerminalText(h.id))} [${c.emerald(sanitizeTerminalText(h.model))}] ${h.matchCount} match(es) — ${c.slate(sanitizeTerminalText(h.snippet))}`,
            ),
          ].join("\n"),
        };
      }
      const list = agent.sessionStore.listSessions(15);
      if (list.length === 0) return { output: c.slate("No saved sessions found.") };
      if (interactive) {
        const picked = await interactiveSelect({
          title: "Resume Saved Session",
          initialValue: agent.session.id,
          items: list.map((s) => ({
            value: s.id,
            label: s.id,
            badge: `[${sanitizeTerminalText(s.model)}]`,
            detail: `${s.messageCount} msgs · ${formatMicroUsd(BigInt(s.totalCostMicro || "0"))} · ${s.updatedAt.slice(0, 19).replace("T", " ")}`,
          })),
        });
        if (picked) {
          const loaded = agent.sessionStore.loadSession(picked);
          if (loaded) {
            agent.switchSession(loaded);
            return { output: `${c.emerald("✓")} Resumed session ${c.bold(c.cyan(loaded.id))} (${loaded.messages.length} messages)` };
          }
        }
        return { output: c.slate("Session resume cancelled.") };
      }
      return {
        output: list
          .map(
            (s) =>
              `${c.cyan(sanitizeTerminalText(s.id))}  [${c.emerald(sanitizeTerminalText(s.model))}]  msgs=${s.messageCount}  cost=${formatMicroUsd(BigInt(s.totalCostMicro || "0"))}  ${c.slate(s.updatedAt)}`,
          )
          .join("\n"),
      };
    }

    case "/export": {
      const tokens = arg.trim().split(/\s+/).filter(Boolean);
      let format: SessionExportFormat = "md";
      let outPathArg: string | undefined;
      for (const tok of tokens) {
        const lower = tok.toLowerCase();
        if (lower === "md" || lower === "markdown") {
          format = "md";
        } else if (lower === "html" || lower === "htm") {
          format = "html";
        } else if (!outPathArg) {
          outPathArg = tok;
          if (lower.endsWith(".html") || lower.endsWith(".htm")) format = "html";
          else if (lower.endsWith(".md")) format = "md";
        }
      }
      const targetPath = outPathArg
        ? resolve(agent.config.cwd, outPathArg)
        : defaultSessionExportPath(agent.session.id, format, agent.config.cwd);
      const rendered =
        format === "html"
          ? exportSessionToHtml(agent.session)
          : exportSessionToMarkdown(agent.session);
      writeFileAtomic(targetPath, rendered, 0o644, { privateDir: false });
      return {
        output: `${c.emerald("✓")} Exported session ${c.cyan(agent.session.id)} as ${format.toUpperCase()} to ${c.white(sanitizeTerminalText(targetPath))} (${agent.session.messages.length} messages).`,
      };
    }

    case "/init": {
      const tokens = arg.trim().split(/\s+/).filter(Boolean);
      const dryRun = tokens.includes("--dry-run");
      const force = tokens.includes("--force");
      const withConfig = tokens.includes("--with-config");
      const res = runWorkspaceInit({
        cwd: agent.config.cwd,
        dryRun,
        force,
        withConfig,
      });
      const lines = [
        `${c.cyan("◆")} ${c.bold(`Workspace Onboarding — ${sanitizeTerminalText(res.profile.name)}`)}`,
        `  Stack     : ${c.emerald(res.profile.stacks.join(", "))}${res.profile.monorepo ? " (monorepo)" : ""}`,
        `  Team      : ${c.amber(res.profile.recommendedTeam)}`,
        ...(res.profile.recommendedLsp.length > 0
          ? [`  LSP hints : ${c.cyan(res.profile.recommendedLsp.join(", "))}`]
          : []),
        ...res.actions.map((a) => {
          const badge =
            a.status === "created" || a.status === "overwritten"
              ? c.emerald(a.status)
              : a.status === "skipped"
                ? c.amber("skipped (exists; use --force)")
                : c.cyan(a.status);
          return `  • ${c.white(a.file)}: ${badge}`;
        }),
      ];
      return { output: lines.join("\n") };
    }

    case "/review": {
      const tokens = arg.trim().split(/\s+/).filter(Boolean);
      const staged = tokens.includes("--staged");
      let baseBranch: string | undefined;
      const hintTokens: string[] = [];
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === "--staged") continue;
        if ((tok === "--base" || tok === "-b") && tokens[i + 1]) {
          baseBranch = tokens[++i];
        } else {
          hintTokens.push(tok);
        }
      }
      const ctx = collectReviewDiff(agent.config.cwd, { staged, baseBranch });
      if (!ctx.isGitRepo) {
        return { output: c.amber(ctx.error ?? "Current workspace is not a git repository.") };
      }
      if (ctx.files.length === 0) {
        return {
          output: c.slate(
            staged
              ? "No staged changes found to review."
              : baseBranch
                ? `No diff found between '${sanitizeTerminalText(baseBranch)}' and HEAD.`
                : "Working tree is clean — no changes to review.",
          ),
        };
      }
      return {
        output: "",
        prompt: buildStructuredReviewPrompt(ctx, hintTokens.join(" ")),
      };
    }

    case "/commit": {
      const ctx = collectCommitContext(agent.config.cwd);
      if (!ctx.isGitRepo) {
        return { output: c.amber(ctx.error ?? "Current workspace is not a git repository.") };
      }
      if (!ctx.hasAnyChanges) {
        return { output: c.slate("Working tree is clean — nothing to commit.") };
      }
      return {
        output: "",
        prompt: buildCommitPrompt(ctx, arg),
      };
    }

    case "/pr": {
      const tokens = arg.trim().split(/\s+/).filter(Boolean);
      let baseBranch: string | undefined;
      const hintTokens: string[] = [];
      for (let i = 0; i < tokens.length; i++) {
        if ((tokens[i] === "--base" || tokens[i] === "-b") && tokens[i + 1]) {
          baseBranch = tokens[++i];
        } else {
          hintTokens.push(tokens[i]!);
        }
      }
      const ctx = collectPrContext(agent.config.cwd, baseBranch);
      if (!ctx.isGitRepo) {
        return { output: c.amber(ctx.error ?? "Current workspace is not a git repository.") };
      }
      return {
        output: "",
        prompt: buildPrPrompt(ctx, hintTokens.join(" ")),
      };
    }

    case "/budget": {
      const tokens = arg.trim().split(/\s+/).filter(Boolean);
      const sub = (tokens[0] ?? "status").toLowerCase();
      const spentMicro = BigInt(agent.session.totalCostMicro || "0");
      if (sub === "status" || sub === "") {
        const capStr = agent.budget.limitCostMicro !== null
          ? formatMicroUsd(agent.budget.limitCostMicro)
          : "unlimited";
        const turnsStr = agent.budget.limitTurns !== null
          ? `${agent.budget.limitTurns} steps`
          : "unlimited (default 30)";
        const pct =
          agent.budget.limitCostMicro && agent.budget.limitCostMicro > 0n
            ? ` (${Math.round((Number(spentMicro) / Number(agent.budget.limitCostMicro)) * 100)}%)`
            : "";
        return {
          output: [
            `${c.cyan("◆")} ${c.bold("Session Budget Guardrails")}`,
            `  ${c.slate("Spent       :")} ${c.white(formatMicroUsd(spentMicro))}${pct}`,
            `  ${c.slate("Cost cap    :")} ${c.emerald(capStr)}`,
            `  ${c.slate("Max turns   :")} ${c.emerald(turnsStr)}`,
            `  ${c.slate("Warn at     :")} ${Math.round(agent.budget.warnAtRatio * 100)}%`,
            `  ${c.dim("Usage: /budget <usd> | /budget turns <n> | /budget off")}`,
          ].join("\n"),
        };
      }
      if (sub === "off" || sub === "clear" || sub === "unlimited") {
        agent.budget.clearLimits();
        return { output: `${c.emerald("✓")} Session cost and turn budget caps removed.` };
      }
      if (sub === "turns" || sub === "steps") {
        const rawN = tokens[1] ?? "";
        if (rawN.toLowerCase() === "off") {
          agent.budget.setMaxTurns(null);
          return { output: `${c.emerald("✓")} Turn cap cleared.` };
        }
        const n = Number.parseInt(rawN, 10);
        if (!/^\d+$/.test(rawN) || n < 1 || n > 200) {
          return { output: c.rose("Usage: /budget turns <1..200|off>") };
        }
        agent.budget.setMaxTurns(n);
        return { output: `${c.emerald("✓")} Per-prompt turn cap set to ${n} steps.` };
      }
      const usd = Number(sub.replace(/^\$/, ""));
      if (!Number.isFinite(usd) || usd <= 0) {
        return { output: c.rose("Usage: /budget <usd> | /budget turns <n> | /budget off") };
      }
      agent.budget.setCostCapUsd(usd);
      return {
        output: `${c.emerald("✓")} Session cost cap set to ${formatMicroUsd(agent.budget.limitCostMicro!)} (spent: ${formatMicroUsd(spentMicro)}).`,
      };
    }

    case "/update": {
      const status = await checkForUpdate({
        currentVersion: AIVO_CLIENT_VERSION,
        fetchFn,
        intervalMs: 0,
      });
      const notice = formatUpdateNotice(status);
      if (notice) {
        return {
          output: `${c.amber("◆")} ${notice}\n  ${c.dim("Run `aivo update --dry-run` to inspect SHA-256 checksum first.")}`,
        };
      }
      if (status.latest) {
        return {
          output: `${c.emerald("✓")} AivoCode v${status.current} is up to date (latest: v${status.latest}).`,
        };
      }
      return {
        output: c.slate(
          `Could not reach https://aivokey.dev/cli/update.json right now (current: v${status.current}).`,
        ),
      };
    }

    case "/find": {
      return {
        output: c.slate(
          "Transcript search (`Ctrl+F` / `/find <query>`) is available in the full-screen TUI Studio (`aivo`).",
        ),
      };
    }

    case "/queue": {
      return {
        output: c.slate(
          "Follow-up prompt queue is available in the full-screen TUI Studio (`aivo`). Type and press Enter while the agent is busy.",
        ),
      };
    }

    case "/copy": {
      const { copyTextToSystemClipboard, extractLastCodeBlock } = await import("./ui/fullscreen.js");
      const mode = arg.trim().toLowerCase();
      if (mode === "diff") {
        let diffOut = spawnSync("git", ["diff"], {
          cwd: agent.config.cwd,
          encoding: "utf8",
          windowsHide: true,
          timeout: 10_000,
          maxBuffer: 8 * 1024 * 1024,
        }).stdout ?? "";
        if (!diffOut.trim()) {
          diffOut = spawnSync("git", ["diff", "--cached"], {
            cwd: agent.config.cwd,
            encoding: "utf8",
            windowsHide: true,
            timeout: 10_000,
            maxBuffer: 8 * 1024 * 1024,
          }).stdout ?? "";
        }
        if (!diffOut.trim()) {
          return { output: c.slate("No uncommitted git diff to copy.") };
        }
        const ok = copyTextToSystemClipboard(diffOut);
        return {
          output: ok
            ? `${c.emerald("✓")} Copied git diff (${diffOut.split(/\r?\n/).length} lines, ${diffOut.length} chars) to system clipboard!`
            : c.rose("Failed to access system clipboard."),
        };
      }
      const lastAssistant = [...agent.session.messages]
        .reverse()
        .find((m) => m.role === "assistant" && m.content.trim().length > 0);
      if (!lastAssistant) {
        return { output: c.slate("No assistant response to copy yet.") };
      }
      const targetText =
        mode === "code"
          ? extractLastCodeBlock(lastAssistant.content)
          : lastAssistant.content;
      const ok = copyTextToSystemClipboard(targetText);
      return {
        output: ok
          ? `${c.emerald("✓")} Copied ${mode === "code" ? "last code block" : "last response"} (${targetText.length} chars) to system clipboard!`
          : c.rose("Failed to access system clipboard."),
      };
    }

    case "/exit":
    case "/quit":
      return { output: c.slate("Session saved. Goodbye!"), shouldExit: true };

    default: {
      // User-defined commands from .aivokey/commands/*.md and ~/.aivokey/commands/*.md
      // are checked AFTER built-in commands so project files can never shadow /login or /permissions.
      if (agent.customCommands.length > 0) {
        const expanded = agent.resolveCustomCommand(line);
        if (expanded !== null) {
          return { output: interactive ? "" : expanded, prompt: expanded };
        }
      }
      return {
        output: c.amber(`Unknown command '${sanitizeTerminalText(cmd)}'. Type /help for available commands.`),
      };
    }
  }
}

export async function startInteractiveRepl(
  agent: AivoAgent,
  initialKeyStatus: KeyInspectStatus | null,
  fetchFn: typeof fetch = fetch,
  onStartTurnSpinner?: (label: string) => void,
  onStopTurnSpinner?: () => void,
): Promise<void> {
  let keyStatus = initialKeyStatus;
  let workspaceFiles = walkWorkspaceFiles(agent.config.cwd);
  let gitBranch = getGitBranchLabel(agent.config.cwd);
  const history: string[] = [];

  stdout.write(
    "\n" +
      renderHeaderBanner({
        version: AIVO_CLIENT_VERSION,
        cwd: agent.config.cwd,
        gitBranch,
        gatewayUrl: agent.config.baseUrl,
        model: agent.config.model,
        fastModel: agent.config.fastModel,
        wire: agent.config.wire,
        effort: agent.config.reasoningEffort,
        mode: agent.config.mode,
        sessionId: agent.session.id,
        keyStatus,
      }) +
      "\n",
  );

  // First-run onboarding wizard if no API key is configured
  if (!agent.config.apiKey && stdin.isTTY) {
    const rl = createInterface({ input: stdin, output: stdout });
    stdout.write(
      `\n${c.cyan("◆")} ${c.bold("Welcome to AivoCode!")} ${c.slate("Let's connect your AivoKey account.")}\n` +
        `  ${c.slate("Get your API key at:")} ${c.cyan("https://app.aivokey.dev/console/keys")}\n`,
    );
    try {
      const enteredKey = (
        await rl.question(
          `  ${c.emerald("❯")} Paste your AivoKey API Key (${c.dim("sk-aivo_... or Enter to skip")}): `,
        )
      ).trim();
      rl.close();
      if (enteredKey) {
        agent.config.apiKey = enteredKey;
        saveConfigForWorkspace(agent.config, { apiKey: enteredKey });
        const spinner = new TerminalSpinner();
        spinner.start("Verifying API key & syncing AivoKey catalog...");
        try {
          const [models, ks] = await Promise.all([
            fetchModels(agent.config.baseUrl, fetchFn, undefined, enteredKey).catch(() => agent.catalog),
            inspectKey(agent.config.baseUrl, enteredKey, fetchFn),
          ]);
          spinner.stop();
          if (models.length > 0) agent.catalog = models;
          keyStatus = ks;
          const rec = recommendCodingModels(agent.catalog, keyStatus, agent.config.model);
          agent.config.model = rec.primaryModel;
          agent.config.fastModel = rec.fastModel;
          saveConfigForWorkspace(agent.config, {
            model: rec.primaryModel,
            fastModel: rec.fastModel,
          });
          stdout.write(
            `  ${c.emerald("✓")} Connected! ${sanitizeTerminalText(formatKeyStatusSummary(ks))}\n` +
              `  ${c.emerald("✓")} Selected model: ${c.bold(c.emerald(agent.config.model))} ${c.slate(`(fast explorer: ${agent.config.fastModel})`)}\n`,
          );
        } catch (err) {
          spinner.stop();
          stdout.write(
            `  ${c.amber("⚠")} Could not verify key (${err instanceof Error ? err.message : String(err)}). You can retry anytime with ${c.cyan("/login <key>")}.\n`,
          );
        }
      }
    } catch {
      rl.close();
    }
  }

  while (true) {
    const action = await readInteractiveComposerLine({
      getState: () => {
        const sysPrompt = buildSystemPrompt(agent.config.cwd, agent.config.mode);
        const usedCtx = estimateConversationTokens(sysPrompt, agent.session.messages);
        const modelInfo = agent.getActiveModelInfo();
        const maxCtx = modelInfo?.contextWindow ?? 128_000;
        const totalPrompt = agent.session.totalInputTokens + agent.session.totalCacheReadTokens;
        const cacheHitPct =
          totalPrompt > 0
            ? Math.round((agent.session.totalCacheReadTokens / totalPrompt) * 100)
            : 0;
        const availableModels = filterEligibleModelsForAccount(
          agent.catalog.length > 0 ? agent.catalog : DEFAULT_AIVOKEY_CATALOG,
          keyStatus,
        );
        return {
          mode: agent.config.mode,
          model: agent.config.model,
          effort: agent.config.reasoningEffort,
          wire: agent.config.wire,
          usedContextTokens: usedCtx,
          maxContextTokens: maxCtx,
          cacheHitPct,
          sessionCostMicro: BigInt(agent.session.totalCostMicro || "0"),
          balanceMicro: keyStatus?.balanceMicro ?? null,
          gitBranch,
          workspaceFiles,
          catalogModelIds: availableModels.map((m) => m.id),
          extraCommands: agent.customCommands.map((cmd) => ({
            cmd: `/${cmd.name}`,
            description: cmd.description,
          })),
        };
      },
      onHotkeyChange: (next) => {
        agent.config.mode = next.mode;
        agent.config.reasoningEffort = next.effort;
        agent.config.wire = next.wire;
        agent.session.wire = next.wire;
        saveConfigForWorkspace(agent.config, {
          mode: next.mode,
          reasoningEffort: next.effort,
          wire: next.wire,
        });
      },
      history,
    });

    if (action.type === "exit") {
      stdout.write(`\n${c.slate("Session saved. Goodbye!")}\n`);
      break;
    }

    if (action.type === "open_model_picker") {
      const res = await handleSlashCommand("/model", agent, keyStatus, fetchFn, true);
      stdout.write(res.output + "\n");
      continue;
    }

    if (action.type === "open_status") {
      const res = await handleSlashCommand("/status", agent, keyStatus, fetchFn, true);
      if (res.updatedKeyStatus !== undefined) keyStatus = res.updatedKeyStatus;
      stdout.write(res.output + "\n");
      continue;
    }

    let line = action.line.trim();
    if (!line) continue;
    if (history[history.length - 1] !== line) {
      history.push(line);
    }

    if (line.startsWith("!")) {
      const shellCmd = line.slice(1).trim();
      if (shellCmd) {
        stdout.write(`${c.slate(`$ ${sanitizeTerminalText(shellCmd)}`)}\n`);
        const abort = new AbortController();
        const onShellKey = (
          _str: string | undefined,
          key: { name?: string; ctrl?: boolean } | undefined,
        ) => {
          if (key?.name === "escape" || (key?.ctrl && key?.name === "c")) abort.abort();
        };
        emitKeypressEvents(stdin);
        const wasRaw = stdin.isRaw;
        if (stdin.isTTY) stdin.setRawMode(true);
        stdin.on("keypress", onShellKey);
        try {
          const { stdout: out, stderr } = await execShellCapture(shellCmd, {
            cwd: agent.config.cwd,
            signal: abort.signal,
          });
          const combined = sanitizeTerminalText(
            [out, stderr].filter(Boolean).join("\n").trimEnd(),
          );
          if (combined) {
            const allLines = combined.split(/\r?\n/);
            const shown = allLines.slice(0, 500);
            stdout.write(shown.join("\n") + "\n");
            if (allLines.length > shown.length) {
              stdout.write(`... (${allLines.length - shown.length} more lines)\n`);
            }
          }
        } catch (err) {
          stdout.write(
            `${c.rose(
              abort.signal.aborted
                ? "Command interrupted by user."
                : `Command failed: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
            )}\n`,
          );
        } finally {
          stdin.off("keypress", onShellKey);
          if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
        }
        gitBranch = getGitBranchLabel(agent.config.cwd);
      }
      continue;
    }

    if (line.startsWith("/")) {
      try {
        const res = await handleSlashCommand(line, agent, keyStatus, fetchFn, true);
        if (res.updatedKeyStatus !== undefined) {
          keyStatus = res.updatedKeyStatus;
        }
        if (res.prompt !== undefined) {
          // Custom /command expanded to a prompt: run it as a normal turn.
          line = res.prompt;
        } else {
          stdout.write(res.output + "\n");
          if (res.shouldExit) break;
          continue;
        }
      } catch (err) {
        onStopTurnSpinner?.();
        stdout.write(
          `${c.rose("✗")} ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}\n`,
        );
        continue;
      }
    }

    // Run agent turn with Esc / Ctrl+C stream interruption listener
    const abortCtrl = new AbortController();
    emitKeypressEvents(stdin);
    const wasRaw = stdin.isRaw;
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();

    const onStreamKey = (
      _str: string | undefined,
      key: { name?: string; ctrl?: boolean } | undefined,
    ) => {
      if (key?.name === "escape" || (key?.ctrl && key?.name === "c")) {
        abortCtrl.abort();
      }
    };
    stdin.on("keypress", onStreamKey);

    // Pause Esc-to-abort listener while an interactive confirmation modal owns stdin
    // so pressing Esc in a confirm bar cancels only the modal instead of killing the turn.
    const origConfirmAction = agent.callbacks.confirmAction;
    const origConfirmChoice = agent.callbacks.confirmActionChoice;
    const origChooseStrategy = agent.callbacks.chooseStrategy;
    const origMcpElicitation = agent.callbacks.onMcpElicitation;
    const pauseStreamKeyDuring = async <T>(fn: () => Promise<T>): Promise<T> => {
      stdin.off("keypress", onStreamKey);
      try {
        return await fn();
      } finally {
        if (!abortCtrl.signal.aborted) {
          stdin.on("keypress", onStreamKey);
        }
      }
    };
    if (origConfirmAction) {
      agent.callbacks.confirmAction = (desc) => pauseStreamKeyDuring(() => origConfirmAction(desc));
    }
    if (origConfirmChoice) {
      agent.callbacks.confirmActionChoice = (desc) =>
        pauseStreamKeyDuring(() => origConfirmChoice(desc));
    }
    if (origChooseStrategy) {
      agent.callbacks.chooseStrategy = (dec) => pauseStreamKeyDuring(() => origChooseStrategy(dec));
    }
    if (!origMcpElicitation && stdin.isTTY) {
      agent.callbacks.onMcpElicitation = (req: McpElicitationFormRequest) =>
        pauseStreamKeyDuring(async (): Promise<McpElicitationFormResult> => {
          onStopTurnSpinner?.();
          const prevRaw = stdin.isRaw;
          if (stdin.isTTY) stdin.setRawMode(false);
          const { createInterface } = await import("node:readline/promises");
          const rl = createInterface({ input: stdin, output: stdout });
          try {
            stdout.write(
              `\n${c.cyan("╭─")} ${c.bold(`MCP Form (${sanitizeTerminalText(req.server)})`)} — ${sanitizeTerminalText(req.message)}\n` +
                `${c.cyan("│")} ${c.slate("Type '/cancel' to decline. Press Enter to accept default.")}\n`,
            );
            const rawValues = initialElicitationValues(req.fields);
            for (let attempt = 0; attempt < 3; attempt++) {
              for (const field of req.fields) {
                const current = rawValues[field.name] ?? "";
                const typeHint =
                  field.type === "enum" && field.enumValues?.length
                    ? field.enumValues.join("|")
                    : field.type;
                const reqMark = field.required ? "*" : "";
                const defHint = current !== "" ? ` [${current}]` : "";
                const answer = (
                  await rl.question(
                    `${c.cyan("│")} ${field.title}${reqMark} (${typeHint})${defHint}: `,
                  )
                ).trim();
                if (answer.toLowerCase() === "/cancel") {
                  return { action: "decline" };
                }
                if (answer !== "") {
                  rawValues[field.name] = answer;
                }
              }
              const validated = coerceAndValidateElicitation(req.fields, rawValues);
              if (validated.ok) {
                stdout.write(`${c.cyan("╰─")} ${c.emerald("Form submitted.")}\n`);
                return { action: "accept", content: validated.content };
              }
              for (const [fieldName, errMsg] of Object.entries(validated.errors)) {
                stdout.write(`${c.cyan("│")} ${c.rose(`✗ ${fieldName}: ${errMsg}`)}\n`);
              }
            }
            return { action: "decline" };
          } catch {
            return { action: "decline" };
          } finally {
            rl.close();
            if (stdin.isTTY) stdin.setRawMode(Boolean(prevRaw));
          }
        });
    } else if (origMcpElicitation) {
      agent.callbacks.onMcpElicitation = (req) =>
        pauseStreamKeyDuring(() => origMcpElicitation(req));
    }

    onStartTurnSpinner?.(`Waiting for ${agent.config.model} (Esc to interrupt)...`);

    try {
      const turnRes = await agent.runUserPrompt(line, abortCtrl.signal);
      onStopTurnSpinner?.();
      workspaceFiles = walkWorkspaceFiles(agent.config.cwd);
      gitBranch = getGitBranchLabel(agent.config.cwd);

      const totalIn = turnRes.turnUsage.inputTokens + turnRes.turnUsage.cacheReadTokens;
      const cachePct =
        totalIn > 0 ? Math.round((turnRes.turnUsage.cacheReadTokens / totalIn) * 100) : 0;
      const savedTag =
        turnRes.turnCacheSavedMicro > 0n
          ? ` · ${c.teal(`saved ${formatMicroUsd(turnRes.turnCacheSavedMicro)}`)}`
          : "";

      stdout.write(
        `\n${c.slate(`  ↳ in=${turnRes.turnUsage.inputTokens.toLocaleString("en-US")} · cache=${turnRes.turnUsage.cacheReadTokens.toLocaleString("en-US")} (${cachePct}%) · out=${turnRes.turnUsage.outputTokens.toLocaleString("en-US")} · turn=${formatMicroUsd(turnRes.turnCostMicro)}${savedTag}`)}\n`,
      );
    } catch (err) {
      onStopTurnSpinner?.();
      if (abortCtrl.signal.aborted) {
        stdout.write(`\n${c.amber("⚠ Generation interrupted by user (Esc).")}\n`);
      } else if (
        err &&
        typeof (err as { formatUserAdvice?: unknown }).formatUserAdvice === "function"
      ) {
        stdout.write(
          `\n${c.rose("✗")} ${c.bold(sanitizeTerminalText((err as { formatUserAdvice(): string }).formatUserAdvice()))}\n`,
        );
      } else {
        stdout.write(
          `\n${c.rose("✗")} ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}\n`,
        );
      }
    } finally {
      agent.callbacks.confirmAction = origConfirmAction;
      agent.callbacks.confirmActionChoice = origConfirmChoice;
      agent.callbacks.chooseStrategy = origChooseStrategy;
      agent.callbacks.onMcpElicitation = origMcpElicitation;
      stdin.off("keypress", onStreamKey);
      if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
    }
  }
}
