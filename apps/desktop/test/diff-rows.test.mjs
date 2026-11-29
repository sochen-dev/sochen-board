import { test } from "node:test";
import assert from "node:assert/strict";
import { LINE, diffRows, rowAt, rowTops, widest } from "../shared/diff-rows.mjs";

const file = (path, n, { binary = false } = {}) => ({
  path, oldPath: null, status: "modified", binary, added: n, removed: 0,
  hunks: binary ? [] : [{ header: "@@ -1 +1 @@", lines: Array.from({ length: n }, (_, i) => ({ kind: "add", text: `line ${i}\tend`, old: null, new: i + 1 })) }],
});

test("a diff is a head, its hunks and lines, and an end per file; the open line gets its comment row", () => {
  const files = [file("a.mjs", 3), file("b.png", 0, { binary: true }), file("c.mjs", 2)];
  const rows = diffRows(files, "c.mjs:2");
  assert.deepEqual(rows.map((r) => r.kind), ["head", "hunk", "line", "line", "line", "end", "head", "note", "end", "head", "hunk", "line", "line", "comment", "end"]);
  assert.equal(rows.find((r) => r.kind === "comment").key, "c.mjs:2");
});

test("rows are 20 px but heads, gaps, notes and the measured comment box; finding a row by height is exact", () => {
  const rows = diffRows([file("a.mjs", 5000), file("c.mjs", 10)], "c.mjs:3");
  const tops = rowTops(rows, 137);
  assert.equal(tops[0], 0);
  assert.equal(tops[1], 34); // the first head has no gap above it
  assert.equal(tops[2], 34 + LINE);
  const second = rows.findIndex((r, i) => r.kind === "head" && i > 0);
  assert.equal(tops[second + 1] - tops[second], 46);
  const comment = rows.findIndex((r) => r.kind === "comment");
  assert.equal(tops[comment + 1] - tops[comment], 137);
  for (const y of [0, 33, 34, 35, 5000, 54321, tops[comment] + 1, tops.at(-1) - 1]) {
    const i = rowAt(tops, y);
    assert.ok(tops[i] <= y && y < tops[i + 1], `y ${y} → row ${i}`);
  }
  assert.equal(rowAt(tops, -50), 0);
  assert.equal(rowAt(tops, 1e9), rows.length - 1);
});

test("the list is as wide as its longest line, tabs drawn four wide", () => {
  assert.equal(widest([{ path: "a", oldPath: null, hunks: [{ header: "@@", lines: [{ text: "x".repeat(100) + "\t" }] }] }]), 104);
});
