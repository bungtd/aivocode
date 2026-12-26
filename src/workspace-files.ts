import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { isUtf8 } from "node:buffer";
import { writeFileAtomic } from "./fs-util.js";
import { policyRealPath } from "./path-utils.js";

export interface FileSnapshot {
  existed: boolean;
  content: Buffer | null;
  mode?: number;
  /** The on-disk state expected immediately before restoring this snapshot. */
  expected?: string;
  /** Resolve again at commit time, including for a currently absent file. */
  target?: string;
}

export interface FileChange {
  path: string;
  before: FileSnapshot;
  after: FileSnapshot;
}

export function captureFile(path: string): FileSnapshot {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const target = policyRealPath(path);
  if (!stat) {
    let parent = dirname(path);
    while (dirname(parent) !== parent && !lstatSync(parent, { throwIfNoEntry: false })) {
      parent = dirname(parent);
    }
    if (!statSync(parent).isDirectory()) throw new Error(`Not a directory: ${parent}`);
    return { existed: false, content: null, target };
  }
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${path}`);
  return { existed: true, content: readFileSync(path), mode: stat.mode & 0o777, target };
}

export function asText(snapshot: FileSnapshot, path: string): string | null {
  if (!snapshot.existed) return null;
  if (!snapshot.content || !isUtf8(snapshot.content) || snapshot.content.includes(0)) {
    throw new Error(`Refusing to edit binary or non-UTF-8 file: ${path}`);
  }
  return snapshot.content.toString("utf8");
}

export function newSnapshot(before: FileSnapshot, data: string | Buffer | null): FileSnapshot {
  if (data === null) return { existed: false, content: null, target: before.target };
  const mode = before.mode ?? (process.platform === "win32" ? 0o666 : 0o666 & ~process.umask());
  return { existed: true, content: Buffer.from(data), mode, target: before.target };
}

export function fingerprint(snapshot: FileSnapshot): string {
  if (!snapshot.existed) return "absent";
  if (!snapshot.content) throw new Error("The original file contents were not captured.");
  const hash = createHash("sha256").update(snapshot.content).digest("hex");
  return `${snapshot.mode ?? ""}:${hash}`;
}

export function checkCurrent(path: string, before: FileSnapshot): void {
  const now = captureFile(path);
  if ((before.target && before.target !== now.target) || fingerprint(before) !== fingerprint(now)) {
    throw new Error(`File changed during edit: ${path}. Re-read it before retrying.`);
  }
}

function replaceFile(path: string, snapshot: FileSnapshot): void {
  if (!snapshot.existed) unlinkSync(path);
  else if (snapshot.content) {
    writeFileAtomic(path, snapshot.content, snapshot.mode ?? 0o600, { privateDir: false });
  } else throw new Error(`Missing file contents: ${path}`);
}

export class RollbackError extends Error {
  constructor(cause: unknown, readonly paths: string[]) {
    super(`${String(cause)}. Rollback incomplete: ${paths.join(", ")}`, { cause });
    this.name = "RollbackError";
  }
}

/** One atomic rename per write. Unwind in reverse on failure without replacing intervening edits. */
export function commitFiles(changes: FileChange[]): void {
  for (const { path, before } of changes) checkCurrent(path, before);
  const completed: FileChange[] = [];
  try {
    for (const change of changes) {
      const { path, before, after } = change;
      if (fingerprint(before) === fingerprint(after)) continue;
      if (completed.length) checkCurrent(path, before);
      replaceFile(path, after);
      completed.push(change);
    }
  } catch (error) {
    const failed: string[] = [];
    for (const { path, before, after } of completed.reverse()) {
      try {
        checkCurrent(path, after);
        replaceFile(path, before);
      } catch {
        failed.push(path);
      }
    }
    if (failed.length) throw new RollbackError(error, failed);
    throw error;
  }
}
