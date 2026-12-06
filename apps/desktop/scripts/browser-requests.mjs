/**
 * What does the browser's network do that no page asked for? Starts the app
 * with Chromium's own network log on, opens two tabs on local fixture pages,
 * leaves them idle, quits, and lists every address the whole app tried to
 * reach, split into "to this computer" and "anywhere else".
 *
 *   node scripts/browser-requests.mjs [seconds idle, default 60]
 *
 * With no network the attempts still show: the log records the try, not the
 * answer. Anything under "anywhere else" is a request nobody typed; the
 * docs (docs/guide/browser.md) list what is left and what is switched off.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch, prepare, until, whenShown } from "./bench/launch.mjs";
import { startFixtures } from "./bench/browser-fixtures.mjs";

if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.SOCHEN_BENCH_XVFB) {
  const r = spawnSync("xvfb-run", ["-a", "-s", "-screen 0 1600x1000x24", process.execPath, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, SOCHEN_BENCH_XVFB: "1" } });
  process.exit(r.status ?? 1);
}

const idle = Number(process.argv[2] ?? 60);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = mkdtempSync(join(tmpdir(), "sochen-browser-requests-"));
const fixtures = await startFixtures();
const data = await prepare(join(root, "run"));
mkdirSync(join(root, "run", "home", "Downloads"), { recursive: true });
const netlog = join(root, "net.json");
const app = await launch(data, { inspect: false, args: [`--log-net-log=${netlog}`, "--net-log-capture-mode=Default"] });
const { page } = app;
const act = (spec) => page.eval(`window.sochen.browserDo(${JSON.stringify(spec)})`);
const key = async (k, code, vk, modifiers = 0) => {
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, modifiers, windowsVirtualKeyCode: vk });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, modifiers, windowsVirtualKeyCode: vk });
};
try {
  await whenShown(page, ".timeline h1");
  await sleep(1500);
  await key("b", "KeyB", 66, 2);
  await until(page, `document.querySelector(".browser-pane") !== null`, { timeout: 15_000 });
  for (const n of [1, 2]) {
    await act({ action: "new" });
    await act({ action: "go", text: `${fixtures.origin}/page/${n}` });
    await act({ action: "httpAllow" });
    await sleep(800);
  }
  // A control, so an empty list below means "nothing", not "the log missed the browser": one lookup a person typed.
  await act({ action: "new" });
  await act({ action: "go", text: "https://control-lookup.invalid/" });
  await sleep(1500);
  console.log(`idle for ${idle} s with three tabs open…`);
  await sleep(idle * 1000);
} finally {
  await app.close();
  await fixtures.close();
}

// The log is one JSON document: { constants, events: [...] }.
const log = JSON.parse(readFileSync(netlog, "utf8"));
const types = Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([k, v]) => [v, k]));
const seen = new Map(); // "kind host" → count
const add = (kind, host) => {
  if (!host) return;
  const key = `${kind}\t${host}`;
  seen.set(key, (seen.get(key) ?? 0) + 1);
};
for (const e of log.events) {
  const name = types[e.type];
  const p = e.params ?? {};
  if (name === "URL_REQUEST_START_JOB" && p.url) {
    try {
      const u = new URL(p.url);
      add("url", `${u.protocol}//${u.host}`);
    } catch {
      add("url", String(p.url).slice(0, 60));
    }
  } else if (/HOST_RESOLVER_MANAGER_REQUEST$/.test(name) && p.host) add("dns", String(p.host).replace(/:\d+$/, ""));
  else if (name === "TCP_CONNECT_ATTEMPT" && p.address) add("tcp", String(p.address));
  else if (name === "QUIC_SESSION" && p.host) add("quic", String(p.host));
}
const local = /^(127\.|\[::1\]|::1|localhost|0\.0\.0\.0)/;
const rows = [...seen].map(([k, n]) => ({ kind: k.split("\t")[0], host: k.split("\t")[1], n }));
const isLocal = (h) => local.test(h.replace(/^\w+:\/\//, ""));
console.log("\nTo this computer:");
for (const r of rows.filter((x) => isLocal(x.host)).sort((a, b) => a.host.localeCompare(b.host))) console.log(`  ${r.kind.padEnd(4)} ${r.host}  x${r.n}`);
console.log("\nAnywhere else:");
const away = rows.filter((x) => !isLocal(x.host));
for (const r of away.sort((a, b) => a.host.localeCompare(b.host))) console.log(`  ${r.kind.padEnd(4)} ${r.host}  x${r.n}`);
if (!away.length) console.log("  (nothing)");
writeFileSync(join(root, "summary.json"), JSON.stringify(rows, null, 2));
rmSync(root, { recursive: true, force: true });
