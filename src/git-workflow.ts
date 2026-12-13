/**
 * Git workflow helpers for `/commit` and `/pr`.
 *
 * Uses `spawnSync` with explicit argv arrays (zero shell interpolation) to gather
 * repository context safely before handing off to the agent turn (which executes
 * any mutating `git commit` or `gh pr create` commands through the normal
 * permission engine and safe-mode confirmations).
 */
import { spawnSync } from "node:child_process";

const MAX_DIFF_CHARS = 24_000;
const GIT_TIMEOUT_MS = 15_000;

export interface GitCommitContext {
  isGitRepo: boolean;
  branch: string;
  statusShort: string;
  stagedStat: string;
  stagedDiff: string;
  unstagedStat: string;
  recentLog: string;
  hasStagedChanges: boolean;
  hasAnyChanges: boolean;
  error?: string;
}

export interface GitPrContext {
  isGitRepo: boolean;
  branch: string;
  baseBranch: string;
  ghAvailable: boolean;
  statusShort: string;
  commitLog: string;
  diffStat: string;
  diffPatch: string;
  error?: string;
}

function runCommandSafe(
  bin: string,
  args: string[],
  cwd: string,
): { ok: boolean; stdout: string; stderr: string; status: number } {
  const res = spawnSync(bin, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
    status: res.status ?? 1,
  };
}

function truncateDiff(raw: string): string {
  if (raw.length <= MAX_DIFF_CHARS) return raw;
  return `${raw.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated at ${MAX_DIFF_CHARS} chars]`;
}

/** Collects staged/unstaged status, diff, and recent commit style for `/commit`. */
export function collectCommitContext(cwd: string): GitCommitContext {
  const check = runCommandSafe("git", ["rev-parse", "--is-inside-work-tree"], cwd);
  if (!check.ok || check.stdout !== "true") {
    return {
      isGitRepo: false,
      branch: "",
      statusShort: "",
      stagedStat: "",
      stagedDiff: "",
      unstagedStat: "",
      recentLog: "",
      hasStagedChanges: false,
      hasAnyChanges: false,
      error: "Current workspace is not a git repository.",
    };
  }

  const branch = runCommandSafe("git", ["branch", "--show-current"], cwd).stdout || "HEAD";
  const statusShort = runCommandSafe("git", ["status", "--short"], cwd).stdout;
  const stagedStat = runCommandSafe("git", ["diff", "--cached", "--stat"], cwd).stdout;
  const stagedDiff = truncateDiff(runCommandSafe("git", ["diff", "--cached"], cwd).stdout);
  const unstagedStat = runCommandSafe("git", ["diff", "--stat"], cwd).stdout;
  const recentLog = runCommandSafe("git", ["log", "-n", "8", "--oneline"], cwd).stdout;

  return {
    isGitRepo: true,
    branch,
    statusShort,
    stagedStat,
    stagedDiff,
    unstagedStat,
    recentLog,
    hasStagedChanges: stagedStat.length > 0 || stagedDiff.length > 0,
    hasAnyChanges: statusShort.length > 0,
  };
}

