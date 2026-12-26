#!/usr/bin/env node
/**
 * Deterministic black-box CLI regressions. The local HTTP server scripts model
 * replies only. Files, subprocesses, shell checks, exit codes and sessions are real.
 * Pass a different built bin.js to compare the same cases with an older revision.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const bin = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL("../dist/bin.js", import.meta.url));
assert.ok(existsSync(bin), "Build AivoCode first with npm run build");
const root = mkdtempSync(join(tmpdir(), "aivo-eval-"));
const results = [];
const text = (content) => ({ content });
const tool = (name, args) => ({ tool_calls: [{ id: "tool-1", index: 0, function: { name, arguments: JSON.stringify(args) } }] });
const write = (content) => tool("write_file", { path: "result.txt", content });
const patch = (patchText) => tool("apply_patch", { patchText });

async function exercise(name, args, replies, setup, inspect, options = {}) {
  const dir = join(root, name);
  const home = join(dir, "home");
  const cwd = join(dir, "repo");
  const file = (path) => join(cwd, path);
  const read = (path) => readFileSync(file(path), "utf8");
  const sessions = join(home, ".aivokey", "sessions");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(cwd);
  setup?.({ file, sessions, cwd });
  const requests = [];
  const paths = [];
  let startContender;
  let contender;
  const server = createServer(async (req, res) => {
    paths.push(req.url);
    if (req.url === "/v1/models" || req.url === "/v1/key") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        data: [{ id: "eval-tools", supported_parameters: ["tools"] }, { id: "eval-text" }], mode: "payg",
      }));
      return;
    }
    if (req.url === "/v1/messages") {
      for await (const _chunk of req) { /* Drain request */ }
      if (!options.messages) {
        return res.writeHead(503).end('{"error":{"code":"model_service_unavailable"}}');
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const item of options.messages) res.write(`data: ${JSON.stringify(item)}\n\n`);
      return res.end();
    }
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const delta = replies[requests.length - 1];
    if (options.contend && requests.length === 1) contender = await startContender();
    if (!delta) return res.writeHead(400).end('{"error":{"message":"Unexpected extra model call"}}');
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frame = JSON.stringify({
      choices: [{ index: 0, delta }],
      usage: { prompt_tokens: 12, completion_tokens: 5 },
    });
    res.write(`data: ${frame}\n\n`);
    res.end(delta.cut ? "" : "data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const start = performance.now();
  let error;
  try {
    const env = {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmpdir(),
      TEMP: tmpdir(), TMP: tmpdir(), NO_COLOR: "1", CI: "true",
      AIVO_DISABLE_OS_SANDBOX: "1", AIVOKEY_API_KEY: "sk-test-local-only",
      AIVOKEY_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    };
    for (const key of ["SystemRoot", "COMSPEC", "PATHEXT", "WINDIR", "ProgramFiles", "ProgramFiles(x86)"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    startContender = async () => {
      const other = spawn(process.execPath, [bin, "-p", "competing task", ...args], {
        cwd, env, windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
      });
      let output = "";
      other.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
      const [code] = await once(other, "close");
      return { code, output };
    };
    const child = spawn(process.execPath, [bin, ...(options.command ?? ["run", "Implement result"]), ...args], {
      cwd, env, windowsHide: true, timeout: 30_000, stdio: [options.pipe ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (options.pipe) {
      const prompt = Buffer.from(options.pipe);
      const cut = prompt.indexOf("🌏") + 2;
      child.stdin.on("error", () => {});
      child.stdin.write(prompt.subarray(0, cut));
      const timer = setTimeout(() => child.stdin.end(prompt.subarray(cut)), 750);
      child.once("close", () => clearTimeout(timer));
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const [code] = await once(child, "close");
    assert.ok(stdout.trim(), `No CLI output (exit ${code}): ${stderr.slice(-240)}`);
    assert.ok(!stdout.includes("\x1b"), "Unexpected terminal escapes in machine output");
    const lines = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    inspect({ code, lines, last: lines.at(-1), requests, paths, file, read, stderr, contender, sessions });
  } catch (err) {
    error = String(err.message ?? err).slice(0, 350);
  } finally {
    server.close();
    server.closeAllConnections();
  }
  results.push({ name, passed: !error, requests: requests.length, elapsedMs: Math.round(performance.now() - start), error });
}

try {
  await exercise("basic-edit", ["--json"], [write("new"), text("done")], null, ({ code, last, read }) => {
    assert.equal(code, 0);
    assert.equal(read("result.txt"), "new");
    assert.equal(last.steps, 2);
  });
  await exercise("ambiguous-edit", ["--events-json"], [
    patch("*** Update File: a\n@@\n-dup\n+other"), text("done"),
  ], ({ file }) => writeFileSync(file("a"), "dup\ndup\n"), ({ lines, read }) => {
    assert.equal(read("a"), "dup\ndup\n");
    assert.equal(lines.find((e) => e.type === "tool_end").isError, true);
  });
  await exercise("patch-failure", ["--json"], [
    patch("*** Add File: valid\n+content\n*** Add File: blocked/file\n+oops"), text("done"),
  ], ({ file }) => writeFileSync(file("blocked"), "file"), ({ file, requests, code }) => {
    assert.equal(code, 0);
    assert.equal(existsSync(file("valid")), false);
    assert.equal(requests.length, 2);
  });
  await exercise("multi-file-diff", ["--events-json"], [
    patch("*** Add File: a\n+one\n*** Add File: b\n+two"), text("done"),
  ], null, ({ lines, read }) => {
    assert.equal(read("b"), "two\n");
    assert.equal(lines.find((e) => e.type === "tool_end").diffs?.length, 2);
  });
  await exercise("interrupted-stream", ["--json"], [
    { ...write("unexpected"), cut: true }, text("recovered"),
  ], null, ({ file, last, code }) => {
    assert.equal(code, 0);
    assert.equal(last.text, "recovered");
    assert.equal(existsSync(file("result.txt")), false);
  });
  await exercise("schema-budget", ["--events-json", "--max-turns", "1", "--output-schema", '{"type":"object"}'],
    [text("invalid"), text("{}")], null, ({ code, requests, last }) => {
      assert.equal(code, 2);
      assert.equal(last.type, "budget_exceeded");
      assert.equal(requests.length, 1);
    });
  await exercise("jsonl-metrics", ["--events-json", "--metrics-json"], [text("ok")], null, ({ last, code }) => {
    assert.equal(code, 0);
    assert.equal(last.type, "result");
  });
  await exercise("workspace-resume", ["--json", "-c"], [text("ok")], ({ sessions, cwd }) => {
    for (const [id, year, path] of [["local", 2024, cwd], ["other", 2025, join(cwd, "unrelated")]]) {
      const meta = { id, type: "meta", cwd: path, updatedAt: year + "-01-01", model: "deepseek-v4.1-flash", wire: "chat" };
      writeFileSync(join(sessions, id + ".jsonl"), JSON.stringify(meta) + "\n");
    }
  }, ({ last }) => assert.equal(last.sessionId, "local"));
  await exercise("verify-repair", ["--json", "--verify", "node check.cjs"], [
    write("broken"), text("done"), write("fixed"), text("fixed"),
  ], ({ file }) => writeFileSync(file("check.cjs"),
    'if (require("node:fs").readFileSync("result.txt","utf8")!=="fixed"){process.stderr.write("wrong value"); process.exitCode=1}'),
  ({ read, code, requests, last }) => {
    assert.equal(code, 0);
    assert.equal(read("result.txt"), "fixed");
    assert.ok(JSON.stringify(requests[2]).includes("wrong value"));
    assert.equal(last.usage.inputTokens, 48);
    assert.deepEqual(last.verification.map((v) => v.passed), [false, true]);
  });
  await exercise("verify-rejection", ["--events-json", "--verify", "node fail.cjs", "--verify-retries", "0"],
    [text("success")], ({ file }) => writeFileSync(file("fail.cjs"), 'process.stdout.write("PASS");process.exitCode=1'),
    ({ last, code, requests }) => {
      assert.equal(code, 2);
      assert.equal(last.code, "verification_failed");
      assert.equal(requests.length, 1);
    });
  await exercise("offline-diagnostics", ["--offline", "--json"], [], null,
    ({ code, paths, last }) => {
      assert.equal(code, 0);
      assert.equal(last.gateway.authentication, "skipped");
      assert.equal(JSON.stringify(last).includes("sk-test-local-only"), false);
      assert.deepEqual(paths, []);
    }, { command: ["doctor"] });
  await exercise("model-discovery", ["--tools", "--json"], [], null, ({ code, last }) => {
    assert.equal(code, 0);
    assert.deepEqual(last.models.map((m) => m.id), ["eval-tools"]);
  }, { command: ["models"] });
  await exercise("concurrent-resume", ["--json", "-s", "same"], [text("first"), text("second")],
    ({ sessions, cwd }) => {
      const meta = { id: "same", type: "meta", cwd, updatedAt: "2026-01-01", model: "deepseek-v4.1-flash", wire: "chat" };
      writeFileSync(join(sessions, "same.jsonl"), JSON.stringify(meta) + "\n");
    }, ({ code, last, requests, sessions, contender }) => {
      assert.equal(code, 0);
      assert.equal(last.text, "first");
      assert.equal(contender.code, 2);
      assert.equal(JSON.parse(contender.output).code, "session_busy");
      assert.equal(requests.length, 1);
      assert.equal(existsSync(join(sessions, "same.jsonl.lock")), false);
      assert.equal(readFileSync(join(sessions, "same.jsonl"), "utf8").includes("competing task"), false);
    }, { contend: true });
  await exercise("wire-recovery", ["--json", "--wire", "messages", "--fallback-wire", "chat", "--max-turns", "2"],
    [write("verified"), text("ok")], null, ({ code, last, paths, read }) => {
      assert.equal(code, 0);
      assert.equal(read("result.txt"), "verified");
      assert.equal(last.steps, 2);
      assert.deepEqual(paths.filter((p) => p !== "/v1/key" && p !== "/v1/models"),
        ["/v1/messages", "/v1/chat/completions", "/v1/chat/completions"]);
      assert.deepEqual(last.wireFallbacks, [{ model: last.model, from: "messages", to: "chat", status: 503 }]);
    });
  await exercise("late-input-usage", ["--json", "--wire", "messages"], [], null,
    ({ code, last }) => {
      assert.equal(code, 0);
      assert.equal(last.usage.inputTokens, 36);
      assert.equal(last.usage.outputTokens, 5);
    }, { messages: [
      { type: "message_start", message: { usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "AIVO_OK" } },
      { type: "message_delta", usage: { input_tokens: 36, output_tokens: 5 } },
      { type: "message_stop" },
    ] });
  await exercise("partial-answer", ["--events-json", "--fallback-wire", "messages"],
    [{ content: "partial", cut: true }, text("second")], null, ({ code, lines, requests }) => {
      assert.equal(code, 1);
      assert.equal(requests.length, 1);
      assert.equal(lines.filter((l) => l.type === "text").length, 1);
      assert.equal(lines.at(-1).type, "error");
    });
  await exercise("unicode-pipe", ["--json"], [text("ok")], null, ({ code, requests }) => {
    assert.equal(code, 0);
    assert.ok(JSON.stringify(requests[0]).includes("Halo 🌏 dunia"));
  }, { command: [], pipe: "Halo 🌏 dunia" });
  const schema = JSON.stringify({
    $defs: { item: { type: "integer", minimum: 1 } },
    type: "array", items: { $ref: "#/$defs/item" }, uniqueItems: true,
  });
  await exercise("schema-local-ref", ["--json", "--output-schema", schema],
    [text("[0,0]"), text("[1,2]")], null, ({ code, last, requests }) => {
      assert.equal(code, 0);
      assert.deepEqual(last.structuredOutput, [1, 2]);
      assert.equal(requests.length, 2);
    });
  await exercise("invalid-schema", ["--json", "--output-schema", '{"type":"integar"}'], [text("1")], null,
    ({ code, paths, last }) => {
      assert.equal(code, 1);
      assert.equal(last.code, "invalid_schema");
      assert.deepEqual(paths, []);
    });
  await exercise("project-tests", ["--json", "--verify", "node --test price.test.cjs"],
    [text("done"), patch("*** Update File: price.cjs\n@@\n-module.exports = (price, count) => price + count\n+module.exports = (price, count) => price * count"), text("fixed")],
    ({ file }) => {
      writeFileSync(file("price.cjs"), "module.exports = (price, count) => price + count\n");
      writeFileSync(file("price.test.cjs"), [
        'const test = require("node:test")',
        'const assert = require("node:assert/strict")',
        'const total = require("./price.cjs")',
        'test("subtotal", () => { assert.equal(total(21, 2), 42); assert.equal(total(9, 0), 0) })',
      ].join("\n"));
    }, ({ last, code, read, requests }) => {
      assert.equal(code, 0);
      assert.ok(JSON.stringify(requests[1]).includes("subtotal"));
      assert.ok(read("price.cjs").includes("price * count"));
      assert.deepEqual(last.verification.map((v) => v.passed), [false, true]);
    });
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
const passed = results.filter((r) => r.passed).length;
process.stdout.write(JSON.stringify({ node: process.version, platform: process.platform, passed, total: results.length, results }, null, 2) + "\n");
if (passed !== results.length) process.exitCode = 1;
