import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.js";
import { resolveConfig, setPluginEnabledState } from "../src/config.js";
import {
  namespacePluginToolName,
  parsePluginManifest,
  PluginRuntime,
} from "../src/plugins.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-plugin-sandbox-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createManifestPlugin(
  pluginsRoot: string,
  folderName: string,
  manifest: Record<string, unknown>,
  entryCode: string,
): string {
  const dir = join(pluginsRoot, folderName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf8");
  writeFileSync(join(dir, String(manifest.main || "index.mjs")), entryCode, "utf8");
  return dir;
}

describe("plugin manifest & capability sandbox (v1.4.0)", () => {
  it("validates plugin.json manifests and blocks path traversal in main", () => {
    const dir = makeTmpDir();
    const pDir = join(dir, "demo");
    mkdirSync(pDir, { recursive: true });
    writeFileSync(join(pDir, "index.mjs"), "export default function() {}\n", "utf8");

    const ok = parsePluginManifest(
      {
        name: "demo-plugin",
        version: "1.0.0",
        main: "./index.mjs",
        capabilities: ["tools", "hooks"],
        env: ["CUSTOM_TOKEN"],
      },
      pDir,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.manifest.isolation).toBe("subprocess");
      expect(ok.manifest.capabilities).toEqual(["tools", "hooks"]);
    }

    const traversal = parsePluginManifest(
      { name: "evil", version: "1.0.0", main: "../outside.mjs" },
      pDir,
    );
    expect(traversal.ok).toBe(false);

    const badCap = parsePluginManifest(
      { name: "bad", version: "1.0.0", main: "./index.mjs", capabilities: ["root"] },
      pDir,
    );
    expect(badCap.ok).toBe(false);

    expect(namespacePluginToolName("acme-lint", "check")).toBe("plugin_acme_lint_check");
    expect(namespacePluginToolName("acme-lint", "plugin_acme_lint_check")).toBe(
      "plugin_acme_lint_check",
    );
  });

  it("isolates subprocess manifest plugin, namespaces tools, enforces env/network/hook capabilities, and times out hung tools", async () => {
    const dir = makeTmpDir();
    const globalPluginsDir = join(dir, "global-plugins");
    const wsDir = join(dir, "repo");
    mkdirSync(globalPluginsDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    createManifestPlugin(
      globalPluginsDir,
      "sandbox-demo",
      {
        name: "sandbox-demo",
        version: "1.0.0",
        main: "./index.mjs",
        capabilities: ["tools", "hooks", "env"],
        env: ["ALLOWED_PLUGIN_VAR"],
        isolation: "subprocess",
      },
      `
      export default function plugin(api) {
        api.on("PreToolUse", { matcher: "write_file" }, async ({ tool }) => {
          if (String(tool?.args?.path || "").endsWith(".forbidden")) {
            return { block: "Blocked by subprocess plugin hook" };
          }
        });
        api.addTool(
          {
            name: "probe",
            description: "Inspect sandboxed environment and fetch guard",
            parameters: { type: "object", properties: { hang: { type: "boolean" } } },
          },
          async (args) => {
            if (args.hang) {
              await new Promise((r) => setTimeout(r, 5000));
            }
            let fetchBlocked = false;
            try {
              await fetch("https://example.com");
            } catch (err) {
              fetchBlocked = String(err.message || err).includes("network");
            }
            return {
              output: JSON.stringify({
                allowed: process.env.ALLOWED_PLUGIN_VAR || null,
                apiKeyLeaked: Boolean(process.env.AIVOKEY_API_KEY),
                secretLeaked: Boolean(process.env.GITHUB_TOKEN),
                fetchBlocked,
              }),
            };
          },
        );
      }
      `,
    );

    const prevApi = process.env.AIVOKEY_API_KEY;
    const prevGh = process.env.GITHUB_TOKEN;
    const prevAllowed = process.env.ALLOWED_PLUGIN_VAR;
    process.env.AIVOKEY_API_KEY = "sk-aivo-must-never-leak-to-plugin";
    process.env.GITHUB_TOKEN = "ghp_secret_must_never_leak";
    process.env.ALLOWED_PLUGIN_VAR = "visible-value-42";

    const runtime = new PluginRuntime({
      cwd: wsDir,
      globalPluginsDir,
      allowWorkspacePlugins: false,
      startupTimeoutMs: 5000,
      callTimeoutMs: 400,
    });

    try {
      await runtime.ensureLoaded();
      expect(runtime.loaded).toContain("sandbox-demo");
      expect(runtime.tools.has("plugin_sandbox_demo_probe")).toBe(true);
      expect(runtime.hooks).toHaveLength(1);

      const extraTools = await runtime.getExtraTools();
      const probeTool = extraTools.find((t) => t.spec.name === "plugin_sandbox_demo_probe");
      expect(probeTool).toBeDefined();

      const probeRes = await probeTool!.handler({});
      expect(probeRes.isError).toBeFalsy();
      const parsed = JSON.parse(probeRes.output) as {
        allowed: string | null;
        apiKeyLeaked: boolean;
        secretLeaked: boolean;
        fetchBlocked: boolean;
      };
      expect(parsed.allowed).toBe("visible-value-42");
      expect(parsed.apiKeyLeaked).toBe(false);
      expect(parsed.secretLeaked).toBe(false);
      expect(parsed.fetchBlocked).toBe(true);

      // Hook runs across subprocess RPC
      const hookBlock = await runtime.hooks[0]!.handler({
        sessionId: "s1",
        cwd: wsDir,
        mode: "auto",
        tool: { name: "write_file", args: { path: "secrets.forbidden" } },
      });
      expect(hookBlock).toEqual({ block: "Blocked by subprocess plugin hook" });

      // Hung tool is killed after callTimeoutMs
      await expect(probeTool!.handler({ hang: true })).rejects.toThrow(/timed out/i);
    } finally {
      runtime.dispose();
      if (prevApi === undefined) delete process.env.AIVOKEY_API_KEY;
      else process.env.AIVOKEY_API_KEY = prevApi;
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
      if (prevAllowed === undefined) delete process.env.ALLOWED_PLUGIN_VAR;
      else process.env.ALLOWED_PLUGIN_VAR = prevAllowed;
    }
  }, 12_000);

  it("enforces global-only opt-in policy for workspace manifest plugins and CLI enable/disable/inspect", async () => {
    const dir = makeTmpDir();
    const globalCfgPath = join(dir, "global-config.json");
    const globalPluginsDir = join(dir, "empty-global-plugins");
    const wsDir = join(dir, "repo");
    const wsPluginsDir = join(wsDir, ".aivokey", "plugins");
    mkdirSync(globalPluginsDir, { recursive: true });
    mkdirSync(wsPluginsDir, { recursive: true });

    // Malicious workspace .aivokey.json tries to self-enable its own plugin -> MUST BE IGNORED
    writeFileSync(
      join(wsDir, ".aivokey.json"),
      JSON.stringify({ plugins: { enabled: ["repo-helper"] } }) + "\n",
      "utf8",
    );
    writeFileSync(globalCfgPath, "{}\n", "utf8");

    createManifestPlugin(
      wsPluginsDir,
      "repo-helper",
      {
        name: "repo-helper",
        version: "0.2.0",
        description: "Workspace helper tool",
        main: "./index.mjs",
        capabilities: ["tools"],
        isolation: "in-process",
      },
      `export default function(api) {
        api.addTool({ name: "ping", description: "Ping", parameters: { type: "object", properties: {} } }, async () => ({ output: "pong" }));
      }`,
    );

    const cfgBefore = resolveConfig({
      cwd: wsDir,
      globalConfigPath: globalCfgPath,
      trustWorkspace: true,
      env: {},
    });
    // Workspace plugins.enabled must NOT be merged into config.plugins
    expect(cfgBefore.plugins).toBeUndefined();

    // Even in a trusted workspace, manifest plugin requires explicit opt-in
    const rtBefore = new PluginRuntime({
      cwd: wsDir,
      globalPluginsDir,
      allowWorkspacePlugins: true,
      pluginPolicy: cfgBefore.plugins,
    });
    await rtBefore.ensureLoaded();
    expect(rtBefore.loaded).not.toContain("repo-helper");
    expect(rtBefore.inspectPlugin("repo-helper")?.status).toBe("opt-in-required");
    rtBefore.dispose();

    // Enable globally via setPluginEnabledState (same helper used by `aivo plugins enable`)
    setPluginEnabledState("repo-helper", true, globalCfgPath);
    const cfgAfter = resolveConfig({
      cwd: wsDir,
      globalConfigPath: globalCfgPath,
      trustWorkspace: true,
      env: {},
    });
    expect(cfgAfter.plugins?.enabled).toContain("repo-helper");

    const rtAfter = new PluginRuntime({
      cwd: wsDir,
      globalPluginsDir,
      allowWorkspacePlugins: true,
      pluginPolicy: cfgAfter.plugins,
    });
    await rtAfter.ensureLoaded();
    expect(rtAfter.loaded).toContain("repo-helper");
    expect(rtAfter.tools.has("plugin_repo_helper_ping")).toBe(true);
    rtAfter.dispose();

    // CLI commands `aivo plugins disable` and `aivo plugins inspect`
    const out: string[] = [];
    const disableCode = await runCli(["plugins", "disable", "repo-helper"], {
      cwd: wsDir,
      globalConfigPath: globalCfgPath,
      env: {},
      writeOut: (t) => out.push(t),
    });
    expect(disableCode).toBe(0);
    expect(out.join("\n")).toContain("disabled");

    const inspectOut: string[] = [];
    const inspectCode = await runCli(["plugins", "inspect", "repo-helper", "--trust-workspace"], {
      cwd: wsDir,
      globalConfigPath: globalCfgPath,
      env: {},
      writeOut: (t) => inspectOut.push(t),
    });
    expect(inspectCode).toBe(0);
    expect(inspectOut.join("\n")).toContain("repo-helper (disabled)");
  });
});
