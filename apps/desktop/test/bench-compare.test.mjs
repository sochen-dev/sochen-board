import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compare, compareCommand, compareMetric, markdown, summarize, valuesOf } from "../scripts/bench/compare.mjs";

const WIN_MEMORY = { primary: "privateWorkingSet", primaryLabel: "private working set", secondary: "workingSet", secondaryLabel: "working set", note: "Windows has no PSS" };

/** A results.json with `rounds`: each round is { idle0: { memory, cpu }, startup: { warm: [...] } }. */
function results({ platform = "linux", pss = [], cpu = [], warm = [], store = [], ref = "x", runner = null, repeat } = {}) {
  const memory = platform === "win32" ? WIN_MEMORY : undefined;
  const key = platform === "win32" ? "privateWorkingSetMB" : "pssMB";
  const n = Math.max(pss.length, cpu.length, warm.length, store.length);
  const rounds = Array.from({ length: n }, (_, i) => ({
    ...(pss.length || cpu.length ? { idle0: { memory: { [key]: pss[i] }, cpu: { percent: cpu[i] } } } : {}),
    ...(warm.length ? { startup: { warm: [{ timelineMs: warm[i] }, { timelineMs: warm[i] + 1 }] } } : {}),
    ...(store.length ? { store: { write: { singlePerSecond: store[i] } } } : {}),
  }));
  return {
    profile: "default",
    quick: false,
    options: { repeat: repeat ?? n, runs: 2, settings: null, limitNotes: [] },
    startedAt: "2026-01-01T00:00:00Z",
    machine: { cpu: "Test CPU", cpus: 4, memGB: 16, os: "test", platform, osName: platform === "win32" ? "Windows" : "Linux", runner, ...(memory ? { memory } : {}) },
    source: { commit: "a".repeat(40), ref, version: "0.0.0" },
    results: rounds[0] ?? {},
    rounds,
  };
}
const put = (dir, report) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "results.json"), JSON.stringify(report));
  return dir;
};
const find = (c, id) => c.metrics.find((m) => m.id === id);

test("median and range, with an even count", () => {
  assert.deepEqual(summarize([5, 1, 3, 2]), { n: 4, median: 2.5, min: 1, max: 5 });
  assert.equal(summarize([]), null);
});

test("overlapping ranges are within noise and never eligible, however big the change in medians", () => {
  const m = { id: "m", label: "m", path: "m", unit: "ms", better: "lower" };
  // A: 100-140 (median 120); B: 90-130 (median 100): a 17 % drop, but the ranges overlap.
  const r = compareMetric(m, { n: 5, median: 120, min: 100, max: 140 }, { n: 5, median: 100, min: 90, max: 130 });
  assert.equal(r.verdict, "within noise");
  assert.equal(r.overlap, true);
  assert.equal(r.eligibleForCard, false);
  assert.equal(r.changePct, -16.7);
  // Touching at one value counts as overlapping.
  assert.equal(compareMetric(m, { n: 3, median: 10, min: 8, max: 12 }, { n: 3, median: 8, min: 6, max: 8 }).verdict, "within noise");
});

test("a drop whose ranges are apart is an improvement and eligible; a rise is worse and not", () => {
  const m = { id: "m", label: "m", path: "m", unit: "MB", better: "lower" };
  const A = { n: 5, median: 400, min: 395, max: 410 };
  const B = { n: 5, median: 300, min: 295, max: 305 };
  const better = compareMetric(m, A, B);
  assert.equal(better.verdict, "improved");
  assert.equal(better.eligibleForCard, true);
  assert.equal(better.changePct, -25);
  const worse = compareMetric(m, B, A);
  assert.equal(worse.verdict, "worse");
  assert.equal(worse.eligibleForCard, false);
  // Higher is better for a rate.
  const rate = { ...m, better: "higher" };
  assert.equal(compareMetric(rate, B, A).verdict, "improved");
  assert.equal(compareMetric(rate, A, B).verdict, "worse");
});

test("one round on a side is not a result, except for a size, which has no spread", () => {
  const m = { id: "m", label: "m", path: "m", unit: "ms", better: "lower" };
  const one = compareMetric(m, { n: 1, median: 100, min: 100, max: 100 }, { n: 1, median: 50, min: 50, max: 50 });
  assert.equal(one.verdict, "too few rounds");
  assert.equal(one.eligibleForCard, false);
  const size = { ...m, deterministic: true };
  assert.equal(compareMetric(size, { n: 1, median: 100, min: 100, max: 100 }, { n: 1, median: 90, min: 90, max: 90 }).eligibleForCard, true);
  assert.equal(compareMetric(size, { n: 1, median: 100, min: 100, max: 100 }, { n: 1, median: 100, min: 100, max: 100 }).verdict, "within noise");
});

