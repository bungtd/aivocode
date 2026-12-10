import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

let atomicCounter = 0;

/**
 * Creates a directory with owner-only permissions where the platform supports it.
 * Windows ignores POSIX mode bits and relies on ACL inheritance instead.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best-effort: existing directory may not be owned by this user */
    }
  }
}

export interface WriteFileAtomicOptions {
  /**
   * When true (default), ensures the parent directory has owner-only `0700`
   * permissions on POSIX. Pass `false` when writing inside a user's workspace
   * root so project directories are never `chmod 0700`'d.
   */
  privateDir?: boolean;
}

/**
 * Writes a file by first writing a temporary sibling and renaming it into place.
 * This prevents a crash mid-write from leaving a truncated config/session/memory file.
 */
export function writeFileAtomic(
  path: string,
  data: string | Buffer,
  mode: number = 0o600,
  options: WriteFileAtomicOptions = {},
): void {
  const parent = dirname(path);
  if (options.privateDir === false) {
    mkdirSync(parent, { recursive: true });
  } else {
    ensurePrivateDir(parent);
  }
  const suffix = `${process.pid}.${(++atomicCounter).toString(36)}.${randomBytes(4).toString("hex")}`;
  const tmpPath = `${path}.${suffix}.tmp`;
  try {
    writeFileSync(tmpPath, data, { encoding: typeof data === "string" ? "utf8" : undefined, mode, flag: "wx" });
    if (process.platform !== "win32") {
      try {
        chmodSync(tmpPath, mode);
      } catch {
        /* best-effort */
      }
    }
    renameWithRetry(tmpPath, path);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
}

function renameWithRetry(from: string, to: string): void {
  const maxAttempts = process.platform === "win32" ? 5 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const transient = process.platform === "win32" && (code === "EPERM" || code === "EBUSY");
      if (!transient || attempt === maxAttempts - 1) throw err;
      const deadline = Date.now() + 15 * (attempt + 1);
      while (Date.now() < deadline) {
        /* brief synchronous backoff for Windows AV/indexer file handle release */
      }
    }
  }
}
