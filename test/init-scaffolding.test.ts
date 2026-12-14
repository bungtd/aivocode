import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs, runCli } from "../src/cli.js";
import { loadUserConfig } from "../src/config.js";
import {
  detectWorkspaceProfile,
  renderAgentsMarkdown,
  renderProjectConfig,
  runWorkspaceInit,
} from "../src/init.js";
import { PluginRuntime } from "../src/plugins.js";
import {
  CURATED_MCP_PRESETS,
  removeMcpServerConfig,
  scaffoldManifestPlugin,
  upsertMcpServerConfig,
} from "../src/scaffolding.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-v15-init-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace onboarding (`aivo init` & `src/init.ts`)", () => {
  it("detects Node/TS pnpm monorepo, Python, Go, and Rust stacks accurately", () => {
    const nodeDir = makeTmpDir();
    writeFileSync(
      join(nodeDir, "package.json"),
      JSON.stringify({
        name: "acme-studio",
        scripts: { dev: "vite", build: "tsc", test: "vitest run", lint: "eslint ." },
        dependencies: { react: "^19.0.0", hono: "^4.0.0" },
        devDependencies: { typescript: "^5.9.0" },
      }),
      "utf8",
    );
    writeFileSync(join(nodeDir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n", "utf8");
    mkdirSync(join(nodeDir, "src"));

    const nodeProfile = detectWorkspaceProfile(nodeDir);
    expect(nodeProfile.name).toBe("acme-studio");
    expect(nodeProfile.stacks).toContain("node-ts");
    expect(nodeProfile.packageManager).toBe("pnpm");
    expect(nodeProfile.monorepo).toBe(true);

    // pnpm v10 allowBuilds-only pnpm-workspace.yaml should NOT be misclassified as a monorepo
    const singlePnpmDir = makeTmpDir();
    writeFileSync(join(singlePnpmDir, "package.json"), JSON.stringify({ name: "single-pkg" }), "utf8");
    writeFileSync(join(singlePnpmDir, "pnpm-workspace.yaml"), "allowBuilds:\n  esbuild: true\n", "utf8");
    const singlePnpmProfile = detectWorkspaceProfile(singlePnpmDir);
    expect(singlePnpmProfile.packageManager).toBe("pnpm");
    expect(singlePnpmProfile.monorepo).toBe(false);
    expect(nodeProfile.recommendedTeam).toBe("fullstack");
    expect(nodeProfile.commands.build).toBe("pnpm build");
    expect(nodeProfile.commands.test).toBe("pnpm test");
    expect(nodeProfile.keyPaths).toContain("src/");

    const md = renderAgentsMarkdown(nodeProfile);
    expect(md).toContain("# AGENTS.md — acme-studio");
    expect(md).toContain("pnpm test");

    const projCfg = renderProjectConfig(nodeProfile);
    expect(projCfg.apiKey).toBeUndefined();
    expect(projCfg.plugins).toBeUndefined();

    const pyDir = makeTmpDir();
    writeFileSync(join(pyDir, "pyproject.toml"), "[project]\nname='api'\n", "utf8");
    writeFileSync(join(pyDir, "uv.lock"), "", "utf8");
    const pyProfile = detectWorkspaceProfile(pyDir);
    expect(pyProfile.stacks).toContain("python");
    expect(pyProfile.packageManager).toBe("uv");
    expect(pyProfile.recommendedTeam).toBe("backend");
    expect(pyProfile.commands.test).toBe("uv run pytest");

    const goDir = makeTmpDir();
    writeFileSync(join(goDir, "go.mod"), "module example.com/svc\n", "utf8");
    const goProfile = detectWorkspaceProfile(goDir);
    expect(goProfile.stacks).toContain("go");
    expect(goProfile.recommendedLsp).toContain("gopls");

    const rustDir = makeTmpDir();
    writeFileSync(join(rustDir, "Cargo.toml"), "[package]\nname='engine'\n", "utf8");
    const rustProfile = detectWorkspaceProfile(rustDir);
    expect(rustProfile.stacks).toContain("rust");
    expect(rustProfile.recommendedLsp).toContain("rust-analyzer");
  });

  it("supports --dry-run, skips existing files without --force, and overwrites with --force", async () => {
    const dir = makeTmpDir();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo-app" }), "utf8");

    const dry = runWorkspaceInit({ cwd: dir, dryRun: true, withConfig: true });
    expect(dry.actions.map((a) => `${a.file}:${a.status}`)).toEqual([
      "AGENTS.md:would-create",
      ".aivokey.json:would-create",
    ]);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);

    const out: string[] = [];
    const code1 = await runCli(["init", "--with-config", "--json"], {
      cwd: dir,
      globalConfigPath: join(dir, "global.json"),
      env: {},
      writeOut: (t) => out.push(t),
    });
    expect(code1).toBe(0);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(dir, ".aivokey.json"))).toBe(true);

    // Second run without --force skips existing files cleanly
    writeFileSync(join(dir, "AGENTS.md"), "# Custom\n", "utf8");
    const skipped = runWorkspaceInit({ cwd: dir, withConfig: true });
    expect(skipped.actions[0]?.status).toBe("skipped");
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("# Custom\n");

    // With --force overwrites cleanly
    const forced = runWorkspaceInit({ cwd: dir, force: true });
    expect(forced.actions[0]?.status).toBe("overwritten");
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toContain("# AGENTS.md — demo-app");
  });
});

