/**
 * OAuth 2.0 Device Authorization Flow (RFC 8628) client for `aivo login --browser`.
 *
 * Keeps the CLI zero-dependency and works in both local desktop terminals (auto-opening
 * the default browser without a shell) and remote SSH/WSL/headless shells (printing the
 * verification URL and 8-character code cleanly).
 */
import { execFile } from "node:child_process";
import { hostname as osHostname } from "node:os";
import { AIVO_CLIENT_VERSION } from "./client-identity.js";
import { normalizeGatewayOrigin } from "./config.js";

export type BrowserAuthErrorCode =
  | "access_denied"
  | "expired_token"
  | "already_consumed"
  | "aborted"
  | "network_error"
  | "invalid_response";

export class BrowserAuthError extends Error {
  constructor(
    readonly code: BrowserAuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BrowserAuthError";
  }
}

export interface BrowserDevicePromptInfo {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  intervalSec: number;
  openedBrowser: boolean;
}

export interface BrowserDeviceLoginOptions {
  baseUrl: string;
  /** Override the Developer Console origin (defaults to derived origin from `baseUrl`). */
  authOrigin?: string;
  fetchFn?: typeof fetch;
  /** Whether to try opening the default system browser automatically (default: true). */
  openBrowser?: boolean;
  /** Custom browser opener (primarily for tests). */
  openUrlFn?: (url: string) => Promise<boolean>;
  /** Invoked as soon as the device code is issued and browser launch is attempted. */
  onPrompt?: (info: BrowserDevicePromptInfo) => void;
  signal?: AbortSignal;
  scopes?: string[];
  clientName?: string;
  hostname?: string;
  cliVersion?: string;
  /** Test hook to shorten polling delay. */
  pollIntervalOverrideMs?: number;
}

