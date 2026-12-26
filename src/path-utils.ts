import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Resolves symlinks for an existing path (or its nearest existing ancestor) so a
 * symlink anywhere inside the workspace cannot be used to read/write outside it
 * unnoticed — even through multiple non-existent subdirectories — and symlinked
 * workspace roots (e.g. macOS `/tmp` -> `/private/tmp`) remain consistent.
 */
export function policyRealPath(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync.native(abs);
  } catch {
    const trailing: string[] = [];
    let cursor = abs;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      trailing.push(basename(cursor));
      cursor = parent;
      try {
        const realAncestor = realpathSync.native(cursor);
        return trailing.length > 0 ? join(realAncestor, ...trailing.reverse()) : realAncestor;
      } catch {
        // Keep walking upward until an existing ancestor is found.
      }
    }
  }
}

/** True when `target` resolves to the same path as `root` or lives beneath it. */
export function isPathInside(root: string, target: string): boolean {
  const rel = relative(policyRealPath(root), policyRealPath(target));
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !rel.startsWith("..\\");
}

/** Match the actual project root, including symlinked roots and Windows path casing. */
export function sameWorkspace(left: string, right: string): boolean {
  return relative(policyRealPath(left), policyRealPath(right)) === "";
}

/** Normalized workspace-relative path using forward slashes (or "." for the root). */
export function toWorkspaceRelative(root: string, target: string): string {
  const rel = relative(resolve(root), resolve(target)).replace(/\\/g, "/");
  return rel || ".";
}
