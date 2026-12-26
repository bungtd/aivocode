/**
 * Git worktree isolation for parallel subagents.
 *
 * Parallel subagents that all edit the same working tree race each other: one
 * agent's `git checkout` or branch switch silently discards another's work. This
 * module gives each subagent its own `git worktree` checkout, then merges its
 * changes back (or reports conflicts) when the subagent finishes.
 *
 * Everything is best-effort: the primary workspace must be a git repository with
 * at least one commit. When those preconditions fail, callers fall back to the
 * shared workspace instead of breaking the turn.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isUtf8 } from "node:buffer";
import type { CheckpointManager } from "./checkpoint.js";
import { captureFile, type FileSnapshot } from "./workspace-files.js";
import { basename, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

export interface WorktreeInfo {
  /** Absolute path of the isolated checkout. */
  path: string;
  /** Branch created for the subagent. */
  branch: string;
  /** Commit the worktree was created from. */
  baseCommit: string;
  /** Repository root. */
  repoRoot: string;
  /** Subdirectory inside repoRoot when invoked from a monorepo subfolder. */
  subpath?: string;
}

export interface WorktreeMergeResult {
  /** Files whose changes were applied cleanly. */
  merged: string[];
  /** Files that conflicted and were left in the primary workspace. */
  conflicts: string[];
  /** Paths that existed only in the worktree and were copied over. */
  added: string[];
  /** Human-readable summary for the agent/subagent log. */
  summary: string;
  /** Preserved worktree directory path when conflicts occurred. */
  worktreePath?: string;
  /** Preserved branch name when conflicts occurred. */
  branch?: string;
  /** Bounded unified diff preview (up to 200 lines / 16 KB) for conflict inspection. */
  diffPreview?: string;
}

export interface WorktreeOptions {
  /** Directory that contains the git repository. */
  cwd: string;
  /** Label used in branch/worktree names. */
  label: string;
  /** Directory to place worktrees in. Defaults to a temp directory. */
  root?: string;
  /** Optional commit/branch to start from. */
  startPoint?: string;
}

function runGit(
  args: string[],
  cwd: string,
  options: { input?: string | Buffer; trim?: boolean } = {},
): { ok: boolean; stdout: string; stderr: string; bytes: Buffer } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "buffer",
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
    ...(options.input !== undefined ? { input: options.input } : {}),
  });
  const trim = options.trim ?? true;
  const bytes = result.stdout ?? Buffer.alloc(0);
  const stdout = bytes.toString("utf8");
  return {
    ok: result.status === 0,
    bytes,
    stdout: trim ? stdout.trim() : stdout,
    stderr: result.error?.message ?? result.stderr?.toString("utf8").trim() ?? "",
  };
}

/** Resolves the repository root, or null when `cwd` is not inside a git repo. */
export function findGitRoot(cwd: string): string | null {
  const result = runGit(["rev-parse", "--show-toplevel"], cwd);
  return result.ok && result.stdout ? result.stdout.split(/\r?\n/)[0]!.trim() : null;
}

/** True when the repository has at least one commit (worktrees need a HEAD). */
export function hasCommits(repoRoot: string): boolean {
  return runGit(["rev-parse", "--verify", "HEAD"], repoRoot).ok;
}

function sanitizeLabel(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "subagent"
  );
}

export function createWorktree(options: WorktreeOptions): WorktreeInfo | null {
  const repoRoot = findGitRoot(options.cwd);
  if (!repoRoot || !hasCommits(repoRoot)) return null;

  const head = runGit(["rev-parse", "--verify", "--end-of-options", `${options.startPoint ?? "HEAD"}^{commit}`], repoRoot);
  if (!head.ok) return null;

  const root = options.root ?? join(tmpdir(), "aivokey-worktrees", sanitizeLabel(basename(repoRoot)));
  const label = sanitizeLabel(options.label);
  const suffix = randomBytes(4).toString("hex");
  const branch = `aivo/${label}-${suffix}`;
  const worktreePath = join(root, `${label}-${suffix}`);
  const startPoint = head.stdout;

  const created = runGit(
    ["worktree", "add", "-b", branch, worktreePath, startPoint],
    repoRoot,
  );
  if (!created.ok) return null;

  const relSub = relative(resolve(repoRoot), resolve(options.cwd));
  const subpath = relSub && !relSub.startsWith("..") ? relSub : undefined;
  return { path: worktreePath, branch, baseCommit: head.stdout, repoRoot, subpath };
}

