import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatMicroUsd, recommendCodingModels, type AivoModelInfo, type KeyInspectStatus } from "../aivokey-client.js";
import { AIVO_CLIENT_VERSION } from "../client-identity.js";
import type { AivoConfig } from "../config.js";
import { findHeadlessBrowserBinary } from "../computer-use.js";
import { buildChildEnv } from "../env-utils.js";
import { LspManager } from "../lsp.js";
import { ShellSandbox } from "../sandbox.js";
import { c, sanitizeTerminalText } from "../ui/theme.js";

type ProbeMode = "workspace" | "read-only";
type ProbeResult = { mode: ProbeMode; ok: boolean; exitCode: number | null; detail: string };

/** Only exercise disposable fixtures. Never run project hooks, plugins, or user commands. */
export function testLocalSandbox(): ProbeResult[] {
  const root = mkdtempSync(join(tmpdir(), "aivo-doctor-"));
  const results: ProbeResult[] = [];
  try {
    for (const mode of ["workspace", "read-only"] as const) {
      const cwd = join(root, mode);
      mkdirSync(cwd);
      writeFileSync(join(cwd, "input.txt"), "AIVO_READ_OK");
      const sandbox = new ShellSandbox({ cwd, mode, network: "deny" });
      if (!sandbox.enforced) {
        results.push({ mode, ok: false, exitCode: null, detail: "OS sandbox unavailable or disabled" });
        continue;
      }
      const windows = process.platform === "win32";
      const readOnly = mode === "read-only";
      const command = windows
        ? readOnly
          ? 'Get-Content input.txt; try { Set-Content -LiteralPath output.txt -Value test -ErrorAction Stop; exit 9 } catch { Write-Output AIVO_WRITE_BLOCKED }'
          : 'Get-Content input.txt; Set-Content -LiteralPath output.txt -Value test; cmd.exe /d /c exit 7'
        : readOnly
          ? 'cat input.txt; if (printf test >output.txt) 2>/dev/null; then exit 9; else echo AIVO_WRITE_BLOCKED; fi'
          : 'cat input.txt; printf test >output.txt; /bin/sh -c "exit 7"';
      try {
        const wrapped = sandbox.wrap(command, windows ? "powershell.exe" : "/bin/sh", ["-c", command]);
        // One-off AppContainer profiles explicitly remove their ACLs on completion.
        const args = windows ? [...wrapped.args, "-Probe"] : wrapped.args;
        const run = spawnSync(wrapped.bin, args, {
          cwd, encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024,
          env: buildChildEnv({ extra: { TEMP: root, TMP: root } }),
        });
        const target = join(cwd, "output.txt");
        const output = run.stdout ?? "";
        const read = output.includes("AIVO_READ_OK");
        const write = readOnly
          ? output.includes("AIVO_WRITE_BLOCKED") && !existsSync(target)
          : existsSync(target) && readFileSync(target, "utf8").trim() === "test";
        const status = run.status === (readOnly ? 0 : 7);
        const detail = run.error ? "Failed to run the sandbox probe"
          : !read ? "Could not read the temporary workspace"
          : !write ? (readOnly ? "Read-only probe failed" : "Workspace write failed")
          : !status ? "Incorrect shell exit status"
          : readOnly ? "Read succeeded, write blocked" : "Read, write and exit status verified";
        results.push({ mode, ok: !run.error && read && write && status, exitCode: run.status, detail });
      } catch {
        results.push({ mode, ok: false, exitCode: null, detail: "Could not prepare sandbox test" });
      }
    }
    return results;
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

interface Options {
  config: AivoConfig;
  catalog: AivoModelInfo[];
  keyStatus: KeyInspectStatus | null;
  catalogErr: string | null;
  keyErr: string | null;
  json?: boolean;
  offline?: boolean;
  selfTest?: boolean;
  writeOut: (text: string) => void;
}

export function runDoctor(opts: Options): number {
  const { config, catalog, keyStatus, keyErr, catalogErr, writeOut, offline } = opts;
  const nodeOk = Number(process.versions.node.split(".")[0]) >= 20;
  const git = spawnSync("git", ["--version"], { encoding: "utf8", timeout: 3000, windowsHide: true, env: buildChildEnv() });
  const sandbox = new ShellSandbox({
    cwd: config.cwd, mode: config.sandbox ?? "workspace", network: config.permissions?.network ?? "allow",
  });
  const checks = opts.selfTest ? testLocalSandbox() : undefined;
  const lsp = new LspManager({
    cwd: config.cwd, servers: config.lspServers, envAllow: config.permissions?.env,
    allowWorkspaceBinaries: Boolean(config.workspaceTrusted),
  });
  const servers = lsp.getStatuses().map((server) => server.name);
  lsp.dispose();
  const catalogOk = !catalogErr && catalog.length > 0;
  const authOk = Boolean(config.apiKey && !keyErr && keyStatus);
  const ok = nodeOk && Boolean(offline || (catalogOk && authOk)) && (checks?.every((check) => check.ok) ?? true);
  let origin = "invalid";
  try { origin = new URL(config.baseUrl).origin; } catch { /* Never echo arbitrary URL content. */ }
  const recommendation = recommendCodingModels(catalog, keyStatus, config.model);
  const browser = Boolean(findHeadlessBrowserBinary());
  if (opts.json) {
    writeOut(JSON.stringify({
      ok, version: AIVO_CLIENT_VERSION, offline: Boolean(offline), platform: process.platform,
      node: { version: process.versions.node, ok: nodeOk }, git: { available: git.status === 0 },
      browser: { detected: browser }, lsp: { configured: servers.length },
      sandbox: { kind: sandbox.kind, enforced: sandbox.enforced, mode: sandbox.options.mode, checks },
      gateway: {
        origin, keyConfigured: Boolean(config.apiKey),
        authentication: offline ? "skipped" : !config.apiKey ? "missing" : authOk ? "ok" : "failed",
        catalog: offline ? "skipped" : catalogOk ? "ok" : "failed",
        modelCount: offline || !catalogOk ? null : catalog.length,
      },
      model: config.model, wire: config.wire,
    }));
  } else {
    const row = (name: string, detail: string) => writeOut(`${c.cyan("│")} ${name.padEnd(15)} ${detail}`);
    writeOut(`${c.cyan("╭─")} ${c.bold("AivoCode Doctor")} ${c.cyan("─".repeat(55))}`);
    row("Node.js", nodeOk ? c.emerald(`OK (${process.version})`) : c.rose("Node.js 20+ required"));
    row("Git", git.status === 0 ? c.emerald("OK") : c.amber("not installed (optional)"));
    row("Sandbox", sandbox.describe());
    for (const check of checks ?? []) row(check.mode, check.ok ? c.emerald(check.detail) : c.rose(check.detail));
    row("Browser", browser ? "Binary detected" : "not detected (optional, set AIVO_BROWSER_PATH)");
    row("LSP", servers.length ? sanitizeTerminalText(servers.join(", ")) : "not configured (optional)");
    row("Gateway Origin", sanitizeTerminalText(origin));
    row("API Key", config.apiKey ? "configured" : "missing");
    if (offline) row("Gateway checks", "skipped (--offline)");
    else {
      row("Model Catalog", catalogOk ? c.emerald(`OK (${catalog.length} canonical models loaded)`) : c.rose("FAILED"));
      row("Key Inspection", authOk && keyStatus
        ? c.emerald(`OK (mode=${keyStatus.mode}, balance=${formatMicroUsd(keyStatus.balanceMicro)})`)
        : config.apiKey ? c.rose("FAILED") : c.amber("Set AIVOKEY_API_KEY or run aivo login"));
    }
    row("Active Model", sanitizeTerminalText(`${config.model} (recommended fast subagent: ${recommendation.fastModel})`));
    writeOut(c.cyan("╰" + "─".repeat(73)));
  }
  return ok ? 0 : 1;
}
