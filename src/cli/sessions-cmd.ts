/**
 * Extracted `aivo sessions` subcommand handler (Stage-3 modularization).
 * Supports listing, full-text search, Markdown/HTML export, and turn-aware forking.
 */
import { resolve } from "node:path";
import { formatMicroUsd } from "../aivokey-client.js";
import { writeFileAtomic } from "../fs-util.js";
import { countUserTurns, SessionStore } from "../session.js";
import {
  defaultSessionExportPath,
  exportSessionToHtml,
  exportSessionToMarkdown,
  type SessionExportFormat,
} from "../session-export.js";
import { c, sanitizeTerminalText } from "../ui/theme.js";

export interface SessionsCommandContext {
  cwd: string;
  prompt: string;
  sessionId?: string;
  json: boolean;
  exportFormat?: SessionExportFormat;
  exportOutPath?: string;
  forkAtTurn?: number;
  sessionsDir?: string;
  writeOut: (text: string) => void;
}

export function runSessionsSubcommand(ctx: SessionsCommandContext): number {
  const sessionStore = new SessionStore(ctx.sessionsDir);
  const tokens = ctx.prompt.trim().split(/\s+/).filter(Boolean);
  const sub = (tokens[0] ?? "").toLowerCase();

  if (sub === "search") {
    const query = tokens.slice(1).join(" ").trim();
    if (!query) {
      ctx.writeOut('Usage: aivo sessions search "<query>" [--json]');
      return 1;
    }
    const hits = sessionStore.searchSessions(query, { limit: 20 });
    if (ctx.json) {
      ctx.writeOut(JSON.stringify({ query, hits }, null, 2));
    } else if (hits.length === 0) {
      ctx.writeOut(`No saved sessions matched '${sanitizeTerminalText(query)}'.`);
    } else {
      for (const h of hits) {
        ctx.writeOut(
          `${c.cyan(sanitizeTerminalText(h.id))}  [${c.emerald(sanitizeTerminalText(h.model))}]  matches=${h.matchCount}  ${c.slate(sanitizeTerminalText(h.snippet))}`,
        );
      }
    }
    return 0;
  }

  if (sub === "fork") {
    const targetId = tokens[1]?.trim() || ctx.sessionId || sessionStore.listSessions(1, ctx.cwd)[0]?.id;
    if (!targetId) {
      ctx.writeOut("No saved sessions found to fork.");
      return 1;
    }
    const source = sessionStore.loadSession(targetId);
    if (!source) {
      ctx.writeOut(`Session '${sanitizeTerminalText(targetId)}' not found.`);
      return 1;
    }
    const upToUserTurn = ctx.forkAtTurn;
    if (upToUserTurn !== undefined && (!Number.isInteger(upToUserTurn) || upToUserTurn < 1)) {
      ctx.writeOut("Invalid --at value: expected a positive integer user turn (e.g. --at 2).");
      return 1;
    }
    const forked = sessionStore.forkSession(source.id, {
      ...(upToUserTurn !== undefined ? { upToUserTurn } : {}),
    });
    if (!forked) {
      ctx.writeOut(`Failed to fork session '${sanitizeTerminalText(targetId)}'.`);
      return 1;
    }
    if (ctx.json) {
      ctx.writeOut(
        JSON.stringify(
          {
            sourceSessionId: source.id,
            sessionId: forked.id,
            messageCount: forked.messages.length,
            userTurns: countUserTurns(forked.messages),
            ...(upToUserTurn !== undefined ? { upToUserTurn } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      ctx.writeOut(
        `${c.emerald("✓")} Forked ${c.cyan(source.id)} → ${c.bold(c.cyan(forked.id))} (${forked.messages.length} messages, ${countUserTurns(forked.messages)} user turn(s)). Resume with: aivo -s ${forked.id}`,
      );
    }
    return 0;
  }

  if (sub === "export") {
    const targetId = tokens[1]?.trim() || ctx.sessionId || sessionStore.listSessions(1, ctx.cwd)[0]?.id;
    if (!targetId) {
      ctx.writeOut("No saved sessions found to export.");
      return 1;
    }
    const session = sessionStore.loadSession(targetId);
    if (!session) {
      ctx.writeOut(`Session '${sanitizeTerminalText(targetId)}' not found.`);
      return 1;
    }
    let format: SessionExportFormat = ctx.exportFormat ?? "md";
    if (!ctx.exportFormat && ctx.exportOutPath) {
      const lowerOut = ctx.exportOutPath.toLowerCase();
      if (lowerOut.endsWith(".html") || lowerOut.endsWith(".htm")) format = "html";
    }
    const rendered =
      format === "html" ? exportSessionToHtml(session) : exportSessionToMarkdown(session);
    if (ctx.exportOutPath === "-") {
      ctx.writeOut(rendered);
      return 0;
    }
    const outFile = ctx.exportOutPath
      ? resolve(ctx.cwd, ctx.exportOutPath)
      : defaultSessionExportPath(session.id, format, ctx.cwd);
    writeFileAtomic(outFile, rendered, 0o644, { privateDir: false });
    if (ctx.json) {
      ctx.writeOut(JSON.stringify({ sessionId: session.id, format, path: outFile }, null, 2));
    } else {
      ctx.writeOut(
        `${c.emerald("✓")} Exported session ${c.cyan(session.id)} as ${format.toUpperCase()} to ${sanitizeTerminalText(outFile)}.`,
      );
    }
    return 0;
  }

  const list = sessionStore.listSessions(15);
  if (list.length === 0) {
    ctx.writeOut("No saved sessions found.");
  } else if (ctx.json) {
    ctx.writeOut(JSON.stringify({ sessions: list, current: ctx.sessionId ?? null }, null, 2));
  } else {
    for (const s of list) {
      ctx.writeOut(
        `${c.cyan(sanitizeTerminalText(s.id))}  [${c.emerald(sanitizeTerminalText(s.model))}]  msgs=${s.messageCount}  cost=${formatMicroUsd(BigInt(s.totalCostMicro || "0"))}  ${c.slate(s.updatedAt)}`,
      );
    }
    ctx.writeOut("");
    ctx.writeOut(
      c.slate(
        "Resume: aivo -c · aivo -s <id> · Fork: aivo sessions fork <id> [--at <turn>] · Search: aivo sessions search <query> · Export: aivo sessions export <id> --format md|html",
      ),
    );
  }
  return 0;
}
