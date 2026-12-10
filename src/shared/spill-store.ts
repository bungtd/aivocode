import { randomBytes } from "node:crypto";
import { readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir } from "../fs-util.js";

let spillCounter = 0;

/**
 * Owner-only directory for spilled shell/webfetch output files, avoiding
 * world-readable `/tmp` leaks and same-millisecond filename collisions.
 */
export function defaultSpillDir(bucket: string): string {
  const safeBucket = bucket.replace(/[^a-zA-Z0-9_-]/g, "") || "spill";
  const base = homedir() ? join(homedir(), ".aivokey", "tmp", safeBucket) : join(tmpdir(), `aivokey-${safeBucket}`);
  ensurePrivateDir(base);
  return base;
}

export function writeSpillFile(
  bucket: string,
  prefix: string,
  ext: string,
  content: string,
  options: { maxFiles?: number } = {},
): string {
  const dir = defaultSpillDir(bucket);
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "") || "out";
  const safeExt = ext.replace(/^\.+/, "").replace(/[^a-zA-Z0-9]/g, "") || "txt";
  const unique = `${Date.now().toString(36)}-${(++spillCounter).toString(36)}-${randomBytes(3).toString("hex")}`;
  const filePath = join(dir, `${safePrefix}-${unique}.${safeExt}`);
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  pruneSpillDir(dir, options.maxFiles ?? 60);
  return filePath;
}

function pruneSpillDir(dir: string, maxFiles: number): void {
  try {
    const entries = readdirSync(dir)
      .map((name) => {
        const full = join(dir, name);
        try {
          return { full, mtimeMs: statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((item): item is { full: string; mtimeMs: number } => item !== null)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = entries.length - Math.max(1, maxFiles);
    for (let i = 0; i < excess; i++) {
      try {
        rmSync(entries[i]!.full, { force: true });
      } catch {
        /* best-effort prune */
      }
    }
  } catch {
    /* best-effort prune */
  }
}
