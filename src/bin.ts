#!/usr/bin/env node
import { AIVO_CLIENT_VERSION } from "./client-identity.js";

// Informational commands do not need the agent, UI, browser, plugins or network.
const arg = process.argv.length === 3 ? process.argv[2] : undefined;
if (arg === "--version" || arg === "-v" || arg === "version") {
  process.stdout.write(`aivocode ${AIVO_CLIENT_VERSION}\n`);
} else if (arg === "--help" || arg === "-h" || arg === "help") {
  const { formatCliHelp } = await import("./cli/help.js");
  process.stdout.write(formatCliHelp() + "\n");
} else {
  await import("./cli-entry.js");
}
