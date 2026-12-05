/**
 * The app's processes and what they cost on Windows.
 *
 * Why PowerShell and CIM: every Windows has `powershell.exe` (5.1), so the
 * harness needs no package and no compiled helper, and the two classes it
 * reads are Windows' own counters:
 *
 *   Win32_Process                        pid, parent pid, command line,
 *                                        user and kernel CPU time (100 ns units)
 *   Win32_PerfRawData_PerfProc_Process   Working Set and Working Set - Private
 *                                        (what Task Manager shows as "Memory")
 *
 * One PowerShell run takes one snapshot of both, as JSON, so a sample costs
 * about a second of one other process and nothing inside the app. The
 * agent CLIs are left out, as on Linux.
 *
 * Windows has no PSS. The closest figure is the private working set: the
 * physical memory only this process uses. It is NOT PSS (it leaves out
 * shared pages altogether, where PSS divides them), so results carry it
 * under its own name, privateWorkingSetMB, next to workingSetMB, which
 * counts shared pages in every process like RSS does.
 */
import { execFileSync } from "node:child_process";
import { percentOfCore, processTree } from "./procs-common.mjs";

/** What memory() reports on this OS, and under which names the results carry it. */
export const MEMORY = {
  os: "win32",
  primary: "privateWorkingSet",
  primaryLabel: "private working set",
  secondary: "workingSet",
  secondaryLabel: "working set",
  primaryMB: "privateWorkingSetMB",
  secondaryMB: "workingSetMB",
  note: "Windows has no PSS: the private working set is the memory only that process uses, shared pages left out; the working set counts shared pages in every process.",
};

/** Windows reports CPU time in 100 ns units. */
export const CPU_HZ = 1e7;

export const SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$p = @(Get-CimInstance -ClassName Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, KernelModeTime, UserModeTime, WorkingSetSize)",
  "$m = @(Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process | Select-Object IDProcess, WorkingSet, WorkingSetPrivate)",
  "ConvertTo-Json -Compress -Depth 3 -InputObject @{ processes = $p; perf = $m }",
].join("; ");

const list = (x) => (Array.isArray(x) ? x : x == null ? [] : [x]);
const num = (x) => {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};

/**
 * PowerShell's JSON for one snapshot, as a Map of pid to
 * { pid, ppid, name, cmdline, cpu (100 ns units, user + kernel), workingSet, privateWorkingSet }.
 * A single process comes out of ConvertTo-Json as an object, not a one-item array, and the
 * output may start with a byte order mark; a process with no performance row has a null
 * privateWorkingSet (it is counted as unmeasured, never as zero bytes of anything real).
 */
export function parseSnapshot(text) {
  const data = JSON.parse(String(text).replace(/^﻿/, "").trim());
  const perf = new Map();
  for (const m of list(data.perf)) {
    const id = num(m.IDProcess);
    if (id !== null) perf.set(id, m);
  }
  const all = new Map();
  for (const p of list(data.processes)) {
    const pid = num(p.ProcessId);
    if (pid === null) continue;
    const row = perf.get(pid);
    all.set(pid, {
      pid,
      ppid: num(p.ParentProcessId) ?? 0,
      name: p.Name ?? "",
      cmdline: String(p.CommandLine ?? p.Name ?? "").trim(),
      cpu: (num(p.KernelModeTime) ?? 0) + (num(p.UserModeTime) ?? 0),
      workingSet: num(row?.WorkingSet) ?? num(p.WorkingSetSize) ?? 0,
      privateWorkingSet: row ? num(row.WorkingSetPrivate) : null,
    });
  }
  return all;
}

function snapshot() {
  const text = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SNAPSHOT_SCRIPT], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  return parseSnapshot(text);
}

/** The process tree under `root`, without the excluded subtrees (from an already-taken snapshot when given). */
export function appProcesses(root, { exclude = null, all = snapshot() } = {}) {
  return processTree(all, root, { exclude });
}

/** Memory of the app right now: totals, and per process kind. */
export function memory(root, opts) {
  const { processes, excluded } = appProcesses(root, opts);
  const byKind = {};
  let workingSet = 0;
  let privateWorkingSet = 0;
  let unmeasured = 0;
  for (const p of processes) {
    if (p.privateWorkingSet === null) unmeasured++;
    workingSet += p.workingSet;
    privateWorkingSet += p.privateWorkingSet ?? 0;
    byKind[p.kind] ??= { count: 0, workingSet: 0, privateWorkingSet: 0 };
    byKind[p.kind].count++;
    byKind[p.kind].workingSet += p.workingSet;
    byKind[p.kind].privateWorkingSet += p.privateWorkingSet ?? 0;
  }
  return { workingSet, privateWorkingSet, processes: processes.length, byKind, excluded: excluded.length, unmeasured };
}

/** CPU time used so far by the app's processes (100 ns units), keyed by pid. */
export function cpuTicks(root, opts) {
  const { processes } = appProcesses(root, opts);
  return new Map(processes.map((p) => [p.pid, { cpu: p.cpu, kind: p.kind }]));
}

/** CPU use between two cpuTicks() samples, as a percentage of one core. */
export function cpuPercent(before, after, ms) {
  return percentOfCore(before, after, ms, CPU_HZ);
}