export interface BrowserDeviceLoginResult {
  apiKey: string;
  keyId: string | null;
  scopes: string[];
  gatewayOrigin: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Validates that a verification URL is safe to pass to the OS browser launcher.
 * Allows HTTPS anywhere, and HTTP only on loopback hosts for local development/tests.
 */
export function isAllowedBrowserUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Derives the AivoKey Developer Console origin from the configured gateway API base URL.
 * Maps `https://api.aivokey.dev` -> `https://app.aivokey.dev`, while preserving custom
 * self-hosted or localhost origins untouched.
 */
export function deriveAuthOrigin(baseUrl: string): string {
  const normalized = normalizeGatewayOrigin(baseUrl);
  try {
    const parsed = new URL(normalized);
    if (parsed.hostname.toLowerCase() === "api.aivokey.dev") {
      parsed.hostname = "app.aivokey.dev";
      return parsed.origin;
    }
    return parsed.origin;
  } catch {
    return "https://app.aivokey.dev";
  }
}

/**
 * Opens a validated URL in the user's default browser without invoking a shell.
 * Returns `false` cleanly if launching fails (e.g. headless SSH session).
 */
export function openUrlInBrowser(url: string): Promise<boolean> {
  if (!isAllowedBrowserUrl(url)) {
    return Promise.resolve(false);
  }
  const platform = process.platform;
  let cmd: string;
  let args: string[];
  if (platform === "win32") {
    cmd = "rundll32.exe";
    args = ["url.dll,FileProtocolHandler", url];
  } else if (platform === "darwin") {
    cmd = "open";
    args = [url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }

  return new Promise<boolean>((resolve) => {
    try {
      const child = execFile(
        cmd,
        args,
        { windowsHide: true, timeout: 8_000 },
        (err) => {
          resolve(!err);
        },
      );
      child.unref();
    } catch {
      resolve(false);
    }
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new BrowserAuthError("aborted", "Browser login cancelled."));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new BrowserAuthError("aborted", "Browser login cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function safeJson(res: Response): Promise<Record<string, unknown>> {
  return res
    .json()
    .then((v) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {}))
    .catch(() => ({}));
}

export async function runBrowserDeviceLogin(
  options: BrowserDeviceLoginOptions,
): Promise<BrowserDeviceLoginResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const authOrigin = options.authOrigin
    ? normalizeGatewayOrigin(options.authOrigin)
    : deriveAuthOrigin(options.baseUrl);

  if (!isAllowedBrowserUrl(authOrigin)) {
    throw new BrowserAuthError(
      "invalid_response",
      `Refusing insecure auth origin '${authOrigin}'. Use https:// or localhost.`,
    );
  }

  let startRes: Response;
  try {
    startRes = await fetchFn(`${authOrigin}/api/public/cli-auth/device`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-AivoCode-Version": options.cliVersion ?? AIVO_CLIENT_VERSION,
      },
      body: JSON.stringify({
        clientName: options.clientName ?? "AivoCode CLI",
        hostname: (options.hostname ?? osHostname() ?? "unknown-host").slice(0, 80),
        cliVersion: options.cliVersion ?? AIVO_CLIENT_VERSION,
        ...(options.scopes?.length ? { scopes: options.scopes } : {}),
      }),
      signal: options.signal,
    });
  } catch (err) {
    if (options.signal?.aborted) {
      throw new BrowserAuthError("aborted", "Browser login cancelled.");
    }
    throw new BrowserAuthError(
      "network_error",
      `Could not reach ${authOrigin}/api/public/cli-auth/device: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const startData = await safeJson(startRes);
  if (!startRes.ok) {
    const serverMsg =
      typeof startData.error === "string" ? startData.error : `HTTP ${startRes.status}`;
    throw new BrowserAuthError(
      "network_error",
      `Failed to start browser login (${serverMsg}).`,
    );
  }

  const deviceCode = typeof startData.deviceCode === "string" ? startData.deviceCode : "";
  const userCode = typeof startData.userCode === "string" ? startData.userCode : "";
  const verificationUri =
    typeof startData.verificationUri === "string"
      ? startData.verificationUri
      : `${authOrigin}/console/cli-auth`;
  const verificationUriComplete =
    typeof startData.verificationUriComplete === "string"
      ? startData.verificationUriComplete
      : `${verificationUri}?code=${encodeURIComponent(userCode)}`;
  const expiresIn =
    typeof startData.expiresIn === "number" && startData.expiresIn > 0
      ? startData.expiresIn
      : 600;
  const intervalSec =
    typeof startData.interval === "number" && startData.interval >= 1
      ? startData.interval
      : 3;

  if (!deviceCode || !userCode || !isAllowedBrowserUrl(verificationUriComplete)) {
    throw new BrowserAuthError(
      "invalid_response",
      "Auth server returned an invalid device authorization payload.",
    );
  }

  const opener = options.openUrlFn ?? openUrlInBrowser;
  let openedBrowser = false;
  if (options.openBrowser !== false) {
    openedBrowser = await opener(verificationUriComplete).catch(() => false);
  }

  options.onPrompt?.({
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresIn,
    intervalSec,
    openedBrowser,
  });

  const deadline = Date.now() + expiresIn * 1000;
  let pollDelayMs =
    options.pollIntervalOverrideMs !== undefined
      ? Math.max(5, options.pollIntervalOverrideMs)
      : Math.max(1_000, intervalSec * 1000);
  let consecutiveNetworkErrors = 0;

  while (Date.now() < deadline) {
    await sleepAbortable(pollDelayMs, options.signal);

    let pollRes: Response;
    try {
      pollRes = await fetchFn(`${authOrigin}/api/public/cli-auth/poll`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ deviceCode }),
        signal: options.signal,
      });
      consecutiveNetworkErrors = 0;
    } catch (err) {
      if (options.signal?.aborted) {
        throw new BrowserAuthError("aborted", "Browser login cancelled.");
      }
      consecutiveNetworkErrors++;
      if (consecutiveNetworkErrors >= 3) {
        throw new BrowserAuthError(
          "network_error",
          `Lost connection while waiting for browser approval: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      continue;
    }

    const pollData = await safeJson(pollRes);
    if (pollRes.status === 202 || pollData.status === "authorization_pending") {
      if (
        options.pollIntervalOverrideMs === undefined &&
        typeof pollData.interval === "number" &&
        pollData.interval >= 1
      ) {
        pollDelayMs = Math.max(1_000, pollData.interval * 1000);
      }
      continue;
    }

    if (pollRes.status === 429 || pollData.error === "slow_down") {
      if (options.pollIntervalOverrideMs === undefined) {
        pollDelayMs = Math.min(30_000, pollDelayMs + 2_000);
      }
      continue;
    }

    if (pollRes.status === 403 || pollData.error === "access_denied") {
      throw new BrowserAuthError(
        "access_denied",
        "Authorization was denied in the browser.",
      );
    }

    if (pollData.error === "already_consumed") {
      throw new BrowserAuthError(
        "already_consumed",
        "This login session was already claimed. Run `aivo login --browser` again if needed.",
      );
    }

    if (pollRes.status === 400 || pollRes.status === 410 || pollData.error === "expired_token") {
      throw new BrowserAuthError(
        "expired_token",
        "Login code expired before approval. Run `aivo login --browser` to try again.",
      );
    }

    if (pollRes.ok && pollData.status === "approved" && typeof pollData.apiKey === "string" && pollData.apiKey.trim()) {
      const gatewayOrigin =
        typeof pollData.gatewayOrigin === "string" && pollData.gatewayOrigin.trim()
          ? normalizeGatewayOrigin(pollData.gatewayOrigin)
          : normalizeGatewayOrigin(options.baseUrl);
      const scopes = Array.isArray(pollData.scopes)
        ? pollData.scopes.filter((s): s is string => typeof s === "string")
        : [];
      return {
        apiKey: pollData.apiKey.trim(),
        keyId: typeof pollData.keyId === "string" ? pollData.keyId : null,
        scopes,
        gatewayOrigin,
      };
    }

    if (pollRes.status >= 500) {
      consecutiveNetworkErrors++;
      if (consecutiveNetworkErrors >= 3) {
        throw new BrowserAuthError(
          "network_error",
          `Auth server returned HTTP ${pollRes.status} while polling.`,
        );
      }
      continue;
    }

    throw new BrowserAuthError(
      "invalid_response",
      `Unexpected auth server response (HTTP ${pollRes.status}).`,
    );
  }

  throw new BrowserAuthError(
    "expired_token",
    "Browser login timed out before approval. Run `aivo login --browser` to try again.",
  );
}
