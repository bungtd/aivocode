import type { CheckpointManager } from "../checkpoint.js";
import { asText, captureFile, checkCurrent, newSnapshot, type FileChange, type FileSnapshot } from "../workspace-files.js";
import type { HostCapabilitiesBridge } from "./specs.js";

export interface TextEdit {
  path: string;
  disk: FileSnapshot;
  host: string | null;
  before: string | null;
  after: string | null;
  mode?: number;
}

export async function readForEdit(path: string, bridge?: HostCapabilitiesBridge): Promise<TextEdit> {
  const disk = captureFile(path);
  const host = await bridge?.readTextFile?.({ absPath: path }) ?? null;
  const before = host ?? asText(disk, path);
  return { path, disk, host, before, after: before };
}

/**
 * The ACP bridge has no delete or transaction API. Prefer the editor for open
 * buffers, compensate previous writes on failure and keep disk undo disk-only.
 */
export async function commitTextEdits(
  edits: TextEdit[],
  checkpoints: CheckpointManager,
  bridge?: HostCapabilitiesBridge,
  signal?: AbortSignal,
): Promise<void> {
  const disk: FileChange[] = [];
  const inEditor: TextEdit[] = [];
  const changed = edits.filter((e) => e.before !== e.after);
  try {
    for (const edit of changed) {
      const { path, before, after, host } = edit;
      signal?.throwIfAborted();
      if (after?.includes("\0")) throw new Error(`Invalid NUL character in text for ${path}.`);
      const current = await bridge?.readTextFile?.({ absPath: path }) ?? null;
      if (current !== host) throw new Error(`Editor buffer changed during edit: ${path}`);
      checkCurrent(path, edit.disk);
      signal?.throwIfAborted();
      if (after !== null && bridge?.writeTextFile && (changed.length === 1 || before !== null)) {
        if (await bridge.writeTextFile({ absPath: path, content: after })) {
          inEditor.push(edit);
          continue;
        }
      }
      if (host !== null && host !== asText(edit.disk, path)) {
        throw new Error(`Unsaved editor changes in ${path}. Save the buffer before retrying.`);
      }
      const next = newSnapshot(edit.disk, after);
      if (after !== null && edit.mode !== undefined) next.mode = edit.mode;
      disk.push({ path, before: edit.disk, after: next });
    }
    signal?.throwIfAborted();
    checkpoints.commitEdits(disk);
  } catch (error) {
    const failed: string[] = [];
    for (const edit of inEditor.reverse()) {
      try {
        const absPath = edit.path;
        if (edit.before === null ||
            (bridge?.readTextFile && await bridge.readTextFile({ absPath }) !== edit.after) ||
            !await bridge?.writeTextFile?.({ absPath, content: edit.before })) failed.push(absPath);
      } catch {
        failed.push(edit.path);
      }
    }
    if (failed.length) throw new Error(`${String(error)}. Could not restore editor buffers: ${failed.join(", ")}`);
    throw error;
  }
}
