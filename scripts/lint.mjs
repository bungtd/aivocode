#!/usr/bin/env node
/**
 * Zero-dependency static hygiene linter for AivoCode (`npm run lint`).
 *
 * Enforces repository invariants that TypeScript alone does not catch:
 * 1. Zero runtime `dependencies` in `package.json`.
 * 2. Version parity between `package.json` and `src/client-identity.ts`.
 * 3. No stray `console.log(...)` calls in `src/` (corrupts stdio protocols like ACP/JSONL).
 * 4. No hardcoded personal machine paths (`C:\Users\<name>\`, `/Users/<name>/`) in `src/`.
 * 5. No `.tgz` release tarballs tracked in Git.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(process.cwd());
const SRC_DIR = join(ROOT, "src");
const errors = [];

function walkTs(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkTs(full, out);
    else if (st.isFile() && full.endsWith(".ts")) out.push(full);
  }
  return out;
}

// 1. Zero runtime dependencies invariant
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
  errors.push(
    `package.json must stay zero-dependency; found runtime dependencies: ${Object.keys(pkg.dependencies).join(", ")}`,
  );
}

// 2. Version parity
const identitySrc = readFileSync(join(SRC_DIR, "client-identity.ts"), "utf8");
const verMatch = /AIVO_CLIENT_VERSION\s*=\s*"([^"]+)"/.exec(identitySrc);
if (!verMatch || verMatch[1] !== pkg.version) {
  errors.push(
    `Version drift: package.json=${pkg.version} vs src/client-identity.ts=${verMatch?.[1] ?? "<missing>"}`,
  );
}

// 3. Scan src/**/*.ts for stray console.log and hardcoded machine paths
const files = walkTs(SRC_DIR);
for (const file of files) {
  const rel = relative(ROOT, file).replace(/\\/g, "/");
  const content = readFileSync(file, "utf8");
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("#")) continue;

    // Allow console.log redirection inside the isolated subprocess worker template.
    if (rel !== "src/plugin-worker.ts" && /\bconsole\.log\s*\(/.test(line)) {
      errors.push(
        `${rel}:${i + 1}: avoid console.log() in src/ (use writeOut/writeErr or stdout/stderr)`,
      );
    }
    if (/[A-Za-z]:\\Users\\[A-Za-z0-9_-]+\\|\/Users\/[A-Za-z0-9_-]+\//.test(line)) {
      errors.push(`${rel}:${i + 1}: hardcoded personal user path detected`);
    }
  }
}

// 4. Reject git-tracked `.tgz` archives
const trackedTgz = spawnSync("git", ["ls-files", "*.tgz"], {
  cwd: ROOT,
  encoding: "utf8",
  windowsHide: true,
});
if (trackedTgz.status === 0) {
  for (const line of (trackedTgz.stdout || "").split(/\r?\n/)) {
    if (line.trim()) {
      errors.push(`Tracked tarball in git index: ${line.trim()} (remove with git rm --cached)`);
    }
  }
}

if (errors.length > 0) {
  process.stderr.write(`[Lint FAILED] ${errors.length} issue(s):\n`);
  for (const e of errors) process.stderr.write(`  - ${e}\n`);
  process.exit(1);
}

process.stdout.write(
  `[Lint OK] Verified ${files.length} source files cleanly (zero runtime deps, v${pkg.version}).\n`,
);
