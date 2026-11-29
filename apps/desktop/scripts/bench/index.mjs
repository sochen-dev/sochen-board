/**
 * Sochen Board's benchmarks: start time, memory and CPU at rest, a busy
 * agent streaming into an open workspace, lots of history, a big
 * workspace, the store, and what the app weighs. Everything runs on this
 * computer against invented data (launch.mjs, fake-agent.mjs): no network,
 * no real agent, nothing of the person's own.
 *
 *   pnpm --filter desktop bench                     everything, normal speed
 *   pnpm --filter desktop bench -- --profile old-laptop
 *                                                   2 cores, renderer CPU 4x slower
 *   pnpm --filter desktop bench -- --only startup,stream --quick
 *
 * Options:
 *   --only a,b       scenarios: startup idle0 idle50x5 busy5 stream history workspace store size
 *   --quick          shorter windows (a smoke test; numbers are noisier)
 *   --cores N        pin the app to N CPUs        --throttle N  renderer CPU N times slower
 *   --profile old-laptop                          the same as --cores 2 --throttle 4
 *   --package        also lay the app out with electron-builder --dir (installed size)
 *   --installers     also build the Linux deb and AppImage (may fetch packaging tools once)
 *   --out DIR        where results go (default: bench-results/<time>)
 *   --settings JSON  settings for the app on top of the benchmark's own, e.g. '{"hardwareAcceleration":false}'
 *
 * Linux only for now: memory and CPU are read from /proc. Without a display
 * it runs itself under xvfb-run. Results: results.json and results.md.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { APP, ELECTRON } from "./launch.mjs";
import { markdown } from "./report.mjs";
import * as scenarios from "./scenarios.mjs";
import { mainCode, packaged, rendererBundle } from "./size.mjs";

const argv = process.argv.slice(2).filter((a) => a !== "--");
const flag = (name) => argv.includes(`--${name}`);
const option = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

if (platform() !== "linux") {
  console.error("The benchmarks read memory and CPU from /proc, so they run on Linux only for now.");
  process.exit(2);
}
if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.SOCHEN_BENCH_XVFB) {
  const r = spawnSync("xvfb-run", ["-a", "-s", "-screen 0 1920x1080x24", process.execPath, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, SOCHEN_BENCH_XVFB: "1" } });
  if (r.error) {
    console.error("No display, and xvfb-run is not installed.");
    process.exit(2);
  }
  process.exit(r.status ?? 1);
}

if (option("settings")) process.env.SOCHEN_BENCH_SETTINGS = option("settings");
const profile = option("profile", "default");
const oldLaptop = profile === "old-laptop";
const o = {
  quick: flag("quick"),
  cores: Number(option("cores", oldLaptop ? 2 : 0)) || null,
  throttle: Number(option("throttle", oldLaptop ? 4 : 1)) || 1,
  root: join(tmpdir(), `sochen-bench-${process.pid}`),
  log: (line) => console.log(`[bench] ${line}`),
};
const ALL = ["size", "store", "startup", "idle0", "idle50x5", "busy5", "stream", "history", "workspace"];
const only = option("only")?.split(",").map((s) => s.trim()) ?? ALL;
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const out = option("out", join(APP, "bench-results", `${stamp}-${profile}${o.quick ? "-quick" : ""}`));
mkdirSync(out, { recursive: true });

// The pages are served from dist/renderer: build them first if they are missing.
if (!existsSync(join(APP, "dist", "renderer", "index.html"))) {
  o.log("building the renderer");
  execFileSync("pnpm", ["build"], { cwd: APP, stdio: "inherit" });
}

const electronVersion = execFileSync(ELECTRON, ["-p", "process.versions.electron"], { encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }).trim();
const report = {
  profile,
  quick: o.quick,
  options: { cores: o.cores, throttle: o.throttle, settings: option("settings") },
  startedAt: new Date().toISOString(),
  machine: { cpu: cpus()[0]?.model ?? "?", cpus: cpus().length, memGB: Math.round(totalmem() / 1e8) / 10, os: `${platform()} ${release()}`, electron: electronVersion },
  results: {},
};

const steps = {
  size: async () => ({ renderer: rendererBundle(), main: mainCode(), packaged: flag("package") || flag("installers") ? packaged({ installers: flag("installers"), log: o.log }) : null }),
  store: async () => {
    const text = execFileSync(ELECTRON, [join(APP, "scripts", "bench", "store-bench.mjs"), join(o.root, "store"), o.quick ? "quick" : ""], {
      encoding: "utf8",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      cwd: APP,
    });
    return JSON.parse(text.trim().split("\n").at(-1));
  },
  startup: () => scenarios.startup(o),
  idle0: () => scenarios.idle(o, { history: 0, live: 0 }),
  idle50x5: () => scenarios.idle(o, { history: 45, live: 5 }),
  busy5: () => scenarios.idle(o, { history: 0, live: 5, busy: true }),
  stream: () => scenarios.streaming(o, { rate: Number(option("rate", 200)), seconds: 60 }),
  history: () => scenarios.history(o, { tasks: 2000 }),
  workspace: () => scenarios.workspace(o, { lines: 20000, diffLines: 5000 }),
};

for (const name of ALL.filter((n) => only.includes(n))) {
  o.log(`${name}…`);
  const t = Date.now();
  try {
    report.results[name] = await steps[name]();
  } catch (err) {
    report.results[name] = { error: String(err?.stack ?? err).split("\n").slice(0, 3).join(" ") };
    o.log(`${name} failed: ${err.message}`);
  }
  o.log(`${name} done in ${Math.round((Date.now() - t) / 1000)} s`);
  writeFileSync(join(out, "results.json"), JSON.stringify(report, null, 2));
}
report.finishedAt = new Date().toISOString();
writeFileSync(join(out, "results.json"), JSON.stringify(report, null, 2));
writeFileSync(join(out, "results.md"), markdown(report));
console.log(markdown(report));
console.log(`\n[bench] results in ${out}`);
process.exit(0);
