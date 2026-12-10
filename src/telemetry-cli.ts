/**
 * CLI helpers for reading and summarizing exported traces.
 */
import { existsSync, readFileSync } from "node:fs";
import type { SpanRecord } from "./telemetry.js";

/** Reads a JSONL trace file, tolerating truncated/corrupt lines. */
export function readTraceFile(path: string): SpanRecord[] | null {
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const spans: SpanRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as SpanRecord;
      if (typeof parsed?.spanId === "string" && typeof parsed?.name === "string") {
        spans.push(parsed);
      }
    } catch {
      // Skip malformed lines; a crash may leave a partial trailing record.
    }
  }
  return spans;
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(2)}s`;
  return `${(ms / 60_000).toFixed(2)}m`;
}

function sanitizeInline(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .trim();
}

/** Renders an indented span tree with duration and status. */
export function formatTraceSummary(spans: SpanRecord[]): string {
  if (spans.length === 0) return "No spans in this trace.";
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const children = new Map<string | null, SpanRecord[]>();
  for (const span of spans) {
    const parent =
      span.parentSpanId && span.parentSpanId !== span.spanId && byId.has(span.parentSpanId)
        ? span.parentSpanId
        : null;
    const list = children.get(parent) ?? [];
    list.push(span);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.startTime - b.startTime);

  const lines: string[] = [];
  const traceId = sanitizeInline(String(spans[0]?.traceId ?? "?"));
  let rootStart = Infinity;
  let rootEnd = -Infinity;
  for (const span of spans) {
    if (Number.isFinite(span.startTime) && span.startTime < rootStart) rootStart = span.startTime;
    const end = span.endTime ?? span.startTime;
    if (Number.isFinite(end) && end > rootEnd) rootEnd = end;
  }
  const totalMs = Number.isFinite(rootStart) && Number.isFinite(rootEnd) ? Math.max(0, rootEnd - rootStart) : 0;
  lines.push(`Trace ${traceId} · ${spans.length} span(s) · ${formatDuration(totalMs)}`);

  const visited = new Set<string>();
  const renderSpan = (span: SpanRecord, depth: number) => {
    if (visited.has(span.spanId) || depth > 64) return;
    visited.add(span.spanId);
    const duration = Math.max(0, (span.endTime ?? span.startTime) - span.startTime);
    const marker = span.status === "error" ? "✗" : span.status === "cancelled" ? "⊘" : "✓";
    const attrsObj =
      span.attributes && typeof span.attributes === "object" && !Array.isArray(span.attributes)
        ? span.attributes
        : {};
    const attributes = Object.entries(attrsObj)
      .filter(([, value]) => value !== "" && value !== undefined && value !== null)
      .slice(0, 4)
      .map(([key, value]) => `${sanitizeInline(key)}=${sanitizeInline(String(value)).slice(0, 40)}`)
      .join(" ");
    lines.push(
      `${"  ".repeat(depth)}${marker} ${sanitizeInline(span.name)} [${sanitizeInline(String(span.kind))}] ${formatDuration(duration)}${attributes ? ` · ${attributes}` : ""}`,
    );
    const kids = children.get(span.spanId) ?? [];
    for (const child of kids) {
      renderSpan(child, depth + 1);
    }
  };

  for (const root of children.get(null) ?? []) {
    renderSpan(root, 0);
  }
  // Render any spans trapped in detached parent cycles so nothing is silently dropped.
  for (const span of spans) {
    if (!visited.has(span.spanId)) {
      renderSpan(span, 0);
    }
  }
  return lines.join("\n");
}
