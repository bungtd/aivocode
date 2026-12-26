import { relative } from "node:path";
import type { AivoAgent } from "./agent.js";
import { truncateMessagesByUserTurns } from "./session.js";
import { c, sanitizeTerminalText } from "./ui/theme.js";
import { renderUnifiedDiff } from "./ui/markdown.js";

type RestoreCommand = "/undo" | "/redo" | "/rewind";

export function restoreSession(agent: AivoAgent, command: RestoreCommand, args: string): string {
  let release: (() => void) | undefined;
  try {
    release = agent.sessionStore.acquireSession(agent.session);
    return restore(agent, command, args);
  } catch (error) {
    return c.rose(sanitizeTerminalText(error instanceof Error ? error.message : String(error)));
  } finally {
    release?.();
  }
}

function restore(agent: AivoAgent, cmd: RestoreCommand, args: string): string {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const flags = new Set(tokens.filter((t) => t.startsWith("--")));
  const positional = tokens.filter((t) => !t.startsWith("--"));
  const rewind = cmd === "/rewind";
  const redo = cmd === "/redo";
  const filesOnly = !rewind || flags.has("--files-only");
  const messagesOnly = flags.has("--messages-only");
  const diff = flags.has("--diff");
  const dry = flags.has("--dry-run") || diff;
  const force = flags.has("--force");
  const valid = ["--dry-run", "--diff", "--force", ...(rewind ? ["--files-only", "--messages-only"] : [])];
  if (positional.length > (rewind ? 1 : 0) || [...flags].some((f) => !valid.includes(f))) {
    throw new Error(`Usage: ${cmd}${rewind ? " <n|turnId> [--files-only|--messages-only]" : ""} [--dry-run|--diff] [--force]`);
  }
  if (filesOnly && messagesOnly) throw new Error("Cannot combine --files-only and --messages-only.");
  const cp = agent.checkpoints;
  const turns = cp.listTurns();
  const prompts = agent.session.messages.filter((m) => m.role === "user" && !m.synthetic);
  const token = rewind ? positional[0] : "1";
  if (!token) {
    return [
      c.bold("Session Time-Travel (/rewind)"),
      `  User turns in session: ${prompts.length}`,
      `  Undoable checkpoints: ${turns.length}`,
      ...turns.slice(-8).reverse().map((t) => `  ${sanitizeTerminalText(t.turnId)} (${t.fileCount} files)`),
      c.slate("Usage: /rewind <n|turnId> [--files-only|--messages-only] [--dry-run|--diff] [--force]"),
    ].join("\n");
  }
  const numeric = /^\d+$/.test(token);
  if (numeric && (!Number.isSafeInteger(Number(token)) || Number(token) < 1)) {
    throw new Error("Specify a positive number of turns.");
  }
  let fileTarget: number | string = numeric ? Number(token) : token;
  let drop = 0;
  if (!numeric && !messagesOnly && !turns.some((t) => t.turnId === token)) {
    throw new Error(`Checkpoint '${token}' not found. Run /checkpoints to see available turn IDs.`);
  }
  if (!filesOnly) {
    if (numeric) {
      drop = Math.min(Number(token), prompts.length);
      if (!drop) fileTarget = 0;
      const affected = prompts.slice(prompts.length - drop);
      // Old transcripts lack turn IDs. Never rewind an earlier edit for a read-only prompt.
      if (affected.length && affected.every((m) => m.turnId)) {
        const ids = new Set(affected.map((m) => m.turnId));
        const first = turns.findIndex((t) => ids.has(t.turnId));
        fileTarget = first < 0 ? 0 : turns.length - first;
        if (!messagesOnly && first >= 0 && turns.slice(first).some((t) => !ids.has(t.turnId))) {
          throw new Error("History has diverged. Use --files-only or --messages-only to select a timeline.");
        }
      }
    } else {
      const index = prompts.findIndex((m) => m.turnId === token);
      if (index >= 0) drop = prompts.length - index;
      else if (!prompts.some((m) => m.turnId) && turns.some((t) => t.turnId === token)) {
        drop = Math.min(prompts.length, turns.length - turns.findIndex((t) => t.turnId === token));
      } else {
        throw new Error("No matching conversation turn. Use /rewind <turnId> --files-only for a file checkpoint.");
      }
    }
  }
  const preview = cp.previewRestore(messagesOnly ? 0 : fileTarget, redo, diff);
  const fileLines = preview.files.map((f) => {
    const label = sanitizeTerminalText(relative(agent.config.cwd, f.path) || f.path);
    const summary = `  ${f.conflict ? c.amber("CONFLICT ") : ""}${f.action} ${label}`;
    if (!diff || f.action === "unchanged") return summary;
    if (!f.diff) return summary + c.slate(" (binary or preview limit)");
    if (f.diff.before === f.diff.after) return summary + c.slate(" (no text change)");
    return summary + "\n" + renderUnifiedDiff(label, f.diff.before, f.diff.after, 2);
  });
  const conflicts = preview.files.some((f) => f.conflict);
  if (dry || (conflicts && !force)) {
    return [
      c.bold(dry ? "Restore preview" : "Restore blocked. Files changed since the checkpoint."),
      `${preview.turnIds.length} checkpoint(s), ${drop} conversation turn(s). No changes made.`,
      ...fileLines,
      ...(conflicts ? ["Resolve conflicts first or use --force to replace current changes."] : []),
    ].join("\n");
  }
  if (!preview.turnIds.length && !drop) return c.slate(`Nothing to ${cmd.slice(1)}.`);
  let backup: string | undefined;
  if (drop) {
    agent.sessionStore.saveSession(agent.session);
    backup = agent.sessionStore.forkSession(agent.session.id)?.id;
    if (!backup) throw new Error("Could not create a safety fork. Restore cancelled.");
  }
  if (preview.turnIds.length) {
    if (redo) cp.redoLastUndo(force);
    else cp.rewindTurns(fileTarget, force);
  }
  if (drop) {
    const previous = agent.session.messages;
    agent.session.messages = truncateMessagesByUserTurns(previous, drop).kept;
    try {
      agent.sessionStore.saveSession(agent.session);
    } catch (error) {
      agent.session.messages = previous;
      throw new Error(`Failed to save transcript: ${String(error)}. Safety fork: ${backup}. File changes can be recovered with /redo.`);
    }
  }
  const label = rewind ? "Rewound session" : redo ? "Restored" : "Reverted";
  return [
    `${c.emerald("✓")} ${label} (${fileLines.length} file(s), ${drop} conversation turn(s)).`,
    ...(preview.turnIds.length ? [`  Checkpoints: ${sanitizeTerminalText(preview.turnIds.join(", "))}${redo ? "" : " (reversible via /redo)"}`] : []),
    ...fileLines,
    ...(backup ? [`  Safety fork: ${backup} (resume with aivo -s ${backup})`] : []),
  ].join("\n");
}
