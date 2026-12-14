/**
 * Raw terminal input decoding for the full-screen TUI.
 *
 * `stdin` delivers bytes, and those bytes interleave three different protocols:
 * SGR mouse reports, modified-key escapes (CSI-u / xterm modifyOtherKeys), and
 * plain text. Feeding them straight to `readline` makes mouse movement type into
 * the prompt, so this module splits the stream *before* readline sees it.
 *
 * Kept separate from the TUI loop so the decoding rules are unit-testable
 * without a terminal.
 */

import { StringDecoder } from "node:string_decoder";

export interface SgrMouseEvent {
  type: "down" | "drag" | "up" | "wheel_up" | "wheel_down" | "click";
  /** 1-based terminal column. */
  x: number;
  /** 1-based terminal row. */
  y: number;
}

/**
 * Decodes one SGR mouse report. Single source of truth for the streaming
 * splitter and `parseSgrMouseEvent`, so both agree on what the button bits mean.
 */
function decodeSgrMouse(
  btn: number,
  x: number,
  y: number,
  isRelease: boolean,
): SgrMouseEvent | null {
  // Bit 64 marks wheel events (even when Shift/Alt/Ctrl modifier bits 4/8/16 are set).
  if ((btn & 64) !== 0) {
    const wheelCode = btn & 3;
    if (wheelCode === 0) return { type: "wheel_up", x, y };
    if (wheelCode === 1) return { type: "wheel_down", x, y };
    return null;
  }
  // Bit 32 marks motion; only treat left-button (low bits === 0) motion as drag.
  if ((btn & 32) !== 0 && !isRelease) {
    return (btn & 3) === 0 ? { type: "drag", x, y } : null;
  }
  if ((btn & 3) === 0) return { type: isRelease ? "up" : "down", x, y };
  return null;
}

/**
 * Translates a CSI-u / modifyOtherKeys key code back into the VT sequence
 * `readline` understands, so Shift+Enter, Ctrl+K, Shift+Tab, ... keep working on
 * terminals that use the newer encodings.
 */
