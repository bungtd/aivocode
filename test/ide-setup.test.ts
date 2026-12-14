import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCli } from "../src/cli.js";
import {
  inspectIdeIntegrations,
  resolveIdeConfigPath,
  setupIdeIntegration,
  stripJsonCommentsAndTrailingCommas,
} from "../src/ide-setup.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivo-v16-ide-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  }
});

describe("IDE Auto-Configurator (`aivo ide setup` & `aivo ide status`)", () => {
  it("strips JSONC comments and trailing commas without corrupting URL string literals", () => {
    const raw = [
      "{",
      "  // Zed user settings",
      '  "homepage": "https://aivokey.dev/docs /* keep */",',
      "  /* multi-line",
      "     comment */",
      '  "theme": "One Dark",',
      "}",
    ].join("\n");
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as Record<string, string>;
    expect(parsed.homepage).toBe("https://aivokey.dev/docs /* keep */");
    expect(parsed.theme).toBe("One Dark");
  });

  it("supports --dry-run, creates timestamped .bak backups, preserves settings, and stays secret-free", () => {
    const home = makeTmpDir();
    const cwd = makeTmpDir();
    const env = { APPDATA: join(home, "AppData", "Roaming"), XDG_CONFIG_HOME: join(home, ".config") };

    // Pre-populate Zed JSONC settings with existing keys + comments
    const zedPath = resolveIdeConfigPath("zed", { homeDir: home, env }).path;
    mkdirSync(dirname(zedPath), { recursive: true });
    writeFileSync(
      zedPath,
      '// existing settings\n{\n  "ui_font_size": 15,\n  "docs_url": "https://zed.dev",\n}\n',
      "utf8",
    );

    const preview = setupIdeIntegration("zed", { homeDir: home, env, dryRun: true });
    expect(preview.status).toBe("would-update");
    expect(preview.backupPath).toBeUndefined();
    expect(preview.content).toContain('"AivoCode"');
    expect(preview.content).not.toContain("AIVOKEY_API_KEY");
    expect(preview.content).not.toContain("sk-");

    // Apply for real -> creates backup and writes merged JSON
    const applied = setupIdeIntegration("zed", { homeDir: home, env });
    expect(applied.status).toBe("updated");
    expect(applied.backupPath && existsSync(applied.backupPath)).toBe(true);
    const written = JSON.parse(readFileSync(zedPath, "utf8")) as {
      ui_font_size: number;
      docs_url: string;
      agent_servers: { AivoCode: { command: string; args: string[] } };
    };
    expect(written.ui_font_size).toBe(15);
    expect(written.docs_url).toBe("https://zed.dev");
    expect(written.agent_servers.AivoCode).toEqual({ command: "aivo", args: ["acp"] });

    // Re-running is idempotent
    const second = setupIdeIntegration("zed", { homeDir: home, env });
    expect(second.status).toBe("unchanged");

    // Workspace-scoped VS Code & Cursor + global JetBrains
    const vs = setupIdeIntegration("vscode", { cwd, workspace: true, homeDir: home, env });
    expect(vs.status).toBe("created");
    expect(vs.path).toBe(join(cwd, ".vscode", "settings.json"));

    const cur = setupIdeIntegration("cursor", { cwd, workspace: true, homeDir: home, env });
    expect(cur.status).toBe("created");
    expect(cur.path).toBe(join(cwd, ".cursor", "settings.json"));

    const jb = setupIdeIntegration("jetbrains", { homeDir: home, env });
    expect(jb.status).toBe("created");
    expect(jb.path).toBe(join(home, ".jetbrains", "acp.json"));

    const status = inspectIdeIntegrations({ cwd, workspace: true, homeDir: home, env });
    expect(status.every((s) => s.configured)).toBe(true);
  });

  it("handles `aivo ide status --json` and `aivo ide setup zed --dry-run --json` via CLI", async () => {
    const home = makeTmpDir();
    const cwd = makeTmpDir();
    const out1: string[] = [];
    const code1 = await runCli(["ide", "setup", "zed", "--dry-run", "--json"], {
      cwd,
      homeDir: home,
      globalConfigPath: join(home, "global.json"),
      env: { APPDATA: join(home, "AppData"), XDG_CONFIG_HOME: join(home, ".config") },
      writeOut: (t) => out1.push(t),
    });
    expect(code1).toBe(0);
    const setupRes = JSON.parse(out1.join("\n")) as { ide: string; status: string };
    expect(setupRes.ide).toBe("zed");
    expect(setupRes.status).toBe("would-create");

    const out2: string[] = [];
    const code2 = await runCli(["ide", "status", "--json"], {
      cwd,
      homeDir: home,
      globalConfigPath: join(home, "global.json"),
      env: { APPDATA: join(home, "AppData"), XDG_CONFIG_HOME: join(home, ".config") },
      writeOut: (t) => out2.push(t),
    });
    expect(code2).toBe(0);
    const statusRes = JSON.parse(out2.join("\n")) as { ides: Array<{ ide: string; configured: boolean }> };
    expect(statusRes.ides).toHaveLength(4);
    expect(statusRes.ides.every((i) => !i.configured)).toBe(true);
  });
});
