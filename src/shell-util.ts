import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { buildChildEnv } from "./env-utils.js";
import { killProcessTree } from "./shared/process-tree.js";

export interface ShellCaptureOptions {
  cwd: string;
  timeoutMs?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
  envAllow?: string[];
}

/**
 * Promise-based captured shell execution used by the TUI / mini REPL `!cmd` and `/diff`.
 * Scrubs secret environment variables (including `AIVOKEY_API_KEY`), kills the entire
 * process tree on timeout/abort, and preserves both stdout and stderr diagnostics on failure.
 */
export function execShellCapture(
  command: string,
  opts: ShellCaptureOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const isWindows = process.platform === "win32";
    const bin = isWindows ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
    // On Windows, `cmd.exe /d /s /c "<command>"` with `windowsVerbatimArguments: true`
    // matches Node's own `child_process.exec` so embedded quotes are NOT mangled into `\"`.
    const args = isWindows ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command];
    const maxBuffer = opts.maxBuffer ?? 4 * 1024 * 1024;
    const timeoutMs = opts.timeoutMs ?? 120_000;

    if (opts.signal?.aborted) {
      rejectPromise(new Error("Command aborted"));
      return;
    }

    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: buildChildEnv({ allow: opts.envAllow }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: isWindows,
      detached: !isWindows,
    });

    const outDec = new StringDecoder("utf8");
    const errDec = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let totalBytes = 0;
    let settled = false;
    let overflowed = false;
    let timedOut = false;
    let aborted = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout += outDec.end();
      stderr += errDec.end();
      resolvePromise({ stdout, stderr });
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
      finishReject(new Error("Command aborted"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessTree(child);
            finishReject(new Error(`Command timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : undefined;
    timer?.unref?.();

    const pushChunk = (target: "out" | "err", chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBuffer) {
        overflowed = true;
        killProcessTree(child);
        finishReject(new Error(`Command output exceeded maxBuffer (${maxBuffer} bytes)`));
        return;
      }
      if (target === "out") stdout += outDec.write(chunk);
      else stderr += errDec.write(chunk);
    };

    child.stdout?.on("data", (chunk: Buffer) => pushChunk("out", chunk));
    child.stderr?.on("data", (chunk: Buffer) => pushChunk("err", chunk));

    child.on("error", (err) => {
      finishReject(err);
    });

    child.on("close", (code, signal) => {
      if (settled || timedOut || aborted || overflowed) return;
      stdout += outDec.end();
      stderr += errDec.end();
      if (code === 0) {
        finishResolve();
        return;
      }
      const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
      const reason =
        combined ||
        (signal ? `Command terminated by signal ${signal}` : `Command exited with code ${code ?? 1}`);
      finishReject(new Error(reason));
    });
  });
}
