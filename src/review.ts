/**
 * Code Review Engine (`aivo review` & `/review`).
 *
 * Collects git diffs safely without shell interpolation, builds structured review prompts,
 * parses machine-readable findings for CI gates (`--json`, `--fail-on`), and provides
 * single-file revert helpers for the interactive TUI diff review modal.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { isPathInside } from "./path-utils.js";

export type ReviewSeverity = "critical" | "high" | "medium" | "low" | "info";

export const VALID_REVIEW_SEVERITIES = new Set<ReviewSeverity>([
  "critical",
  "high",
  "medium",
  "low",
  "info",
]);

export const SEVERITY_RANK: Record<ReviewSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

export interface ReviewFinding {
  severity: ReviewSeverity;
  file: string;
  line?: number;
  title: string;
  detail: string;
  suggestion?: string;
}

export interface ReviewDiffFile {
  path: string;
  added: number;
  removed: number;
  patch: string;
}

export interface ReviewDiffContext {
  isGitRepo: boolean;
  mode: "working-tree" | "staged" | "branch";
  baseBranch?: string;
  branch: string;
  files: ReviewDiffFile[];
  fullDiff: string;
  truncated: boolean;
  error?: string;
}

export interface ParsedReviewReport {
  summary: string;
  findings: ReviewFinding[];
}

const DEFAULT_MAX_DIFF_CHARS = 40_000;
const GIT_TIMEOUT_MS = 15_000;

function runGit(
  args: string[],
  cwd: string,
): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 6 * 1024 * 1024,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout ?? "",
    stderr: (res.stderr ?? "").trim(),
  };
}

function splitDiffByFile(rawDiff: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!rawDiff.trim()) return map;
  const sections = rawDiff.split(/^diff --git /m);
  for (const sec of sections) {
    if (!sec.trim()) continue;
    const full = `diff --git ${sec}`;
    const firstLine = sec.split(/\r?\n/, 1)[0] ?? "";
    const match = /^a\/(.+?)\s+b\/(.+)$/.exec(firstLine);
    const filePath = (match?.[2] ?? match?.[1] ?? "").trim();
    if (filePath) {
      map.set(filePath, full.trimEnd());
    }
  }
  return map;
}

/**
 * Collects file-level stats and unified diffs for code review (`--staged`, `--base <branch>`,
 * or working tree against `HEAD`).
 */
export function collectReviewDiff(
  cwd: string,
  options: { staged?: boolean; baseBranch?: string; maxDiffChars?: number } = {},
): ReviewDiffContext {
  const check = runGit(["rev-parse", "--is-inside-work-tree"], cwd);
  if (!check.ok || check.stdout.trim() !== "true") {
    return {
      isGitRepo: false,
      mode: options.staged ? "staged" : options.baseBranch ? "branch" : "working-tree",
      ...(options.baseBranch ? { baseBranch: options.baseBranch } : {}),
      branch: "",
      files: [],
      fullDiff: "",
      truncated: false,
      error: "Current workspace is not a git repository.",
    };
  }

  const branch = runGit(["branch", "--show-current"], cwd).stdout.trim() || "HEAD";
  const maxChars = options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS;

  let mode: ReviewDiffContext["mode"] = "working-tree";
  let diffRangeArgs: string[];
  if (options.staged) {
    mode = "staged";
    diffRangeArgs = ["--cached"];
  } else if (options.baseBranch && options.baseBranch.trim()) {
    mode = "branch";
    diffRangeArgs = [`${options.baseBranch.trim()}...HEAD`];
  } else {
    // Compare working tree (staged + unstaged) against HEAD when HEAD exists, else raw diff.
    const hasHead = runGit(["rev-parse", "--verify", "HEAD"], cwd).ok;
    diffRangeArgs = hasHead ? ["HEAD"] : [];
  }

  const numstatRes = runGit(["diff", "--numstat", ...diffRangeArgs], cwd);
  const diffRes = runGit(["diff", ...diffRangeArgs], cwd);
  const patchMap = splitDiffByFile(diffRes.stdout);

  const files: ReviewDiffFile[] = [];
  for (const line of numstatRes.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10) || 0;
    const removed = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10) || 0;
    const filePath = parts.slice(2).join("\t").trim();
    if (!filePath) continue;
    files.push({
      path: filePath,
      added,
      removed,
      patch: patchMap.get(filePath) ?? "",
    });
  }

  const rawDiff = diffRes.stdout.trim();
  const truncated = rawDiff.length > maxChars;
  const fullDiff = truncated
    ? `${rawDiff.slice(0, maxChars)}\n... [diff truncated at ${maxChars} chars]`
    : rawDiff;

  return {
    isGitRepo: true,
    mode,
    ...(options.baseBranch ? { baseBranch: options.baseBranch.trim() } : {}),
    branch,
    files,
    fullDiff,
    truncated,
  };
}

