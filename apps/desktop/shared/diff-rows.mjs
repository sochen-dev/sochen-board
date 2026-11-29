/**
 * A diff as fixed-height rows, for drawing only the rows on screen.
 *
 * Every row is 20 px but a file's head, the gap between files and the
 * comment box under a line (the one row whose height is measured). Lines
 * do not wrap; the list is as wide as its longest line, so the width does
 * not jump while scrolling.
 */
export const LINE = 20;
const HEAD = 34;
const GAP = 12;

/** The rows of `files`, with the comment box under the line whose key is `open`. */
export function diffRows(files, open) {
  const rows = [];
  files.forEach((file, fi) => {
    rows.push({ kind: "head", file, first: fi === 0 });
    if (file.binary) rows.push({ kind: "note", file, text: "A binary file; not shown." });
    for (const h of file.hunks) {
      rows.push({ kind: "hunk", file, header: h.header });
      for (const line of h.lines) {
        const at = line.new ?? line.old;
        const key = `${file.path}:${at}`;
        rows.push({ kind: "line", file, line, at, key });
        if (key === open) rows.push({ kind: "comment", file, line, at, key });
      }
    }
    rows.push({ kind: "end", file });
  });
  return rows;
}

/** Each row's top, and the total height at the end; `comment` is the measured comment box. */
export function rowTops(rows, comment) {
  const tops = new Float64Array(rows.length + 1);
  let y = 0;
  rows.forEach((r, i) => {
    tops[i] = y;
    y += r.kind === "head" ? HEAD + (r.first ? 0 : GAP) : r.kind === "comment" ? comment : r.kind === "end" ? 1 : r.kind === "note" ? 2 * LINE : LINE;
  });
  tops[rows.length] = y;
  return tops;
}

/** The first row whose bottom is below `y`. */
export function rowAt(tops, y) {
  let lo = 0;
  let hi = tops.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return Math.max(0, lo);
}

/** The longest line, in characters (a tab counts as four, as drawn). */
export function widest(files) {
  let n = 0;
  for (const f of files) {
    n = Math.max(n, f.path.length + (f.oldPath?.length ?? 0) + 24);
    for (const h of f.hunks) {
      n = Math.max(n, h.header.length);
      for (const l of h.lines) {
        const len = l.text.length + 3 * (l.text.split("\t").length - 1);
        if (len > n) n = len;
      }
    }
  }
  return n;
}