function translateCsiKeyCode(code: number, mod: number, eventType: number = 1): string {
  // Ignore Kitty key-release events (`:3u`) so releasing a key never types twice.
  if (eventType === 3) return "";
  const modBits = Math.max(0, mod - 1);
  const shift = (modBits & 1) !== 0;
  const alt = (modBits & 2) !== 0;
  const ctrl = (modBits & 4) !== 0;

  if (code === 13) return mod > 1 ? "\n" : "\r";
  if (code === 27) return "\x1b";
  if (code === 9) return shift ? "\x1b[Z" : "\t";
  if (code === 32) return " ";
  if (code === 127 || code === 8) return "\x7f";
  if (code >= 97 && code <= 122) {
    if (ctrl) {
      // Do not collapse Ctrl+Shift+C (terminal copy) into Ctrl+C (SIGINT).
      if (shift && code === 99) return "";
      const ctrlCh = String.fromCharCode(code - 96);
      return alt ? `\x1b${ctrlCh}` : ctrlCh;
    }
    const ch = shift ? String.fromCharCode(code - 32) : String.fromCharCode(code);
    return alt ? `\x1b${ch}` : ch;
  }
  if (code >= 65 && code <= 90) {
    if (ctrl) {
      if (shift && code === 67) return "";
      const ctrlCh = String.fromCharCode(code - 64);
      return alt ? `\x1b${ctrlCh}` : ctrlCh;
    }
    const ch = String.fromCharCode(code);
    return alt ? `\x1b${ch}` : ch;
  }
  if (code >= 33 && code <= 126) {
    const ch = String.fromCharCode(code);
    return alt ? `\x1b${ch}` : ch;
  }
  // Support non-ASCII Unicode codepoints sent via Kitty CSI-u (outside Private Use / functional key range).
  if (code >= 0xa0 && code <= 0x10ffff && (code < 0xe000 || code > 0xf8ff)) {
    try {
      const ch = String.fromCodePoint(code);
      return alt ? `\x1b${ch}` : ch;
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * Strips complete and partial SGR / X10 mouse fragments (e.g. `<35;84;19M`,
 * `<35;84;`, `\x1b[<64;80;20M`) even when they arrive one character at a time
 * through `readline.emitKeypressEvents`, while preserving ordinary text such as
 * `1;2;3m`.
 */
export function stripMouseEscapeGarbage(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/(?:(?:\x1b\[<?|<)\d{1,3}|(?<!\d)(?:0|2|3[2-5]|6[45]));\d{1,4};\d{1,4}[Mm]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b?\[?<\d+;\d+;?\d*$/g, "");
}

/**
 * Stateful raw-stdin decoder that buffers split UTF-8 bytes and partial escape
 * sequences across chunks, and supports bracketed paste (`\x1b[200~...\x1b[201~`).
 */
export function createStdinInputDecoder(): {
  push: (chunk: Buffer | string) => { keyboardText: string; mouseEvents: SgrMouseEvent[] };
  flush: () => { keyboardText: string; mouseEvents: SgrMouseEvent[] };
  hasPendingEscape: () => boolean;
  flushPendingEscape: () => { keyboardText: string; mouseEvents: SgrMouseEvent[] };
} {
  const utf8 = new StringDecoder("utf8");
  let pendingEsc = "";
  let inBracketedPaste = false;

  const processString = (
    input: string,
    finalFlush: boolean,
  ): { keyboardText: string; mouseEvents: SgrMouseEvent[] } => {
    let raw = pendingEsc + input;
    pendingEsc = "";

    if (!finalFlush) {
      // Hold back an incomplete trailing escape sequence (SGR mouse, CSI-u, modifyOtherKeys, bracketed paste).
      const lastEsc = raw.lastIndexOf("\x1b");
      if (lastEsc !== -1 && raw.length - lastEsc <= 32) {
        const tail = raw.slice(lastEsc);
        const incomplete =
          tail === "\x1b" ||
          tail === "\x1b[" ||
          /^\x1b\[<[0-9;]*$/.test(tail) ||
          /^\x1b\[[0-9;:]*$/.test(tail);
        if (incomplete) {
          pendingEsc = tail;
          raw = raw.slice(0, lastEsc);
        }
      }
    }

    // Track bracketed paste markers cleanly so pasted `\r` becomes `\n` without losing normal text.
    const pasteStart = "\x1b[200~";
    const pasteEnd = "\x1b[201~";
    if (raw.includes(pasteStart) || raw.includes(pasteEnd) || inBracketedPaste) {
      let out = "";
      let idx = 0;
      const mouseEvents: SgrMouseEvent[] = [];
      while (idx < raw.length) {
        if (inBracketedPaste) {
          const endIdx = raw.indexOf(pasteEnd, idx);
          if (endIdx === -1) {
            out += raw.slice(idx).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
            break;
          }
          out += raw.slice(idx, endIdx).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          inBracketedPaste = false;
          idx = endIdx + pasteEnd.length;
        } else {
          const startIdx = raw.indexOf(pasteStart, idx);
          if (startIdx === -1) {
            const sub = splitMouseAndKeyboardBytes(raw.slice(idx));
            out += sub.keyboardText;
            mouseEvents.push(...sub.mouseEvents);
            break;
          }
          if (startIdx > idx) {
            const sub = splitMouseAndKeyboardBytes(raw.slice(idx, startIdx));
            out += sub.keyboardText;
            mouseEvents.push(...sub.mouseEvents);
          }
          inBracketedPaste = true;
          idx = startIdx + pasteStart.length;
        }
      }
      return { keyboardText: out, mouseEvents };
    }

    return splitMouseAndKeyboardBytes(raw);
  };

  return {
    push(chunk: Buffer | string) {
      const str = typeof chunk === "string" ? chunk : utf8.write(chunk);
      return processString(str, false);
    },
    flush() {
      const str = utf8.end();
      return processString(str, true);
    },
    hasPendingEscape() {
      return pendingEsc.length > 0;
    },
    flushPendingEscape() {
      if (!pendingEsc) return { keyboardText: "", mouseEvents: [] };
      return processString("", true);
    },
  };
}

/**
 * Splits a raw `stdin` chunk into parsed mouse events and pure keyboard text.
 *
 * Also normalizes multi-line paste chunks to `\n`, so pasting a block inserts
 * newlines instead of submitting the first line.
 */
export function splitMouseAndKeyboardBytes(chunk: Buffer | string): {
  keyboardText: string;
  mouseEvents: SgrMouseEvent[];
} {
  const raw = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const mouseEvents: SgrMouseEvent[] = [];
  // eslint-disable-next-line no-control-regex
  const sgrRegex = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

  let match: RegExpExecArray | null;
  while ((match = sgrRegex.exec(raw)) !== null) {
    const event = decodeSgrMouse(
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      match[4] === "m",
    );
    if (event) mouseEvents.push(event);
  }

  let withoutMouse = raw
    .replace(sgrRegex, "")
    // Strip bracketed paste wrappers if passed directly to splitMouseAndKeyboardBytes
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[20[01]~/g, "")
    // Kitty CSI-u (\x1b[code;mod:eventTypeu or \x1b[code;modu or \x1b[codeu)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[(\d+)(?::\d+)*(?:;(\d+)(?::(\d+))?)?u/g, (_m, cStr, mStr, eStr) =>
      translateCsiKeyCode(
        Number(cStr),
        mStr ? Number(mStr) : 1,
        eStr ? Number(eStr) : 1,
      ),
    )
    // xterm modifyOtherKeys (\x1b[27;mod;code~)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[27;(\d+);(\d+)~/g, (_m, mStr, cStr) =>
      translateCsiKeyCode(Number(cStr), Number(mStr)),
    );

  withoutMouse = withoutMouse.replace(/\r\n/g, "\n");
  if (withoutMouse.length > 1 && withoutMouse.includes("\r")) {
    withoutMouse = withoutMouse.replace(/\r/g, "\n");
  }

  return { keyboardText: stripMouseEscapeGarbage(withoutMouse), mouseEvents };
}

/** Parses a single SGR mouse escape sequence (`\x1b[<btn;x;yM`). */
export function parseSgrMouseEvent(raw: string): SgrMouseEvent | null {
  const m = raw.match(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
  if (!m) return null;
  const event = decodeSgrMouse(Number(m[1]), Number(m[2]), Number(m[3]), m[4] === "m");
  if (!event) return null;
  // The public contract calls a press a "click"; the streaming splitter needs
  // the press/release pair, so it uses the raw "down".
  return event.type === "down" ? { ...event, type: "click" } : event;
}
