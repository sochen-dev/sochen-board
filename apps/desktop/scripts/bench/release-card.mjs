/**
 * The release card: a few measured before-and-after figures for a release, as an HTML page and a
 * PNG, in light and dark. Every number on it is in a compare.json that `bench --compare` wrote;
 * nothing is typed in, estimated or rounded up.
 *
 *   pnpm --filter desktop release-card -- --linux <compare.json> --windows <compare.json> \
 *       --version X.Y.Z --out <dir>
 *
 * Either OS may be left out (the tiles then say which OS they come from). Options:
 *   --min-change N   smallest change (percent) worth a tile, default 5
 *   --max-tiles N    at most this many tiles, default 6 (never more than 6)
 *   --allow-fewer    write the card with fewer than 4 tiles instead of stopping
 *   --banner TEXT    a line across the top of the card, for a draft or a layout test ("not a measurement")
 *
 * Which metrics get a tile: only those that improved beyond noise (the before and after ranges do
 * not overlap; compare.mjs) with at least 2 rounds a side. A metric that did so on both OSes comes
 * first; one that did on a single OS comes after it, labelled with that OS and with what the other
 * OS saw. Memory is each OS's own measure: PSS on Linux, the private working set on Windows, and
 * the tile says which. A change for the worse is never hidden: the footer counts them.
 *
 * Colours and fonts are the app's own: read from renderer/src/styles.css and the Geist files the
 * renderer ships, and embedded, so the HTML opens the same anywhere. The PNG is drawn by
 * Playwright's headless Chromium (not a dependency of the repo: see loadPlaywright()).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const MINUS = "−";

/** The `--name: value;` pairs of the first CSS block that opens with `selector`. */
export function cssVariables(css, selector) {
  const at = css.indexOf(`${selector} {`);
  if (at < 0) throw new Error(`no ${selector} block in the renderer's styles`);
  const block = css.slice(at, css.indexOf("}", at));
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

/** The app's two palettes (dusk and day) from its own stylesheet. */
export function themes(css = readFileSync(join(APP, "renderer", "src", "styles.css"), "utf8")) {
  const dark = cssVariables(css, ":root");
  // The day block only overrides colours; fonts and the rest come from the base block.
  return { dark, light: { ...dark, ...cssVariables(css, ':root[data-theme="light"]') } };
}

const AREA = (id) => id.split(".")[0];

/**
 * The tiles for the card: from `compares` (an object of OS name to compare.json) the metrics that
 * improved beyond noise, those on both OSes first, then the strongest on one, no more than two from
 * one area of the app (start, idle, streaming...) and never both memory measures of a scenario.
 */
export function selectTiles(compares, { minChange = 5, maxTiles = 6 } = {}) {
  const oses = Object.keys(compares);
  const byId = new Map();
  for (const os of oses) {
    for (const m of compares[os].metrics) {
      if (!byId.has(m.id)) byId.set(m.id, {});
      byId.get(m.id)[os] = m;
    }
  }
  const strong = (m) => m && m.eligibleForCard && Math.abs(m.changePct ?? 0) >= minChange;
  const candidates = [];
  for (const [id, perOs] of byId) {
    if (id.endsWith(".secondary")) continue; // RSS and the working set: the primary figure speaks for the scenario
    const winners = oses.filter((os) => strong(perOs[os]));
    if (!winners.length) continue;
    const both = oses.length > 1 && winners.length === oses.length;
    const weakest = Math.min(...winners.map((os) => Math.abs(perOs[os].changePct)));
    const strongest = Math.max(...winners.map((os) => Math.abs(perOs[os].changePct)));
    candidates.push({ id, perOs, winners, both, score: both ? weakest : strongest });
  }
  // Both OSes first (by their weaker change), then one OS (by its change).
  candidates.sort((a, b) => Number(b.both) - Number(a.both) || b.score - a.score);
  const picked = [];
  const perArea = {};
  for (const c of candidates) {
    if (picked.length >= Math.min(6, maxTiles)) break;
    if ((perArea[AREA(c.id)] ?? 0) >= 2) continue;
    // One start-up tile is enough: its four figures are the same story.
    if (AREA(c.id) === "startup" && perArea.startup) continue;
    picked.push(c);
    perArea[AREA(c.id)] = (perArea[AREA(c.id)] ?? 0) + 1;
  }
  return picked;
}

const shortCpu = (cpu = "") => cpu.replace(/\((R|TM)\)/g, "").replace(/\s+(CPU|Processor)\b/g, "").replace(/\s+/g, " ").trim();
/** "Linux: 4 × Intel Xeon @ 2.30GHz, 16.9 GB" or the CI runner's name. */
export function machineLine(side) {
  const m = side.machine ?? {};
  return m.runner ?? `${m.cpus} × ${shortCpu(m.cpu)} · ${m.memGB} GB`;
}

const fmt = (x) => {
  const a = Math.abs(x);
  const s = a >= 100 ? String(Math.round(x)) : a >= 10 ? String(Math.round(x * 10) / 10) : String(Math.round(x * 100) / 100);
  return s;
};
const pct = (p) => `${p < 0 ? MINUS : "+"}${Math.abs(p) >= 10 ? Math.round(Math.abs(p)) : Math.abs(p).toFixed(1)}`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** The ordinary description of one OS's side of a tile. */
function rowOf(os, m, compare) {
  return {
    os,
    pct: pct(m.changePct),
    before: `${fmt(m.a.median)} ${m.unit}`,
    after: `${fmt(m.b.median)} ${m.unit}`,
    measure: m.measure ?? null,
    n: Math.min(m.a.n, m.b.n),
    machine: machineLine(compare.b),
  };
}

/** What the tile data says, as plain objects (the HTML is drawn from these; the tests read them). */
export function tileData(picked, compares) {
  return picked.map((c) => {
    const any = c.perOs[c.winners[0]];
    const rows = c.winners.map((os) => rowOf(os, c.perOs[os], compares[os]));
    const others = Object.keys(compares)
      .filter((os) => !c.winners.includes(os))
      .map((os) => {
        const m = c.perOs[os];
        return { os, verdict: m ? (m.verdict === "improved" ? "improved by less than the threshold" : m.verdict) : "not measured" };
      });
    // The headline is the weaker of the OSes' changes: the claim that holds on every OS shown.
    const weakest = rows.reduce((w, r) => (Math.abs(parseFloat(r.pct.replace(MINUS, "-"))) < Math.abs(parseFloat(w.pct.replace(MINUS, "-"))) ? r : w));
    return {
      id: c.id,
      label: any.label,
      headline: weakest.pct,
      headlineNote: rows.length > 1 ? `at least, on both ${rows.map((r) => r.os).join(" and ")}` : `on ${rows[0].os} only`,
      rows,
      others,
      memory: c.id.includes(".memory.") || c.id.endsWith(".peak"),
    };
  });
}

/** The command a reader types, from the options the run recorded. */
export function commandLines(compares) {
  const first = Object.values(compares)[0];
  const args = (first.a.args ?? []).join(" ");
  return [`pnpm --filter desktop bench -- ${args}`.trim(), "pnpm --filter desktop bench -- --compare <before-folder> <after-folder>"];
}

const sha = (x) => (x ? x.slice(0, 9) : null);
export function commitRange(compares) {
  const first = Object.values(compares)[0];
  const a = first.a;
  const b = first.b;
  for (const [os, c] of Object.entries(compares)) {
    if (c.a.commit !== first.a.commit || c.b.commit !== first.b.commit) throw new Error(`the ${os} comparison measured different commits from the others: a card needs one commit range`);
  }
  const name = (x) => [x.ref, sha(x.commit)].filter(Boolean).join(" ");
  return { text: sha(a.commit) && sha(b.commit) ? `${name(a)} .. ${name(b)}` : `${name(a) || "before"} .. ${name(b) || "after"} (commit ids not recorded)`, before: a, after: b };
}

let fontCss = null;
function fonts() {
  if (fontCss) return fontCss;
  const face = (family, pkg, weight) => {
    const file = join(APP, "node_modules", "@fontsource", pkg, "files", `${pkg}-latin-${weight}-normal.woff2`);
    return `@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};src:url(data:font/woff2;base64,${readFileSync(file).toString("base64")}) format("woff2")}`;
  };
  fontCss = [400, 500, 600].map((w) => face("Geist Sans", "geist-sans", w)).concat([400, 500].map((w) => face("Geist Mono", "geist-mono", w))).join("\n");
  return fontCss;
}

/** The card as one self-contained HTML page, in one theme. */
export function renderCard({ tiles, compares, version, theme, vars, footer, banner = null }) {
  const mark = readFileSync(join(APP, "build", "icon.svg"), "utf8").replace(/<title>.*?<\/title>/s, "").replace(/\swidth="256"\s+height="256"/, ' width="44" height="44"');
  const cols = tiles.length <= 4 ? 2 : 3;
  const osChips = Object.entries(compares).map(([os, c]) => `<span class="chip">${esc(os)}</span>`).join("");
  const tileHtml = tiles
    .map(
      (t) => `
    <section class="tile">
      <h2>${esc(t.label)}</h2>
      <div class="big">${esc(t.headline)}<span class="u">%</span></div>
      <div class="bignote">${esc(t.headlineNote)}</div>
      ${t.rows
        .map(
          (r) => `<div class="row">
        <div class="rowhead"><b>${esc(r.os)}</b><span class="rp">${esc(r.pct)} %</span></div>
        <div class="vals">${esc(r.before)} <i>to</i> ${esc(r.after)}</div>
        <div class="meta">${r.measure ? `${esc(r.measure)} · ` : ""}median of ${r.n} · ${esc(r.machine)}</div>
      </div>`,
        )
        .join("")}
      ${t.others.map((o) => `<div class="other">${esc(o.os)}: ${esc(o.verdict)}</div>`).join("")}
      ${t.memory && Object.keys(compares).length > 1 ? `<div class="other">Each OS's own measure; Windows has no PSS.</div>` : ""}
    </section>`,
    )
    .join("");
  const css = Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(";");
  return `<!doctype html>
<html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><title>Sochen Board ${esc(version)}: measured</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
${fonts()}
:root{${css};color-scheme:${theme}}
*{box-sizing:border-box}
html,body{margin:0}
body{background:var(--bg);color:var(--ink);font:14px/20px var(--sans);-webkit-font-smoothing:antialiased;padding:24px}
.card{width:1200px;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:32px;display:flex;flex-direction:column;gap:24px}
header{display:flex;align-items:center;gap:16px}
header svg{flex:none;display:block}
header h1{margin:0;font-size:26px;line-height:32px;font-weight:600;letter-spacing:-0.01em}
header p{margin:0;color:var(--ink-2);font-size:14px}
.banner{border:1px solid var(--failed);background:var(--failed-wash);color:var(--failed);border-radius:6px;padding:6px 12px;font:500 13px/20px var(--sans)}
.chips{margin-left:auto;display:flex;gap:8px}
.chip{border:1px solid var(--control);border-radius:6px;padding:2px 10px;font:500 12px/20px var(--mono);color:var(--ink-2)}
.grid{display:grid;grid-template-columns:repeat(${cols},1fr);gap:16px}
.tile{background:var(--raised);border:1px solid var(--line);border-radius:8px;padding:20px;display:flex;flex-direction:column;gap:6px;min-width:0}
.tile h2{margin:0;font-size:14px;line-height:20px;font-weight:500;color:var(--ink-2)}
.big{font-size:60px;line-height:64px;font-weight:600;letter-spacing:-0.03em;color:var(--pass);font-variant-numeric:tabular-nums}
.big .u{font-size:28px;margin-left:4px;letter-spacing:0}
.bignote{font-size:12px;color:var(--ink-3);margin-bottom:8px}
.row{border-top:1px solid var(--line);padding-top:10px;margin-top:4px}
.rowhead{display:flex;justify-content:space-between;align-items:baseline;font-size:14px}
.rowhead b{font-weight:600}
.rp{font:500 13px/20px var(--mono);color:var(--pass)}
.vals{font:500 15px/24px var(--mono);color:var(--ink)}
.vals i{font-style:normal;font-family:var(--sans);font-size:12px;color:var(--ink-3);margin:0 2px}
.meta{font-size:12px;line-height:16px;color:var(--ink-3)}
.other{font-size:12px;line-height:16px;color:var(--ink-3);margin-top:6px}
footer{border-top:1px solid var(--line);padding-top:16px;display:flex;flex-direction:column;gap:6px;font-size:12px;line-height:18px;color:var(--ink-3)}
footer code{font:400 12px/18px var(--mono);color:var(--ink-2);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:4px 8px;display:block;overflow-wrap:anywhere}
footer b{color:var(--ink-2);font-weight:500}
</style></head>
<body><main class="card">
${banner ? `<div class="banner">${esc(banner)}</div>` : ""}
<header>${mark}<div><h1>Sochen Board ${esc(version)}</h1><p>Measured, not estimated: before and after, same harness, same machine.</p></div><div class="chips">${osChips}</div></header>
<div class="grid">${tileHtml}
</div>
<footer>
<div><b>Reproduce</b></div>
${footer.commands.map((c) => `<code>${esc(c)}</code>`).join("")}
<div><b>Commits</b> ${esc(footer.range)}</div>
<div>${footer.notes.map(esc).join(" ")}</div>
</footer>
</main></body></html>
`;
}

/** The footer's notes: how to read the figures, and what did not improve. */
export function footerNotes(compares, tiles) {
  const notes = [];
  const rounds = Object.values(compares).map((c) => Math.min(c.a.repeat, c.b.repeat));
  notes.push(`Each figure is a median of ${Math.min(...rounds)}${rounds.some((r) => r !== rounds[0]) ? " or more" : ""} rounds. A tile appears only when the before and after ranges do not overlap.`);
  if (Object.values(compares).some((c) => /runner/i.test(c.a.machine?.runner ?? "") || /runner/i.test(c.b.machine?.runner ?? ""))) notes.push("Measured on shared CI runners: use these to compare the two builds here, not as absolute speeds.");
  for (const [os, c] of Object.entries(compares)) {
    const worse = c.metrics.filter((m) => m.verdict === "worse");
    if (worse.length) notes.push(`${os}: ${worse.length} metric${worse.length > 1 ? "s" : ""} got worse beyond noise (${worse.slice(0, 3).map((m) => m.label).join("; ")}${worse.length > 3 ? "; ..." : ""}); see compare.md.`);
  }
  const quick = Object.entries(compares).filter(([, c]) => c.a.quick || c.b.quick).map(([os]) => os);
  if (quick.length) notes.push(`${quick.join(" and ")}: --quick run (shorter windows); do not publish.`);
  return notes;
}

/** Playwright is not a dependency of the repo; find it where a person put it. */
export async function loadPlaywright() {
  const tries = [];
  try {
    return await import("playwright");
  } catch (err) {
    tries.push(err.message);
  }
  const places = [process.env.SOCHEN_PLAYWRIGHT];
  try {
    places.push(join(execFileSync("npm", ["root", "-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], shell: process.platform === "win32" }).trim(), "playwright"));
  } catch {
    // no npm: nothing more to try
  }
  for (const dir of places.filter(Boolean)) {
    try {
      if (existsSync(dir)) return createRequire(pathToFileURL(join(dir, "x.js")))(dir);
    } catch (err) {
      tries.push(err.message);
    }
  }
  throw new Error("Playwright is needed for the PNG and was not found. Install it (npm i -g playwright, then npx playwright install chromium) or set SOCHEN_PLAYWRIGHT to its folder. The HTML was written without it.");
}

/** Build the whole card set: the HTML and PNG of both themes. Returns the files written. */
export async function makeCard({ compares, version, out, minChange = 5, maxTiles = 6, allowFewer = false, png = true, banner = null }) {
  if (!Object.keys(compares).length) throw new Error("give --linux and/or --windows");
  const picked = selectTiles(compares, { minChange, maxTiles });
  if (picked.length < 4 && !allowFewer) {
    throw new Error(`only ${picked.length} metric${picked.length === 1 ? "" : "s"} improved beyond noise by at least ${minChange} % (a card needs 4 to 6). Nothing was written. Measure again with more rounds, or pass --allow-fewer to publish a smaller card.`);
  }
  const tiles = tileData(picked, compares);
  const range = commitRange(compares);
  const footer = { commands: commandLines(compares), range: range.text, notes: footerNotes(compares, tiles) };
  const palettes = themes();
  mkdirSync(out, { recursive: true });
  const written = [];
  for (const theme of ["dark", "light"]) {
    const html = renderCard({ tiles, compares, version, theme, vars: palettes[theme], footer, banner });
    const file = join(out, `card-${theme}.html`);
    writeFileSync(file, html);
    written.push(file);
  }
  writeFileSync(join(out, "card.json"), JSON.stringify({ version, range: range.text, tiles, footer }, null, 2));
  written.push(join(out, "card.json"));
  if (png) {
    const { chromium } = await loadPlaywright();
    const browser = await chromium.launch({ headless: true, args: process.getuid?.() === 0 ? ["--no-sandbox"] : [] });
    try {
      for (const theme of ["dark", "light"]) {
        const page = await browser.newPage({ viewport: { width: 1250, height: 800 }, deviceScaleFactor: 2, colorScheme: theme });
        await page.goto(pathToFileURL(join(out, `card-${theme}.html`)).href);
        await page.evaluate(() => document.fonts.ready);
        const file = join(out, `card-${theme}.png`);
        await page.locator(".card").screenshot({ path: file });
        written.push(file);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }
  return { written, tiles, picked };
}

function parse(argv) {
  const option = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
  };
  return {
    linux: option("linux"),
    windows: option("windows"),
    version: option("version"),
    out: option("out"),
    minChange: Number(option("min-change") ?? 5),
    maxTiles: Number(option("max-tiles") ?? 6),
    allowFewer: argv.includes("--allow-fewer"),
    banner: option("banner"),
    png: !argv.includes("--no-png"),
  };
}

async function main(argv) {
  const a = parse(argv);
  if ((!a.linux && !a.windows) || !a.version || !a.out) {
    console.error("usage: pnpm --filter desktop release-card -- --linux <compare.json> --windows <compare.json> --version X.Y.Z --out <dir>\n(either OS may be left out; --min-change N, --max-tiles N, --allow-fewer, --banner TEXT, --no-png)");
    return 2;
  }
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(a.version)) {
    console.error(`--version should look like 1.2.3, not ${a.version}`);
    return 2;
  }
  const compares = {};
  for (const [os, path] of [["Linux", a.linux], ["Windows", a.windows]]) {
    if (!path) continue;
    const c = JSON.parse(readFileSync(resolve(path), "utf8"));
    if (c.os !== os) throw new Error(`${path} is a ${c.os} comparison, not ${os}`);
    compares[os] = c;
  }
  const { written, tiles } = await makeCard({ compares, version: a.version, out: resolve(a.out), minChange: a.minChange, maxTiles: Math.min(6, a.maxTiles), allowFewer: a.allowFewer, png: a.png, banner: a.banner });
  console.log(`[card] ${tiles.length} tiles: ${tiles.map((t) => `${t.label} ${t.headline} %`).join("; ")}`);
  for (const f of written) console.log(`[card] ${f}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2).filter((x) => x !== "--")).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`[card] ${err.message}`);
      process.exit(1);
    },
  );
}
