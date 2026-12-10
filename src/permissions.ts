import { basename, resolve } from "node:path";
import type { PermissionMode } from "./config.js";
import type { NetworkAccess, SandboxMode } from "./sandbox.js";
import { isPathInside, policyRealPath, toWorkspaceRelative } from "./path-utils.js";

export type PermissionAction = "allow" | "ask" | "deny";
export type PermissionKind = "read" | "write" | "shell" | "webfetch";

export interface PermissionRuleConfig {
  pattern: string;
  action: PermissionAction;
}

export interface PermissionsConfig {
  read?: PermissionRuleConfig[];
  write?: PermissionRuleConfig[];
  shell?: PermissionRuleConfig[];
  webfetch?: PermissionRuleConfig[];
  defaults?: Partial<Record<PermissionKind, PermissionAction>>;
  allowOutsideWorkspace?: boolean;
  network?: NetworkAccess;
  /**
   * Environment variable name patterns that may be inherited by shell commands
   * and MCP servers. Secret-looking variables (API keys, tokens, passwords) are
   * stripped by default unless listed here, e.g. ["GITHUB_TOKEN", "NPM_TOKEN"].
   */
  env?: string[];
}

export interface PermissionDecision {
  action: PermissionAction;
  reason: string;
}

export interface AuthorizationResult {
  allowed: boolean;
  reason?: string;
}

export type PermissionConfirmResult = boolean | "yes" | "always" | "no";

export interface PermissionEngineOptions {
  cwd: string;
  mode: PermissionMode;
  sandbox: SandboxMode;
  permissions?: PermissionsConfig;
  confirmAction?: (description: string) => Promise<PermissionConfirmResult>;
  /** Whether an OS shell sandbox is actually active for this platform. */
  shellSandboxEnforced?: boolean;
}

const ACTIONS = new Set<PermissionAction>(["allow", "ask", "deny"]);
const KINDS: PermissionKind[] = ["read", "write", "shell", "webfetch"];

export function parsePermissionsConfig(value: unknown): PermissionsConfig | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const out: PermissionsConfig = {};

  for (const kind of KINDS) {
    const list = raw[kind];
    if (!Array.isArray(list)) continue;
    const rules: PermissionRuleConfig[] = [];
    for (const row of list) {
      if (typeof row !== "object" || row === null) continue;
      const item = row as Record<string, unknown>;
      if (typeof item.pattern !== "string" || !item.pattern.trim()) continue;
      if (item.action !== "allow" && item.action !== "ask" && item.action !== "deny") continue;
      rules.push({ pattern: item.pattern.trim(), action: item.action });
    }
    if (rules.length > 0) out[kind] = rules;
  }

  const defaults = raw.defaults;
  if (typeof defaults === "object" && defaults !== null && !Array.isArray(defaults)) {
    const parsedDefaults: Partial<Record<PermissionKind, PermissionAction>> = {};
    for (const kind of KINDS) {
      const action = (defaults as Record<string, unknown>)[kind];
      if (typeof action === "string" && ACTIONS.has(action as PermissionAction)) {
        parsedDefaults[kind] = action as PermissionAction;
      }
    }
    if (Object.keys(parsedDefaults).length > 0) out.defaults = parsedDefaults;
  }

  if (typeof raw.allowOutsideWorkspace === "boolean") {
    out.allowOutsideWorkspace = raw.allowOutsideWorkspace;
  }
  if (raw.network === "allow" || raw.network === "deny") {
    out.network = raw.network;
  }
  if (Array.isArray(raw.env)) {
    const env = [
      ...new Set(
        raw.env
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ];
    if (env.length > 0) out.env = env;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function globToRegExp(pattern: string, dotAll = false): RegExp {
  const normalized = pattern.replace(/\\/g, "/");
  let source = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i++;
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      source += "\\" + ch;
    } else {
      source += ch;
    }
  }
  return new RegExp(source + "$", dotAll ? "is" : "i");
}

function matchesPattern(
  pattern: string,
  candidates: string[],
  dotAll = false,
): boolean {
  const regex = globToRegExp(pattern, dotAll);
  return candidates.some((candidate) => regex.test(candidate.replace(/\\/g, "/")));
}

