/**
 * Pure modal state builders extracted from `src/ui/fullscreen.ts` (Stage-3 modularization).
 */
import type {
  AivoConfig,
  AivoWire,
  PermissionMode,
  ReasoningEffort,
} from "../../config.js";
import type {
  PermissionAction,
  PermissionKind,
  PermissionsConfig,
} from "../../permissions.js";
import { AGENT_TEAMS, type TeamId } from "../../teams.js";
import type { FullScreenModalState, ModalOption } from "./viewport.js";

export const PERMISSION_KINDS: readonly PermissionKind[] = [
  "read",
  "write",
  "shell",
  "webfetch",
];

export function permissionPatternHint(kind: PermissionKind): string {
  if (kind === "read" || kind === "write") return "**/*.env · src/** · secrets/**";
  if (kind === "shell") return "npm * · git * · node *";
  return "https://example.com/* · https://*.github.com/*";
}

export function buildConfigModalState(cfg: AivoConfig): FullScreenModalState {
  const permissionRuleCount = PERMISSION_KINDS.reduce(
    (total, kind) => total + (cfg.permissions?.[kind]?.length ?? 0),
    0,
  );
  return {
    id: "config",
    title: "AivoCode Settings & Configuration Center (/config · Ctrl+O)",
    filter: "",
    selectedIdx: 0,
    items: [
      {
        value: "model",
        label: "Primary Agent Model",
        badge: `[${cfg.model}]`,
        detail: "Main model for conversation & coding",
      },
      {
        value: "subagent_explore",
        label: "Explore Subagent Model",
        badge: `[${cfg.fastModel ?? `${cfg.model} (inherit)`}]`,
        detail: "Fast model for read-only explore subagents",
      },
      {
        value: "subagent_architect",
        label: "Architect Role Model",
        badge: `[${cfg.architectModel ?? `${cfg.model} (inherit)`}]`,
        detail: "Model for Stage 1 Architecture & Design",
      },
      {
        value: "subagent_builder",
        label: "Builder Role Model",
        badge: `[${cfg.builderModel ?? `${cfg.model} (inherit)`}]`,
        detail: "Model for Stage 2 Code Implementation",
      },
      {
        value: "subagent_reviewer",
        label: "QA Reviewer Role Model",
        badge: `[${cfg.reviewerModel ?? `${cfg.model} (inherit)`}]`,
        detail: "Model for Stage 3/4 QA, Security & Anti-Slop Review",
      },
      {
        value: "subagent_all",
        label: "Sync All Subagent Models",
        badge: "[all roles]",
        detail: "Set one model for Explore, Architect, Builder & Reviewer",
      },
      {
        value: "strategy",
        label: "Execution Strategy",
        badge: `[${cfg.strategy ?? "auto"}]`,
        detail: "auto · subagent-driven · native · ask",
      },
      {
        value: "team",
        label: "Specialist Agent Team",
        badge: `[${cfg.team ?? "fullstack"}]`,
        detail: "fullstack · backend · frontend · android · blender3d · gamedev · autopilot",
      },
      {
        value: "mode",
        label: "Permission Mode",
        badge: `[${cfg.mode.toUpperCase()}]`,
        detail: "auto (Build) · plan (Read-only) · safe (Confirm)",
      },
      {
        value: "sandbox",
        label: "Sandbox Policy",
        badge: `[${cfg.sandbox ?? "workspace"}]`,
        detail: "workspace · read-only · danger-full-access",
      },
      {
        value: "permissions",
        label: "Permission Rules",
        badge: `[${permissionRuleCount} rules]`,
        detail: "Full-screen allow/ask/deny editor for read, write, shell & webfetch",
      },
      {
        value: "effort",
        label: "Primary Reasoning Effort",
        badge: `[${cfg.reasoningEffort}]`,
        detail: "off · minimal · low · medium · high · xhigh · max",
      },
      {
        value: "subagent_effort",
        label: "Subagent Reasoning Effort",
        badge: `[${cfg.subagentEffort ?? "low"}]`,
        detail: "off · minimal · low · medium · high · xhigh · max",
      },
      {
        value: "wire",
        label: "Protocol Wire",
        badge: `[${cfg.wire}]`,
        detail: "chat (/v1/chat/completions) · messages (/v1/messages) · responses (/v1/responses)",
      },
      {
        value: "autoReviewFix",
        label: "Automated Review & Fix Gate",
        badge: `[${cfg.autoReviewFix !== false ? "ON" : "OFF"}]`,
        detail: "Toggle automatic post-edit verification & review-fix pass",
      },
      {
        value: "worktreeIsolation",
        label: "Subagent Worktree Isolation",
        badge: `[${cfg.worktreeIsolation !== false ? "ON" : "OFF"}]`,
        detail: "Git worktree per mutating subagent prevents parallel edit races",
      },
    ],
  };
}

export function buildPermissionDraftModalState(
  kind: PermissionKind,
  action: PermissionAction,
): FullScreenModalState {
  return {
    id: "permissions",
    title: `New ${kind} rule · action ${action}`,
    filter: "",
    selectedIdx: 0,
    items: [],
    filterLabel: "Pattern",
    filterHint: "Enter save · Esc cancel",
    emptyText: `Type a glob pattern, e.g. ${permissionPatternHint(kind)}`,
  };
}

