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
 *   --only a,b       scenarios: startup idle0 idle50x5 busy5 browser-idle stream history workspace store size
 *   --quick          shorter windows (a smoke test; numbers are noisier)
 *   --cores N        pin the app to N CPUs        --throttle N  renderer CPU N times slower
 *   --profile old-laptop                          the same as --cores 2 --throttle 4 --memory 1536 --swap 2048 --io 60 --iops 150
 *   --memory MB      the app's memory ceiling (a control group; page cache counts)
 *   --swap MB        a swap file for the run when the machine has no swap
 *   --io MBps        reads from the app's disk, at most this fast  --iops N  and this many a second
 *   --no-limits      none of the four above, even with the old-laptop profile
 *   --runs N         warm starts in startup (default 4; 10 or more for figures to publish)
 *   --repeat N       every scenario N times, in a rotating order; the tables show the
 *                    median of the rounds and a list of ranges (min–max)
 *   --soak-minutes N the soak scenario's length (default 120); soak runs only when named in --only
 *   --screen WxH     the virtual screen under xvfb (default 1920x1080; the window takes 1440x900 of it)
 *   --package        also lay the app out with electron-builder --dir (installed size)
 *   --installers     also build the Linux deb and AppImage (may fetch packaging tools once)
 *   --out DIR        where results go (default: bench-results/<time>)
 *   --settings JSON  settings for the app on top of the benchmark's own, e.g. '{"hardwareAcceleration":false}'
 *
 *   --runner NAME    what to call this machine in the results (default: the CI runner, if any)
 *   --ref NAME       what the build under test is called in the results (default: the git branch or tag)
 *
 * Linux and Windows. Memory and CPU come from /proc on Linux (PSS and RSS) and from
 * PowerShell and CIM on Windows (private working set and working set: Windows has no
 * PSS, so the figures are named for what they are). Without a display, Linux runs
 * itself under xvfb-run; Windows needs no display server. The old-laptop limits
 * (limits.mjs) are Linux's: on Windows they are skipped, and the results say so.
 * Results: results.json and results.md, labelled with the OS. To compare two result
 * folders: `pnpm --filter desktop bench -- --compare DIR_A DIR_B` (compare.mjs).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { APP, ELECTRON } from "./launch.mjs";
import { applyLimits } from "./limits.mjs";
import { markdown } from "./report.mjs";
import * as scenarios from "./scenarios.mjs";
import { MEMORY } from "./procs.mjs";
import { mainCode, packaged, rendererBundle } from "./size.mjs";

const argv = process.argv.slice(2).filter((a) => a !== "--");
const flag = (name) => argv.includes(`--${name}`);
const option = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

if (platform() !== "linux" && platform() !== "win32") {
  console.error("The benchmarks run on Linux and Windows only.");
  process.exit(2);
}
if (platform() === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.SOCHEN_BENCH_XVFB) {
  const screen = /^\d+x\d+$/.test(option("screen") ?? "") ? option("screen") : "1920x1080";
  const r = spawnSync("xvfb-run", ["-a", "-s", `-screen 0 ${screen}x24`, process.execPath, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, SOCHEN_BENCH_XVFB: "1" } });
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
  cores: platform() === "win32" ? null : Number(option("cores", oldLaptop ? 2 : 0)) || null,
  throttle: Number(option("throttle", oldLaptop ? 4 : 1)) || 1,
  runs: Number(option("runs", 0)) || null,
  root: join(tmpdir(), `sochen-bench-${process.pid}`),
  log: (line) => console.log(`[bench] ${line}`),
};
const ALL = ["size", "store", "startup", "idle0", "idle50x5", "busy5", "browser-idle", "stream", "history", "workspace"];
const only = option("only")?.split(",").map((s) => s.trim()) ?? ALL;
const repeat = Math.max(1, Number(option("repeat", 1)) || 1);

// A slow, small machine: a memory ceiling with swap behind it, and a hard disk's reads (limits.mjs).
// Windows has none of this (cgroups, swap files, a read throttle, taskset): skipped, and the results say so.
const windowsNotes =
  platform() === "win32" && (oldLaptop || option("cores") || option("memory") || option("swap") || option("io") || option("iops"))
    ? ["old-laptop limits (CPU pinning, memory ceiling, swap, disk reads) skipped: limits.mjs is Linux only; the renderer CPU throttle still applies. Run on a slow Windows machine itself"]
    : [];
const limits = platform() === "win32"
  ? { procs: [], notes: windowsNotes, applied: {}, cleanup() {} }
  : flag("no-limits")
    ? null
    : applyLimits({
      memoryMB: Number(option("memory", oldLaptop ? 1536 : 0)) || null,
      swapMB: Number(option("swap", oldLaptop ? 2048 : 0)) || null,
      readMBps: Number(option("io", oldLaptop ? 60 : 0)) || null,
      readIops: Number(option("iops", oldLaptop ? 150 : 0)) || null,
      root: o.root,
      disk: APP,
    });
// The swap file and cgroups are undone however the run ends: normally, on a throw, or on Ctrl C.
let limitsUndone = false;
function undoLimits() {
  if (limitsUndone) return;
  limitsUndone = true;
  try {
    limits?.cleanup();
  } catch (err) {
    console.error(`[bench] could not undo the limits: ${err.message}`);
  }
}
process.on("exit", undoLimits);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(130));
o.cgroups = limits?.procs ?? [];
for (const note of limits?.notes ?? []) o.log(note);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const out = option("out", join(APP, "bench-results", `${stamp}-${profile}${o.quick ? "-quick" : ""}`));
mkdirSync(out, { recursive: true });

