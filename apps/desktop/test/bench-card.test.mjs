import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compareMetric, summarize } from "../scripts/bench/compare.mjs";
import { commitRange, cssVariables, footerNotes, makeCard, renderCard, selectTiles, themes, tileData } from "../scripts/bench/release-card.mjs";

const metric = (id, label, a, b, extra = {}) => {
  const m = { id, label, path: id, unit: extra.unit ?? "ms", better: extra.better ?? "lower", ...extra };
  return compareMetric(m, summarize(a), summarize(b));
};
const side = (os, ref, commit, runner) => ({ ref, commit, args: ["--repeat", "5", "--runs", "5"], repeat: 5, quick: false, machine: { cpu: "Test(R) CPU", cpus: 4, memGB: 16, runner } });
const compareOf = (os, metrics, runner = null) => ({ os, a: side(os, "v0.1.0", "a".repeat(40), runner), b: side(os, "main", "b".repeat(40), runner), metrics });

// Five rounds each; ranges apart where the change is real.
const real = (before, after) => [[before, before + 2, before - 2, before + 1, before - 1], [after, after + 2, after - 2, after + 1, after - 1]];
const mk = (id, label, before, after, extra) => metric(id, label, ...real(before, after), extra);

const linux = compareOf("Linux", [
  mk("idle0.memory.primary", "Idle, no tasks: PSS", 400, 300, { unit: "MB", measure: "PSS" }),
  mk("idle0.cpu", "Idle, no tasks: CPU", 2, 1, { unit: "% of a core" }),
  mk("startup.timeline", "Warm start: timeline drawn", 900, 700),
  mk("startup.fcp", "Warm start: first contentful paint", 500, 400),
  mk("stream.longtasks", "Streaming: long tasks, total", 800, 400),
  mk("history.state", "2,000 tasks: state() round trip p50", 50, 49), // 2 %: under the threshold
  mk("store.single", "Store: appends per second, one at a time", 1000, 1500, { unit: "/s", better: "higher" }),
  mk("workspace.diff", "Workspace: diff shown", 1000, 1300), // worse
  metric("idle50x5.cpu", "45 + 5: CPU", [5, 6, 7, 5, 6], [5, 6, 6, 5, 7], { unit: "% of a core" }), // within noise
], "GitHub Actions ubuntu runner (shared)");
const windows = compareOf("Windows", [
  mk("idle0.memory.primary", "Idle, no tasks: private working set", 500, 450, { unit: "MB", measure: "private working set" }),
  mk("idle0.cpu", "Idle, no tasks: CPU", 3, 3.05),
  mk("startup.timeline", "Warm start: timeline drawn", 1200, 900),
  mk("stream.longtasks", "Streaming: long tasks, total", 900, 899),
], "GitHub Actions windows runner (shared)");

test("tiles: both OSes first, then one OS, within noise and worse never, one start-up tile, a floor on the change", () => {
  const picked = selectTiles({ Linux: linux, Windows: windows });
  const ids = picked.map((p) => p.id);
  assert.deepEqual(new Set(ids.slice(0, 2)), new Set(["startup.timeline", "idle0.memory.primary"]), "the two that improved on both OSes lead");
  assert.ok(picked[0].both && picked[1].both);
  assert.ok(!ids.includes("idle50x5.cpu"), "within noise");
  assert.ok(!ids.includes("workspace.diff"), "worse");
  assert.ok(!ids.includes("history.state"), "2 % is under the 5 % floor");
  assert.ok(!ids.includes("idle0.cpu"), "unchanged on Windows and a 50 % drop on Linux alone is still a Linux tile");
  assert.equal(ids.filter((i) => i.startsWith("startup")).length, 1);
  assert.ok(ids.includes("stream.longtasks") && ids.includes("store.single"));
  assert.ok(picked.length >= 4 && picked.length <= 6);
});

