/**
 * Pure transcript search helpers for the full-screen TUI (`Ctrl+F` / `/find`).
 *
 * Operates on the already-wrapped transcript lines so match indices align 1:1
 * with viewport row indices and scroll offsets.
 */
import { stripAnsi } from "../theme.js";

export interface TranscriptSearchMatch {
  /** 0-based index in the wrapped transcript array. */
  lineIdx: number;
  /** UTF-16 start offset within the plain (ANSI-stripped) line. */
  startChar: number;
  /** UTF-16 end offset within the plain (ANSI-stripped) line. */
  endChar: number;
}

/**
 * Finds all case-insensitive occurrences of `query` across wrapped transcript lines.
 * Caps total matches at `maxMatches` to stay instant even on 5,000-line transcripts.
 */
export function findTranscriptMatches(
  wrappedLines: readonly string[],
  query: string,
  maxMatches = 2_000,
): TranscriptSearchMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: TranscriptSearchMatch[] = [];
  for (let lineIdx = 0; lineIdx < wrappedLines.length; lineIdx++) {
    const plain = stripAnsi(wrappedLines[lineIdx]!);
    const lower = plain.toLowerCase();
    let from = 0;
    while (from <= lower.length - needle.length) {
      const idx = lower.indexOf(needle, from);
      if (idx === -1) break;
      matches.push({ lineIdx, startChar: idx, endChar: idx + needle.length });
      if (matches.length >= maxMatches) return matches;
      from = idx + needle.length;
    }
  }
  return matches;
}

/**
 * Computes the `scrollOffset` (lines from bottom) that brings `targetLineIdx`
 * near the vertical center of the transcript pane.
 */
export function scrollOffsetForLine(
  totalLines: number,
  availRows: number,
  targetLineIdx: number,
): number {
  if (totalLines <= availRows) return 0;
  const maxScroll = Math.max(0, totalLines - availRows);
  const clampedTarget = Math.max(0, Math.min(totalLines - 1, targetLineIdx));
  const half = Math.floor(availRows / 2);
  const desiredEnd = Math.min(totalLines, Math.max(availRows, clampedTarget + half + 1));
  const offset = totalLines - desiredEnd;
  return Math.max(0, Math.min(maxScroll, offset));
}

/**
 * Highlights all case-insensitive matches of `query` on a single visible row.
 * Uses ANSI reverse/amber highlight on plain text so escape sequences can never
 * split mid-code or break terminal column alignment.
 */
export function highlightSearchRow(
  ansiLine: string,
  query: string,
  activeStartChar: number | null,
): string {
  const needle = query.trim().toLowerCase();
  if (!needle) return ansiLine;
  const plain = stripAnsi(ansiLine);
  const lower = plain.toLowerCase();
  if (!lower.includes(needle)) return ansiLine;

  let out = "";
  let pos = 0;
  while (pos < plain.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) {
      out += plain.slice(pos);
      break;
    }
    if (idx > pos) out += plain.slice(pos, idx);
    const matched = plain.slice(idx, idx + needle.length);
    const isActive = activeStartChar !== null && idx === activeStartChar;
    // Active match: bright amber background + dark foreground; other matches: reverse video.
    out += isActive
      ? `\x1b[43;30;1m${matched}\x1b[0m`
      : `\x1b[7m${matched}\x1b[27m`;
    pos = idx + needle.length;
  }
  return out;
}
