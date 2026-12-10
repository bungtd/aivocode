/**
 * Shell command safety guards, Windows PowerShell/cmd normalization, and
 * advisory path-candidate extraction for `run_shell`.
 */
import { isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { quotePowerShellLiteral } from "../shared/process-tree.js";

export const DANGEROUS_SHELL_PATTERNS = [
  // Destructive root/home/current-directory removal (covers `-rf`, `-r -f`, `--recursive`, `/*`, `~/`)
  /\brm\s+(?:-[a-z]*[rf][a-z]*\s+|--(?:recursive|force)\s+)+(?:\/\*?|~\/?|\*|\.{1,2})(?:\s|$)/i,
  /\brm\s+(?:-[a-z]*[rf][a-z]*\s+|--(?:recursive|force)\s+)+[a-z]:[\\/]?(?:\s|$)/i,
  /\b(?:Remove-Item|ri|rd|rmdir)\b[^\n]*(?:-Recurse[^\n]*(?:[A-Za-z]:[\\/]?(?:\s|$)|~[\\/]?(?:\s|$)|\/(?:\s|$))|(?:[A-Za-z]:[\\/]?(?:\s|$)|~[\\/]?(?:\s|$)|\/(?:\s|$))[^\n]*-Recurse)/i,
  // Repository-wide destructive operations (allow `--force-with-lease`)
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f[a-z]*d|git\s+clean\s+-[a-z]*d[a-z]*f/i,
  /\bgit\s+push\b[^\n]*(?:\s-f(?:\s|$)|--force(?![-\w]))/i,
  // Disk/device operations
  /\b(?:mkfs(?:\.\w+)?|diskpart)\b/i,
  /\bdd\b[^\n]*\bof=\/dev\//i,
  /\bformat\s+[a-z]:/i,
  // Fork bomb
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
];

let cachedWinPowerShellBin: string | null = null;

export function detectWindowsPowerShellBin(): string {
  if (cachedWinPowerShellBin) return cachedWinPowerShellBin;
  if (process.platform !== "win32") {
    cachedWinPowerShellBin = "/bin/sh";
    return cachedWinPowerShellBin;
  }
  try {
    const check = spawnSync(
      "pwsh.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"],
      {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
      },
    );
    if (check.status === 0 && Number(String(check.stdout).trim()) >= 7) {
      cachedWinPowerShellBin = "pwsh.exe";
      return cachedWinPowerShellBin;
    }
  } catch {
    /* fallback to powershell.exe */
  }
  cachedWinPowerShellBin = "powershell.exe";
  return cachedWinPowerShellBin;
}

/**
 * Normalizes common POSIX and cmd.exe idioms (`2>/dev/null`, `ls -la`, `del`, `rm -f`,
 * and `&&` / `||` when running on Windows PowerShell) so LLM shell commands succeed on the first try.
 */