test("a tile for one OS says so, and says what the other OS saw", () => {
  const tiles = tileData(selectTiles({ Linux: linux, Windows: windows }), { Linux: linux, Windows: windows });
  const lt = tiles.find((t) => t.id === "stream.longtasks");
  assert.equal(lt.rows.length, 1);
  assert.equal(lt.rows[0].os, "Linux");
  assert.match(lt.headlineNote, /Linux only/);
  assert.deepEqual(lt.others, [{ os: "Windows", verdict: "within noise" }]);
  const mem = tiles.find((t) => t.id === "idle0.memory.primary");
  assert.deepEqual(mem.rows.map((r) => [r.os, r.measure]), [["Linux", "PSS"], ["Windows", "private working set"]]);
  assert.equal(mem.headline, "−10", "the weaker of the two OSes: Linux -25 %, Windows -10 %");
  assert.equal(mem.rows[0].before, "400 MB");
  assert.equal(mem.rows[0].after, "300 MB");
  assert.match(mem.rows[0].machine, /ubuntu/);
  assert.equal(tiles.find((t) => t.id === "store.single").rows[0].pct, "+50", "a higher-is-better rate going up");
});

test("the card is self-contained HTML in the app's own colours and fonts, light and dark", () => {
  const css = readFileSync(new URL("../renderer/src/styles.css", import.meta.url), "utf8");
  const t = themes(css);
  assert.equal(t.dark["--bg"], "#14110e");
  assert.equal(t.light["--bg"], "#f6f2ea");
  assert.match(t.light["--sans"], /Geist Sans/, "the day palette keeps the fonts");
  assert.equal(cssVariables(css, ":root")["--sans"].split(",")[0], '"Geist Sans"');
  const compares = { Linux: linux, Windows: windows };
  const tiles = tileData(selectTiles(compares), compares);
  const footer = { commands: ["pnpm --filter desktop bench -- --repeat 5"], range: commitRange(compares).text, notes: footerNotes(compares, tiles) };
  const html = renderCard({ tiles, compares, version: "1.2.3", theme: "light", vars: t.light, footer });
  assert.match(html, /Sochen Board 1\.2\.3/);
  assert.match(html, /--bg:#f6f2ea/);
  assert.match(html, /font\/woff2;base64,/);
  assert.doesNotMatch(html, /(src|href)="https?:/, "nothing is fetched when the page opens");
  assert.match(html, /pnpm --filter desktop bench -- --repeat 5/);
  assert.match(html, /aaaaaaaaa/);
  assert.match(html, /shared CI runners/);
  assert.match(html, /1 metric got worse beyond noise/);
  assert.match(html, /Windows has no PSS/);
  assert.match(html, /private working set/);
});

test("fewer than 4 qualifying metrics writes nothing; commits that differ between OSes are refused", async () => {
  const thin = { Linux: compareOf("Linux", [mk("idle0.memory.primary", "m", 400, 300, { unit: "MB" })]) };
  const out = mkdtempSync(join(tmpdir(), "sochen-card-"));
  await assert.rejects(makeCard({ compares: thin, version: "1.0.0", out, png: false }), /only 1 metric improved beyond noise/);
  const other = compareOf("Windows", []);
  other.b.commit = "c".repeat(40);
  assert.throws(() => commitRange({ Linux: linux, Windows: other }), /different commits/);
});

test("makeCard writes both themes and a json of what is on the card (no PNG here)", async () => {
  const out = mkdtempSync(join(tmpdir(), "sochen-card-"));
  const { written } = await makeCard({ compares: { Linux: linux, Windows: windows }, version: "1.2.3", out, png: false });
  assert.deepEqual(written.map((f) => f.split(/[\\/]/).pop()).sort(), ["card-dark.html", "card-light.html", "card.json"]);
  const json = JSON.parse(readFileSync(join(out, "card.json"), "utf8"));
  assert.ok(json.tiles.every((t) => t.rows.every((r) => /^[−+]\d/.test(r.pct))));
});
