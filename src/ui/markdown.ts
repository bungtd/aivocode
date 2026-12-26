import { c, sanitizeTerminalText } from "./theme.js";
import { lineChanges } from "./line-diff.js";

/**
 * Generates a colored, line-numbered unified diff block (Claude Code / OpenCode style)
 * when `edit_file` or `write_file` modifies a file.
 */
export function renderUnifiedDiff(
  filePath: string,
  before: string,
  after: string,
  contextLines: number = 3,
): string {
  const safePath = sanitizeTerminalText(filePath);
  const oldNorm = sanitizeTerminalText(before.replace(/\r\n/g, "\n"));
  const newNorm = sanitizeTerminalText(after.replace(/\r\n/g, "\n"));
  const linesOf = (text: string) => text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const oldLines = linesOf(oldNorm);
  const newLines = linesOf(newNorm);

  const ranges = lineChanges(oldLines, newLines);
  const added = ranges.reduce((sum, h) => sum + h.newEnd - h.newStart, 0);
  const removed = ranges.reduce((sum, h) => sum + h.oldEnd - h.oldStart, 0);
  const out = [
    `${c.slate("  ──")} ${c.bold(safePath)} ${c.emerald(`+${added}`)} ${c.rose(`-${removed}`)} ${c.slate("─".repeat(Math.max(4, 48 - safePath.length)))}`,
  ];
  const context = Math.max(0, Math.min(contextLines, 10));
  const contextLine = (i: number) => `${c.slate(`    ${String(i + 1).padStart(4)}`)}   ${c.dim(newLines[i] ?? "")}`;
  const showChanges = (kind: "+" | "-", lines: string[], start: number, end: number) => {
    const style = kind === "+" ? c.diffAddLine : c.diffDelLine;
    for (let i = start; i < Math.min(end, start + 30); i++) {
      out.push(`    ${style(`${String(i + 1).padStart(4)} ${kind} ${lines[i] ?? ""}`)}`);
    }
    if (end - start > 30) out.push(c.dim(`         … ${end - start - 30} more lines`));
  };
  let shownThrough = 0;
  for (const [index, h] of ranges.entries()) {
    if (out.length > 110) {
      out.push(c.dim(`         … ${ranges.length - index} more change(s)`));
      break;
    }
    const start = Math.max(shownThrough, h.newStart - context);
    if (start > shownThrough && index) out.push(c.slate(`         ⋮  ${start - shownThrough} unchanged lines`));
    for (let i = start; i < h.newStart; i++) out.push(contextLine(i));
    showChanges("-", oldLines, h.oldStart, h.oldEnd);
    showChanges("+", newLines, h.newStart, h.newEnd);
    shownThrough = Math.min(ranges[index + 1]?.newStart ?? newLines.length, h.newEnd + context);
    for (let i = h.newEnd; i < shownThrough; i++) out.push(contextLine(i));
  }
  if (oldNorm && newNorm && oldNorm.endsWith("\n") !== newNorm.endsWith("\n")) {
    out.push(c.slate(`         Final newline ${newNorm.endsWith("\n") ? "added" : "removed"}`));
  }
  if (before !== after && oldNorm === newNorm) {
    out.push(c.slate(before.replace(/\r\n/g, "\n") === after.replace(/\r\n/g, "\n")
      ? "         Line endings changed" : "         Non-printing characters changed"));
  }
  out.push(`${c.slate("  " + "─".repeat(64))}`);
  return out.join("\n");
}

function highlightCodeLine(line: string): string {
  // Lightweight terminal syntax highlighting for comments, strings (matched quotes), and keywords
  if (/^\s*(\/\/|#)/.test(line)) {
    return c.slate(line);
  }
  // Protect string literals first so keywords inside strings (e.g. "from user") are not corrupted.
  const strings: string[] = [];
  const withPlaceholders = line.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g,
    (m) => {
      const idx = strings.push(c.emerald(m)) - 1;
      return `\u0000STR${idx}\u0000`;
    },
  );
  const highlighted = withPlaceholders.replace(
    /\b(import|export|from|const|let|var|function|async|await|return|if|else|for|while|switch|case|type|interface|class|new|try|catch|throw)\b/g,
    (m) => c.violet(m),
  );
  return highlighted.replace(/\u0000STR(\d+)\u0000/g, (_, idx) => strings[Number(idx)] ?? "");
}

function formatInlineMarkdown(line: string): string {
  // Protect inline `code` spans first so `**foo**` inside backticks is preserved verbatim.
  const codeSpans: string[] = [];
  const protectedLine = line.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSpans.push(c.cyan(code)) - 1;
    return `\u0000CODE${idx}\u0000`;
  });
  const styled = protectedLine.replace(/\*\*([^*]+)\*\*/g, (_, inner) => c.bold(c.white(inner)));
  return styled.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] ?? "");
}

export function renderTerminalMarkdown(markdown: string): string {
  const lines = sanitizeTerminalText(markdown.replace(/\r\n/g, "\n")).split("\n");
  const out: string[] = [];
  let inCodeBlock = false;
  let fenceChar: "`" | "~" | "" = "";
  let codeLang = "";

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^\s*(`{3,}|~{3,})([^\s`~]*).*$/);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0] as "`" | "~";
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceChar = ch;
        codeLang = fenceMatch[2] || "code";
        out.push(`${c.slate("  ──")} ${c.amber(codeLang)} ${c.slate("─".repeat(Math.max(4, 52 - codeLang.length)))}`);
        continue;
      } else if (ch === fenceChar) {
        inCodeBlock = false;
        fenceChar = "";
        codeLang = "";
        out.push(`${c.slate("  " + "─".repeat(60))}`);
        continue;
      }
    }

    if (inCodeBlock) {
      out.push(`    ${highlightCodeLine(rawLine)}`);
      continue;
    }

    if (/^#{1,6}\s+/.test(rawLine)) {
      const headingText = rawLine.replace(/^#{1,6}\s+/, "");
      out.push(`\n${c.cyan("◆")} ${c.bold(c.white(formatInlineMarkdown(headingText)))}`);
      continue;
    }

    const bulletMatch = rawLine.match(/^(\s*)[-*]\s+(.*)$/);
    if (bulletMatch) {
      const indent = " ".repeat(Math.min(12, Math.floor((bulletMatch[1]?.length ?? 0) / 2) * 2));
      out.push(`  ${indent}${c.cyan("•")} ${formatInlineMarkdown(bulletMatch[2] ?? "")}`);
      continue;
    }

    out.push(formatInlineMarkdown(rawLine));
  }

  if (inCodeBlock) {
    out.push(`${c.slate("  " + "─".repeat(60))}`);
  }

  return out.join("\n");
}
