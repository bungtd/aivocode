/**
 * Standalone Markdown and XSS-safe HTML transcript exporters for AivoCode sessions.
 */
import { resolve } from "node:path";
import { formatMicroUsd } from "./aivokey-client.js";
import type { AivoSession } from "./session.js";

export type SessionExportFormat = "md" | "html";

const MAX_TOOL_EXPORT_CHARS = 8_000;

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeFileSegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "") || "session";
}

export function defaultSessionExportPath(
  sessionId: string,
  format: SessionExportFormat,
  cwd: string,
): string {
  const ext = format === "html" ? "html" : "md";
  return resolve(cwd, `${safeFileSegment(sessionId)}.${ext}`);
}

function truncateToolBody(text: string): string {
  if (text.length <= MAX_TOOL_EXPORT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_EXPORT_CHARS)}\n... [truncated ${text.length - MAX_TOOL_EXPORT_CHARS} chars]`;
}

/** Exports an `AivoSession` to a clean, shareable GitHub-Flavored Markdown document. */
export function exportSessionToMarkdown(session: AivoSession): string {
  const cost = formatMicroUsd(BigInt(session.totalCostMicro || "0"));
  const lines: string[] = [
    `# AivoCode Session — \`${session.id}\``,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Model | \`${session.model}\` |`,
    `| Wire | \`${session.wire}\` |`,
    `| Workspace | \`${session.cwd}\` |`,
    `| Created | ${session.createdAt} |`,
    `| Updated | ${session.updatedAt} |`,
    `| Tokens | in=${session.totalInputTokens.toLocaleString("en-US")} · cache=${session.totalCacheReadTokens.toLocaleString("en-US")} · out=${session.totalOutputTokens.toLocaleString("en-US")} |`,
    `| Total Cost | ${cost} |`,
    "",
    "---",
    "",
  ];

  if (session.messages.length === 0) {
    lines.push("_No messages recorded in this session._", "");
    return lines.join("\n");
  }

  for (const msg of session.messages) {
    if (msg.role === "user") {
      lines.push("## User", "", msg.content || "_(empty)_", "");
      if (msg.images && msg.images.length > 0) {
        lines.push(`> Attached ${msg.images.length} image(s).`, "");
      }
      continue;
    }

    if (msg.role === "assistant") {
      lines.push("## Assistant", "");
      if (msg.reasoning && msg.reasoning.trim()) {
        lines.push(
          "<details>",
          "<summary>Reasoning</summary>",
          "",
          "```text",
          msg.reasoning.trim(),
          "```",
          "",
          "</details>",
          "",
        );
      }
      if (msg.content && msg.content.trim()) {
        lines.push(msg.content.trim(), "");
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        lines.push("### Tool Calls", "");
        for (const call of msg.toolCalls) {
          const argText = call.rawArguments || JSON.stringify(call.arguments ?? {}, null, 2);
          lines.push(
            `- **\`${call.name}\`** (\`${call.id}\`)`,
            "",
            "```json",
            truncateToolBody(argText),
            "```",
            "",
          );
        }
      }
      continue;
    }

    if (msg.role === "tool") {
      const label = msg.toolName ? `Tool Result: \`${msg.toolName}\`` : "Tool Result";
      lines.push(
        `### ${label}`,
        "",
        "<details>",
        `<summary>${msg.toolCallId ? `Call ${msg.toolCallId}` : "Output"}</summary>`,
        "",
        "```text",
        truncateToolBody(msg.content || ""),
        "```",
        "",
        "</details>",
        "",
      );
    }
  }

  return lines.join("\n");
}

/**
 * Exports an `AivoSession` to a self-contained, XSS-safe HTML5 report with
 * responsive light/dark styling and zero external network dependencies.
 */
