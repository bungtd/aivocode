import { spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AIVO_CLIENT_VERSION } from "./client-identity.js";
import { defaultGlobalConfigPath } from "./config.js";
import { writeFileAtomic } from "./fs-util.js";

/**
 * In-place update support for AivoCode.
 *
 * The CLI is installed as a global npm package (from the counted tarball URL),
 * so upgrading is the same operation as installing: `npm install -g --force
 * <tarball>`. Users should never have to re-run an installer for a routine
 * release, and they should not be surprised by a silent swap mid-task either —
 * so this module separates the two concerns:
 *
 *  - `checkForUpdate` runs at most once per day and only reports;
 *  - `runUpdate` (the `aivo update` command) performs the install.
 */

/** Where the newest published stable release is advertised. */
export const UPDATE_MANIFEST_URL = "https://aivokey.dev/cli/update.json";

/** One network check per day; the result is cached in `~/.aivokey`. */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** A notice must never make startup feel slow, so the check is short. */
const CHECK_TIMEOUT_MS = 1_500;

/** Maximum allowed tarball size when downloading a CLI update (50 MiB). */
export const MAX_UPDATE_TARBALL_BYTES = 50 * 1024 * 1024;

const DOWNLOAD_TIMEOUT_MS = 60_000;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export interface UpdateManifest {
  /** Semantic version, no leading `v`. */
  version: string;
  /** Direct (counted) tarball URL for that version. */
  downloadUrl: string;
  changelogUrl: string | null;
  publishedAt: string | null;
  /** Lowercase hex SHA-256 checksum of the tarball when advertised by the release server. */
  sha256: string | null;
  /** Expected byte length of the tarball when advertised by the release server. */
  sizeBytes: number | null;
}

export interface UpdateCache {
  /** When the last network check happened (epoch ms). Failures are cached too, so an offline machine does not pay the timeout every start. */
  checkedAt: number;
  /** Newest version seen, or null when the check failed. */
  latest: string | null;
  downloadUrl: string | null;
}

export interface SpawnResult {
  status: number | null;
  error?: Error;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { stdio: "inherit" | "pipe"; shell: boolean },
) => SpawnResult;

/** Compare two semantic versions. Prereleases sort before their release. */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const clean = value.trim().replace(/^v/i, "");
    const dash = clean.indexOf("-");
    const core = dash === -1 ? clean : clean.slice(0, dash);
    const pre = dash === -1 ? "" : clean.slice(dash + 1);
    const parts = core.split(".").map((n) => {
      const parsed = Number.parseInt(n, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    });
    while (parts.length < 3) parts.push(0);
    return { core: parts.slice(0, 3), pre };
  };

  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i]! > right.core[i]! ? 1 : -1;
  }
  if (left.pre === right.pre) return 0;
  // A release outranks any prerelease of the same core version.
  if (left.pre === "") return 1;
  if (right.pre === "") return -1;

  // Semver prerelease identifiers compare numerically when both are numeric.
  const leftIds = left.pre.split(".");
  const rightIds = right.pre.split(".");
  for (let i = 0; i < Math.max(leftIds.length, rightIds.length); i++) {
    const l = leftIds[i];
    const r = rightIds[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const lNum = /^\d+$/.test(l) ? Number(l) : null;
    const rNum = /^\d+$/.test(r) ? Number(r) : null;
    if (lNum !== null && rNum !== null) {
      if (lNum !== rNum) return lNum > rNum ? 1 : -1;
    } else if (lNum !== null) {
      return -1;
    } else if (rNum !== null) {
      return 1;
    } else if (l !== r) {
      return l > r ? 1 : -1;
    }
  }
  return 0;
}