describe("ecosystem scaffolding (`aivo plugins init` & `aivo mcp add/remove/presets`)", () => {
  it("scaffolds a valid subprocess manifest plugin that loads and executes end-to-end", async () => {
    const dir = makeTmpDir();
    const globalPluginsDir = join(dir, "global-plugins");
    const wsDir = join(dir, "repo");
    mkdirSync(wsDir, { recursive: true });

    const created = scaffoldManifestPlugin({
      name: "demo-scaffold",
      cwd: wsDir,
      globalPluginsDir,
      capabilities: ["tools", "hooks"],
    });
    expect(existsSync(created.manifestPath)).toBe(true);
    expect(existsSync(created.entryPath)).toBe(true);

    // Refuses overwrite without --force
    expect(() =>
      scaffoldManifestPlugin({ name: "demo-scaffold", cwd: wsDir, globalPluginsDir }),
    ).toThrow(/already exists/i);

    // Load scaffolded plugin directly in real subprocess runtime!
    const runtime = new PluginRuntime({
      cwd: wsDir,
      globalPluginsDir,
      allowWorkspacePlugins: false,
    });
    try {
      await runtime.ensureLoaded();
      expect(runtime.loaded).toContain("demo-scaffold");
      expect(runtime.tools.has("plugin_demo_scaffold_hello")).toBe(true);
      expect(runtime.hooks).toHaveLength(1);
      const tools = await runtime.getExtraTools();
      const hello = tools.find((t) => t.spec.name === "plugin_demo_scaffold_hello");
      const res = await hello!.handler({ target: "Aivo" });
      expect(res.output).toContain("Hello Aivo from demo-scaffold");
    } finally {
      runtime.dispose();
    }
  });

  it("manages global MCP servers via add/remove/presets and rejects insecure non-loopback HTTP URLs", async () => {
    const dir = makeTmpDir();
    const globalCfgPath = join(dir, "global-config.json");
    writeFileSync(globalCfgPath, "{}\n", "utf8");

    expect(CURATED_MCP_PRESETS.length).toBeGreaterThanOrEqual(4);
    expect(() =>
      upsertMcpServerConfig({
        name: "bad-http",
        url: "http://evil.example.com/mcp",
        globalConfigPath: globalCfgPath,
      }),
    ).toThrow(/insecure/i);

    const parsed = parseCliArgs([
      "mcp",
      "add",
      "docs",
      "--preset",
      "context7",
      "--approval",
      "auto",
    ]);
    expect(parsed.command).toBe("mcp");
    expect(parsed.mcpPreset).toBe("context7");
    expect(parsed.mcpApproval).toBe("auto");

    const addOut: string[] = [];
    const addCode = await runCli(
      ["mcp", "add", "docs", "--preset", "context7", "--approval", "auto"],
      {
        cwd: dir,
        globalConfigPath: globalCfgPath,
        env: {},
        writeOut: (t) => addOut.push(t),
      },
    );
    expect(addCode).toBe(0);

    const saved = loadUserConfig(globalCfgPath);
    expect(saved.mcpServers?.docs?.url).toBe("https://mcp.context7.com/mcp");
    expect(saved.mcpServers?.docs?.approval).toBe("auto");

    const rmOut: string[] = [];
    const rmCode = await runCli(["mcp", "remove", "docs"], {
      cwd: dir,
      globalConfigPath: globalCfgPath,
      env: {},
      writeOut: (t) => rmOut.push(t),
    });
    expect(rmCode).toBe(0);
    expect(removeMcpServerConfig("docs", globalCfgPath)).toBe(false);
    expect(loadUserConfig(globalCfgPath).mcpServers).toBeUndefined();
  });
});
