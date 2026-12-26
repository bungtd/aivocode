type Hunk = { header: string; lines: string[]; eof: boolean };
type PatchOp =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

function fileName(raw: string): string {
  const name = raw.trim();
  if (!name || name.includes("\0")) throw new Error("Missing or invalid file path.");
  return name;
}

/** Bare sections are supported, but a delimited patch must arrive in full. */
export function parsePatch(text: string): PatchOp[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (lines[i] === "") i++;
  while (lines.at(-1) === "") lines.pop();
  if (lines[i] === "*** Begin Patch") {
    if (lines.pop() !== "*** End Patch") throw new Error("Missing *** End Patch.");
    i++;
  } else if (lines.at(-1) === "*** End Patch") lines.pop();
  const operations: PatchOp[] = [];
  while (i < lines.length) {
    const line = lines[i++]!;
    if (line === "") continue;
    const header = /^\*\*\* (Add|Update|Delete) File:(.*)$/.exec(line);
    if (!header) throw new Error(`Unexpected directive or content at patch line ${i}.`);
    const path = fileName(header[2]!);
    if (header[1] === "Delete") {
      operations.push({ kind: "delete", path });
      continue;
    }
    if (header[1] === "Add") {
      const added: string[] = [];
      while (i < lines.length && !lines[i]!.startsWith("*** ")) {
        const l = lines[i++]!;
        if (!l.startsWith("+")) {
          if (!l && lines[i]?.startsWith("*** ")) break;
          throw new Error(`Expected '+' for new file ${path} at patch line ${i}.`);
        }
        added.push(l.slice(1));
      }
      operations.push({ kind: "add", path, content: added.length ? added.join("\n") + "\n" : "" });
      continue;
    }
    const moveTo = lines[i]?.startsWith("*** Move to:")
      ? fileName(lines[i++]!.slice("*** Move to:".length)) : undefined;
    const hunks: Hunk[] = [];
    let hunk: Hunk | undefined;
    while (i < lines.length && !lines[i]!.startsWith("*** ")) {
      const l = lines[i++]!;
      if (l.startsWith("@@")) {
        hunk = { header: l.slice(2).trim(), lines: [], eof: false };
        hunks.push(hunk);
        continue;
      }
      if (!hunk && (l.startsWith("--- ") || l.startsWith("+++ "))) continue;
      if (!l && (lines[i]?.startsWith("*** ") || lines[i]?.startsWith("@@"))) continue;
      if (!hunk) {
        hunk = { header: "", lines: [], eof: false };
        hunks.push(hunk);
      }
      if (l && !/^[ +\-]/.test(l)) throw new Error(`Expected a diff prefix at patch line ${i}.`);
      hunk.lines.push(l || " ");
    }
    if (hunk && lines[i] === "*** End of File") {
      hunk.eof = true;
      i++;
    }
    if (!hunks.length && !moveTo) throw new Error(`Update for ${path} contained no hunks.`);
    operations.push({ kind: "update", path, moveTo, hunks });
  }
  if (!operations.length) throw new Error("Missing Add, Update or Delete File section.");
  return operations;
}

function findMatch(lines: string[], search: string[], start: number, eof: boolean, where: string): number {
  const last = lines.length - search.length;
  for (const trim of [false, true]) {
    let match = -1;
    for (let at = eof ? Math.max(last, start) : start; at <= last; at++) {
      const equal = search.every((line, idx) =>
        trim ? line.trim() === lines[at + idx]!.trim() : line === lines[at + idx],
      );
      if (!equal) continue;
      if (match !== -1) {
        throw new Error(`${where} is ambiguous at lines ${match + 1} and ${at + 1}. Include more context.`);
      }
      match = at;
    }
    if (match !== -1) return match;
  }
  throw new Error(`${where} did not match the file. Re-read the file before retrying.`);
}

export function applyHunks(original: string, path: string, hunks: Hunk[]): string {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const originalText = original.slice(bom.length);
  const newline = originalText.includes("\r\n") ? "\r\n" : "\n";
  const endsInNewline = originalText.endsWith("\n");
  let lines = originalText ? originalText.split(/\r?\n/) : [];
  if (endsInNewline) lines.pop();
  let cursor = 0;
  let offset = 0;
  for (const [index, hunk] of hunks.entries()) {
    const where = `Hunk ${index + 1} for ${path}`;
    const old = hunk.lines.filter((l) => !l.startsWith("+")).map((l) => l.slice(1));
    const range = /^-(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(hunk.header);
    let at: number;
    if (range) {
      const count = Number(range[2] ?? 1);
      const added = hunk.lines.filter((l) => !l.startsWith("-")).length;
      at = Number(range[1]) + offset - (count ? 1 : 0);
      if (count !== old.length || Number(range[3] ?? 1) !== added || at < cursor || at > lines.length ||
          (hunk.eof && at + count !== lines.length) || old.some((l, i) => lines[at + i] !== l)) {
        throw new Error(`${where} has an invalid or stale line range.`);
      }
    } else {
      if (hunk.header) cursor = findMatch(lines, [hunk.header], cursor, false, where) + 1;
      if (!hunk.lines.length) {
        if (hunk.header && index < hunks.length - 1) continue;
        throw new Error(`${where} is empty.`);
      }
      at = old.length ? findMatch(lines, old, cursor, hunk.eof, where)
        : hunk.header && !hunk.eof ? cursor : lines.length;
    }
    // Retain original indentation on context lines when using the whitespace fallback.
    let oldIndex = at;
    const replacement: string[] = [];
    for (const line of hunk.lines) {
      if (line.startsWith("+")) replacement.push(line.slice(1));
      else {
        if (line.startsWith(" ")) replacement.push(lines[oldIndex]!);
        oldIndex++;
      }
    }
    lines = lines.slice(0, at).concat(replacement, lines.slice(at + old.length));
    cursor = at + replacement.length;
    offset += replacement.length - old.length;
  }
  return bom + lines.join(newline) + (lines.length && (endsInNewline || !originalText) ? newline : "");
}
