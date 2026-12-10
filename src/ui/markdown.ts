import { c, sanitizeTerminalText } from "./theme.js";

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
  const oldLines = oldNorm === "" ? [] : oldNorm.split("\n");
  const newLines = newNorm === "" ? [] : newNorm.split("\n");

  // Compute simple LCS / prefix-suffix + line diff
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let oldSuffix = oldLines.length - 1;
  let newSuffix = newLines.length - 1;
  while (
    oldSuffix >= prefix &&
    newSuffix >= prefix &&
    oldLines[oldSuffix] === newLines[newSuffix]
  ) {
    oldSuffix--;
    newSuffix--;
  }

  const removedSlice = oldLines.slice(prefix, oldSuffix + 1);
  const addedSlice = newLines.slice(prefix, newSuffix + 1);

  const addedCount = addedSlice.length;
  const removedCount = removedSlice.length;

  const ctxStart = Math.max(0, prefix - contextLines);
  const ctxEnd = Math.min(newLines.length - 1, newSuffix + contextLines);

  const out: string[] = [
    `${c.slate("  ──")} ${c.bold(safePath)} ${c.emerald(`+${addedCount}`)} ${c.rose(`-${removedCount}`)} ${c.slate("─".repeat(Math.max(4, 48 - safePath.length)))}`,
  ];

  // Context before
  for (let i = ctxStart; i < prefix; i++) {
    const ln = String(i + 1).padStart(4, " ");
    out.push(`${c.slate(`    ${ln}`)}   ${c.dim(oldLines[i] ?? "")}`);
  }

  // Removed lines (cap at 30 lines for readability)
  const maxShow = 30;
  for (let i = 0; i < Math.min(removedSlice.length, maxShow); i++) {
    const ln = String(prefix + i + 1).padStart(4, " ");
    out.push(`    ${c.diffDelLine(`${ln} - ${removedSlice[i] ?? ""}`)}`);
  }
  if (removedSlice.length > maxShow) {
    out.push(`    ${c.dim(`     ... (${removedSlice.length - maxShow} more removed lines)`)}`);
  }

  // Added lines (cap at 30 lines for readability)
  for (let i = 0; i < Math.min(addedSlice.length, maxShow); i++) {
    const ln = String(prefix + i + 1).padStart(4, " ");
    out.push(`    ${c.diffAddLine(`${ln} + ${addedSlice[i] ?? ""}`)}`);
  }
  if (addedSlice.length > maxShow) {
    out.push(`    ${c.dim(`     ... (${addedSlice.length - maxShow} more added lines)`)}`);
  }

  // Context after
  for (let i = newSuffix + 1; i <= ctxEnd; i++) {
    const ln = String(i + 1).padStart(4, " ");
    out.push(`${c.slate(`    ${ln}`)}   ${c.dim(newLines[i] ?? "")}`);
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
