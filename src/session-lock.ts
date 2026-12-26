import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export class SessionConflictError extends Error {
  constructor(readonly code: "session_busy" | "session_changed") {
    super(code === "session_busy"
      ? "Another task is using this session. Wait for it to finish or fork the session."
      : "The session changed on disk. Reload it before continuing.");
    this.name = "SessionConflictError";
  }
}

// A marker is unique to a single acquisition. Never recursively remove a lock
// directory or unlink a marker written by a process that just won the race.
function releaseMarker(dir: string, marker: string) {
  try { unlinkSync(join(dir, marker)); } catch { return; }
  try { rmdirSync(dir); } catch { /* Leave a non-empty lock untouched. */ }
}

const host = Buffer.from(hostname()).toString("hex");
function recoverDeadOwner(dir: string): boolean {
  try {
    const info = lstatSync(dir);
    if (!info.isDirectory()) return false;
    const names = readdirSync(dir);
    if (names.length === 0 && Date.now() - info.mtimeMs > 30_000) {
      rmdirSync(dir);
      return true;
    }
    if (names.length !== 1) return false;
    const marker = names[0]!;
    const match = /^([0-9a-f]+)-([1-9]\d*)-([0-9a-f]{24})$/.exec(marker);
    if (!match || match[1] !== host) return false;
    try {
      process.kill(Number(match[2]), 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
    releaseMarker(dir, marker);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Serialize writers for one local JSONL transcript, including all tool and correction steps. */
export function lockTranscript(path: string): () => void {
  const dir = path + ".lock";
  const marker = `${host}-${process.pid}-${randomBytes(12).toString("hex")}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt === 0 && recoverDeadOwner(dir)) continue;
      throw new SessionConflictError("session_busy");
    }
    try {
      writeFileSync(join(dir, marker), "", { mode: 0o600, flag: "wx" });
    } catch (error) {
      try { rmdirSync(dir); } catch { /* Lost ownership. */ }
      throw error;
    }
    return () => releaseMarker(dir, marker);
  }
  throw new SessionConflictError("session_busy");
}
