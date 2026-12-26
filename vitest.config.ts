import { defineConfig } from "vitest/config";
import { availableParallelism } from "node:os";

export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
    // Test files also spawn Git, browsers, shells, MCP servers and plugin workers.
    // Leave capacity for the subprocesses on Windows and macOS CI runners.
    ...(process.platform === "win32" || process.platform === "darwin"
      ? { minWorkers: 1, maxWorkers: Math.min(process.platform === "darwin" ? 2 : 3, Math.max(1, availableParallelism() - 1)) }
      : {}),
  },
});
