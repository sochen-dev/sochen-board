/**
 * The app's processes and what they cost, from /proc (Linux).
 *
 * Every descendant of the Electron main process counts: renderers, the GPU
 * and utility processes, the zygotes, and helpers the app spawns (git, test
 * runs, a context server). The agent CLIs are not the app's cost, so a
 * process whose command line matches `exclude` is left out, with
 * everything under it.
 *
 * RSS counts shared pages once per process, so the sum overstates what the
 * processes take together; PSS divides each shared page between the
 * processes that map it, and its sum is what the app costs the machine.
 * Both are reported.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

let ticks = null;
/** Clock ticks per second, for /proc/<pid>/stat's CPU times. */
export function clockTicks() {
  if (ticks) return ticks;
  try {
    ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim()) || 100;
  } catch {
    ticks = 100;
  }
  return ticks;
}

const read = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/** pid, parent pid and CPU ticks (user + system) from /proc/<pid>/stat. */
function stat(pid) {
  const text = read(`/proc/${pid}/stat`);
  if (!text) return null;
  // The command name is in parentheses and may hold spaces.
  const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { pid, ppid: Number(rest[1]), cpu: Number(rest[11]) + Number(rest[12]) };
}

function kindOf(cmdline) {
  const type = /--type=([\w-]+)/.exec(cmdline)?.[1];
  if (type === "renderer") return "renderer";
  if (type === "gpu-process") return "gpu";
  if (type === "utility") return /--utility-sub-type=([\w.]+)/.exec(cmdline)?.[1]?.split(".").pop() ?? "utility";
  if (type === "zygote") return "zygote";
  if (type) return type;
  if (/\bgit(\s|$)/.test(cmdline.split(" ")[0] ?? "")) return "git";
  return "helper";
}

/** The process tree under `root`, without the excluded subtrees. */
export function appProcesses(root, { exclude = null } = {}) {
  const all = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const s = stat(Number(name));
    if (s) all.set(s.pid, s);
  }
  const children = new Map();
  for (const s of all.values()) {
    if (!children.has(s.ppid)) children.set(s.ppid, []);
    children.get(s.ppid).push(s.pid);
  }
  const out = [];
  const excluded = [];
  const walk = (pid, depth) => {
    const s = all.get(pid);
    if (!s) return;
    const cmdline = (read(`/proc/${pid}/cmdline`) ?? "").replace(/\0/g, " ").trim();
    if (depth > 0 && exclude && exclude.test(cmdline)) {
      excluded.push({ pid, cmdline: cmdline.slice(0, 160) });
      return;
    }
    out.push({ ...s, cmdline, kind: depth === 0 ? "main" : kindOf(cmdline) });
    for (const c of children.get(pid) ?? []) walk(c, depth + 1);
  };
  walk(root, 0);
  return { processes: out, excluded };
}

function memoryOf(pid) {
  const status = read(`/proc/${pid}/status`) ?? "";
  const rss = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) * 1024;
  const rollup = read(`/proc/${pid}/smaps_rollup`) ?? "";
  const pss = Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0) * 1024;
  return { rss, pss };
}

/** Memory of the app right now: totals, and per process kind. */
export function memory(root, opts) {
  const { processes, excluded } = appProcesses(root, opts);
  const byKind = {};
  let rss = 0;
  let pss = 0;
  for (const p of processes) {
    const m = memoryOf(p.pid);
    rss += m.rss;
    pss += m.pss;
    byKind[p.kind] ??= { count: 0, rss: 0, pss: 0 };
    byKind[p.kind].count++;
    byKind[p.kind].rss += m.rss;
    byKind[p.kind].pss += m.pss;
  }
  return { rss, pss, processes: processes.length, byKind, excluded: excluded.length };
}

/** CPU ticks used so far by the app's processes, keyed by pid. */
export function cpuTicks(root, opts) {
  const { processes } = appProcesses(root, opts);
  return new Map(processes.map((p) => [p.pid, { cpu: p.cpu, kind: p.kind }]));
}

/**
 * CPU use between two cpuTicks() samples, as a percentage of one core.
 * A process that ended in between is missed; one that started counts from 0.
 */
export function cpuPercent(before, after, ms) {
  const hz = clockTicks();
  let total = 0;
  const byKind = {};
  for (const [pid, a] of after) {
    const used = a.cpu - (before.get(pid)?.cpu ?? 0);
    total += used;
    byKind[a.kind] = (byKind[a.kind] ?? 0) + used;
  }
  const pct = (t) => Math.round((t / hz / (ms / 1000)) * 1000) / 10;
  return { percent: pct(total), byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, pct(v)])) };
}