function isSafeUpdateUrl(raw: string): boolean {
  // Reject non-HTTPS (MITM downgrade), embedded credentials, whitespace, control
  // chars, and cmd.exe/POSIX shell metacharacters.
  if (!/^https:\/\//i.test(raw)) return false;
  if (/[\x00-\x1f\x7f\s"'`%<>|;&^!\\]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/** Validate a manifest payload; anything malformed is ignored, never trusted. */
export function parseUpdateManifest(value: unknown): UpdateManifest | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const version = typeof raw.version === "string" ? raw.version.trim().replace(/^v/i, "") : "";
  const downloadUrl = typeof raw.downloadUrl === "string" ? raw.downloadUrl.trim() : "";
  if (!VERSION_RE.test(version) || !isSafeUpdateUrl(downloadUrl)) return null;
  const changelogUrl =
    typeof raw.changelogUrl === "string" && isSafeUpdateUrl(raw.changelogUrl.trim())
      ? raw.changelogUrl.trim()
      : null;
  const publishedAt = typeof raw.publishedAt === "string" ? raw.publishedAt : null;
  const sha256Raw = typeof raw.sha256 === "string" ? raw.sha256.trim() : "";
  const sha256 = SHA256_HEX_RE.test(sha256Raw) ? sha256Raw.toLowerCase() : null;
  const sizeBytes =
    typeof raw.sizeBytes === "number" &&
    Number.isInteger(raw.sizeBytes) &&
    raw.sizeBytes > 0 &&
    raw.sizeBytes <= MAX_UPDATE_TARBALL_BYTES
      ? raw.sizeBytes
      : null;
  return { version, downloadUrl, changelogUrl, publishedAt, sha256, sizeBytes };
}

/**
 * Fetch the published-release manifest. Never throws: a CLI that cannot reach
 * the update host must behave exactly like one that is up to date.
 */
export async function fetchUpdateManifest(
  fetchFn: typeof fetch = fetch,
  manifestUrl: string = UPDATE_MANIFEST_URL,
  timeoutMs: number = CHECK_TIMEOUT_MS,
): Promise<UpdateManifest | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs) as { unref?: () => void };
  timer.unref?.();
  try {
    const res = await fetchFn(manifestUrl, {
      headers: { accept: "application/json", "user-agent": `aivocode/${AIVO_CLIENT_VERSION}` },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return parseUpdateManifest(await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
  }
}

/** `~/.aivokey/update-check.json` (next to the user config). */
export function updateCachePath(globalConfigPath: string = defaultGlobalConfigPath()): string {
  return join(dirname(globalConfigPath), "update-check.json");
}

export function readUpdateCache(path: string): UpdateCache | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (typeof raw.checkedAt !== "number" || !Number.isFinite(raw.checkedAt)) return null;
    const latest =
      typeof raw.latest === "string" && VERSION_RE.test(raw.latest) ? raw.latest : null;
    const downloadUrl = typeof raw.downloadUrl === "string" ? raw.downloadUrl : null;
    return { checkedAt: raw.checkedAt, latest, downloadUrl };
  } catch {
    return null;
  }
}

/** Best-effort cache write: an unwritable HOME must not break the CLI. */
export function writeUpdateCache(path: string, cache: UpdateCache): void {
  try {
    writeFileAtomic(path, JSON.stringify(cache, null, 2) + "\n", 0o600);
  } catch {
    /* ignore */
  }
}

export interface CheckForUpdateOptions {
  currentVersion?: string;
  fetchFn?: typeof fetch;
  cachePath?: string;
  globalConfigPath?: string;
  manifestUrl?: string;
  now?: number;
  intervalMs?: number;
  timeoutMs?: number;
}

export interface UpdateStatus {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  /** True when the answer came from the cache, so no network was used. */
  fromCache: boolean;
}

/**
 * Check for a newer release, at most once per `intervalMs`.
 *
 * A failed check is cached as "no news" so an offline or firewalled machine
 * pays the timeout once a day instead of on every start.
 */
export async function checkForUpdate(options: CheckForUpdateOptions = {}): Promise<UpdateStatus> {
  const current = options.currentVersion ?? AIVO_CLIENT_VERSION;
  const cachePath = options.cachePath ?? updateCachePath(options.globalConfigPath);
  const now = options.now ?? Date.now();
  const interval = options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS;
  const cached = readUpdateCache(cachePath);

  if (cached && now - cached.checkedAt >= 0 && now - cached.checkedAt < interval) {
    return {
      current,
      latest: cached.latest,
      updateAvailable: cached.latest !== null && compareVersions(cached.latest, current) > 0,
      fromCache: true,
    };
  }

  const manifest = await fetchUpdateManifest(
    options.fetchFn ?? fetch,
    options.manifestUrl ?? UPDATE_MANIFEST_URL,
    options.timeoutMs ?? CHECK_TIMEOUT_MS,
  );
  const next: UpdateCache = {
    checkedAt: now,
    latest: manifest?.version ?? null,
    downloadUrl: manifest?.downloadUrl ?? null,
  };
  writeUpdateCache(cachePath, next);

  return {
    current,
    latest: next.latest,
    updateAvailable: next.latest !== null && compareVersions(next.latest, current) > 0,
    fromCache: false,
  };
}

/** The one-line notice shown at startup (null when there is nothing to say). */
export function formatUpdateNotice(status: UpdateStatus): string | null {
  if (!status.updateAvailable || status.latest === null) return null;
  return `AivoCode v${status.latest} is available (you have v${status.current}). Run \`aivo update\` to upgrade.`;
}

/** Manual instructions used when npm cannot be run for us. */
export function manualUpdateInstructions(downloadUrl: string): string {
  return [
    "Update manually instead:",
    `  npm install -g --force ${downloadUrl}`,
    "  Windows (PowerShell): irm https://aivokey.dev/cli/install.ps1 | iex",
    "  macOS / Linux:        curl -fsSL https://aivokey.dev/cli/install.sh | sh",
  ].join("\n");
}

export interface VerifiedTarballResult {
  tempDir: string;
  filePath: string;
  sha256: string;
  sizeBytes: number;
  verified: boolean;
}

/**
 * Downloads the release tarball into a private temporary directory, enforces a
 * strict byte cap, and verifies SHA-256 (and optional byte size) before install.
 */
export async function downloadAndVerifyTarball(
  manifest: UpdateManifest,
  options: {
    fetchFn?: typeof fetch;
    allowUnverified?: boolean;
    maxBytes?: number;
    timeoutMs?: number;
  } = {},
): Promise<VerifiedTarballResult> {
  if (!manifest.sha256 && !options.allowUnverified) {
    throw new Error(
      "Release manifest is missing required SHA-256 checksum (pass --allow-unverified to override).",
    );
  }

  const maxBytes = options.maxBytes ?? MAX_UPDATE_TARBALL_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS,
  ) as { unref?: () => void };
  timer.unref?.();

  let res: Response;
  try {
    res = await (options.fetchFn ?? fetch)(manifest.downloadUrl, {
      headers: { "user-agent": `aivocode/${AIVO_CLIENT_VERSION}` },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
    throw new Error(
      `Failed to download release tarball: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!res.ok) {
    clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
    throw new Error(`Failed to download release tarball (HTTP ${res.status}).`);
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const hash = createHash("sha256");

  try {
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(
              `Release tarball exceeds maximum allowed size (${maxBytes} bytes).`,
            );
          }
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          hash.update(buf);
          chunks.push(buf);
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const ab = await res.arrayBuffer();
      if (ab.byteLength > maxBytes) {
        throw new Error(
          `Release tarball exceeds maximum allowed size (${maxBytes} bytes).`,
        );
      }
      const buf = Buffer.from(ab);
      totalBytes = buf.byteLength;
      hash.update(buf);
      chunks.push(buf);
    }
  } finally {
    clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
  }

  if (totalBytes === 0) {
    throw new Error("Downloaded release tarball is empty.");
  }
  if (manifest.sizeBytes !== null && totalBytes !== manifest.sizeBytes) {
    throw new Error(
      `Release tarball size mismatch (expected ${manifest.sizeBytes} bytes, got ${totalBytes} bytes).`,
    );
  }

  const actualSha256 = hash.digest("hex");
  if (manifest.sha256 !== null) {
    const expectedBuf = Buffer.from(manifest.sha256, "hex");
    const actualBuf = Buffer.from(actualSha256, "hex");
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      throw new Error(
        `SHA-256 checksum mismatch for v${manifest.version} (expected ${manifest.sha256}, got ${actualSha256}).`,
      );
    }
  }

  const tempDir = mkdtempSync(join(tmpdir(), "aivo-update-"));
  if (process.platform !== "win32") {
    try {
      chmodSync(tempDir, 0o700);
    } catch {
      /* best effort */
    }
  }
  const filePath = join(tempDir, `aivocode-${manifest.version}.tgz`);
  try {
    writeFileSync(filePath, Buffer.concat(chunks, totalBytes), { mode: 0o600 });
  } catch (err) {
    rmSync(tempDir, { recursive: true, force: true });
    throw err;
  }

  return {
    tempDir,
    filePath,
    sha256: actualSha256,
    sizeBytes: totalBytes,
    verified: manifest.sha256 !== null,
  };
}

export interface RunUpdateOptions {
  /** Only report what is available; never install. */
  checkOnly?: boolean;
  /** Preview manifest version, URL, SHA-256, and size without downloading or installing. */
  dryRun?: boolean;
  /** Opt-in override when a custom release manifest does not include a SHA-256 checksum. */
  allowUnverified?: boolean;
  /** Machine-readable output (`aivo update --json`). */
  json?: boolean;
  currentVersion?: string;
  fetchFn?: typeof fetch;
  manifestUrl?: string;
  cachePath?: string;
  globalConfigPath?: string;
  now?: number;
  writeOut?: (line: string) => void;
  spawn?: SpawnFn;
  platform?: NodeJS.Platform;
}

export interface UpdateOutcome {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  updated: boolean;
  dryRun?: boolean;
  verified?: boolean;
  sha256?: string | null;
  sizeBytes?: number | null;
  error?: string;
}

function buildNpmInstallCommand(
  localTarballPath: string,
  platform: NodeJS.Platform,
): { command: string; args: string[] } {
  if (platform !== "win32") {
    return { command: "npm", args: ["install", "-g", "--force", localTarballPath] };
  }
  // Prefer invoking npm-cli.js directly via the current Node binary on Windows when present
  // (zero cmd.exe invocation and zero Node DEP0190 shell-option warning).
  if (process.platform === "win32") {
    const bundledNpmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(bundledNpmCli)) {
      return {
        command: process.execPath,
        args: [bundledNpmCli, "install", "-g", "--force", localTarballPath],
      };
    }
  }
  const comSpec = process.env.ComSpec || "cmd.exe";
  return {
    command: comSpec,
    args: ["/d", "/c", "npm.cmd", "install", "-g", "--force", localTarballPath],
  };
}

/**
 * Upgrade the global install in place from a SHA-256 verified local tarball.
 */
export async function runUpdate(options: RunUpdateOptions = {}): Promise<{
  code: number;
  outcome: UpdateOutcome;
}> {
  const current = options.currentVersion ?? AIVO_CLIENT_VERSION;
  const out = options.writeOut ?? ((line: string) => process.stdout.write(line + "\n"));
  const fetchFn = options.fetchFn ?? fetch;
  const manifest = await fetchUpdateManifest(
    fetchFn,
    options.manifestUrl ?? UPDATE_MANIFEST_URL,
    8_000,
  );

  if (!manifest) {
    const outcome: UpdateOutcome = {
      current,
      latest: null,
      updateAvailable: false,
      updated: false,
      error: "could not reach the AivoCode release manifest",
    };
    if (options.json) out(JSON.stringify(outcome));
    else
      out(
        "Could not reach the AivoCode release server. Check your connection, or install manually:\n" +
          "  npm install -g --force https://aivokey.dev/cli/download/aivo-latest.tgz",
      );
    return { code: 1, outcome };
  }

  const updateAvailable = compareVersions(manifest.version, current) > 0;
  const outcome: UpdateOutcome = {
    current,
    latest: manifest.version,
    updateAvailable,
    updated: false,
    ...(options.dryRun ? { dryRun: true } : {}),
    sha256: manifest.sha256,
    sizeBytes: manifest.sizeBytes,
  };

  if (options.dryRun) {
    if (options.json) {
      out(JSON.stringify(outcome));
    } else if (!updateAvailable) {
      out(`Dry run: AivoCode v${current} is already up to date (latest is v${manifest.version}).`);
    } else {
      out(`Dry run: would update AivoCode v${current} → v${manifest.version}`);
      out(`  Download URL : ${manifest.downloadUrl}`);
      out(
        `  SHA-256      : ${manifest.sha256 ?? "(missing — requires --allow-unverified)"}`,
      );
      if (manifest.sizeBytes !== null) {
        out(`  Size         : ${(manifest.sizeBytes / 1024).toFixed(1)} KB (${manifest.sizeBytes} bytes)`);
      }
      if (manifest.changelogUrl) out(`  Release notes: ${manifest.changelogUrl}`);
    }
    return { code: 0, outcome };
  }

  if (options.json) {
    if (options.checkOnly || !updateAvailable) {
      out(JSON.stringify(outcome));
      return { code: 0, outcome };
    }
  } else if (!updateAvailable) {
    out(`AivoCode v${current} is up to date (latest is v${manifest.version}).`);
    return { code: 0, outcome };
  } else if (options.checkOnly) {
    out(`AivoCode v${manifest.version} is available (you have v${current}). Run \`aivo update\`.`);
    return { code: 0, outcome };
  }

  if (!options.json) out(`Downloading and verifying AivoCode v${current} → v${manifest.version}…`);

  let downloaded: VerifiedTarballResult;
  try {
    downloaded = await downloadAndVerifyTarball(manifest, {
      fetchFn,
      allowUnverified: options.allowUnverified,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    outcome.error = reason;
    outcome.verified = false;
    if (options.json) out(JSON.stringify(outcome));
    else {
      out(`Update aborted: ${reason}`);
    }
    return { code: 1, outcome };
  }

  outcome.verified = downloaded.verified;
  outcome.sha256 = downloaded.sha256;
  outcome.sizeBytes = downloaded.sizeBytes;

  if (!options.json) {
    out(
      downloaded.verified
        ? `Verified SHA-256 (${downloaded.sha256.slice(0, 12)}…, ${(downloaded.sizeBytes / 1024).toFixed(1)} KB). Installing…`
        : `Warning: installing unverified tarball (${(downloaded.sizeBytes / 1024).toFixed(1)} KB)…`,
    );
  }

  const spawn: SpawnFn =
    options.spawn ??
    ((command, args, spawnOptions) => spawnSync(command, args, spawnOptions) as SpawnResult);
  const targetPlatform = options.platform ?? process.platform;
  const { command, args } = buildNpmInstallCommand(downloaded.filePath, targetPlatform);

  let result: SpawnResult;
  try {
    try {
      result = spawn(command, args, {
        stdio: options.json ? "pipe" : "inherit",
        shell: false,
      });
    } catch (err) {
      result = { status: null, error: err instanceof Error ? err : new Error(String(err)) };
    }
  } finally {
    try {
      rmSync(downloaded.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best effort temp cleanup */
    }
  }

  if (result.error || result.status !== 0) {
    const reason = result.error ? result.error.message : `npm exited with code ${result.status}`;
    outcome.error = reason;
    if (options.json) out(JSON.stringify(outcome));
    else {
      out(`Update failed: ${reason}`);
      out(manualUpdateInstructions(manifest.downloadUrl));
    }
    return { code: 1, outcome };
  }

  writeUpdateCache(options.cachePath ?? updateCachePath(options.globalConfigPath), {
    checkedAt: options.now ?? Date.now(),
    latest: manifest.version,
    downloadUrl: manifest.downloadUrl,
  });
  outcome.updated = true;
  if (options.json) out(JSON.stringify(outcome));
  else {
    out(`Updated AivoCode to v${manifest.version}. Restart \`aivo\` to use it.`);
    if (manifest.changelogUrl) out(`Release notes: ${manifest.changelogUrl}`);
  }
  return { code: 0, outcome };
}