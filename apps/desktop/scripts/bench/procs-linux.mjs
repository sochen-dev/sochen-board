/**
 * The app's processes and what they cost on Linux, from /proc.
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
import { percentOfCore, processTree } from "./procs-common.mjs";

/** What memory() reports on this OS, and under which names the results carry it. */
export const MEMORY = {
  os: "linux",
  primary: "pss",
  primaryLabel: "PSS",
  secondary: "rss",
  secondaryLabel: "RSS",
  primaryMB: "pssMB",
  secondaryMB: "rssMB",
  note: "PSS divides each shared page between the processes that map it; RSS counts it in every process.",
};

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

/** The process tree under `root`, without the excluded subtrees. */
export function appProcesses(root, { exclude = null } = {}) {
  const all = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const s = stat(Number(name));
    if (s) all.set(s.pid, { ...s, cmdline: (read(`/proc/${name}/cmdline`) ?? "").replace(/\0/g, " ").trim() });
  }
  return processTree(all, root, { exclude });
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
  return percentOfCore(before, after, ms, clockTicks());
}
