import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import type { AivoWire } from "./config.js";
import type { ChatMessage } from "./protocol.js";
import { writeFileAtomic } from "./fs-util.js";

export interface AivoSession {
  id: string;
  createdAt: string;
  updatedAt: string;
  model: string;
  wire: AivoWire;
  cwd: string;
  parentSessionId?: string | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalCostMicro: string;
  messages: ChatMessage[];
}

export function generateSessionId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(5).toString("hex");
  return `ses_${ts}_${rand}`;
}

export function defaultSessionsDir(): string {
  return join(homedir(), ".aivokey", "sessions");
}

function safeNonNegCount(val: unknown): number {
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : 0;
}

function safeCostMicroString(val: unknown): string {
  const str = String(val ?? "0").trim();
  return /^\d+$/.test(str) ? str : "0";
}

function readSessionSummaryFromFile(filePath: string): { firstLine: string; messageCount: number } | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let firstLine = "";
    let foundFirstLine = false;
    let nonEmptyLines = 0;
    let currentLineHasContent = false;
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buf, 0, buf.length, null)) > 0) {
      if (!foundFirstLine) {
        const nlIdx = buf.indexOf(0x0a, 0);
        if (nlIdx !== -1 && nlIdx < bytesRead) {
          firstLine += buf.subarray(0, nlIdx).toString("utf8");
          foundFirstLine = true;
        } else {
          // Guard against corrupt multi-MB first line without newline.
          if (firstLine.length < 64 * 1024) {
            firstLine += buf.subarray(0, bytesRead).toString("utf8");
          }
        }
      }
      for (let i = 0; i < bytesRead; i++) {
        const b = buf[i]!;
        if (b === 0x0a) {
          if (currentLineHasContent) nonEmptyLines++;
          currentLineHasContent = false;
        } else if (b !== 0x0d && b !== 0x20 && b !== 0x09) {
          currentLineHasContent = true;
        }
      }
    }
    if (currentLineHasContent) nonEmptyLines++;
    if (nonEmptyLines === 0) return null;
    return {
      firstLine: firstLine.replace(/\r$/, "").trim(),
      messageCount: Math.max(0, nonEmptyLines - 1),
    };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export interface SessionSearchHit {
  id: string;
  model: string;
  cwd: string;
  updatedAt: string;
  messageCount: number;
  totalCostMicro: string;
  matchCount: number;
  snippet: string;
}

/** Counts user turns in a session transcript. */
export function countUserTurns(messages: readonly ChatMessage[]): number {
  let count = 0;
  for (const m of messages) {
    if (m.role === "user") count++;
  }
  return count;
}

function cloneChatMessage(m: ChatMessage): ChatMessage {
  try {
    return structuredClone(m);
  } catch {
    return { ...m };
  }
}

/**
 * Slices a transcript up through the `upToUserTurn`-th user turn (1-based),
 * preserving the assistant & tool messages that belong to that turn.
 */
export function sliceMessagesToUserTurn(
  messages: readonly ChatMessage[],
  upToUserTurn: number,
): ChatMessage[] {
  const target = Math.trunc(upToUserTurn);
  if (!Number.isFinite(target) || target <= 0) return [];
  let seenUserTurns = 0;
  let cutIndex = messages.length;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === "user") {
      seenUserTurns++;
      if (seenUserTurns > target) {
        cutIndex = i;
        break;
      }
    }
  }
  return messages.slice(0, cutIndex).map(cloneChatMessage);
}

/**
 * Drops the last `dropUserTurns` user turns (along with their assistant/tool responses).
 */
export function truncateMessagesByUserTurns(
  messages: readonly ChatMessage[],
  dropUserTurns: number,
): { kept: ChatMessage[]; droppedCount: number; droppedTurns: number } {
  const totalTurns = countUserTurns(messages);
  const drop = Math.max(0, Math.min(Math.trunc(dropUserTurns), totalTurns));
  if (drop === 0) {
    return { kept: messages.map(cloneChatMessage), droppedCount: 0, droppedTurns: 0 };
  }
  const keepTurns = totalTurns - drop;
  const kept = keepTurns <= 0 ? [] : sliceMessagesToUserTurn(messages, keepTurns);
  return {
    kept,
    droppedCount: Math.max(0, messages.length - kept.length),
    droppedTurns: drop,
  };
}