/** Builds a structured prompt for the agent to craft and create a git commit. */
export function buildCommitPrompt(ctx: GitCommitContext, userHint?: string): string {
  const hintLine = userHint?.trim() ? `\nUser instructions: ${userHint.trim()}\n` : "";
  return [
    "Prepare and create a clean git commit for this repository.",
    hintLine,
    `Branch: ${ctx.branch}`,
    "",
    "Recent commits (match repository style / Conventional Commits):",
    ctx.recentLog || "(no prior commits)",
    "",
    "Working tree status (`git status --short`):",
    ctx.statusShort || "(clean)",
    "",
    ctx.hasStagedChanges
      ? `Staged changes stat:\n${ctx.stagedStat}\n\nStaged diff:\n\`\`\`diff\n${ctx.stagedDiff}\n\`\`\``
      : `No files are staged yet. Unstaged diff stat:\n${ctx.unstagedStat || "(untracked files only)"}\nStage the appropriate source files explicitly (NEVER stage .env, credentials, or secrets).`,
    "",
    "Instructions:",
    "1. Review the diff for accidental secrets, debug logs, or unrelated changes.",
    "2. If nothing is staged yet, stage the relevant files explicitly with `git add <paths>`.",
    "3. Write a concise, accurate commit message (imperative subject <=72 chars, optional short body explaining why) and run `git commit` via `run_shell`.",
    "4. Report the commit hash and summary.",
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

function detectBaseBranch(cwd: string, explicitBase?: string): string {
  if (explicitBase && explicitBase.trim()) return explicitBase.trim();
  const sym = runCommandSafe("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], cwd);
  if (sym.ok && sym.stdout.startsWith("refs/remotes/origin/")) {
    return sym.stdout.slice("refs/remotes/origin/".length);
  }
  for (const candidate of ["main", "master"]) {
    const verify = runCommandSafe("git", ["rev-parse", "--verify", candidate], cwd);
    if (verify.ok) return candidate;
  }
  return "main";
}

/** Collects branch commits, diff against base branch, and `gh` availability for `/pr`. */
export function collectPrContext(cwd: string, explicitBase?: string): GitPrContext {
  const check = runCommandSafe("git", ["rev-parse", "--is-inside-work-tree"], cwd);
  if (!check.ok || check.stdout !== "true") {
    return {
      isGitRepo: false,
      branch: "",
      baseBranch: "main",
      ghAvailable: false,
      statusShort: "",
      commitLog: "",
      diffStat: "",
      diffPatch: "",
      error: "Current workspace is not a git repository.",
    };
  }

  const branch = runCommandSafe("git", ["branch", "--show-current"], cwd).stdout || "HEAD";
  const baseBranch = detectBaseBranch(cwd, explicitBase);
  const ghAvailable = runCommandSafe("gh", ["--version"], cwd).ok;
  const statusShort = runCommandSafe("git", ["status", "--short"], cwd).stdout;
  const commitLog = runCommandSafe("git", ["log", `${baseBranch}..HEAD`, "--oneline"], cwd).stdout;
  const diffStat = runCommandSafe("git", ["diff", "--stat", `${baseBranch}...HEAD`], cwd).stdout;
  const diffPatch = truncateDiff(
    runCommandSafe("git", ["diff", `${baseBranch}...HEAD`], cwd).stdout,
  );

  return {
    isGitRepo: true,
    branch,
    baseBranch,
    ghAvailable,
    statusShort,
    commitLog,
    diffStat,
    diffPatch,
  };
}

/** Builds a structured prompt for the agent to draft (and optionally open via `gh`) a PR. */
export function buildPrPrompt(ctx: GitPrContext, userHint?: string): string {
  const hintLine = userHint?.trim() ? `\nUser instructions: ${userHint.trim()}\n` : "";
  return [
    `Draft a Pull Request from branch \`${ctx.branch}\` into \`${ctx.baseBranch}\`.`,
    hintLine,
    `GitHub CLI (\`gh\`) available: ${ctx.ghAvailable ? "yes" : "no"}`,
    `Uncommitted changes: ${ctx.statusShort ? "YES — check before creating PR" : "none (clean)"}`,
    "",
    `Commits since \`${ctx.baseBranch}\`:`,
    ctx.commitLog || "(no commits ahead of base branch)",
    "",
    "Diff summary:",
    ctx.diffStat || "(no diff vs base branch)",
    "",
    ctx.diffPatch ? `Diff preview:\n\`\`\`diff\n${ctx.diffPatch}\n\`\`\`` : "",
    "",
    "Instructions:",
    "1. Summarize the changes clearly with a crisp PR Title, Summary bullets, Key Changes, and Verification / Test Plan.",
    ctx.ghAvailable
      ? "2. Present the draft PR title & body first; if the branch is pushed and the user asked to open it now, create it with `gh pr create --base <base> --title ... --body ...` via `run_shell`."
      : "2. `gh` CLI is not installed — output the ready-to-paste PR Title and Markdown Body cleanly.",
  ]
    .filter(Boolean)
    .join("\n");
}