// The pages are served from dist/renderer: build them first if they are missing.
if (!existsSync(join(APP, "dist", "renderer", "index.html"))) {
  o.log("building the renderer");
  execFileSync("pnpm", ["build"], { cwd: APP, stdio: "inherit" });
}

/** Rounds of results as one: each figure's median, and its range [min, max]. */
function combine(list) {
  const walk = (values) => {
    const present = values.filter((v) => v !== undefined && v !== null);
    if (!present.length) return { median: null, range: null };
    if (present.every((v) => typeof v === "number")) {
      const sorted = [...present].sort((a, b) => a - b);
      return { median: sorted[Math.floor((sorted.length - 1) / 2)], range: [sorted[0], sorted.at(-1)] };
    }
    if (present.every((v) => v && typeof v === "object" && !Array.isArray(v))) {
      const keys = [...new Set(present.flatMap(Object.keys))];
      const median = {};
      const range = {};
      for (const k of keys) {
        const w = walk(present.map((v) => v[k]));
        median[k] = w.median;
        if (w.range !== null) range[k] = w.range;
      }
      return { median, range };
    }
    return { median: present[0], range: null };
  };
  return walk(list);
}

/** A GitHub Actions runner is a shared machine: name it, so a published figure can say so. */
function runnerName() {
  if (process.env.GITHUB_ACTIONS !== "true") return null;
  return `GitHub Actions ${process.env.ImageOS ?? process.env.RUNNER_OS ?? ""} runner (${process.env.RUNNER_NAME ?? "hosted"}, shared)`.replace(/\s+/g, " ");
}

/** The commit under test, from git when this is a checkout (null otherwise). */
function sourceInfo(ref) {
  const git = (...args) => {
    try {
      return execFileSync("git", args, { cwd: APP, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
    } catch {
      return null;
    }
  };
  return {
    commit: option("commit") ?? process.env.SOCHEN_BENCH_COMMIT ?? git("rev-parse", "HEAD"),
    ref: ref ?? process.env.SOCHEN_BENCH_REF ?? git("describe", "--tags", "--exact-match") ?? git("rev-parse", "--abbrev-ref", "HEAD"),
    version: JSON.parse(readFileSync(join(APP, "package.json"), "utf8")).version,
  };
}

/** The options that made these figures, without where they went or what they are called: what a reader types to measure again. */
function reproduceArgs() {
  const skip = new Set(["--out", "--runner", "--ref", "--commit"]);
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (skip.has(argv[i])) i++;
    else args.push(argv[i]);
  }
  return args;
}

const electronVersion = execFileSync(ELECTRON, ["-p", "process.versions.electron"], { encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }).trim();
const report = {
  profile,
  quick: o.quick,
  options: { cores: o.cores, throttle: o.throttle, settings: option("settings"), limits: limits?.applied ?? null, limitNotes: limits?.notes ?? [], repeat, runs: o.runs, args: reproduceArgs() },
  startedAt: new Date().toISOString(),
  machine: {
    cpu: cpus()[0]?.model ?? "?",
    cpus: cpus().length,
    memGB: Math.round(totalmem() / 1e8) / 10,
    os: `${platform()} ${release()}`,
    platform: platform(),
    osName: platform() === "win32" ? "Windows" : "Linux",
    runner: option("runner") ?? runnerName(),
    electron: electronVersion,
    // What the memory figures are on this OS; Windows has no PSS and says so.
    memory: { primary: MEMORY.primary, primaryLabel: MEMORY.primaryLabel, secondary: MEMORY.secondary, secondaryLabel: MEMORY.secondaryLabel, note: MEMORY.note },
  },
  source: sourceInfo(option("ref")),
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
  "browser-idle": () => scenarios.browserIdle(o, { tabs: 3 }),
  stream: () => scenarios.streaming(o, { rate: Number(option("rate", 200)), seconds: 60 }),
  history: () => scenarios.history(o, { tasks: 2000 }),
  workspace: () => scenarios.workspace(o, { lines: 20000, diffLines: 5000 }),
  soak: () => scenarios.soak(o, { minutes: Number(option("soak-minutes", 120)) || 120 }),
};

const chosen = [...ALL, "soak"].filter((n) => only.includes(n));
const rounds = [];
for (let round = 0; round < repeat; round++) {
  // Each round starts one scenario later, so no scenario always runs first, or after the same one.
  const order = chosen.map((_, i) => chosen[(i + round) % chosen.length]);
  const results = {};
  rounds.push(results);
  for (const name of order) {
    o.log(`${repeat > 1 ? `round ${round + 1}/${repeat}: ` : ""}${name}…`);
    const t = Date.now();
    try {
      results[name] = await steps[name]();
    } catch (err) {
      results[name] = { error: String(err?.stack ?? err).split("\n").slice(0, 3).join(" ") };
      o.log(`${name} failed: ${err.message}`);
    }
    o.log(`${name} done in ${Math.round((Date.now() - t) / 1000)} s`);
    report.results = repeat > 1 ? combine(rounds).median : results;
    if (repeat > 1) Object.assign(report, { rounds, ranges: combine(rounds).range });
    writeFileSync(join(out, "results.json"), JSON.stringify(report, null, 2));
  }
}
undoLimits();
report.finishedAt = new Date().toISOString();
writeFileSync(join(out, "results.json"), JSON.stringify(report, null, 2));
writeFileSync(join(out, "results.md"), markdown(report));
console.log(markdown(report));
console.log(`\n[bench] results in ${out}`);
process.exit(0);
