#!/usr/bin/env node
import { runCli } from "./cli.js";
import { BackgroundJobManager } from "./background-jobs.js";
import { McpManager } from "./mcp.js";
import { LspManager } from "./lsp.js";
import { BrowserSession } from "./browser.js";

const cliArgv = process.argv.slice(2);
const isMachineOutputMode =
  cliArgv.includes("--json") ||
  cliArgv.includes("--events-json") ||
  cliArgv.includes("--metrics-json") ||
  cliArgv.includes("--metrics-prom") ||
  cliArgv[0]?.toLowerCase() === "acp";

// Ensure any stale terminal mouse-tracking modes from a prior crashed session are disabled on startup and exit
// (never emit ANSI bytes when stdout is used for machine-readable JSON/ACP streams).
if (process.stdout.isTTY && !isMachineOutputMode) {
  process.stdout.write("\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[>4;0m\x1b[<u");
}

let cleanedUp = false;
function cleanupAllResources(): void {
  if (cleanedUp) return;
  cleanedUp = true;
  try {
    BackgroundJobManager.stopAllActive();
  } catch {
    /* best-effort shutdown */
  }
  try {
    McpManager.stopAllActive();
  } catch {
    /* best-effort shutdown */
  }
  try {
    LspManager.stopAllActive();
  } catch {
    /* best-effort shutdown */
  }
  try {
    BrowserSession.closeAllActive();
  } catch {
    /* best-effort shutdown */
  }
  if (process.stdout.isTTY && !isMachineOutputMode) {
    try {
      if (process.stdin.isTTY && process.stdin.isRaw) {
        process.stdin.setRawMode(false);
      }
    } catch {
      /* ignore */
    }
    process.stdout.write(
      "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1007l\x1b[?2004l\x1b[>4;0m\x1b[<u\x1b[?7h\x1b[?25h",
    );
  }
}

process.on("exit", cleanupAllResources);
for (const sig of ["SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    cleanupAllResources();
    process.exit(sig === "SIGTERM" ? 143 : 129);
  });
}

runCli(cliArgv).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  },
);
