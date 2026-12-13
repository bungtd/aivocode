/**
 * Atomic multi-file `apply_patch` parser/executor and line-number prefix helper
 * for `edit_file`.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CheckpointManager } from "../checkpoint.js";
import type { ToolExecutionDiff, ToolExecutionResult } from "./specs.js";
import { resolveWorkspacePath } from "./glob-walk.js";

export function stripLineNumberPrefixes(text: string): string {
  const lines = text.split("\n");
  const allHavePrefix =
    lines.length > 0 &&
    lines.every((l) => l.trim() === "" || /^\s*\d+:\s?/.test(l));
  if (!allHavePrefix) return text;
  return lines.map((l) => l.replace(/^\s*\d+:\s?/, "")).join("\n");
}

export interface ApplyPatchParams {
  cwd: string;
  patchText: string;
  checkpoints: CheckpointManager;
  authorizeWrite: (relPath: string, absPath: string) => Promise<ToolExecutionResult | null>;
  collectDiagnostics: (absPath: string) => Promise<string>;
  /** Optional host-editor read/write hooks (used by ACP IDE bridge). */
  readTextFile?: (absPath: string) => Promise<string | null>;
  writeTextFile?: (absPath: string, content: string) => Promise<boolean>;
}

/**
 * Parses and applies an `*** Add/Update/Delete File:` multi-file patch atomically:
 * every target is authorized and every hunk is staged in memory before writing anything to disk.
 */