export function normalizeWindowsShellCommand(
  rawCommand: string,
  hasPwsh7: boolean = detectWindowsPowerShellBin() === "pwsh.exe",
): string {
  const cmd = rawCommand.trim();
  if (!cmd) return cmd;

  if (/^dir\s+\/[a-z0-9]/i.test(cmd)) {
    return `& cmd.exe /d /c ${quotePowerShellLiteral(cmd)}`;
  }

  // Replace POSIX /dev/null redirections ONLY outside quoted strings.
  const replaceDevNullOutsideQuotes = (input: string): string => {
    let out = "";
    let inS = false;
    let inD = false;
    for (let i = 0; i < input.length; ) {
      const ch = input[i]!;
      if (ch === "'" && !inD) {
        inS = !inS;
        out += ch;
        i++;
        continue;
      }
      if (ch === '"' && !inS && input[i - 1] !== "`") {
        inD = !inD;
        out += ch;
        i++;
        continue;
      }
      if (!inS && !inD) {
        const rest = input.slice(i);
        const mAll = /^&>\s*\/dev\/null\b/.exec(rest);
        if (mAll) {
          out += "*>$null";
          i += mAll[0].length;
          continue;
        }
        const mErr = /^2>\s*\/dev\/null\b/.exec(rest);
        if (mErr) {
          out += "2>$null";
          i += mErr[0].length;
          continue;
        }
        const mOut = /^(?:1)?\s*>\s*\/dev\/null\b/.exec(rest);
        if (mOut) {
          out += ">$null";
          i += mOut[0].length;
          continue;
        }
      }
      out += ch;
      i++;
    }
    return out;
  };

  const formatPsPathList = (rawTargets: string): string => {
    const parts: string[] = [];
    const rx = /"([^"]+)"|'([^']+)'|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(rawTargets)) !== null) {
      parts.push(m[0]);
    }
    return parts.length > 1 ? parts.join(", ") : rawTargets.trim();
  };

  // Normalize standalone or chained `ls -la`, `del <file>`, `rm -f` / `rm -rf` segments
  const transformSegment = (seg: string): string => {
    const s = replaceDevNullOutsideQuotes(seg.trim());
    if (/^ls\s+-[a-z0-9]+(\s+.*)?$/i.test(s)) {
      const tail = s.replace(/^ls\s+-[a-z0-9]+\s*/i, "").trim();
      return tail ? `Get-ChildItem -Force ${tail}` : "Get-ChildItem -Force";
    }
    if (/^del\s+([^\s;&|]+)$/i.test(s)) {
      const target = s.replace(/^del\s+/i, "").trim();
      return `Remove-Item -Force -ErrorAction SilentlyContinue ${target}`;
    }
    const rmMatch = /^rm\s+(-[rf]{1,2})\s+(.+)$/i.exec(s);
    if (rmMatch) {
      const flags = rmMatch[1]!.toLowerCase();
      const recurseFlag = flags.includes("r") ? "-Recurse " : "";
      const targets = formatPsPathList(rmMatch[2]!);
      return `Remove-Item ${recurseFlag}-Force -ErrorAction SilentlyContinue ${targets}`;
    }
    return s;
  };

  // Split top-level `&&` and `||` outside quotes (PowerShell uses backtick `` ` `` as escape, not `\`)
  const tokens: Array<{ type: "seg" | "op"; value: string }> = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === '"' && !inSingle && cmd[i - 1] !== "`") {
      inDouble = !inDouble;
      buf += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "&" && cmd[i + 1] === "&") {
        tokens.push({ type: "seg", value: transformSegment(buf) });
        tokens.push({ type: "op", value: "&&" });
        buf = "";
        i++;
        continue;
      }
      if (ch === "|" && cmd[i + 1] === "|") {
        tokens.push({ type: "seg", value: transformSegment(buf) });
        tokens.push({ type: "op", value: "||" });
        buf = "";
        i++;
        continue;
      }
    }
    buf += ch;
  }
  tokens.push({ type: "seg", value: transformSegment(buf) });

  if (hasPwsh7 || tokens.length === 1) {
    return tokens.map((t) => (t.type === "op" ? ` ${t.value} ` : t.value)).join("");
  }

  // Fallback for Windows PowerShell 5.1 which lacks `&&` and `||`:
  // Preserve short-circuit semantics and exit codes via `$__aivoOk`.
  const first = tokens[0]?.value ?? "";
  const parts: string[] = [
    `$global:LASTEXITCODE = 0; ${first}; $__aivoOk = $? -and ($null -eq $LASTEXITCODE -or $LASTEXITCODE -eq 0)`,
  ];
  for (let i = 1; i < tokens.length; i += 2) {
    const op = tokens[i]?.value;
    const nextSeg = tokens[i + 1]?.value ?? "";
    if (op === "&&") {
      parts.push(
        `if ($__aivoOk) { $global:LASTEXITCODE = 0; ${nextSeg}; $__aivoOk = $? -and ($null -eq $LASTEXITCODE -or $LASTEXITCODE -eq 0) }`,
      );
    } else if (op === "||") {
      parts.push(
        `if (-not $__aivoOk) { $global:LASTEXITCODE = 0; ${nextSeg}; $__aivoOk = $? -and ($null -eq $LASTEXITCODE -or $LASTEXITCODE -eq 0) }`,
      );
    }
  }
  parts.push("if (-not $__aivoOk) { exit 1 }");
  return parts.join("; ");
}

/** Extracts explicit filesystem path tokens from a shell command for advisory policy checks. */
export function extractShellPathCandidates(command: string): string[] {
  const found = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    const value = raw.trim().replace(/[),;]+$/, "");
    if (!value || value.startsWith("http://") || value.startsWith("https://")) return;
    found.add(value);
  };
  for (const match of command.matchAll(/[A-Za-z]:[\\/][^\s"'`]+/g)) add(match[0]);
  for (const match of command.matchAll(/\\\\[^\s"'`]+/g)) add(match[0]);
  // On Windows, short `/c`, `/s`, `/a`, `/b` tokens are cmd/CLI switches, not POSIX root paths.
  if (process.platform !== "win32") {
    for (const match of command.matchAll(/(?:^|[\s"'`=])(\/[^\s"'`]+)/g)) add(match[1]);
  }
  for (const match of command.matchAll(/(?:^|[\s"'`=])(~\/[^\s"'`]+)/g)) add(match[1]);
  for (const match of command.matchAll(/(?:^|[\s"'`=])(\$[A-Za-z_][A-Za-z0-9_]*\/[^\s"'`]+)/g)) {
    add(match[1]);
  }
  for (const match of command.matchAll(/(?:^|[\s"'`=])(%[A-Za-z_][A-Za-z0-9_]*%[\\/][^\s"'`]+)/g)) {
    add(match[1]);
  }
  for (const match of command.matchAll(/(?:^|[\s"'`=])(\.\.[\\/][^\s"'`]*)/g)) add(match[1]);
  return [...found];
}

export function resolveShellPathCandidate(candidate: string, workdir: string): string | null {
  let expanded = candidate;
  if (expanded.startsWith("~/")) expanded = join(homedir(), expanded.slice(2));
  expanded = expanded.replace(/^\$([A-Za-z_][A-Za-z0-9_]*)/, (_m, name: string) => {
    if (name === "HOME") return homedir();
    return process.env[name] ?? "";
  });
  expanded = expanded.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_m, name: string) => {
    return process.env[name] ?? "";
  });
  if (!expanded || expanded.includes("$") || expanded.includes("%")) return null;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(workdir, expanded);
}