test("a metric missing from a side is not judged", () => {
  const m = { id: "m", label: "m", path: "m", unit: "ms", better: "lower" };
  assert.equal(compareMetric(m, null, { n: 3, median: 1, min: 1, max: 1 }).verdict, "not in both");
  assert.equal(compareMetric(m, { n: 3, median: 0, min: 0, max: 0 }, { n: 3, median: 5, min: 4, max: 6 }).eligibleForCard, false, "no percentage from 0");
});

test("values come from every round, and the warm starts of all rounds are pooled", () => {
  const r = results({ pss: [1, 2, 3], warm: [10, 20, 30] });
  assert.deepEqual(valuesOf(r, "idle0.memory.pssMB"), [1, 2, 3]);
  assert.deepEqual(valuesOf(r, "startup.warm.*.timelineMs"), [10, 11, 20, 21, 30, 31]);
  assert.deepEqual(valuesOf({ results: { idle0: { cpu: { percent: 4 } } } }, "idle0.cpu.percent"), [4], "a single run is one round");
});

test("two folders compare end to end, with files written and a window-clear improvement found", () => {
  const root = mkdtempSync(join(tmpdir(), "sochen-compare-"));
  const a = put(join(root, "a"), results({ pss: [400, 402, 404, 401, 403], cpu: [2, 2.1, 1.9, 2, 2], warm: [900, 910, 905, 902, 908], store: [1000, 1010, 990, 1005, 995], ref: "v0.1.0" }));
  const b = put(join(root, "b"), results({ pss: [300, 302, 301, 299, 303], cpu: [2.05, 1.95, 2.1, 2, 1.9], warm: [880, 940, 905, 870, 930], store: [1500, 1490, 1510, 1505, 1495], ref: "main" }));
  const c = compare(a, b);
  assert.equal(c.os, "Linux");
  assert.equal(c.a.ref, "v0.1.0");
  assert.equal(find(c, "idle0.memory.primary").verdict, "improved");
  assert.equal(find(c, "idle0.memory.primary").measure, "PSS");
  assert.equal(find(c, "idle0.cpu").verdict, "within noise");
  assert.equal(find(c, "startup.timeline").verdict, "within noise");
  assert.equal(find(c, "store.single").verdict, "improved");
  assert.equal(find(c, "store.single").eligibleForCard, true);
  assert.equal(find(c, "idle0.cpu").eligibleForCard, false);
  const md = markdown(c);
  assert.match(md, /within noise/);
  assert.match(md, /\*\*improved\*\*/);
  const out = join(root, "out");
  const code = compareCommand([a, b], { out });
  assert.equal(code, 0);
  assert.equal(JSON.parse(readFileSync(join(out, "compare.json"), "utf8")).metrics.length, c.metrics.length);
  assert.match(readFileSync(join(out, "compare.md"), "utf8"), /Benchmark comparison: Linux/);
});

test("a Windows comparison names the private working set and never PSS", () => {
  const root = mkdtempSync(join(tmpdir(), "sochen-compare-"));
  const a = put(join(root, "a"), results({ platform: "win32", pss: [500, 505, 495, 502, 498], runner: "GitHub Actions" }));
  const b = put(join(root, "b"), results({ platform: "win32", pss: [400, 405, 395, 402, 398], runner: "GitHub Actions" }));
  const c = compare(a, b);
  const m = find(c, "idle0.memory.primary");
  assert.equal(m.field, "idle0.memory.privateWorkingSetMB");
  assert.equal(m.measure, "private working set");
  assert.equal(m.verdict, "improved");
  assert.ok(!/PSS/.test(JSON.stringify(c.metrics.map((x) => [x.label, x.measure]))), "no metric label says PSS");
  assert.match(c.warnings.join(" "), /not PSS/);
});

test("runs from different OSes are refused, different machines are warned about", () => {
  const root = mkdtempSync(join(tmpdir(), "sochen-compare-"));
  const lin = put(join(root, "l"), results({ pss: [1, 2, 3, 4, 5] }));
  const win = put(join(root, "w"), results({ platform: "win32", pss: [1, 2, 3, 4, 5] }));
  assert.throws(() => compare(lin, win), /same OS/);
  const other = results({ pss: [1, 2, 3, 4, 5] });
  other.machine.cpu = "Another CPU";
  other.machine.runner = "other runner";
  const c = compare(lin, put(join(root, "o"), other));
  assert.match(c.warnings.join("\n"), /different CPUs/);
  assert.match(c.warnings.join("\n"), /different runners/);
  assert.equal(compareCommand([lin], {}), 2);
});

test("fewer than 5 rounds earns a warning, and one round judges nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "sochen-compare-"));
  const a = put(join(root, "a"), results({ pss: [400] }));
  const b = put(join(root, "b"), results({ pss: [300] }));
  const c = compare(a, b);
  assert.equal(find(c, "idle0.memory.primary").verdict, "too few rounds");
  assert.match(c.warnings.join("\n"), /fewer than 5 rounds/);
});
