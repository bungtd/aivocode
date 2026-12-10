/**
 * Cell-aware ANSI-safe line truncation, padding, and word-wrapping for the
 * full-screen TUI.
 */
import { padEndVisible, sliceToWidth, stripAnsi, visibleLength } from "../theme.js";
import { graphemes, textWidth } from "../width.js";

// eslint-disable-next-line no-control-regex
const CSI_AT_START_RE = /^\x1b\[[0-?]*[ -/]*[@-~]/;

/**
 * Truncates an ANSI-styled line if it exceeds `width` cells, without padding
 * trailing spaces. Cell-aware, so wide characters never overflow the column.
 */
export function truncateLineToWidth(line: string, width: number): string {
  if (width <= 0) return "";
  const expanded = line.includes("\t") ? line.replace(/\t/g, "    ") : line;
  if (visibleLength(expanded) <= width) return expanded;
  const { text: head, truncated } = sliceToWidth(expanded, Math.max(0, width - 1));
  return truncated ? `${head}\x1b[0m…` : head;
}

/**
 * Pads or truncates an ANSI-styled line to exactly `width` display cells.
 *
 * Truncation is cell-aware (wide characters count as two) and never splits a
 * grapheme cluster, so a CJK line cannot overflow into the next column.
 */
export function fitLineToWidth(line: string, width: number): string {
  if (width <= 0) return "";
  const expanded = line.includes("\t") ? line.replace(/\t/g, "    ") : line;
  const vis = visibleLength(expanded);
  if (vis === width) return expanded;
  if (vis < width) return expanded + " ".repeat(width - vis);

  const budget = Math.max(0, width - 1); // one cell for the ellipsis
  const { text: head, truncated } = sliceToWidth(expanded, budget);
  const withEllipsis = truncated ? `${head}\x1b[0m…` : head;
  return padEndVisible(withEllipsis, width);
}

/**
 * Cell-aware word wrap: prefers breaking at spaces, hard-breaks only a single
 * word longer than the pane. Widths are display cells, so CJK/emoji lines break
 * at the right column, and the active SGR style is reopened on each line.
 */
export function wrapTranscriptLines(lines: string[], maxWidth: number): string[] {
  if (maxWidth <= 8) return lines;
  const wrapped: string[] = [];

  for (const raw of lines) {
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.includes("\t") ? rawLine.replace(/\t/g, "    ") : rawLine;
      if (visibleLength(line) <= maxWidth) {
        wrapped.push(line);
        continue;
      }

      // Split into SGR ANSI runs and grapheme clusters so we can measure cells
      // without counting escape bytes and without spinning on non-SGR escapes.
      type Token = { ansi: string } | { cluster: string };
      const tokens: Token[] = [];
      let i = 0;
      while (i < line.length) {
        if (line[i] === "\x1b") {
          const m = CSI_AT_START_RE.exec(line.slice(i));
          if (m) {
            if (m[0].endsWith("m")) {
              tokens.push({ ansi: m[0] });
            }
            i += m[0].length;
            continue;
          }
          // Skip lone ESC or malformed sequence so we always advance `i`.
          i += 1;
          continue;
        }
        const nextEsc = line.indexOf("\x1b", i);
        const plainEnd = nextEsc === -1 ? line.length : nextEsc;
        for (const cluster of graphemes(line.slice(i, plainEnd))) {
          tokens.push({ cluster });
        }
        i = plainEnd;
      }

      let cur = "";
      let curCells = 0;
      let activeAnsi = "";
      // Character index in `cur` of the most recent *content* space, and the
      // active SGR style at that point (so backtracking restores the right style).
      let lastSpace = -1;
      let lastSpaceAnsi = "";
      let indentLen = 0;
      let indentEndOffset = 0;

      const emit = (nextIndent: string) => {
        wrapped.push(cur + (activeAnsi ? "\x1b[0m" : ""));
        cur = nextIndent + activeAnsi;
        curCells = nextIndent.length;
        indentLen = nextIndent.length;
        indentEndOffset = cur.length;
        lastSpace = -1;
        lastSpaceAnsi = "";
      };

      for (const token of tokens) {
        if ("ansi" in token) {
          cur += token.ansi;
          if (
            token.ansi === "\x1b[0m" ||
            token.ansi === "\x1b[m" ||
            token.ansi === "\x1b[22m" ||
            token.ansi === "\x1b[39m"
          ) {
            activeAnsi = "";
          } else {
            activeAnsi += token.ansi;
          }
          continue;
        }

        const cluster = token.cluster;
        const w = textWidth(cluster);

        // Ensure there is room before adding, and keep breaking until there is:
        // backtracking to a space can leave the line exactly full, in which case
        // the current cluster still needs a fresh line.
        while (curCells + w > maxWidth) {
          if (cluster === " ") {
            emit("  ");
            break;
          }
          if (lastSpace > indentEndOffset) {
            const head = cur.slice(0, lastSpace);
            const tail = cur.slice(lastSpace + 1);
            wrapped.push(head + (lastSpaceAnsi ? "\x1b[0m" : ""));
            cur = "  " + lastSpaceAnsi + tail;
            indentLen = 2;
            indentEndOffset = 2 + lastSpaceAnsi.length;
            curCells = 2 + visibleLength(tail);
            lastSpace = -1;
            lastSpaceAnsi = "";
            continue;
          }
          // A single word wider than the pane: hard-break it.
          emit("  ");
          break;
        }

        cur += cluster;
        curCells += w;
        if (cluster === " " && curCells > indentLen) {
          lastSpace = cur.length - 1;
          lastSpaceAnsi = activeAnsi;
        }
      }

      if (curCells > 0 && stripAnsi(cur).trim().length > 0) {
        wrapped.push(cur + (activeAnsi ? "\x1b[0m" : ""));
      }
    }
  }
  return wrapped;
}
