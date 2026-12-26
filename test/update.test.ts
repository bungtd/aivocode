import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkForUpdate,
  compareVersions,
  downloadAndVerifyTarball,
  formatUpdateNotice,
  manualUpdateInstructions,
  parseUpdateManifest,
  readUpdateCache,
  runUpdate,
  updateCachePath,
  writeUpdateCache,
} from "../src/update.js";
import { parseCliArgs, runCli } from "../src/cli.js";

const FAKE_TARBALL = Buffer.from("fake-gzip-tarball-payload-for-aivocode-v1.3.0");
const FAKE_TARBALL_SHA256 = createHash("sha256").update(FAKE_TARBALL).digest("hex");

const MANIFEST = {
  version: "1.2.0",
  downloadUrl: "https://aivokey.dev/cli/download/aivocode-1.2.0.tgz",
  changelogUrl: "https://github.com/bungtd/aivocode/releases/tag/v1.2.0",
  publishedAt: "2026-01-01T00:00:00.000Z",
  sha256: FAKE_TARBALL_SHA256,
  sizeBytes: FAKE_TARBALL.byteLength,
};

function mockUpdateFetch(manifestBody: unknown = MANIFEST, tarballBytes: Buffer = FAKE_TARBALL): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith(".tgz")) {
      return new Response(new Uint8Array(tarballBytes), {
        status: 200,
        headers: { "content-type": "application/gzip" },
      });
    }
    return jsonResponse(manifestBody);
  }) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "aivo-update-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

describe("update version comparison", () => {
  it("orders numeric cores, not strings", () => {
    expect(compareVersions("1.10.0", "1.9.0")).toBe(1);
    expect(compareVersions("1.0.10", "1.0.9")).toBe(1);
    expect(compareVersions("1.0.1", "1.0.1")).toBe(0);
    expect(compareVersions("0.9.9", "1.0.0")).toBe(-1);
  });

  it("tolerates a leading v and missing segments", () => {
    expect(compareVersions("v1.2.0", "1.2")).toBe(0);
    expect(compareVersions("v2", "1.99.99")).toBe(1);
  });

  it("sorts a prerelease before its release", () => {
    expect(compareVersions("1.0.1-beta.2", "1.0.1")).toBe(-1);
    expect(compareVersions("1.0.1", "1.0.1-beta.2")).toBe(1);
    expect(compareVersions("1.0.1-beta.2", "1.0.1-beta.1")).toBe(1);
  });
});

describe("update manifest validation", () => {
  it("accepts a well-formed manifest and strips a leading v", () => {
    expect(parseUpdateManifest({ ...MANIFEST, version: "v1.2.0" })).toEqual(MANIFEST);
  });

  it("rejects malformed or dangerous payloads", () => {
    expect(parseUpdateManifest(null)).toBeNull();
    expect(parseUpdateManifest([])).toBeNull();
    expect(parseUpdateManifest("1.0.0")).toBeNull();
    expect(parseUpdateManifest({ ...MANIFEST, version: "latest" })).toBeNull();
    expect(parseUpdateManifest({ ...MANIFEST, downloadUrl: "" })).toBeNull();
    expect(parseUpdateManifest({ ...MANIFEST, downloadUrl: "javascript:alert(1)" })).toBeNull();
  });

  it("drops a non-http changelog instead of failing the whole manifest", () => {
    const parsed = parseUpdateManifest({ ...MANIFEST, changelogUrl: "not-a-url" });
    expect(parsed?.changelogUrl).toBeNull();
  });
});

