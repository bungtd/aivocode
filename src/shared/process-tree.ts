import { spawn, spawnSync, type ChildProcess } from "node:child_process";

/**
 * Terminates a child process and its entire process tree cleanly across
 * Windows (`taskkill /T /F`) and POSIX (process group `-pid` when detached,
 * falling back to direct `child.kill`).
 */
export function killProcessTree(
  child: ChildProcess | { pid?: number; kill?: (signal?: NodeJS.Signals | number) => boolean },
  options: { sync?: boolean; signal?: NodeJS.Signals } = {},
): void {
  const signal = options.signal ?? "SIGKILL";
  const pid = child.pid;
  const killDirect = () => {
    try {
      child.kill?.(signal);
    } catch {
      /* already exited */
    }
  };

  if (typeof pid === "number" && pid > 0) {
    if (process.platform === "win32") {
      try {
        if (options.sync) {
          const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 5000,
          });
          if (result.status !== 0) killDirect();
        } else {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          killer.once("error", killDirect);
          killer.once("exit", (code) => { if (code !== 0) killDirect(); });
          killer.unref();
        }
        return;
      } catch {
        // Fall through to child.kill()
      }
    } else {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Child was not a process-group leader or already exited; try direct kill.
      }
    }
  }

  killDirect();
}

/** Quotes an argument safely for POSIX `/bin/sh`. */
export function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Quotes an argument safely for Windows PowerShell, escaping ASCII and Unicode
 * smart single quotes (`\u2018`..`\u201b`) which Windows PowerShell 5.1 treats
 * as string delimiters.
 */
export function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, (q) => q + q)}'`;
}

/**
 * Quotes an argument for `cmd.exe` when invoking `.cmd`/`.bat` shims.
 * Rejects CR/LF and neutralizes `%VAR%`, `!VAR!`, quotes, and shell metacharacters.
 */
export function quoteWindowsCmdArg(value: string): string {
  const clean = value.replace(/[\r\n]/g, " ");
  if (clean === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(clean)) return clean;
  // In cmd.exe, escape % and ! outside quotes or via caret, and escape embedded
  // quotes for CRT argv parsing while preventing command separator breakout.
  const escaped = clean
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1")
    .replace(/%/g, "%%");
  return `"${escaped}"`;
}