function lastMatchingRule(
  rules: PermissionRuleConfig[] | undefined,
  candidates: string[],
  basenameCandidates: string[],
  kind: PermissionKind,
  outsideWorkspace: boolean,
): PermissionRuleConfig | undefined {
  if (!rules || rules.length === 0) return undefined;
  let match: PermissionRuleConfig | undefined;
  const isShell = kind === "shell";
  for (const rule of rules) {
    // Shell commands often contain slashes (`rm -rf /tmp`) and newlines, so '*' must span both.
    const pattern = isShell
      ? rule.pattern.replace(/(?<!\*)\*(?!\*)/g, "**")
      : rule.pattern;
    const ruleCandidates =
      !isShell && basenameCandidates.length > 0 && (!outsideWorkspace || rule.action !== "allow")
        ? [...candidates, ...basenameCandidates]
        : candidates;
    if (matchesPattern(pattern, ruleCandidates, isShell)) match = rule;
  }
  return match;
}

/**
 * Central permission policy for built-in tools.
 *
 * Explicit config rules win over defaults, but plan mode and read-only sandbox are hard
 * constraints: a rule cannot re-enable writes in those states. `ask` without an
 * interactive `confirmAction` is denied (safe for CI/one-shot runs).
 */
export class PermissionEngine {
  private readonly cwd: string;
  private readonly mode: PermissionMode;
  private readonly sandbox: SandboxMode;
  private readonly permissions: PermissionsConfig;
  private readonly confirmAction?: (description: string) => Promise<PermissionConfirmResult>;
  private readonly shellSandboxEnforced: boolean;
  private readonly sessionAllowed = new Set<string>();

  constructor(opts: PermissionEngineOptions) {
    this.cwd = resolve(opts.cwd);
    this.mode = opts.mode;
    this.sandbox = opts.sandbox;
    this.permissions = opts.permissions ?? {};
    this.confirmAction = opts.confirmAction;
    this.shellSandboxEnforced = opts.shellSandboxEnforced ?? false;
  }

  isWithinWorkspace(target: string): boolean {
    return isPathInside(this.cwd, target);
  }

  evaluate(
    kind: PermissionKind,
    subject: string,
    opts: { absPath?: string; outsideWorkspace?: boolean } = {},
  ): PermissionDecision {
    const absPath = opts.absPath ? resolve(opts.absPath) : undefined;
    const realAbsPath = absPath ? policyRealPath(absPath) : undefined;
    const outsideWorkspace =
      opts.outsideWorkspace ?? (absPath ? !this.isWithinWorkspace(absPath) : false);
    const relPath = absPath ? toWorkspaceRelative(this.cwd, absPath) : subject;
    const realRelPath = realAbsPath ? toWorkspaceRelative(this.cwd, realAbsPath) : undefined;

    // Never match against raw unnormalized `subject` when `absPath` is known,
    // otherwise `src/../../outside.txt` would falsely match `src/**` allow rules.
    // Basename matching is kept out of outside-workspace allow rules so a rule
    // like `*.ts` or `package.json` cannot authorize arbitrary external files.
    const candidates = absPath
      ? [...new Set([absPath, relPath, ...(realAbsPath ? [realAbsPath] : []), ...(realRelPath ? [realRelPath] : [])])]
      : [subject];
    const basenameCandidates = absPath
      ? [...new Set([basename(absPath), ...(realAbsPath ? [basename(realAbsPath)] : [])])]
      : [];

    // Hard security constraints first.
    if (this.mode === "plan" && (kind === "write" || kind === "shell")) {
      return {
        action: "deny",
        reason: `plan mode is read-only; ${kind} is not allowed`,
      };
    }
    if (this.sandbox === "read-only" && kind === "write") {
      return {
        action: "deny",
        reason: "sandbox=read-only blocks filesystem writes",
      };
    }
    if (this.sandbox === "read-only" && kind === "shell" && !this.shellSandboxEnforced) {
      return {
        action: "deny",
        reason:
          "sandbox=read-only cannot safely run shell commands without an OS sandbox on this platform",
      };
    }
    if (kind === "webfetch" && this.permissions.network === "deny") {
      return { action: "deny", reason: "network access is disabled by permissions.network" };
    }

    const rule = lastMatchingRule(
      this.permissions[kind],
      candidates,
      basenameCandidates,
      kind,
      outsideWorkspace,
    );
    if (rule) {
      return {
        action: rule.action,
        reason: `permission rule '${rule.pattern}' matched ${kind} '${subject}'`,
      };
    }

    // Outside-workspace boundary must be enforced before generic `defaults` so
    // `defaults.read = "allow"` or `defaults.write = "allow"` cannot silently
    // bypass `allowOutsideWorkspace: false`.
    if ((kind === "read" || kind === "write") && outsideWorkspace && !this.permissions.allowOutsideWorkspace) {
      return {
        action: "ask",
        reason: `${kind} outside workspace`,
      };
    }

    const defaultAction = this.permissions.defaults?.[kind];
    if (defaultAction) {
      return {
        action: defaultAction,
        reason: `permissions.defaults.${kind}=${defaultAction}`,
      };
    }

    if (kind === "read") {
      if (!outsideWorkspace) {
        return { action: "allow", reason: "read inside workspace" };
      }
      return {
        action: this.permissions.allowOutsideWorkspace ? "allow" : "ask",
        reason: "read outside workspace",
      };
    }

    if (kind === "write") {
      if (outsideWorkspace) {
        return {
          action: this.permissions.allowOutsideWorkspace ? "allow" : "ask",
          reason: "write outside workspace",
        };
      }
      return {
        action: this.mode === "safe" ? "ask" : "allow",
        reason: `write inside workspace (${this.mode} mode)`,
      };
    }

    if (kind === "shell") {
      return {
        action: this.mode === "safe" ? "ask" : "allow",
        reason: `shell command (${this.mode} mode)`,
      };
    }

    // webfetch (network === "deny" was already handled above)
    return {
      action: "allow",
      reason: "web fetch",
    };
  }