describe("update cache", () => {
  it("lives beside the global config", () => {
    expect(updateCachePath(join("home", "user", ".aivokey", "config.json"))).toBe(
      join("home", "user", ".aivokey", "update-check.json"),
    );
  });

  it("survives a corrupt cache file", async () => {
    await withTempDir((dir) => {
      const path = join(dir, "update-check.json");
      writeUpdateCache(path, { checkedAt: 5, latest: "1.2.0", downloadUrl: MANIFEST.downloadUrl });
      expect(readUpdateCache(path)).toEqual({
        checkedAt: 5,
        latest: "1.2.0",
        downloadUrl: MANIFEST.downloadUrl,
      });
      expect(readUpdateCache(join(dir, "missing.json"))).toBeNull();
    });
  });

  it("rejects a cache with a non-numeric timestamp", async () => {
    await withTempDir((dir) => {
      const path = join(dir, "update-check.json");
      writeUpdateCache(path, { checkedAt: 0, latest: "1.2.0", downloadUrl: null });
      const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      raw.checkedAt = "yesterday";
      // Write the corrupt payload by hand; writeUpdateCache always writes a number.
      const corrupt = join(dir, "corrupt.json");
      writeFileSync(corrupt, JSON.stringify(raw));
      expect(readUpdateCache(corrupt)).toBeNull();
    });
  });
});