/** Safely reverts one tracked file in the working tree back to `HEAD` using `git checkout --`. */
export function revertTrackedFile(
  cwd: string,
  relPath: string,
): { ok: boolean; message: string } {
  const clean = relPath.trim();
  if (!clean) return { ok: false, message: "File path is required." };
  const abs = resolve(cwd, clean);
  if (!isPathInside(cwd, abs)) {
    return { ok: false, message: `Refusing to revert path outside workspace: ${clean}` };
  }
  const res = runGit(["checkout", "--", clean], cwd);
  if (!res.ok) {
    return {
      ok: false,
      message: res.stderr || `Failed to revert '${clean}' via git checkout.`,
    };
  }
  return { ok: true, message: `Reverted '${clean}' to HEAD.` };
}

/** Builds a read-only structured code review prompt with machine-parseable JSON output. */
export function buildStructuredReviewPrompt(
  ctx: ReviewDiffContext,
  userHint?: string,
): string {
  const scopeDesc =
    ctx.mode === "staged"
      ? "staged changes"
      : ctx.mode === "branch"
        ? `branch \`${ctx.branch}\` vs \`${ctx.baseBranch}\``
        : `working tree changes on branch \`${ctx.branch}\``;

  const fileList = ctx.files
    .map((f) => `- \`${f.path}\` (+${f.added} / -${f.removed})`)
    .join("\n");

  return [
    `Perform a rigorous, read-only code review of the ${scopeDesc}. Do NOT modify any files.`,
    ...(userHint?.trim() ? ["", `Focus areas: ${userHint.trim()}`] : []),
    "",
    `Changed files (${ctx.files.length}):`,
    fileList || "(none)",
    "",
    "Unified diff:",
    "```diff",
    ctx.fullDiff || "(empty diff)",
    "```",
    "",
    "Focus on real bugs, security vulnerabilities, race conditions, data loss, error handling gaps, and missing edge-case tests. Skip trivial style nitpicks.",
    "",
    "Respond with a brief summary followed by a single JSON block in this exact schema:",
    "```json",
    JSON.stringify(
      {
        summary: "1-2 sentence overall assessment",
        findings: [
          {
            severity: "critical | high | medium | low | info",
            file: "relative/path.ts",
            line: 42,
            title: "Short issue title",
            detail: "Concrete explanation of the defect or risk",
            suggestion: "Specific actionable fix",
          },
        ],
      },
      null,
      2,
    ),
    "```",
    "If no actionable issues are found, return `\"findings\": []`.",
  ].join("\n");
}

function normalizeSeverity(raw: unknown): ReviewSeverity {
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_REVIEW_SEVERITIES.has(lower as ReviewSeverity)) {
    return lower as ReviewSeverity;
  }
  if (lower === "error" || lower === "blocker") return "critical";
  if (lower === "warn" || lower === "warning") return "medium";
  return "info";
}

/** Extracts structured review findings from the model's fenced JSON response. */
export function parseReviewFindings(rawText: string): ParsedReviewReport {
  const trimmed = rawText.trim();
  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  }

  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(candidates[i]!) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : "Code review completed.";
      const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
      const findings: ReviewFinding[] = [];
      for (const item of rawFindings) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const row = item as Record<string, unknown>;
        const title = typeof row.title === "string" ? row.title.trim() : "";
        const detail = typeof row.detail === "string" ? row.detail.trim() : "";
        const file = typeof row.file === "string" ? row.file.trim() : "(general)";
        if (!title && !detail) continue;
        const line =
          typeof row.line === "number" && Number.isInteger(row.line) && row.line > 0
            ? row.line
            : undefined;
        const suggestion =
          typeof row.suggestion === "string" && row.suggestion.trim()
            ? row.suggestion.trim()
            : undefined;
        findings.push({
          severity: normalizeSeverity(row.severity),
          file,
          ...(line !== undefined ? { line } : {}),
          title: title || detail.slice(0, 72),
          detail: detail || title,
          ...(suggestion ? { suggestion } : {}),
        });
      }
      findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
      return { summary, findings };
    } catch {
      /* try next candidate */
    }
  }

  return {
    summary: trimmed.slice(0, 500) || "Review completed.",
    findings: [],
  };
}

/** Returns true when at least one finding meets or exceeds the configured CI fail threshold. */
export function evaluateFailThreshold(
  findings: readonly ReviewFinding[],
  failOn?: ReviewSeverity,
): boolean {
  if (!failOn) return false;
  const minRank = SEVERITY_RANK[failOn];
  return findings.some((f) => SEVERITY_RANK[f.severity] >= minRank);
}
