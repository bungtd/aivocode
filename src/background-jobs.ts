import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { writeFileAtomic } from "./fs-util.js";
import { buildChildEnv } from "./env-utils.js";
import type { ShellSandbox } from "./sandbox.js";
import { killProcessTree } from "./shared/process-tree.js";

export interface BackgroundJob {
  id: string;
  pid: number | null;
  command: string;
  cwd: string;
  status: "running" | "exited" | "killed" | "error" | "lost";
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
  detectedUrl: string | null;
  logs: string[];
  /** Informational shell binary used to start the job (restarts always re-apply current sandbox). */
  shellBin?: string;
  shellArgs?: string[];
}

export interface BackgroundJobManagerOptions {
  /** Directory for persisted job metadata. Omit to keep jobs in memory only. */
  dir?: string;
  /** Maximum persisted jobs retained on disk. Default 50. */
  maxJobs?: number;
  /** Current session sandbox applied when restarting persisted jobs. */
  sandbox?: ShellSandbox;
  /** Current session env allowlist applied when restarting persisted jobs. */
  envAllow?: string[];
}

const MAX_JOB_LOG_LINES = 500;
// eslint-disable-next-line no-control-regex
const ANSI_STRIP_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const URL_REGEX =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+(?:\/[^\s"'<>)\],.;]*)?/i;

/** Default per-session background-job directory. */
export function defaultBackgroundJobsDir(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  return join(homedir(), ".aivokey", "jobs", safe);
}

export class BackgroundJobManager {
  private static activeManagers = new Set<BackgroundJobManager>();

  private jobs = new Map<string, BackgroundJob>();
  private procs = new Map<string, ChildProcess>();
  private counter = 0;
  private onUpdate?: () => void;
  private disposed = false;
  private readonly dir: string | undefined;
  private readonly maxJobs: number;
  private sandbox: ShellSandbox | undefined;
  private envAllow: string[] | undefined;

  constructor(onUpdate?: () => void, options: BackgroundJobManagerOptions = {}) {
    this.onUpdate = onUpdate;
    this.dir = options.dir;
    this.maxJobs = Math.max(1, options.maxJobs ?? 50);
    this.sandbox = options.sandbox;
    this.envAllow = options.envAllow;
    if (this.dir) {
      try {
        mkdirSync(this.dir, { recursive: true });
        this.restoreFromDisk();
      } catch {
        // Corrupt job directory must never block a session.
      }
    }
    BackgroundJobManager.activeManagers.add(this);
  }

  setPolicy(options: { sandbox?: ShellSandbox; envAllow?: string[] }): void {
    this.sandbox = options.sandbox;
    this.envAllow = options.envAllow;
  }

  getOnUpdate(): (() => void) | undefined {
    return this.onUpdate;
  }

  private jobPath(id: string): string {
    return join(this.dir!, `${id.replace(/[^a-zA-Z0-9_-]/g, "")}.json`);
  }

  private persist(job: BackgroundJob): void {
    if (!this.dir) return;
    try {
      writeFileAtomic(this.jobPath(job.id), JSON.stringify(job), 0o600);
    } catch {
      // Best-effort persistence.
    }
  }

  private restoreFromDisk(): void {
    if (!this.dir) return;
    let entries: string[];
    try {
      entries = readdirSync(this.dir).filter((name) => name.endsWith(".json"));
    } catch {
      return;
    }
    const restored: BackgroundJob[] = [];
    for (const name of entries) {
      try {
        const raw = JSON.parse(readFileSync(join(this.dir, name), "utf8")) as Partial<BackgroundJob>;
        if (!raw?.id || typeof raw.command !== "string") continue;
        const startedAt =
          typeof raw.startedAt === "string" && raw.startedAt.length > 0
            ? raw.startedAt
            : new Date(0).toISOString();
        const logs = Array.isArray(raw.logs)
          ? raw.logs.filter((l): l is string => typeof l === "string")
          : [];
        const normalized: BackgroundJob = {
          id: raw.id,
          pid: typeof raw.pid === "number" ? raw.pid : null,
          command: raw.command,
          cwd: typeof raw.cwd === "string" ? raw.cwd : process.cwd(),
          status: raw.status ?? "lost",
          exitCode: typeof raw.exitCode === "number" ? raw.exitCode : null,
          startedAt,
          endedAt: typeof raw.endedAt === "string" ? raw.endedAt : null,
          detectedUrl: typeof raw.detectedUrl === "string" ? raw.detectedUrl : null,
          logs,
        };
        if (normalized.status === "running") {
          normalized.status = "lost";
          normalized.endedAt = normalized.endedAt ?? new Date().toISOString();
          normalized.logs = [
            ...normalized.logs,
            "[lost] Process ended with the previous AivoCode session; use /jobs restart <id> to relaunch.",
          ];
        }
        restored.push(normalized);
      } catch {
        // Skip corrupt job files.
      }
    }
    restored.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const kept = restored.slice(-this.maxJobs);
    for (const job of kept) {
      this.jobs.set(job.id, job);
      const numeric = Number(job.id.replace(/[^0-9]/g, ""));
      if (Number.isFinite(numeric)) this.counter = Math.max(this.counter, numeric);
    }
    this.pruneDisk(kept);
  }

  private pruneRuntime(): void {
    if (this.jobs.size <= this.maxJobs) return;
    const all = [...this.jobs.values()];
    const kept: BackgroundJob[] = [];
    const overflow = all.length - this.maxJobs;
    let dropped = 0;
    for (const job of all) {
      if (dropped < overflow && !this.procs.has(job.id)) {
        this.jobs.delete(job.id);
        dropped++;
        continue;
      }
      kept.push(job);
    }
    this.pruneDisk(kept);
  }

  private pruneDisk(kept: BackgroundJob[]): void {
    if (!this.dir) return;
    const keep = new Set(
      kept.map((job) => `${job.id.replace(/[^a-zA-Z0-9_-]/g, "")}.json`),
    );
    try {
      for (const name of readdirSync(this.dir)) {
        if (/^job_\d+\.json$/.test(name) && !keep.has(name)) {
          try {
            rmSync(join(this.dir, name), { force: true });
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  /**
   * Relaunches a job that was lost/exited in a previous process, re-applying the
   * current session's sandbox and env policy instead of replaying stale disk args.
   */
  restartJob(id: string): BackgroundJob | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.status === "running") return job;
    const isWin = process.platform === "win32";
    const baseBin = isWin ? "powershell.exe" : "/bin/sh";
    const baseArgs = isWin ? ["-NoProfile", "-Command", job.command] : ["-c", job.command];
    const wrapped = this.sandbox
      ? this.sandbox.wrap(job.command, baseBin, baseArgs, job.cwd)
      : { bin: baseBin, args: baseArgs };
    const restarted = this.startJob({
      command: job.command,
      cwd: job.cwd,
      shellBin: wrapped.bin,
      shellArgs: wrapped.args,
      env: buildChildEnv({
        allow: this.envAllow,
        extra: { CI: "true", GIT_TERMINAL_PROMPT: "0", TERM: "dumb" },
      }),
    });
    restarted.logs.unshift(`[restart] ${new Date().toISOString()} relaunched ${job.id} (was ${job.status})`);
    this.persist(restarted);
    return restarted;
  }

  /** Stops every job from every manager that is still alive (used by process shutdown hooks). */
  static stopAllActive(): void {
    for (const manager of [...BackgroundJobManager.activeManagers]) {
      manager.stopAll();
      manager.dispose();
    }
  }

  setOnUpdate(fn: () => void): void {
    this.onUpdate = fn;
  }

  startJob(input: {
    command: string;
    cwd: string;
    shellBin?: string;
    shellArgs?: string[];
    env?: NodeJS.ProcessEnv;
  }): BackgroundJob {
    if (this.disposed) throw new Error("Background job manager is closed.");
    this.counter++;
    const id = `job_${this.counter}`;
    const shellBin =
      input.shellBin ?? (process.platform === "win32" ? "powershell.exe" : "/bin/sh");
    const shellArgs =
      input.shellArgs ??
      (process.platform === "win32"
        ? ["-NoProfile", "-Command", input.command]
        : ["-c", input.command]);

    const child = spawn(shellBin, shellArgs, {
      cwd: input.cwd,
      env: input.env ?? buildChildEnv({ allow: this.envAllow }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    child.unref();
    for (const stream of [child.stdout, child.stderr]) {
      (stream as unknown as { unref?: () => void } | null)?.unref?.();
    }

    const job: BackgroundJob = {
      id,
      pid: child.pid ?? null,
      command: input.command,
      cwd: input.cwd,
      status: "running",
      exitCode: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      detectedUrl: null,
      logs: [],
      shellBin,
      shellArgs,
    };

    this.jobs.set(id, job);
    this.procs.set(id, child);
    this.pruneRuntime();
    this.persist(job);
    let lastPersistAt = Date.now();

    const makeStreamHandler = () => {
      const decoder = new StringDecoder("utf8");
      let remainder = "";
      const pushLine = (line: string) => {
        if (!line) return;
        job.logs.push(line);
        if (!job.detectedUrl) {
          const clean = line.replace(ANSI_STRIP_RE, "");
          const m = clean.match(URL_REGEX);
          if (m?.[0]) {
            job.detectedUrl = m[0].replace("0.0.0.0", "127.0.0.1");
          }
        }
      };
      const flushFinal = () => {
        remainder += decoder.end();
        if (remainder.trim()) {
          pushLine(remainder.replace(/\r$/, ""));
          remainder = "";
        }
      };
      const onData = (chunk: Buffer) => {
        if (job.status !== "running") return;
        remainder += decoder.write(chunk);
        const parts = remainder.split(/\r?\n/);
        remainder = parts.pop() ?? "";
        for (const line of parts) pushLine(line);
        if (job.logs.length > MAX_JOB_LOG_LINES) {
          job.logs.splice(0, job.logs.length - MAX_JOB_LOG_LINES);
        }
        if (Date.now() - lastPersistAt > 1_000) {
          lastPersistAt = Date.now();
          this.persist(job);
        }
        this.onUpdate?.();
      };
      return { onData, flushFinal };
    };

    const outStream = makeStreamHandler();
    const errStream = makeStreamHandler();
    child.stdout?.on("data", outStream.onData);
    child.stderr?.on("data", errStream.onData);

    child.on("error", (err) => {
      if (job.status !== "running") return;
      outStream.flushFinal();
      errStream.flushFinal();
      job.status = "error";
      job.endedAt = new Date().toISOString();
      job.logs.push(`[error] ${err.message}`);
      this.procs.delete(id);
      this.persist(job);
      this.onUpdate?.();
    });

    child.on("close", (code) => {
      // A stopped manager may already have been replaced by a new session.
      if (job.status !== "running") return;
      outStream.flushFinal();
      errStream.flushFinal();
      job.status = "exited";
      job.exitCode = code;
      job.endedAt = new Date().toISOString();
      this.procs.delete(id);
      this.persist(job);
      this.onUpdate?.();
    });

    this.onUpdate?.();
    return job;
  }

  getJob(id: string): BackgroundJob | undefined {
    return this.jobs.get(id);
  }

  /** Forces an immediate write of the job record (used by tests and shutdown). */
  persistNow(job: BackgroundJob): void {
    this.persist(job);
  }

  listJobs(): BackgroundJob[] {
    return [...this.jobs.values()];
  }

  killJob(id: string): boolean {
    const job = this.jobs.get(id);
    const proc = this.procs.get(id);
    if (!job) return false;
    if (!proc && job.status !== "running") return false;
    job.status = "killed";
    job.endedAt = new Date().toISOString();
    if (proc) {
      killProcessTree(proc, { sync: true });
      this.procs.delete(id);
    }
    this.persist(job);
    this.onUpdate?.();
    return true;
  }

  stopAll(): void {
    for (const id of [...this.procs.keys()]) {
      this.killJob(id);
    }
  }

  /** Wait for stdio and cwd handles to be released before the caller reuses the workspace. */
  async stopAllAndWait(): Promise<void> {
    if (!this.procs.size) return;
    const closed = [...this.procs.values()].map((proc) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      proc.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    }));
    this.stopAll();
    await Promise.all(closed);
  }

  /** Removes this manager from the process-wide registry. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAll();
    BackgroundJobManager.activeManagers.delete(this);
  }
}
