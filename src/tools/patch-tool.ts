/**
 * Atomic multi-file `apply_patch` parser/executor and line-number prefix helper
 * for `edit_file`.
 */
import type { CheckpointManager } from "../checkpoint.js";
import type { HostCapabilitiesBridge, ToolExecutionResult } from "./specs.js";
import { resolveWorkspacePath } from "./glob-walk.js";
import { applyHunks, parsePatch } from "./patch-format.js";
import { commitTextEdits, readForEdit, type TextEdit } from "./text-edits.js";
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
  signal?: AbortSignal;
  readTextFile?: (absPath: string) => Promise<string | null>;
  writeTextFile?: (absPath: string, content: string) => Promise<boolean>;
}

/** Authorize every source and destination, stage all hunks, then commit once. */
export async function applyPatchToWorkspace(params: ApplyPatchParams): Promise<ToolExecutionResult> {
  const startedAt = Date.now();
  const { cwd, checkpoints, authorizeWrite, collectDiagnostics, signal } = params;
  const bridge: HostCapabilitiesBridge = {
    readTextFile: params.readTextFile && (({ absPath }) => params.readTextFile!(absPath)),
    writeTextFile: params.writeTextFile && (({ absPath, content }) => params.writeTextFile!(absPath, content)),
  };
  const staged = new Map<string, TextEdit & { rel: string }>();
  const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const load = async (rel: string) => {
    const abs = resolveWorkspacePath(cwd, rel);
    const existing = staged.get(key(abs));
    if (existing) return existing;
    const edit = { ...await readForEdit(abs, bridge), rel };
    staged.set(key(abs), edit);
    return edit;
  };
  try {
    const ops = parsePatch(params.patchText);
    for (const op of ops) {
      const paths = op.kind === "update" && op.moveTo ? [op.path, op.moveTo] : [op.path];
      for (const rel of paths) {
        const guard = await authorizeWrite(rel, resolveWorkspacePath(cwd, rel));
        if (guard) return guard;
      }
    }
    for (const op of ops) {
      const edit = await load(op.path);
      if (op.kind === "add") {
        if (edit.after !== null) throw new Error(`File already exists: ${op.path}. Use Update File.`);
        edit.after = op.content;
        continue;
      }
      if (edit.after === null) throw new Error(`File not found: ${op.path}.`);
      if (op.kind === "delete") {
        edit.after = null;
        continue;
      }
      const content = applyHunks(edit.after, op.path, op.hunks);
      if (op.moveTo) {
        const destination = await load(op.moveTo);
        if (destination.after !== null) throw new Error(`Destination exists: ${op.moveTo}.`);
        destination.after = content;
        destination.mode = edit.mode ?? edit.disk.mode;
        edit.after = null;
      } else edit.after = content;
    }
  } catch (error) {
    return { isError: true, output: `apply_patch aborted: ${error instanceof Error ? error.message : String(error)} No files were changed.` };
  }

  const writes = [...staged.values()].filter((e) => e.before !== e.after);
  if (!writes.length) return { isError: true, output: "Patch contains no changes." };
  try {
    await commitTextEdits(writes, checkpoints, bridge, signal);
  } catch (error) {
    return { isError: true, output: `apply_patch failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const diffs = writes.map(({ rel, before, after }) => ({ filePath: rel, before: before ?? "", after: after ?? "" }));
  const summary = writes.map(({ rel, before, after }) =>
    `${after === null ? "deleted" : before === null ? "added" : "updated"} ${rel}`).join(", ");
  const diagnostics: string[] = [];
  for (const edit of writes) {
    if (edit.after === null || signal?.aborted) continue;
    try {
      const diagnostic = await collectDiagnostics(edit.path);
      if (diagnostic) diagnostics.push(diagnostic.trim());
    } catch {
      diagnostics.push(`Diagnostics unavailable for ${edit.rel}`);
    }
  }
  return {
    output: [`Applied patch: ${summary}`, ...diagnostics].join("\n\n"),
    summary,
    durationMs: Date.now() - startedAt,
    diff: diffs.at(-1),
    diffs,
  };
}