export function buildPermissionActionPickerState(
  kind: PermissionKind,
  perms: PermissionsConfig,
  targetIndex?: number,
): FullScreenModalState {
  const rule =
    targetIndex === undefined ? undefined : (perms[kind] ?? [])[targetIndex];
  const items: ModalOption[] = [
    {
      value: "action:allow",
      label: "Allow",
      badge: "[allow]",
      detail: "Run automatically without prompting",
    },
    {
      value: "action:ask",
      label: "Ask",
      badge: "[ask]",
      detail: "Prompt before each matching operation",
    },
    {
      value: "action:deny",
      label: "Deny",
      badge: "[deny]",
      detail: "Block matching operations",
    },
  ];
  if (rule) {
    items.push({
      value: "delete",
      label: "Delete this rule",
      badge: "[remove]",
      detail: rule.pattern,
    });
  }
  return {
    id: "permissions_action",
    title: rule ? `Edit ${kind} rule: ${rule.pattern}` : `Add ${kind} rule — choose action`,
    filter: "",
    selectedIdx: rule ? Math.max(0, ["allow", "ask", "deny"].indexOf(rule.action)) : 1,
    items,
  };
}

export function buildPermissionEditorModalState(
  perms: PermissionsConfig,
): FullScreenModalState {
  const items: ModalOption[] = [];
  for (const kind of PERMISSION_KINDS) {
    for (const [index, rule] of (perms[kind] ?? []).entries()) {
      items.push({
        value: `rule:${kind}:${index}`,
        label: `${kind} · ${rule.pattern}`,
        badge: `[${rule.action}]`,
        detail: "Enter: edit action · Del: remove",
      });
    }
  }
  for (const kind of PERMISSION_KINDS) {
    items.push({
      value: `add:${kind}`,
      label: `Add ${kind} rule…`,
      badge: "[new]",
      detail: `Allow/ask/deny by glob pattern · e.g. ${permissionPatternHint(kind)}`,
    });
  }
  const network = perms.network ?? "allow";
  const outside = perms.allowOutsideWorkspace === true;
  items.push(
    {
      value: "toggle:network",
      label: "Network access",
      badge: `[${network}]`,
      detail: "Used by the shell sandbox and webfetch permission checks",
    },
    {
      value: "toggle:outside",
      label: "Allow operations outside workspace",
      badge: `[${outside ? "ON" : "OFF"}]`,
      detail: "Off by default; outside paths require an explicit rule or this toggle",
    },
    {
      value: "clear",
      label: "Clear all permission rules",
      badge: "[reset]",
      detail: "Keep network and outside-workspace settings",
    },
    {
      value: "done",
      label: "Save & close",
      badge: "[Esc]",
      detail: "Changes are persisted immediately",
    },
  );
  return {
    id: "permissions",
    title: "Permission Rules · read / write / shell / webfetch",
    filter: "",
    selectedIdx: 0,
    items,
    filterLabel: "Filter rules",
    emptyText: "No permission rules yet. Choose an Add … action below.",
  };
}

export function buildEffortModalState(
  currentEffort: ReasoningEffort,
): FullScreenModalState {
  const efforts: Array<{ value: ReasoningEffort; detail: string }> = [
    { value: "off", detail: "Fastest direct streaming (no thinking delay)" },
    { value: "minimal", detail: "Very brief thinking before answer" },
    { value: "low", detail: "Light reasoning for quick code edits" },
    { value: "medium", detail: "Balanced reasoning for multi-file tasks" },
    { value: "high", detail: "Deep architectural reasoning" },
    { value: "xhigh", detail: "Extended reasoning for hard bugs" },
    { value: "max", detail: "Maximum thinking budget" },
  ];
  return {
    id: "effort",
    title: "Select Reasoning Effort Level",
    filter: "",
    selectedIdx: Math.max(0, efforts.findIndex((e) => e.value === currentEffort)),
    items: efforts.map((e) => ({ value: e.value, label: e.value, detail: e.detail })),
  };
}

export function buildModeModalState(currentMode: PermissionMode): FullScreenModalState {
  const modes: Array<{ value: PermissionMode; detail: string }> = [
    { value: "auto", detail: "Full autonomous coding agent (read, edit, write, shell)" },
    { value: "plan", detail: "Read-only Architect Mode (explores & plans only)" },
    { value: "safe", detail: "Confirm before every file edit or shell command" },
  ];
  return {
    id: "mode",
    title: "Select Agent Permission Mode",
    filter: "",
    selectedIdx: Math.max(0, modes.findIndex((m) => m.value === currentMode)),
    items: modes.map((m) => ({ value: m.value, label: m.value.toUpperCase(), detail: m.detail })),
  };
}

export function buildWireModalState(currentWire: AivoWire): FullScreenModalState {
  const wires: Array<{ value: AivoWire; detail: string }> = [
    { value: "chat", detail: "POST /v1/chat/completions (OpenAI Chat Completions)" },
    { value: "messages", detail: "POST /v1/messages (Anthropic Messages + ephemeral cache)" },
    { value: "responses", detail: "POST /v1/responses (OpenAI Responses wire)" },
  ];
  return {
    id: "wire",
    title: "Select AivoKey Protocol Wire",
    filter: "",
    selectedIdx: Math.max(0, wires.findIndex((w) => w.value === currentWire)),
    items: wires.map((w) => ({ value: w.value, label: w.value, detail: w.detail })),
  };
}

export function buildTeamModalState(currentTeam: TeamId): FullScreenModalState {
  return {
    id: "team",
    title: "Select Specialist Agent Team & Workflow (Ctrl+A)",
    filter: "",
    selectedIdx: Math.max(0, AGENT_TEAMS.findIndex((t) => t.id === currentTeam)),
    items: AGENT_TEAMS.map((t) => ({
      value: t.id,
      label: t.id,
      badge: `[${t.roles.map((r) => r.badge).join("→")}]`,
      detail: `${t.name} — ${t.description.slice(0, 46)}`,
    })),
  };
}