export interface WorktreeChange {
  path: string;
  /** Two-letter porcelain status, e.g. " M", "??", "A ", "D ". */
  status: string;
}

/** Lists changed files with their porcelain status codes (including committed & untracked files). */
export function worktreeChangeDetails(info: WorktreeInfo): WorktreeChange[] {
  const changes: WorktreeChange[] = [];
  const seen = new Set<string>();

  // 1. Committed changes made inside the worktree branch relative to baseCommit.
  const committed = runGit(
    ["diff", "--name-status", "-z", info.baseCommit, "HEAD"],
    info.path,
    { trim: false },
  );
  if (committed.ok && committed.stdout) {
    const tokens = committed.stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const statusToken = tokens[i];
      if (!statusToken) continue;
      const code = statusToken[0] ?? "M";
      if (code === "R" || code === "C") {
        const oldPath = tokens[++i] ?? "";
        const newPath = tokens[++i] ?? "";
        if (code === "R" && oldPath && !seen.has(oldPath)) {
          seen.add(oldPath);
          changes.push({ path: oldPath, status: "D " });
        }
        if (newPath && !seen.has(newPath)) {
          seen.add(newPath);
          changes.push({ path: newPath, status: "A " });
        }
      } else {
        const filePath = tokens[++i] ?? "";
        if (filePath && !seen.has(filePath)) {
          seen.add(filePath);
          changes.push({ path: filePath, status: `${code} ` });
        }
      }
    }
  }

  // 2. Working tree & staged changes (using -uall so untracked directories list every file).
  const result = runGit(["status", "--porcelain", "-z", "-uall"], info.path, { trim: false });
  if (result.ok && result.stdout) {
    const entries = result.stdout.split("\0");
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      if (!entry) continue;
      const status = entry.slice(0, 2);
      // In `git status --porcelain -z`, R/C entries emit `XY NEW_PATH\0OLD_PATH\0`.
      const path = entry.slice(3);
      if (status[0] === "R" || status[0] === "C") {
        const origPath = entries[++index] ?? "";
        if (path && !seen.has(path)) {
          seen.add(path);
          changes.push({ path, status: "A " });
        }
        if (status[0] === "R" && origPath && !seen.has(origPath)) {
          seen.add(origPath);
          changes.push({ path: origPath, status: "D " });
        }
      } else if (path && !seen.has(path)) {
        seen.add(path);
        changes.push({ path, status });
      }
    }
  }
  return changes;
}

/** Lists files changed in the worktree relative to its base commit. */
export function worktreeChanges(info: WorktreeInfo): string[] {
  return [...new Set(worktreeChangeDetails(info).map((change) => change.path))];
}