  async authorize(
    kind: PermissionKind,
    subject: string,
    opts: { absPath?: string; outsideWorkspace?: boolean; label?: string } = {},
  ): Promise<AuthorizationResult> {
    const decision = this.evaluate(kind, subject, opts);
    if (decision.action === "allow") return { allowed: true };
    if (decision.action === "deny") {
      return { allowed: false, reason: decision.reason };
    }
    const sessionKey = `${kind}:${opts.absPath ? resolve(opts.absPath) : subject}`;
    if (this.sessionAllowed.has(sessionKey)) {
      return { allowed: true };
    }
    const description = opts.label
      ? `${opts.label} — ${decision.reason}`
      : `${kind}: ${subject} (${decision.reason})`;
    if (!this.confirmAction) {
      return {
        allowed: false,
        reason: `${decision.reason}; confirmation is required but no interactive prompt is available`,
      };
    }
    const approved = await this.confirmAction(description);
    if (approved === true || approved === "yes") {
      return { allowed: true };
    }
    if (approved === "always") {
      this.sessionAllowed.add(sessionKey);
      return { allowed: true };
    }
    return { allowed: false, reason: `user declined ${kind}: ${subject}` };
  }

  describe(): string {
    const lines = [
      `mode=${this.mode} · sandbox=${this.sandbox} · network=${this.permissions.network ?? "allow"} · outsideWorkspace=${this.permissions.allowOutsideWorkspace ? "allow" : "ask"}`,
    ];
    for (const kind of KINDS) {
      const rules = this.permissions[kind];
      if (!rules || rules.length === 0) continue;
      lines.push(
        `${kind}: ${rules.map((rule) => `${rule.pattern}=${rule.action}`).join(", ")}`,
      );
    }
    const defaults = this.permissions.defaults;
    if (defaults && Object.keys(defaults).length > 0) {
      lines.push(
        `defaults: ${Object.entries(defaults)
          .map(([kind, action]) => `${kind}=${action}`)
          .join(", ")}`,
      );
    }
    if (this.permissions.env && this.permissions.env.length > 0) {
      lines.push(`env allow: ${this.permissions.env.join(", ")}`);
    }
    return lines.join("\n");
  }
}
