import { createHash } from "node:crypto";
import type { ToolCall } from "./protocol.js";
import type { ToolExecutionResult } from "./tools/specs.js";

type CompletedCall = { tc: ToolCall; execRes: ToolExecutionResult };

/**
 * Bound parallel reads and delegates. Let running work settle on abort or error
 * so a late result cannot mutate the next prompt's session or checkpoint.
 */
export async function runToolBatch(
  calls: readonly ToolCall[],
  concurrency: number,
  signal: AbortSignal | undefined,
  execute: (call: ToolCall) => Promise<ToolExecutionResult>,
): Promise<CompletedCall[]> {
  const results: CompletedCall[] = [];
  let cursor = 0;
  let failure: { error: unknown } | undefined;
  async function worker() {
    while (!failure && !signal?.aborted && cursor < calls.length) {
      const index = cursor++;
      const tc = calls[index]!;
      try {
        const execRes = await execute(tc);
        results[index] = { tc, execRes };
      } catch (error) {
        failure ??= { error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(calls.length, Math.max(1, concurrency)) }, worker));
  if (failure) throw failure.error;
  return results;
}

export class ToolLoopError extends Error {
  readonly code = "tool_loop";
  constructor(names: string) {
    super(`Stopped after three identical failed tool batches (${names}). Inspect the last tool error and change the approach.`);
    this.name = "ToolLoopError";
  }
}

/** Ignore changing call IDs and timings. A success or a different failure resets the streak. */
export class ToolFailureTracker {
  private last = "";
  private repeated = 0;

  observe(results: CompletedCall[]): string | undefined {
    if (!results.length || !results.every((r) => r.execRes.isError)) {
      this.repeated = 0;
      return;
    }
    const digest = createHash("sha256");
    for (const { tc, execRes } of results) {
      digest.update(JSON.stringify([tc.name, tc.arguments, execRes.output]));
    }
    const current = digest.digest("hex");
    this.repeated = current === this.last ? this.repeated + 1 : 1;
    this.last = current;
    const names = results.map((r) => r.tc.name).join(", ");
    if (this.repeated >= 3) throw new ToolLoopError(names);
    if (this.repeated === 2) {
      return `Repeated failure in ${names}. Change your approach or explain the blocker. An identical failure will stop this run.`;
    }
  }
}
