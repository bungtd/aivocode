import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.js";
import { findHeadlessBrowserBinary } from "../src/computer-use.js";

let cwd: string;
const key = "sk-test-sensitive-credential";
const catalog = [
  { id: "model-1", name: "Model 1", supported_parameters: ["tools"], pricing: { prompt: "0.000001" } },
  { id: "model-2", name: "Model 2", supported_parameters: [] },
];
const status = { mode: "payg", balance_micro: "1973591249", free_tokens: [
  { model: "model-2", remaining: "20" }, { model: "model-1", remaining: "0" },
] };
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "aivo-diagnostics-")); });
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
});

async function invoke(args: string[], fetchFn: typeof fetch = async (url) =>
  Response.json(String(url).endsWith("/v1/key") ? status : { data: catalog }), withKey = true) {
  const lines: string[] = [];
  const code = await runCli([...args, "--json"], {
    cwd, globalConfigPath: join(cwd, "config.json"),
    env: { AIVOKEY_API_KEY: withKey ? key : "", AIVOKEY_BASE_URL: "https://example.org/private-path" },
    fetchFn, writeOut: (line) => lines.push(line), writeErr: (line) => lines.push(line),
  });
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toMatch(/sk-test-sensitive|private-path|raw-server-error|\x1b/);
  if (args[0] !== "status") expect(lines[0]).not.toContain(status.balance_micro);
  return { code, result: JSON.parse(lines[0]!) };
}

describe("machine-readable diagnostics", () => {
  it("does not contact the gateway or require a key in offline mode", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const { code, result } = await invoke(["doctor", "--offline"], fetchFn, false);
    expect(code).toBe(0);
    expect(result).toMatchObject({ ok: true, offline: true, gateway: {
      keyConfigured: false, catalog: "skipped", authentication: "skipped", modelCount: null,
    } });
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("does not claim self-test success when OS isolation is disabled", async () => {
    const { code, result } = await invoke(["doctor", "--offline", "--self-test"]);
    expect(code).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.sandbox.checks).toMatchObject([
      { mode: "workspace", ok: false }, { mode: "read-only", ok: false },
    ]);
  });
  it("reports only the gateway origin and status for successful checks", async () => {
    const { code, result } = await invoke(["doctor"]);
    expect(code).toBe(0);
    expect(result.gateway).toEqual({
      origin: "https://example.org", authentication: "ok", catalog: "ok", keyConfigured: true, modelCount: 2,
    });
  });
  it("reports missing keys and rejects empty or unavailable catalogs", async () => {
    const { code, result } = await invoke(["doctor"], async () => Response.json({ data: [] }), false);
    expect(code).toBe(1);
    expect(result.gateway).toMatchObject({ catalog: "failed", authentication: "missing", modelCount: null });
    const failed = await invoke(["models"], async () => { throw new Error("raw-server-error"); });
    expect(failed.code).toBe(1);
    expect(failed.result.code).toBe("catalog_unavailable");
  });
  it("filters models and preserves integer pricing as decimal strings", async () => {
    const tools = await invoke(["models", "--tools"]);
    expect(tools.result.models).toHaveLength(1);
    expect(tools.result.models[0]).toMatchObject({ id: "model-1", inputMicroPer1M: "1000000" });
    const free = await invoke(["models", "--free"]);
    expect(free.result.models.map((m: { id: string }) => m.id)).toEqual(["model-2"]);
    expect((await invoke(["models", "--free"], undefined, false)).result.code).toBe("quota_unavailable");
  });
  it("does not send a prompt if a diagnostic-only flag was supplied", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    expect((await invoke(["run", "offline", "--offline"], fetchFn)).result.code).toBe("invalid_arguments");
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("includes exact account figures only for status, without loading unrelated resources", async () => {
    const get = vi.fn<typeof fetch>(async () => Response.json({ ...status, apiKey: key, private: "private-path" }));
    const { code, result } = await invoke(["status"], get);
    expect(code).toBe(0);
    expect(get).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ session: null, account: {
      balanceMicro: status.balance_micro, freeTokens: [{ model: "model-2", remainingTokens: "20" }],
    } });
    expect((await invoke(["status"], async () => Response.json({}))).result.code).toBe("quota_unavailable");
    expect((await invoke(["status"], get, false)).result.code).toBe("missing_api_key");
  });
  it("accepts a custom absolute binary path and ignores invalid paths", () => {
    vi.stubEnv("AIVO_BROWSER_PATH", process.execPath);
    expect(findHeadlessBrowserBinary()).toBe(process.execPath);
    vi.stubEnv("AIVO_BROWSER_PATH", cwd);
    expect(findHeadlessBrowserBinary()).not.toBe(cwd);
    vi.stubEnv("AIVO_BROWSER_PATH", "./chrome");
    expect(findHeadlessBrowserBinary()).not.toBe("./chrome");
  });
});
