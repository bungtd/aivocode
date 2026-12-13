import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BrowserAuthError,
  deriveAuthOrigin,
  isAllowedBrowserUrl,
  runBrowserDeviceLogin,
} from "../src/browser-auth.js";
import { parseCliArgs, runCli } from "../src/cli.js";
import { looksLikeApiKey } from "../src/config.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-browser-auth-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("browser device-flow auth (v1.4.0)", () => {
  it("derives Developer Console origin from gateway URL and validates browser URLs strictly", () => {
    expect(deriveAuthOrigin("https://api.aivokey.dev")).toBe("https://app.aivokey.dev");
    expect(deriveAuthOrigin("https://api.aivokey.dev/v1")).toBe("https://app.aivokey.dev");
    expect(deriveAuthOrigin("http://127.0.0.1:4100/v1")).toBe("http://127.0.0.1:4100");
    expect(deriveAuthOrigin("https://gateway.internal.example.com")).toBe(
      "https://gateway.internal.example.com",
    );

    expect(isAllowedBrowserUrl("https://app.aivokey.dev/console/cli-auth?code=ABCD-EFGH")).toBe(true);
    expect(isAllowedBrowserUrl("http://localhost:3000/console/cli-auth")).toBe(true);
    expect(isAllowedBrowserUrl("http://127.0.0.1:8787/console/cli-auth")).toBe(true);
    expect(isAllowedBrowserUrl("http://app.aivokey.dev/console/cli-auth")).toBe(false);
    expect(isAllowedBrowserUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedBrowserUrl("file:///etc/passwd")).toBe(false);
    expect(looksLikeApiKey("avk-ptntwbrjBpUZMH1YUNinzbORqXSkYIFG")).toBe(true);
  });

  it("completes device start -> pending -> slow_down -> approved flow", async () => {
    let pollCalls = 0;
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/public/cli-auth/device")) {
        return new Response(
          JSON.stringify({
            deviceCode: "dev_code_secret_0123456789abcdef0123456789",
            userCode: "WXYZ-2345",
            verificationUri: "https://app.aivokey.dev/console/cli-auth",
            verificationUriComplete: "https://app.aivokey.dev/console/cli-auth?code=WXYZ-2345",
            expiresIn: 600,
            interval: 1,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/public/cli-auth/poll")) {
        pollCalls++;
        if (pollCalls === 1) {
          return new Response(JSON.stringify({ status: "authorization_pending", interval: 1 }), {
            status: 202,
          });
        }
        if (pollCalls === 2) {
          return new Response(JSON.stringify({ error: "slow_down", interval: 2 }), {
            status: 429,
          });
        }
        return new Response(
          JSON.stringify({
            status: "approved",
            apiKey: "avk-deviceFlowApprovedKey1234567890",
            keyId: "key_123",
            scopes: ["chat:write", "models:read", "usage:read"],
            gatewayOrigin: "https://api.aivokey.dev",
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const opened: string[] = [];
    let promptCode = "";
    const res = await runBrowserDeviceLogin({
      baseUrl: "https://api.aivokey.dev",
      fetchFn: mockFetch,
      openUrlFn: async (url) => {
        opened.push(url);
        return true;
      },
      onPrompt: (info) => {
        promptCode = info.userCode;
      },
      pollIntervalOverrideMs: 5,
    });

    expect(opened).toEqual(["https://app.aivokey.dev/console/cli-auth?code=WXYZ-2345"]);
    expect(promptCode).toBe("WXYZ-2345");
    expect(pollCalls).toBe(3);
    expect(res.apiKey).toBe("avk-deviceFlowApprovedKey1234567890");
    expect(res.keyId).toBe("key_123");
    expect(res.scopes).toEqual(["chat:write", "models:read", "usage:read"]);
    expect(res.gatewayOrigin).toBe("https://api.aivokey.dev");
  });

  it("handles access_denied, expired_token, already_consumed, and AbortSignal cleanly", async () => {
    const makeFetch = (pollStatus: number, pollBody: Record<string, unknown>) =>
      (async (input: string | URL | Request) => {
        if (String(input).endsWith("/device")) {
          return new Response(
            JSON.stringify({
              deviceCode: "dev_code_secret_0123456789abcdef0123456789",
              userCode: "ABCD-6789",
              verificationUri: "https://app.aivokey.dev/console/cli-auth",
              verificationUriComplete: "https://app.aivokey.dev/console/cli-auth?code=ABCD-6789",
              expiresIn: 600,
              interval: 1,
            }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify(pollBody), { status: pollStatus });
      }) as unknown as typeof fetch;

    await expect(
      runBrowserDeviceLogin({
        baseUrl: "https://api.aivokey.dev",
        fetchFn: makeFetch(403, { error: "access_denied" }),
        openBrowser: false,
        pollIntervalOverrideMs: 5,
      }),
    ).rejects.toMatchObject({ code: "access_denied" });

    await expect(
      runBrowserDeviceLogin({
        baseUrl: "https://api.aivokey.dev",
        fetchFn: makeFetch(400, { error: "expired_token" }),
        openBrowser: false,
        pollIntervalOverrideMs: 5,
      }),
    ).rejects.toMatchObject({ code: "expired_token" });

    await expect(
      runBrowserDeviceLogin({
        baseUrl: "https://api.aivokey.dev",
        fetchFn: makeFetch(400, { error: "already_consumed" }),
        openBrowser: false,
        pollIntervalOverrideMs: 5,
      }),
    ).rejects.toMatchObject({ code: "already_consumed" });

    const ac = new AbortController();
    const pendingFetch = makeFetch(202, { status: "authorization_pending" });
    setTimeout(() => ac.abort(), 15);
    await expect(
      runBrowserDeviceLogin({
        baseUrl: "https://api.aivokey.dev",
        fetchFn: pendingFetch,
        openBrowser: false,
        signal: ac.signal,
        pollIntervalOverrideMs: 50,
      }),
    ).rejects.toBeInstanceOf(BrowserAuthError);
  });

  it("wires `aivo login --browser --no-open` in CLI and saves API key strictly to globalConfigPath", async () => {
    const parsed = parseCliArgs(["login", "--browser", "--no-open", "--auth-url", "https://app.aivokey.dev"]);
    expect(parsed.command).toBe("login");
    expect(parsed.browserLogin).toBe(true);
    expect(parsed.noOpenBrowser).toBe(true);
    expect(parsed.authUrl).toBe("https://app.aivokey.dev");

    const dir = makeTmpDir();
    const globalCfg = join(dir, "global-config.json");
    const workspaceDir = join(dir, "repo");
    const wsCfgPath = join(workspaceDir, ".aivokey.json");
    writeFileSync(globalCfg, "{}\n", "utf8");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(wsCfgPath, JSON.stringify({ model: "deepseek-v4.1-flash" }) + "\n", "utf8");

    const openedUrls: string[] = [];
    const lines: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/public/cli-auth/device")) {
        return new Response(
          JSON.stringify({
            deviceCode: "dev_code_cli_test_0123456789abcdef",
            userCode: "HJKM-2345",
            verificationUri: "https://app.aivokey.dev/console/cli-auth",
            verificationUriComplete: "https://app.aivokey.dev/console/cli-auth?code=HJKM-2345",
            expiresIn: 600,
            interval: 1,
          }),
          { status: 201 },
        );
      }
      if (url.endsWith("/api/public/cli-auth/poll")) {
        return new Response(
          JSON.stringify({
            status: "approved",
            apiKey: "avk-cliBrowserSavedKey1234567890",
            keyId: "vk_test",
            scopes: ["chat:write", "models:read"],
            gatewayOrigin: "https://api.aivokey.dev",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.endsWith("/v1/key")) {
        return new Response(JSON.stringify({ mode: "payg", balance_micro: "5000000" }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const code = await runCli(["login", "--browser", "--no-open"], {
      cwd: workspaceDir,
      globalConfigPath: globalCfg,
      env: {},
      fetchFn: mockFetch,
      writeOut: (t) => lines.push(t),
      openUrlFn: async (u) => {
        openedUrls.push(u);
        return true;
      },
      pollIntervalOverrideMs: 5,
    });

    expect(code).toBe(0);
    expect(openedUrls).toEqual([]); // --no-open respected
    expect(lines.join("\n")).toContain("HJKM-2345");
    const savedGlobal = JSON.parse(readFileSync(globalCfg, "utf8")) as { apiKey?: string };
    expect(savedGlobal.apiKey).toBe("avk-cliBrowserSavedKey1234567890");
    // Workspace .aivokey.json must NEVER contain apiKey
    const savedWs = JSON.parse(readFileSync(wsCfgPath, "utf8")) as { apiKey?: string };
    expect(savedWs.apiKey).toBeUndefined();
  });
});
