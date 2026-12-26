import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore, type AivoSession } from "../src/session.js";
import { runCli } from "../src/cli.js";

let cwd: string;
let store: SessionStore;
let original: AivoSession;
let lock: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "aivo-session-write-"));
  store = new SessionStore(join(cwd, "sessions"));
  original = store.createSession({ model: "deepseek-v4.1-flash", cwd, wire: "chat" });
  store.saveSession(original);
  lock = join(store.dir, original.id + ".jsonl.lock");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));

describe("exclusive transcript writers", () => {
  it("blocks competing work, deletes and nested acquisition, while allowing reads and forks", () => {
    const second = new SessionStore(store.dir);
    const other = second.loadSession(original.id)!;
    const release = store.acquireSession(original);
    try {
      expect(() => store.acquireSession(original)).toThrow(/another task/i);
      expect(() => second.saveSession(other)).toThrow(/another task/i);
      expect(second.deleteSession(original.id)).toBe(false);
      original.messages.push({ role: "user", content: "task A" });
      store.saveSession(original);
      expect(second.forkSession(original.id)?.messages[0]?.content).toBe("task A");
      expect(second.listSessions()).toHaveLength(2);
    } finally {
      release();
    }
    expect(existsSync(lock)).toBe(false);
    expect(() => second.saveSession(other)).toThrow(/changed on disk/i);
    expect(existsSync(lock)).toBe(false);
    const current = second.loadSession(original.id)!;
    const unlock = second.acquireSession(current);
    release();
    expect(existsSync(lock)).toBe(true);
    unlock();
    expect(second.deleteSession(original.id)).toBe(true);
    expect(() => store.saveSession(original)).toThrow(/changed on disk/i);
    expect(store.loadSession(original.id)).toBeNull();
  });
  it("recovers a dead process lock and leaves unrelated markers untouched", () => {
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
    expect(exited.status).toBe(0);
    mkdirSync(lock);
    writeFileSync(join(lock, `${Buffer.from(hostname()).toString("hex")}-${exited.pid}-${"a".repeat(24)}`), "");
    store.saveSession(original);
    expect(existsSync(lock)).toBe(false);
    mkdirSync(lock);
    writeFileSync(join(lock, "unrelated"), "keep");
    expect(() => store.saveSession(original)).toThrow(/another task/i);
    expect(readdirSync(lock)).toEqual(["unrelated"]);
  });
  it("reports session_busy before generating a model response and releases locks after errors", async () => {
    const output: string[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/v1/models")) return Response.json({ data: [] });
      if (String(url).endsWith("/v1/key")) return Response.json({ mode: "payg" });
      return Response.json({ error: { code: "invalid_api_key" } }, { status: 401 });
    });
    const invoke = () => runCli(["-p", "Do the task", "-s", original.id, "--json"], {
      cwd, sessionsDir: store.dir, globalConfigPath: join(cwd, "settings"),
      env: { AIVOKEY_API_KEY: "sk-test-account" }, fetchFn, writeOut: (line) => output.push(line),
    });
    const release = store.acquireSession(original);
    try {
      expect(await invoke()).toBe(2);
      expect(JSON.parse(output[0]!).code).toBe("session_busy");
      expect(fetchFn.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    } finally {
      release();
    }
    expect(await invoke()).toBe(1);
    expect(existsSync(lock)).toBe(false);
    expect(store.loadSession(original.id)?.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });
});
