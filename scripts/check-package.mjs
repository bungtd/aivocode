#!/usr/bin/env node
/** Run after build with npm run check:package. Never publish or install globally. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const npm = process.env.npm_execpath;
assert.ok(npm && /^npm(?:-cli)?\.js$/.test(basename(npm)), "Use npm run check:package");
assert.ok(existsSync(join(root, "dist", "bin.js")), "Run npm run build first");
const dir = mkdtempSync(join(tmpdir(), "aivo-package-"));
try {
  const home = join(dir, "home");
  const install = join(dir, "install");
  mkdirSync(home);
  mkdirSync(install);
  const env = { ...process.env, HOME: home, USERPROFILE: home, AIVO_DISABLE_OS_SANDBOX: "1",
    npm_config_offline: "true", npm_config_ignore_scripts: "true", npm_config_audit: "false",
    npm_config_fund: "false", npm_config_userconfig: join(home, ".npmrc"),
    npm_config_cache: join(home, "cache") };
  for (const key of Object.keys(env)) {
    if (/^(?:AIVOKEY_|NPM_TOKEN$|NODE_AUTH_TOKEN$)/i.test(key)) delete env[key];
  }
  const run = (exe, args, cwd = root) => execFileSync(exe, args, {
    cwd, env, timeout: 120_000, windowsHide: true, encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  });
  const [pkg] = JSON.parse(run(process.execPath, [npm, "pack", "--json", "--pack-destination", dir]));
  assert.equal(pkg.name, manifest.name);
  assert.equal(pkg.version, manifest.version);
  const paths = pkg.files.map((f) => f.path);
  const allowed = new Set(["package.json", ...manifest.files.filter((path) => path !== "dist")]);
  for (const path of paths) {
    assert.ok(allowed.has(path) || /^dist\/(?:[\w-]+\/)*[\w-]+(?:\.d\.ts|\.js)$/.test(path),
      `Unexpected file in package: ${path}`);
  }
  for (const path of [...allowed, ...Object.values(manifest.bin), "dist/cli/doctor.js", "dist/session-lock.js"]) {
    assert.ok(paths.includes(path), `Missing package file: ${path}`);
  }
  const archive = resolve(dir, pkg.filename);
  run(process.execPath, [npm, "install", "--prefix", install, "--no-package-lock", archive], install);
  const binDir = join(install, "node_modules", ".bin");
  for (const name of ["aivo", "aivocode"]) {
    const invoke = (...args) => process.platform === "win32"
      ? run(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", name + ".cmd", ...args], binDir)
      : run(join(binDir, name), args, binDir);
    assert.equal(invoke("--version").trim(), `aivocode ${manifest.version}`);
    const help = invoke("--help");
    for (const flag of ["--verify-retries", "--self-test", "--fallback-wire"]) assert.ok(help.includes(flag));
    assert.ok(!help.includes("\x1b"));
    const report = JSON.parse(invoke("doctor", "--offline", "--json"));
    assert.equal(report.ok, true);
    assert.equal(report.gateway.authentication, "skipped");
  }
  const installed = join(install, "node_modules", manifest.name, manifest.bin.aivo);
  const scenarios = JSON.parse(run(process.execPath, [join(root, "scripts", "eval.mjs"), installed]));
  assert.equal(scenarios.passed, scenarios.total);
  process.stdout.write(JSON.stringify({
    name: pkg.name, version: pkg.version, files: paths.length, bytes: pkg.size,
    commands: ["aivo", "aivocode"], platform: process.platform, passed: scenarios.passed, total: scenarios.total,
  }) + "\n");
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 150 });
}
