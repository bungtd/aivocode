#!/usr/bin/env node
/** Measure listSessions on the same warm files, alternating order if comparing builds. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { SessionStore } from "../dist/session.js";

const compare = process.argv[2] ? await import(pathToFileURL(resolve(process.argv[2])).href) : null;
const dir = mkdtempSync(join(tmpdir(), "aivo-bench-sessions-"));
const sessions = 32;
const trials = 11;
try {
  const store = new SessionStore(dir);
  const readers = [{ name: "current", store, times: [] }];
  if (compare) readers.push({ name: "baseline", store: new compare.SessionStore(dir), times: [] });

  const content = "0123456789abcdef".repeat(65536);
  let bytes = 0;
  for (let i = 0; i < sessions; i++) {
    const session = store.createSession({ model: "test", cwd: dir, wire: "chat" });
    session.messages.push({ role: "user", content: "test " + i }, { role: "assistant", content });
    store.saveSession(session);
    bytes += statSync(join(dir, session.id + ".jsonl")).size;
  }
  const expected = store.listSessions(sessions);
  assert.equal(expected.length, sessions);
  assert.ok(expected.every((entry) => entry.messageCount === 2));
  for (let i = 0; i <= trials; i++) {
    for (const reader of readers) {
      const t0 = performance.now();
      const items = reader.store.listSessions(sessions);
      const ms = performance.now() - t0;
      assert.deepEqual(items, expected);
      if (i) reader.times.push(ms);
    }
    readers.reverse();
  }
  const medianMs = Object.fromEntries(readers.map(({ name, times }) => {
    const sorted = times.sort((a, b) => a - b);
    return [name, Number(sorted[Math.floor(trials / 2)].toFixed(2))];
  }));
  console.log(JSON.stringify({ node: process.version, platform: process.platform, sessions, bytes, trials, medianMs }, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