export function exportSessionToHtml(session: AivoSession): string {
  const cost = formatMicroUsd(BigInt(session.totalCostMicro || "0"));
  const blocks: string[] = [];

  for (const msg of session.messages) {
    if (msg.role === "user") {
      const imgNote =
        msg.images && msg.images.length > 0
          ? `<div class="meta-note">Attached ${msg.images.length} image(s)</div>`
          : "";
      blocks.push(
        `<article class="msg msg-user">` +
          `<header class="msg-head">User</header>` +
          `<pre class="msg-body">${escapeHtml(msg.content || "")}</pre>` +
          `${imgNote}</article>`,
      );
      continue;
    }

    if (msg.role === "assistant") {
      const reasoningHtml =
        msg.reasoning && msg.reasoning.trim()
          ? `<details class="collapse"><summary>Reasoning</summary><pre class="code-box">${escapeHtml(msg.reasoning.trim())}</pre></details>`
          : "";
      const bodyHtml =
        msg.content && msg.content.trim()
          ? `<pre class="msg-body">${escapeHtml(msg.content.trim())}</pre>`
          : "";
      const toolCallsHtml =
        msg.toolCalls && msg.toolCalls.length > 0
          ? `<div class="tool-calls">${msg.toolCalls
              .map((tc) => {
                const argText = tc.rawArguments || JSON.stringify(tc.arguments ?? {}, null, 2);
                return (
                  `<details class="collapse"><summary>Tool call: <code>${escapeHtml(tc.name)}</code></summary>` +
                  `<pre class="code-box">${escapeHtml(truncateToolBody(argText))}</pre></details>`
                );
              })
              .join("")}</div>`
          : "";
      blocks.push(
        `<article class="msg msg-assistant">` +
          `<header class="msg-head">Assistant</header>` +
          `${reasoningHtml}${bodyHtml}${toolCallsHtml}</article>`,
      );
      continue;
    }

    if (msg.role === "tool") {
      const nameLabel = msg.toolName ? escapeHtml(msg.toolName) : "tool";
      blocks.push(
        `<article class="msg msg-tool">` +
          `<details class="collapse"><summary>Tool result: <code>${nameLabel}</code></summary>` +
          `<pre class="code-box">${escapeHtml(truncateToolBody(msg.content || ""))}</pre></details></article>`,
      );
    }
  }

  const contentHtml =
    blocks.length > 0
      ? blocks.join("\n")
      : `<p class="empty">No messages recorded in this session.</p>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AivoCode Session ${escapeHtml(session.id)}</title>
<style>
  :root {
    --bg: #0b1020; --card: #121a30; --border: #24304d;
    --text: #e6ecf8; --muted: #93a4c8; --accent: #38bdf8;
    --user-bg: #13253e; --tool-bg: #101726;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f8fafc; --card: #ffffff; --border: #cbd5e1;
      --text: #0f172a; --muted: #475569; --accent: #0284c7;
      --user-bg: #eff6ff; --tool-bg: #f1f5f9;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px 16px;
    font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: var(--bg); color: var(--text); line-height: 1.55;
  }
  main { max-width: 960px; margin: 0 auto; }
  .hero {
    background: var(--card); border: 1px solid var(--border);
    border-radius: 12px; padding: 20px; margin-bottom: 20px;
  }
  .hero h1 { margin: 0 0 12px; font-size: 1.25rem; color: var(--accent); }
  .meta-grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 10px; font-size: 0.875rem;
  }
  .meta-item span { display: block; color: var(--muted); font-size: 0.75rem; }
  .msg {
    background: var(--card); border: 1px solid var(--border);
    border-radius: 10px; padding: 14px 16px; margin-bottom: 12px;
  }
  .msg-user { background: var(--user-bg); border-color: var(--accent); }
  .msg-tool { background: var(--tool-bg); }
  .msg-head { font-weight: 700; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--accent); margin-bottom: 8px; }
  .msg-body, .code-box {
    margin: 0; white-space: pre-wrap; word-break: break-word;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.875rem;
  }
  .code-box {
    margin-top: 8px; padding: 10px; border-radius: 8px;
    background: rgba(0,0,0,0.2); overflow-x: auto;
  }
  .collapse summary { cursor: pointer; color: var(--muted); font-size: 0.85rem; }
  .meta-note, .empty { color: var(--muted); font-size: 0.85rem; margin-top: 8px; }
</style>
</head>
<body>
<main>
  <section class="hero">
    <h1>AivoCode Session · <code>${escapeHtml(session.id)}</code></h1>
    <div class="meta-grid">
      <div class="meta-item"><span>Model</span><code>${escapeHtml(session.model)}</code></div>
      <div class="meta-item"><span>Wire</span><code>${escapeHtml(session.wire)}</code></div>
      <div class="meta-item"><span>Workspace</span><code>${escapeHtml(session.cwd)}</code></div>
      <div class="meta-item"><span>Updated</span>${escapeHtml(session.updatedAt)}</div>
      <div class="meta-item"><span>Tokens</span>in ${session.totalInputTokens.toLocaleString("en-US")} · cache ${session.totalCacheReadTokens.toLocaleString("en-US")} · out ${session.totalOutputTokens.toLocaleString("en-US")}</div>
      <div class="meta-item"><span>Cost</span>${escapeHtml(cost)}</div>
    </div>
  </section>
  ${contentHtml}
</main>
</body>
</html>
`;
}
