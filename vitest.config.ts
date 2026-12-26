import { defineConfig } from "vitest/config";
import { availableParallelism } from "node:os";

export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
    // Test files also spawn Git, browsers, shells, MCP servers and plugin workers.
    // On Windows, saturating every core can starve those subprocesses at startup.
    ...(process.platform === "win32"
      ? { minWorkers: 1, maxWorkers: Math.min(3, Math.max(1, availableParallelism() - 1)) }
      : {}),
  },
});
