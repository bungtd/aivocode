import { expect, it } from "vitest";
import { lineChanges } from "../src/ui/line-diff.js";
import { renderUnifiedDiff } from "../src/ui/markdown.js";
import { stripAnsi } from "../src/ui/theme.js";

it("counts actual lines and exposes changes to the final newline and CRLF", () => {
  expect(stripAnsi(renderUnifiedDiff("demo", "", "a\n"))).toContain("+1 -0");
  expect(stripAnsi(renderUnifiedDiff("demo", "a\n\n", ""))).toContain("+0 -2");
  expect(stripAnsi(renderUnifiedDiff("demo", "a", "a\n"))).toContain("Final newline added");
  expect(stripAnsi(renderUnifiedDiff("demo", "a\r\n", "a\n"))).toContain("Line endings changed");
});

it("shows distant edits separately without counting unchanged code as deleted and added", () => {
  const before = Array.from({ length: 1000 }, (_, i) => "line-" + i);
  const after = before.slice();
  after[2] = "replacement A";
  after[997] = "replacement B";
  const diff = stripAnsi(renderUnifiedDiff("demo", before.join("\n"), after.join("\n")));
  expect(diff).toContain("+2 -2");
  expect(diff).toContain("998 + replacement B");
  expect(diff).toContain("unchanged lines");
  expect(diff).not.toContain("line-500");
});

it("reconstructs both sides with a minimal edit count for all short sequences of repeated lines", () => {
  const cases: string[][] = [[]];
  for (let n = 1; n <= 5; n++) {
    for (let i = 0; i < 2 ** n; i++) cases.push(i.toString(2).padStart(n, "0").split(""));
  }
  for (const a of cases) for (const b of cases) {
    const ranges = lineChanges(a, b);
    let cursor = 0;
    let cost = 0;
    const rebuilt: string[] = [];
    for (const h of ranges) {
      rebuilt.push(...a.slice(cursor, h.oldStart), ...b.slice(h.newStart, h.newEnd));
      cursor = h.oldEnd;
      cost += h.oldEnd - h.oldStart + h.newEnd - h.newStart;
    }
    rebuilt.push(...a.slice(cursor));
    expect(rebuilt.join("")).toBe(b.join(""));
    // Independent insertion/deletion distance by dynamic programming.
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (const [i, x] of a.entries()) {
      const next = [i + 1];
      for (const [j, y] of b.entries()) {
        next.push(x === y ? row[j]! : Math.min(row[j + 1]!, next[j]!) + 1);
      }
      row = next;
    }
    expect(cost).toBe(row[b.length]);
  }
});
