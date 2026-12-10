/**
 * Clipboard and pane-scoped / input-scoped text selection utilities for the
 * full-screen TUI.
 */
import { execSync } from "node:child_process";
import { stripAnsi } from "../theme.js";
import { charIndexAtCell } from "../input-line.js";
import { graphemes, textWidth } from "../width.js";

export interface PaneSelectionRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export interface InputSelectionRange {
  anchor: number;
  focus: number;
}

export function normalizeSelection(sel: PaneSelectionRange): PaneSelectionRange {
  if (
    sel.startRow < sel.endRow ||
    (sel.startRow === sel.endRow && sel.startCol <= sel.endCol)
  ) {
    return sel;
  }
  return {
    startRow: sel.endRow,
    startCol: sel.endCol,
    endRow: sel.startRow,
    endCol: sel.startCol,
  };
}

/**
 * Character end index covering all graphemes whose start display cell is <= `endCell`.
 */
export function endCharIndexAtCellInclusive(line: string, endCell: number): number {
  if (endCell < 0) return 0;
  let used = 0;
  let index = 0;
  for (const cluster of graphemes(line)) {
    if (used > endCell) break;
    used += textWidth(cluster);
    index += cluster.length;
  }
  return index;
}

/**
 * Extracts the last fenced code block (` ```...``` ` or ` ~~~...~~~ `) from a
 * markdown response, or returns the full text if no code block is present.
 */
export function extractLastCodeBlock(markdown: string): string {
  const regex = /(```|~~~)[^\r\n]*\r?\n([\s\S]*?)\1/g;
  let lastMatch: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(markdown)) !== null) {
    if (m[2]) lastMatch = m[2].trim();
  }
  return lastMatch ?? markdown.trim();
}

/**
 * Copies text directly to the OS clipboard (`Set-Clipboard` on Windows with
 * explicit UTF-8 input encoding, `pbcopy` on macOS, `wl-copy` / `xclip` / `xsel`
 * on Linux). Uses a short timeout and `windowsHide` so the TUI never hangs.
 */
export function copyTextToSystemClipboard(text: string): boolean {
  const opts = {
    input: text,
    stdio: ["pipe", "ignore", "ignore"] as ["pipe", "ignore", "ignore"],
    timeout: 2000,
    windowsHide: true,
  };
  try {
    if (process.platform === "win32") {
      execSync(
        'powershell.exe -NoProfile -Command "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())"',
        opts,
      );
      return true;
    }
    if (process.platform === "darwin") {
      execSync("pbcopy", opts);
      return true;
    }
    if (process.env.WAYLAND_DISPLAY) {
      try {
        execSync("wl-copy", opts);
        return true;
      } catch {
        // Fall through to X11 clipboard utilities.
      }
    }
    execSync("xclip -selection clipboard || xsel --clipboard --input", opts);
    return true;
  } catch {
    return false;
  }
}

/**
 * OpenTUI-style Pane-Scoped Selection Extractor:
 * Extracts selected text ONLY from the Left Transcript Pane lines (`visibleLines`),
 * completely excluding the Right Sidebar (`│ ...`), using display-cell coordinates
 * so CJK and emoji text slices cleanly on grapheme boundaries.
 */
export function extractPaneScopedSelection(
  visibleLines: string[],
  sel: PaneSelectionRange,
): string {
  const norm = normalizeSelection(sel);
  const extracted: string[] = [];

  for (let r = norm.startRow; r <= norm.endRow; r++) {
    if (r < 0 || r >= visibleLines.length) continue;
    const plain = stripAnsi(visibleLines[r]!);
    const startCell = r === norm.startRow ? Math.max(0, norm.startCol) : 0;
    const startIdx = charIndexAtCell(plain, startCell);
    const endIdx =
      r === norm.endRow ? endCharIndexAtCellInclusive(plain, norm.endCol) : plain.length;
    if (endIdx >= startIdx) {
      let slice = plain.slice(startIdx, endIdx).trimEnd();
      if (startCell === 0) {
        slice = slice.replace(/^  /, "");
      }
      extracted.push(slice);
    }
  }

  return extracted.join("\n").trim();
}

/**
 * Extracts the selected substring from `buffer` using `InputSelectionRange` (`anchor`..`focus`).
 */
export function extractSelectedInputText(
  buffer: string,
  sel: InputSelectionRange | null | undefined,
): string {
  if (!sel) return "";
  const start = Math.max(0, Math.min(sel.anchor, sel.focus));
  const end = Math.min(buffer.length, Math.max(sel.anchor, sel.focus));
  if (end <= start) return "";
  return buffer.slice(start, end);
}