export class SessionStore {
  readonly dir: string;

  constructor(dir: string = defaultSessionsDir()) {
    this.dir = dir;
  }

  createSession(init: {
    model: string;
    wire: AivoWire;
    cwd: string;
    parentSessionId?: string | null;
  }): AivoSession {
    const now = new Date().toISOString();
    return {
      id: generateSessionId(),
      createdAt: now,
      updatedAt: now,
      model: init.model,
      wire: init.wire,
      cwd: init.cwd,
      parentSessionId: init.parentSessionId ?? null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      totalCostMicro: "0",
      messages: [],
    };
  }

  private filePath(id: string): string {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeId) {
      throw new Error(`Invalid session ID: ${JSON.stringify(id)}`);
    }
    return join(this.dir, `${safeId}.jsonl`);
  }

  saveSession(session: AivoSession): void {
    session.updatedAt = new Date().toISOString();
    const { messages, ...meta } = session;
    const lines = [
      JSON.stringify({ type: "meta", ...meta }),
      ...messages.map((m) => JSON.stringify({ type: "message", message: m })),
    ];
    writeFileAtomic(this.filePath(session.id), lines.join("\n") + "\n", 0o600);
  }

  loadSession(id: string): AivoSession | null {
    let path: string;
    try {
      path = this.filePath(id);
    } catch {
      return null;
    }
    if (!existsSync(path)) return null;
    try {
      const lines = readFileSync(path, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      if (lines.length === 0) return null;

      // Tolerate a truncated/corrupt metadata line instead of discarding the whole session.
      let meta: Record<string, unknown> = {};
      try {
        meta = JSON.parse(lines[0]!) as Record<string, unknown>;
      } catch {
        meta = {};
      }

      const messages: ChatMessage[] = [];
      for (let i = 1; i < lines.length; i++) {
        try {
          const row = JSON.parse(lines[i]!) as { type?: string; message?: ChatMessage };
          if (row.type === "message" && row.message) {
            messages.push(row.message);
          }
        } catch {
          // Skip a single corrupt message line; keep the rest of the session usable.
        }
      }
      return {
        id: String(meta.id ?? id),
        createdAt: String(meta.createdAt ?? new Date().toISOString()),
        updatedAt: String(meta.updatedAt ?? new Date().toISOString()),
        model: String(meta.model ?? "deepseek-v4.1-flash"),
        wire: (meta.wire === "messages" || meta.wire === "responses" ? meta.wire : "chat") as AivoWire,
        cwd: String(meta.cwd ?? process.cwd()),
        parentSessionId: typeof meta.parentSessionId === "string" ? meta.parentSessionId : null,
        totalInputTokens: safeNonNegCount(meta.totalInputTokens),
        totalOutputTokens: safeNonNegCount(meta.totalOutputTokens),
        totalCacheReadTokens: safeNonNegCount(meta.totalCacheReadTokens),
        totalCacheWriteTokens: safeNonNegCount(meta.totalCacheWriteTokens),
        totalCostMicro: safeCostMicroString(meta.totalCostMicro),
        messages,
      };
    } catch {
      return null;
    }
  }

  forkSession(
    sourceId: string,
    options: { upToUserTurn?: number } = {},
  ): AivoSession | null {
    const source = this.loadSession(sourceId);
    if (!source) return null;
    const forked = this.createSession({
      model: source.model,
      wire: source.wire,
      cwd: source.cwd,
      parentSessionId: source.id,
    });
    if (typeof options.upToUserTurn === "number" && Number.isFinite(options.upToUserTurn)) {
      forked.messages = sliceMessagesToUserTurn(source.messages, options.upToUserTurn);
    } else {
      forked.messages = source.messages.map(cloneChatMessage);
    }
    this.saveSession(forked);
    return forked;
  }

  /** Removes a saved session file. Returns false when it did not exist. */
  deleteSession(id: string): boolean {
    let path: string;
    try {
      path = this.filePath(id);
    } catch {
      return false;
    }
    if (!existsSync(path)) return false;
    try {
      rmSync(path, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  listSessions(limit: number = 25): Array<Omit<AivoSession, "messages"> & { messageCount: number }> {
    if (!existsSync(this.dir)) return [];
    const files = readdirSync(this.dir).filter((f) => f.endsWith(".jsonl"));
    const items: Array<Omit<AivoSession, "messages"> & { messageCount: number }> = [];
    for (const f of files) {
      const id = f.replace(/\.jsonl$/, "");
      try {
        const summary = readSessionSummaryFromFile(join(this.dir, f));
        if (!summary) continue;
        let meta: Record<string, unknown> = {};
        try {
          meta = JSON.parse(summary.firstLine) as Record<string, unknown>;
        } catch {
          meta = {};
        }
        items.push({
          id: String(meta.id ?? id),
          createdAt: String(meta.createdAt ?? ""),
          updatedAt: String(meta.updatedAt ?? ""),
          model: String(meta.model ?? "deepseek-v4.1-flash"),
          wire: (meta.wire === "messages" || meta.wire === "responses"
            ? meta.wire
            : "chat") as AivoWire,
          cwd: String(meta.cwd ?? process.cwd()),
          parentSessionId:
            typeof meta.parentSessionId === "string" ? meta.parentSessionId : null,
          totalInputTokens: safeNonNegCount(meta.totalInputTokens),
          totalOutputTokens: safeNonNegCount(meta.totalOutputTokens),
          totalCacheReadTokens: safeNonNegCount(meta.totalCacheReadTokens),
          totalCacheWriteTokens: safeNonNegCount(meta.totalCacheWriteTokens),
          totalCostMicro: safeCostMicroString(meta.totalCostMicro),
          messageCount: summary.messageCount,
        });
      } catch {
        // Skip unreadable/corrupt session files.
      }
    }
    return items
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  /**
   * Full-text search across saved session transcripts (user/assistant/tool messages,
   * reasoning blocks, tool call names, session ID, and model ID).
   */
  searchSessions(
    query: string,
    options: { limit?: number; cwd?: string } = {},
  ): SessionSearchHit[] {
    const clean = query.trim().toLowerCase();
    if (!clean || !existsSync(this.dir)) return [];
    const limit = Math.max(1, options.limit ?? 15);
    const terms = clean.split(/\s+/).filter(Boolean);
    const filterCwd = options.cwd ? options.cwd.toLowerCase() : null;
    const files = readdirSync(this.dir).filter((f) => f.endsWith(".jsonl"));
    const hits: SessionSearchHit[] = [];

    for (const f of files) {
      const id = f.replace(/\.jsonl$/, "");
      const session = this.loadSession(id);
      if (!session) continue;
      if (filterCwd && session.cwd.toLowerCase() !== filterCwd) continue;

      let matchCount = 0;
      let snippet = "";

      const scanText = (raw: string) => {
        if (!raw) return;
        const lower = raw.toLowerCase();
        for (const term of terms) {
          let pos = lower.indexOf(term);
          while (pos !== -1) {
            matchCount++;
            if (!snippet) {
              const start = Math.max(0, pos - 40);
              const end = Math.min(raw.length, pos + term.length + 80);
              snippet =
                (start > 0 ? "…" : "") +
                raw.slice(start, end).replace(/\s+/g, " ").trim() +
                (end < raw.length ? "…" : "");
            }
            pos = lower.indexOf(term, pos + term.length);
          }
        }
      };

      scanText(session.id);
      scanText(session.model);
      for (const msg of session.messages) {
        if (typeof msg.content === "string") scanText(msg.content);
        if (typeof msg.reasoning === "string") scanText(msg.reasoning);
        if (msg.toolCalls) {
          for (const call of msg.toolCalls) {
            scanText(call.name);
            scanText(call.rawArguments || JSON.stringify(call.arguments ?? {}));
          }
        }
      }

      if (matchCount > 0) {
        hits.push({
          id: session.id,
          model: session.model,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          messageCount: session.messages.length,
          totalCostMicro: session.totalCostMicro,
          matchCount,
          snippet: snippet || `${session.model} (${session.messages.length} msgs)`,
        });
      }
    }

    hits.sort(
      (a, b) => b.matchCount - a.matchCount || b.updatedAt.localeCompare(a.updatedAt),
    );
    return hits.slice(0, limit);
  }
}