export async function applyPatchToWorkspace(
  params: ApplyPatchParams,
): Promise<ToolExecutionResult> {
  const startedAt = Date.now();
  const { cwd, patchText, checkpoints, authorizeWrite, collectDiagnostics, readTextFile, writeTextFile } =
    params;
  if (!patchText.trim()) {
    return { isError: true, output: "patchText is required" };
  }

  type Hunk = { oldLines: string[]; newLines: string[] };
  type PatchOp =
    | { kind: "add"; relPath: string; content: string }
    | { kind: "delete"; relPath: string }
    | { kind: "update"; relPath: string; hunks: Hunk[] };

  const lines = patchText.replace(/\r\n/g, "\n").split("\n");
  const ops: PatchOp[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith("*** Add File:")) {
      const relPath = line.slice("*** Add File:".length).trim();
      i++;
      const contentLines: string[] = [];
      while (i < lines.length && !lines[i]!.startsWith("*** ")) {
        const l = lines[i]!;
        contentLines.push(l.startsWith("+") ? l.slice(1) : l);
        i++;
      }
      if (!relPath) {
        return { isError: true, output: "apply_patch error: empty '*** Add File:' path." };
      }
      ops.push({ kind: "add", relPath, content: contentLines.join("\n") + "\n" });
      continue;
    }
    if (line.startsWith("*** Delete File:")) {
      const relPath = line.slice("*** Delete File:".length).trim();
      if (!relPath) {
        return { isError: true, output: "apply_patch error: empty '*** Delete File:' path." };
      }
      ops.push({ kind: "delete", relPath });
      i++;
      continue;
    }
    if (line.startsWith("*** Update File:")) {
      const relPath = line.slice("*** Update File:".length).trim();
      if (!relPath) {
        return { isError: true, output: "apply_patch error: empty '*** Update File:' path." };
      }
      i++;

      const hunks: Hunk[] = [];
      let currentHunk: Hunk | null = null;
      while (i < lines.length && !lines[i]!.startsWith("*** ")) {
        const l = lines[i]!;
        if (l.startsWith("@@")) {
          if (currentHunk && (currentHunk.oldLines.length > 0 || currentHunk.newLines.length > 0)) {
            hunks.push(currentHunk);
          }
          currentHunk = { oldLines: [], newLines: [] };
          i++;
          continue;
        }
        if (currentHunk === null && (l.startsWith("--- ") || l.startsWith("+++ "))) {
          i++;
          continue;
        }
        if (!currentHunk) currentHunk = { oldLines: [], newLines: [] };
        if (l.startsWith("-")) {
          currentHunk.oldLines.push(l.slice(1));
        } else if (l.startsWith("+")) {
          currentHunk.newLines.push(l.slice(1));
        } else if (l.startsWith(" ")) {
          currentHunk.oldLines.push(l.slice(1));
          currentHunk.newLines.push(l.slice(1));
        } else if (l.length === 0) {
          const next = lines[i + 1];
          if (next !== undefined && !next.startsWith("*** ") && !next.startsWith("@@")) {
            currentHunk.oldLines.push("");
            currentHunk.newLines.push("");
          }
        } else {
          currentHunk.oldLines.push(l);
          currentHunk.newLines.push(l);
        }
        i++;
      }
      if (currentHunk && (currentHunk.oldLines.length > 0 || currentHunk.newLines.length > 0)) {
        hunks.push(currentHunk);
      }
      ops.push({ kind: "update", relPath, hunks });
      continue;
    }
    i++;
  }

  if (ops.length === 0) {
    return { isError: true, output: "No valid *** Add/Update/Delete File sections matched in patchText." };
  }

  for (const op of ops) {
    const guard = await authorizeWrite(op.relPath, resolveWorkspacePath(cwd, op.relPath));
    if (guard) return guard;
  }

  // Stage every file in memory first. Nothing is written unless every hunk matches.
  type StagedWrite = {
    absPath: string;
    relPath: string;
    before: string;
    after: string | null;
    label: string;
  };
  const staged = new Map<string, StagedWrite>();

  for (const op of ops) {
    const absPath = resolveWorkspacePath(cwd, op.relPath);
    const existing = staged.get(absPath);
    const hostBefore = readTextFile ? await readTextFile(absPath).catch(() => null) : null;
    const diskBefore =
      hostBefore !== null
        ? hostBefore
        : existsSync(absPath)
          ? readFileSync(absPath, "utf8")
          : null;
    const currentState = existing ? existing.after : diskBefore;
    const original = currentState ?? "";

    if (op.kind === "add") {
      staged.set(absPath, {
        absPath,
        relPath: op.relPath,
        before: existing ? existing.before : (diskBefore ?? ""),
        after: op.content,
        label: `added ${op.relPath}`,
      });
      continue;
    }

    if (op.kind === "delete") {
      if (currentState === null) {
        return { isError: true, output: `apply_patch error: file not found: ${op.relPath}` };
      }
      staged.set(absPath, {
        absPath,
        relPath: op.relPath,
        before: existing ? existing.before : (diskBefore ?? ""),
        after: null,
        label: `deleted ${op.relPath}`,
      });
      continue;
    }

    if (currentState === null) {
      return {
        isError: true,
        output: `apply_patch aborted: file not found (or deleted earlier in patch): ${op.relPath}. No files were changed.`,
      };
    }
    if (op.hunks.length === 0) {
      return {
        isError: true,
        output: `apply_patch aborted: '*** Update File: ${op.relPath}' contained no hunks. No files were changed.`,
      };
    }

    const usesCrlf = (existing ? (existing.after ?? existing.before) : (diskBefore ?? "")).includes(
      "\r\n",
    );
    let cur = original.replace(/\r\n/g, "\n");
    for (let hunkIdx = 0; hunkIdx < op.hunks.length; hunkIdx++) {
      const hunk = op.hunks[hunkIdx]!;
      const oldBlock = hunk.oldLines.join("\n");
      const newBlock = hunk.newLines.join("\n");
      let applied = false;

      if (oldBlock.length > 0 && cur.includes(oldBlock)) {
        cur = cur.replace(oldBlock, () => newBlock);
        applied = true;
      } else if (oldBlock.length > 0) {
        const curArr = cur.split("\n");
        const oldArr = hunk.oldLines;
        for (let s = 0; s <= curArr.length - oldArr.length; s++) {
          let ok = true;
          for (let k = 0; k < oldArr.length; k++) {
            if (curArr[s + k]!.trim() !== oldArr[k]!.trim()) {
              ok = false;
              break;
            }
          }
          if (ok) {
            curArr.splice(s, oldArr.length, ...hunk.newLines);
            cur = curArr.join("\n");
            applied = true;
            break;
          }
        }
      } else if (newBlock.length > 0) {
        cur = cur + (cur.endsWith("\n") ? "" : "\n") + newBlock + "\n";
        applied = true;
      }

      if (!applied) {
        return {
          isError: true,
          output: `apply_patch aborted: hunk ${hunkIdx + 1}/${op.hunks.length} for ${op.relPath} did not match the file. No files were changed; re-read the file and send a corrected patch.`,
        };
      }
    }

    staged.set(absPath, {
      absPath,
      relPath: op.relPath,
      before: existing ? existing.before : (diskBefore ?? ""),
      after: usesCrlf ? cur.replace(/\n/g, "\r\n") : cur,
      label: `updated ${op.relPath}`,
    });
  }

  const touched: string[] = [];
  let lastDiff: ToolExecutionDiff | undefined;
  const lspSummaries: string[] = [];
  for (const write of staged.values()) {
    checkpoints.snapshotBeforeWrite(write.absPath);
    if (write.after === null) {
      rmSync(write.absPath, { force: true });
    } else {
      const wroteViaHost = writeTextFile
        ? await writeTextFile(write.absPath, write.after).catch(() => false)
        : false;
      if (!wroteViaHost) {
        mkdirSync(dirname(write.absPath), { recursive: true });
        writeFileSync(write.absPath, write.after, "utf8");
      }
    }
    lastDiff = {
      filePath: write.relPath,
      before: write.before,
      after: write.after ?? "",
    };
    touched.push(write.label);
    if (write.after !== null) {
      const summary = await collectDiagnostics(write.absPath);
      if (summary) lspSummaries.push(summary.trim());
    }
  }

  return {
    output: `Applied patch: ${touched.join(", ")}${lspSummaries.length > 0 ? `\n\n${lspSummaries.join("\n\n")}` : ""}`,
    summary: touched.join(", "),
    durationMs: Date.now() - startedAt,
    diff: lastDiff,
  };
}