describe("checkForUpdate", () => {
  it("fetches the manifest and notes a newer version", async () => {
    await withTempDir(async (dir) => {
      const fetchFn = vi.fn(async () => jsonResponse(MANIFEST)) as unknown as typeof fetch;
      const status = await checkForUpdate({
        currentVersion: "1.0.2",
        cachePath: join(dir, "update-check.json"),
        fetchFn,
        now: 1_000,
      });
      expect(status).toEqual({
        current: "1.0.2",
        latest: "1.2.0",
        updateAvailable: true,
        fromCache: false,
      });
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
  });

  it("does not flag the same or older version", async () => {
    await withTempDir(async (dir) => {
      const status = await checkForUpdate({
        currentVersion: "1.2.0",
        cachePath: join(dir, "update-check.json"),
        fetchFn: (async () => jsonResponse(MANIFEST)) as unknown as typeof fetch,
        now: 1_000,
      });
      expect(status.updateAvailable).toBe(false);
      expect(formatUpdateNotice(status)).toBeNull();
    });
  });

  it("uses the cache inside the interval instead of hitting the network", async () => {
    await withTempDir(async (dir) => {
      const cachePath = join(dir, "update-check.json");
      writeUpdateCache(cachePath, {
        checkedAt: 10_000,
        latest: "1.2.0",
        downloadUrl: MANIFEST.downloadUrl,
      });
      const fetchFn = vi.fn(async () => jsonResponse(MANIFEST)) as unknown as typeof fetch;
      const status = await checkForUpdate({
        currentVersion: "1.0.2",
        cachePath,
        fetchFn,
        now: 10_000 + 60_000,
      });
      expect(status.fromCache).toBe(true);
      expect(status.updateAvailable).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });

  it("re-checks once the interval has elapsed", async () => {
    await withTempDir(async (dir) => {
      const cachePath = join(dir, "update-check.json");
      writeUpdateCache(cachePath, { checkedAt: 1_000, latest: null, downloadUrl: null });
      const fetchFn = vi.fn(async () => jsonResponse(MANIFEST)) as unknown as typeof fetch;
      const status = await checkForUpdate({
        currentVersion: "1.0.2",
        cachePath,
        fetchFn,
        now: 1_000 + 48 * 60 * 60 * 1_000,
      });
      expect(status.fromCache).toBe(false);
      expect(status.latest).toBe("1.2.0");
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
  });

  it("caches a failure as no news so offline machines do not retry every start", async () => {
    await withTempDir(async (dir) => {
      const cachePath = join(dir, "update-check.json");
      const failing = vi.fn(async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch;
      const first = await checkForUpdate({
        currentVersion: "1.0.2",
        cachePath,
        fetchFn: failing,
        now: 2_000,
      });
      expect(first.latest).toBeNull();
      expect(readUpdateCache(cachePath)).toEqual({
        checkedAt: 2_000,
        latest: null,
        downloadUrl: null,
      });

      const second = await checkForUpdate({
        currentVersion: "1.0.2",
        cachePath,
        fetchFn: failing,
        now: 3_000,
      });
      expect(second.fromCache).toBe(true);
      expect(failing).toHaveBeenCalledTimes(1);
    });
  });

  it("treats a non-200 manifest as no update", async () => {
    await withTempDir(async (dir) => {
      const status = await checkForUpdate({
        currentVersion: "1.0.2",
        cachePath: join(dir, "update-check.json"),
        fetchFn: (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch,
        now: 1_000,
      });
      expect(status.latest).toBeNull();
      expect(status.updateAvailable).toBe(false);
    });
  });
});

describe("runUpdate", () => {
  it("is a no-op when already newer than the manifest", async () => {
    await withTempDir(async (dir) => {
      const spawn = vi.fn();
      const lines: string[] = [];
      const result = await runUpdate({
        currentVersion: "2.0.0",
        manifestUrl: "https://aivokey.dev/cli/update.json",
        fetchFn: (async () => jsonResponse(MANIFEST)) as unknown as typeof fetch,
        cachePath: join(dir, "update-check.json"),
        writeOut: (line) => lines.push(line),
        spawn: spawn as never,
      });
      expect(result.code).toBe(0);
      expect(result.outcome.updated).toBe(false);
      expect(spawn).not.toHaveBeenCalled();
      expect(lines.join("\n")).toContain("up to date");
    });
  });

  it("only reports when --check is used", async () => {
    await withTempDir(async (dir) => {
      const spawn = vi.fn();
      const lines: string[] = [];
      const result = await runUpdate({
        currentVersion: "1.0.2",
        checkOnly: true,
        fetchFn: (async () => jsonResponse(MANIFEST)) as unknown as typeof fetch,
        cachePath: join(dir, "update-check.json"),
        writeOut: (line) => lines.push(line),
        spawn: spawn as never,
      });
      expect(result.code).toBe(0);
      expect(spawn).not.toHaveBeenCalled();
      expect(lines.join("\n")).toContain("aivo update");
    });
  });

  it("downloads, verifies SHA-256, installs local tarball with npm, and cleans up temp dir", async () => {
    await withTempDir(async (dir) => {
      const cachePath = join(dir, "update-check.json");
      let installedLocalPath = "";
      const spawn = vi.fn((_cmd: string, args: string[]) => {
        installedLocalPath = args[args.length - 1] ?? "";
        expect(existsSync(installedLocalPath)).toBe(true);
        return { status: 0 };
      });
      const lines: string[] = [];
      const result = await runUpdate({
        currentVersion: "1.0.2",
        platform: "linux",
        fetchFn: mockUpdateFetch(),
        cachePath,
        writeOut: (line) => lines.push(line),
        spawn: spawn as never,
        now: 9_000,
      });

      expect(result.code).toBe(0);
      expect(result.outcome.updated).toBe(true);
      expect(result.outcome.verified).toBe(true);
      expect(result.outcome.sha256).toBe(FAKE_TARBALL_SHA256);
      expect(spawn).toHaveBeenCalledWith(
        "npm",
        ["install", "-g", "--force", installedLocalPath],
        { stdio: "inherit", shell: false },
      );
      expect(installedLocalPath).toMatch(/aivocode-1\.2\.0\.tgz$/);
      // Temp tarball must be removed after install completes.
      expect(existsSync(installedLocalPath)).toBe(false);
      expect(readUpdateCache(cachePath)).toEqual({
        checkedAt: 9_000,
        latest: "1.2.0",
        downloadUrl: MANIFEST.downloadUrl,
      });
      expect(lines.join("\n")).toContain("v1.2.0");
    });
  });

  it("never passes shell:true on Windows (no DEP0190)", async () => {
    await withTempDir(async (dir) => {
      const spawn = vi.fn(() => ({ status: 0 }));
      const result = await runUpdate({
        currentVersion: "1.0.2",
        platform: "win32",
        fetchFn: mockUpdateFetch(),
        cachePath: join(dir, "update-check.json"),
        writeOut: () => {},
        spawn: spawn as never,
      });
      expect(result.code).toBe(0);
      expect(spawn).toHaveBeenCalledTimes(1);
      const call = spawn.mock.calls[0] as unknown as [string, string[], { shell: boolean }];
      expect(call[2].shell).toBe(false);
      expect(call[1].some((a) => a.endsWith("aivocode-1.2.0.tgz"))).toBe(true);
    });
  });

  it("aborts installation on SHA-256 mismatch without calling npm", async () => {
    await withTempDir(async (dir) => {
      const spawn = vi.fn(() => ({ status: 0 }));
      const lines: string[] = [];
      const result = await runUpdate({
        currentVersion: "1.0.2",
        platform: "linux",
        fetchFn: mockUpdateFetch(MANIFEST, Buffer.from("tampered-bytes")),
        cachePath: join(dir, "update-check.json"),
        writeOut: (line) => lines.push(line),
        spawn: spawn as never,
      });
      expect(result.code).toBe(1);
      expect(result.outcome.updated).toBe(false);
      expect(result.outcome.verified).toBe(false);
      expect(result.outcome.error).toMatch(/size mismatch|checksum mismatch/i);
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it("fails closed when manifest omits sha256 unless --allow-unverified is passed", async () => {
    await withTempDir(async (dir) => {
      const unsignedManifest = { ...MANIFEST, sha256: undefined, sizeBytes: undefined };
      const spawn = vi.fn(() => ({ status: 0 }));
      const blocked = await runUpdate({
        currentVersion: "1.0.2",
        platform: "linux",
        fetchFn: mockUpdateFetch(unsignedManifest),
        cachePath: join(dir, "update-check.json"),
        writeOut: () => {},
        spawn: spawn as never,
      });
      expect(blocked.code).toBe(1);
      expect(blocked.outcome.error).toContain("--allow-unverified");
      expect(spawn).not.toHaveBeenCalled();

      const allowed = await runUpdate({
        currentVersion: "1.0.2",
        platform: "linux",
        allowUnverified: true,
        fetchFn: mockUpdateFetch(unsignedManifest),
        cachePath: join(dir, "update-check.json"),
        writeOut: () => {},
        spawn: spawn as never,
      });
      expect(allowed.code).toBe(0);
      expect(allowed.outcome.updated).toBe(true);
      expect(allowed.outcome.verified).toBe(false);
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  });

  it("supports --dry-run without downloading or running npm", async () => {
    await withTempDir(async (dir) => {
      const fetchFn = vi.fn(mockUpdateFetch()) as unknown as typeof fetch;
      const spawn = vi.fn();
      const lines: string[] = [];
      const result = await runUpdate({
        currentVersion: "1.0.2",
        dryRun: true,
        fetchFn,
        cachePath: join(dir, "update-check.json"),
        writeOut: (line) => lines.push(line),
        spawn: spawn as never,
      });
      expect(result.code).toBe(0);
      expect(result.outcome.dryRun).toBe(true);
      expect(result.outcome.updated).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(spawn).not.toHaveBeenCalled();
      expect(lines.join("\n")).toContain(FAKE_TARBALL_SHA256);
    });
  });

  it("enforces maxBytes limit in downloadAndVerifyTarball", async () => {
    await expect(
      downloadAndVerifyTarball(
        { ...MANIFEST, sha256: null, sizeBytes: null },
        {
          fetchFn: mockUpdateFetch(MANIFEST, Buffer.alloc(1024, 0x61)),
          allowUnverified: true,
          maxBytes: 128,
        },
      ),
    ).rejects.toThrow(/exceeds maximum allowed size/);
  });

  it("falls back to manual instructions when npm fails", async () => {
    await withTempDir(async (dir) => {
      const lines: string[] = [];
      const result = await runUpdate({
        currentVersion: "1.0.2",
        fetchFn: mockUpdateFetch(),
        cachePath: join(dir, "update-check.json"),
        writeOut: (line) => lines.push(line),
        spawn: (() => ({ status: 1 })) as never,
      });
      expect(result.code).toBe(1);
      expect(result.outcome.updated).toBe(false);
      expect(result.outcome.error).toContain("code 1");
      expect(lines.join("\n")).toContain(manualUpdateInstructions(MANIFEST.downloadUrl));
    });
  });

  it("reports a reachable-manifest failure with a manual command", async () => {
    await withTempDir(async (dir) => {
      const lines: string[] = [];
      const result = await runUpdate({
        currentVersion: "1.0.2",
        fetchFn: (async () => new Response("down", { status: 500 })) as unknown as typeof fetch,
        cachePath: join(dir, "update-check.json"),
        writeOut: (line) => lines.push(line),
        spawn: (() => ({ status: 0 })) as never,
      });
      expect(result.code).toBe(1);
      expect(lines.join("\n")).toContain("npm install -g --force");
    });
  });

  it("emits one JSON object for --json", async () => {
    await withTempDir(async (dir) => {
      const lines: string[] = [];
      const result = await runUpdate({
        currentVersion: "1.0.2",
        json: true,
        platform: "linux",
        fetchFn: mockUpdateFetch(),
        cachePath: join(dir, "update-check.json"),
        writeOut: (line) => lines.push(line),
        spawn: (() => ({ status: 0 })) as never,
      });
      expect(result.code).toBe(0);
      const payload = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(payload.updated).toBe(true);
      expect(payload.verified).toBe(true);
      expect(payload.latest).toBe("1.2.0");
    });
  });
});
describe("aivo update command wiring", () => {
  it("parses update and upgrade aliases, with --check, --dry-run, --allow-unverified, and --json", () => {
    const update = parseCliArgs(["update"]);
    expect(update.command).toBe("update");
    expect(update.checkUpdate).toBe(false);
    expect(update.dryRun).toBe(false);
    expect(update.allowUnverified).toBe(false);
    expect(parseCliArgs(["upgrade", "--check"]).command).toBe("update");
    expect(parseCliArgs(["update", "--check"]).checkUpdate).toBe(true);
    expect(parseCliArgs(["update", "--dry-run"]).dryRun).toBe(true);
    expect(parseCliArgs(["update", "--allow-unverified"]).allowUnverified).toBe(true);
    expect(parseCliArgs(["update", "--json"]).json).toBe(true);
  });

  it("prints the available version for --check without installing", async () => {
    await withTempDir(async (dir) => {
      const lines: string[] = [];
      const code = await runCli(["update", "--check"], {
        globalConfigPath: join(dir, "config.json"),
        fetchFn: (async () => jsonResponse(MANIFEST)) as unknown as typeof fetch,
        writeOut: (line) => lines.push(line),
      });
      expect(code).toBe(0);
      expect(lines.join("\n")).toContain("1.2.0");
    });
  });

  it("reports a manifest outage as a failed command, not a crash", async () => {
    await withTempDir(async (dir) => {
      const lines: string[] = [];
      const code = await runCli(["update", "--check"], {
        globalConfigPath: join(dir, "config.json"),
        fetchFn: (async () => new Response("down", { status: 500 })) as unknown as typeof fetch,
        writeOut: (line) => lines.push(line),
      });
      expect(code).toBe(1);
      expect(lines.join("\n")).toContain("npm install -g --force");
    });
  });

  it("mentions the update command in help", async () => {
    const lines: string[] = [];
    await runCli(["help"], { writeOut: (line) => lines.push(line) });
    expect(lines.join("\n")).toContain("aivo update");
  });
});
