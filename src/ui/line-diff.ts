export interface ChangeRange {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

interface Path {
  x: number;
  y: number;
  edit?: { range: ChangeRange; previous?: Path["edit"] };
}

/**
 * Bounded Myers diff. Store a chain of changed ranges, not a record for every
 * unchanged line. A large rewrite falls back to one trimmed replacement.
 */
export function lineChanges(left: string[], right: string[]): ChangeRange[] {
  let prefix = 0;
  while (prefix < left.length && left[prefix] === right[prefix]) prefix++;
  let n = left.length;
  let m = right.length;
  while (n > prefix && m > prefix && left[n - 1] === right[m - 1]) { n--; m--; }
  if (n === m && prefix === n) return [];
  const fallback = [{ oldStart: prefix, oldEnd: n, newStart: prefix, newEnd: m }];
  if (prefix === n || prefix === m || Math.abs(n - m) > 256) return fallback;

  let frontier = new Map<number, Path>([[0, { x: prefix, y: prefix }]]);
  let comparisons = 0;
  for (let d = 1; d <= 256; d++) {
    const next = new Map<number, Path>();
    for (let k = -d; k <= d; k += 2) {
      const del = frontier.get(k - 1);
      const add = frontier.get(k + 1);
      const insert = !del || del.x >= n || (add && add.y < m && del.x < add.x);
      const from = insert ? add : del;
      if (!from || (insert && from.y >= m)) continue;
      let x = from.x + Number(!insert);
      let y = from.y + Number(Boolean(insert));
      const last = from.edit;
      const adjacent = last && last.range.oldEnd === from.x && last.range.newEnd === from.y;
      const range = {
        oldStart: adjacent ? last.range.oldStart : from.x,
        newStart: adjacent ? last.range.newStart : from.y,
        oldEnd: x, newEnd: y,
      };
      const edit: Path["edit"] = { range, previous: adjacent ? last.previous : last };
      while (x < n && y < m && left[x] === right[y]) {
        if (++comparisons > 2_000_000) return fallback;
        x++; y++;
      }
      if (x === n && y === m) {
        const ranges = [];
        for (let e: Path["edit"] = edit; e; e = e.previous) ranges.push(e.range);
        return ranges.reverse();
      }
      next.set(k, { x, y, edit });
    }
    frontier = next;
  }
  return fallback;
}
