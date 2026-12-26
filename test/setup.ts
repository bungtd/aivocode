import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Keep sessions, checkpoints, config and credentials independent of the developer's account.
const home = mkdtempSync(join(tmpdir(), "aivo-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
if (process.platform === "win32") {
  mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  mkdirSync(join(home, "AppData", "Roaming"), { recursive: true });
}
for (const key of Object.keys(process.env)) {
  if (/^(AIVO|AIVOKEY)_/.test(key) && key !== "AIVO_BROWSER_PATH") delete process.env[key];
}
afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

// Tests exercise sandbox policy and wrappers without creating real AppContainer
// profiles, copying the Node toolchain, or editing ACLs in parallel workers.
process.env.AIVO_DISABLE_OS_SANDBOX = "1";