/** Stage only in the disposable checkout. Never substitute an empty patch for a failed Git command. */
function stagedPatch(info: WorktreeInfo): Buffer {
  const add = runGit(["add", "-A"], info.path);
  if (!add.ok) throw new Error(`Could not stage worktree: ${add.stderr}`);
  const diff = runGit(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", info.baseCommit], info.path);
  if (!diff.ok) throw new Error(`Could not read worktree patch: ${diff.stderr}`);
  return diff.bytes;
}

export function worktreeDiff(info: WorktreeInfo): string {
  return stagedPatch(info).toString("utf8");
}

/** Apply an all-or-nothing patch to working files only. The primary Git index belongs to the user. */
export function mergeWorktree(info: WorktreeInfo, checkpoints?: CheckpointManager): WorktreeMergeResult {
  const changes: string[] = [];
  const added: string[] = [];
  const originals = new Map<string, FileSnapshot>();
  let preview = "";
  try {
    const patch = stagedPatch(info);
    if (!patch.length) return { merged: [], conflicts: [], added: [], summary: "No changes to merge." };
    preview = patch.subarray(0, 16_384).toString("utf8").split(/\r?\n/).slice(0, 200).join("\n");
    const names = runGit(["diff", "--cached", "--no-renames", "--name-status", "-z", info.baseCommit], info.path);
    if (!names.ok || !isUtf8(names.bytes)) throw new Error(names.stderr || "Cannot read worktree filenames.");
    const parts = names.stdout.split("\0");
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const path = parts[i + 1]!;
      if (!path) throw new Error("Empty worktree path.");
      changes.push(path);
      if (parts[i] === "A") added.push(path);
    }
    if (!changes.length) throw new Error("No matching paths for this patch.");
    // No --3way: it can stage changes and leave conflict markers in the user's files.
    const args = ["apply", "--whitespace=nowarn"];
    const check = runGit([...args, "--check"], info.repoRoot, { input: patch });
    if (!check.ok) throw new Error(check.stderr || "Patch rejected.");
    if (checkpoints) {
      for (const path of changes) {
        const abs = join(info.repoRoot, path);
        // Both sides must be regular files or absent for reversible checkpoints.
        captureFile(join(info.path, path));
        originals.set(abs, captureFile(abs));
      }
    }
    const applied = runGit(args, info.repoRoot, { input: patch });
    if (!applied.ok) throw new Error(applied.stderr || "Patch rejected.");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      merged: [], conflicts: changes.length ? changes : ["(worktree)"], added: [],
      summary: `Could not merge worktree. Preserved ${info.path} on branch ${info.branch}: ${reason}`,
      worktreePath: info.path, branch: info.branch, diffPreview: preview,
    };
  }
  checkpoints?.recordAppliedFiles(originals);
  const created = new Set(added);
  const merged = changes.filter((path) => !created.has(path));
  return {
    merged, conflicts: [], added,
    summary: `Merged ${merged.length} changed and ${added.length} new file(s) from ${info.branch}.`,
  };
}

/** Only Git may remove a checkout. Never recursively erase a path after Git declined removal. */
export function removeWorktree(info: WorktreeInfo, force = false): void {
  const removed = runGit(["worktree", "remove", ...(force ? ["--force"] : []), info.path], info.repoRoot);
  if (removed.ok && info.branch.startsWith("aivo/")) {
    runGit(["branch", "-D", info.branch], info.repoRoot);
  }
}
export interface WorktreeRunContext {
  /** Path the subagent should use as its workspace. */
  cwd: string;
  info: WorktreeInfo | null;
  /** Merges changes back and cleans up the worktree (preserves worktree on conflict). */
  finish: (checkpoints?: CheckpointManager) => WorktreeMergeResult;
  /** Discards the worktree without merging (for failed or aborted runs). */
  abort: () => void;
}

/**
 * Creates an isolated worktree for one subagent run, or returns the shared
 * workspace when git isolation is unavailable.
 */
export function withWorktree(options: WorktreeOptions): WorktreeRunContext {
  const info = createWorktree(options);
  if (!info) {
    return {
      cwd: options.cwd,
      info: null,
      finish: () => ({
        merged: [],
        conflicts: [],
        added: [],
        summary: "Worktree isolation unavailable (not a git repo or no commits); used the shared workspace.",
      }),
      abort: () => {},
    };
  }
  const effectiveCwd = info.subpath && existsSync(join(info.path, info.subpath))
    ? join(info.path, info.subpath)
    : info.path;
  let finished = false;
  return {
    cwd: effectiveCwd,
    info,
    finish: (checkpoints) => {
      if (finished) {
        return { merged: [], conflicts: [], added: [], summary: "Worktree already finished." };
      }
      finished = true;
      const result = mergeWorktree(info, checkpoints);
      // Never delete a worktree when merge conflicts occur — preserve branch & files for recovery!
      if (result.conflicts.length === 0) {
        removeWorktree(info, true);
      }
      return result;
    },
    abort: () => {
      if (finished) return;
      finished = true;
      removeWorktree(info, true);
    },
  };
}
