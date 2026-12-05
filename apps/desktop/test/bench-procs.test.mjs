import assert from "node:assert/strict";
import { test } from "node:test";
import { kindOf, percentOfCore, processTree } from "../scripts/bench/procs-common.mjs";
import { CPU_HZ, MEMORY, SNAPSHOT_SCRIPT, parseSnapshot, cpuPercent } from "../scripts/bench/procs-windows.mjs";
import { memoryNames } from "../scripts/bench/report.mjs";

// What `ConvertTo-Json -Compress` makes of SNAPSHOT_SCRIPT's two lists, written out by hand to
// the shape Windows PowerShell 5.1 gives (not captured on a Windows machine): numbers for the
// UInt64 counters, null for a command line the system will not show, and a perf row for every
// process but one. Invented processes only.
const APP = '"C:\\Users\\bench\\app\\Sochen Board.exe"';
const FIXTURE = JSON.stringify({
  processes: [
    { ProcessId: 4, ParentProcessId: 0, Name: "System", CommandLine: null, KernelModeTime: 1000000, UserModeTime: 0, WorkingSetSize: 24576 },
    { ProcessId: 100, ParentProcessId: 4, Name: "Sochen Board.exe", CommandLine: APP, KernelModeTime: 20000000, UserModeTime: 30000000, WorkingSetSize: 120000000 },
    { ProcessId: 101, ParentProcessId: 100, Name: "Sochen Board.exe", CommandLine: `${APP} --type=gpu-process --field-trial-handle=1234`, KernelModeTime: 10000000, UserModeTime: 10000000, WorkingSetSize: 90000000 },
    { ProcessId: 102, ParentProcessId: 100, Name: "Sochen Board.exe", CommandLine: `${APP} --type=renderer --lang=en-US`, KernelModeTime: 5000000, UserModeTime: 45000000, WorkingSetSize: 150000000 },
    { ProcessId: 103, ParentProcessId: 100, Name: "Sochen Board.exe", CommandLine: `${APP} --type=utility --utility-sub-type=network.mojom.NetworkService`, KernelModeTime: 1000000, UserModeTime: 1000000, WorkingSetSize: 40000000 },
    { ProcessId: 104, ParentProcessId: 100, Name: "git.exe", CommandLine: '"C:\\Program Files\\Git\\cmd\\git.exe" status --porcelain', KernelModeTime: 100000, UserModeTime: 100000, WorkingSetSize: 5000000 },
    { ProcessId: 105, ParentProcessId: 100, Name: "node.exe", CommandLine: '"C:\\Program Files\\nodejs\\node.exe" "D:\\a\\bench\\fake-agent.mjs"', KernelModeTime: 2000000, UserModeTime: 2000000, WorkingSetSize: 60000000 },
    { ProcessId: 106, ParentProcessId: 105, Name: "node.exe", CommandLine: '"C:\\Program Files\\nodejs\\node.exe" child.mjs', KernelModeTime: 1, UserModeTime: 1, WorkingSetSize: 1000000 },
    { ProcessId: 200, ParentProcessId: 4, Name: "explorer.exe", CommandLine: "C:\\Windows\\explorer.exe", KernelModeTime: 9, UserModeTime: 9, WorkingSetSize: 9 },
  ],
  perf: [
    { IDProcess: 0, WorkingSet: 8192, WorkingSetPrivate: 8192 },
    { IDProcess: 100, WorkingSet: 121000000, WorkingSetPrivate: 70000000 },
    { IDProcess: 101, WorkingSet: 91000000, WorkingSetPrivate: 50000000 },
    { IDProcess: 102, WorkingSet: 151000000, WorkingSetPrivate: 100000000 },
    { IDProcess: 103, WorkingSet: 41000000, WorkingSetPrivate: 20000000 },
    // 104, the git process, has ended between the two reads: no perf row.
    { IDProcess: 105, WorkingSet: 61000000, WorkingSetPrivate: 30000000 },
  ],
});

test("a Windows snapshot parses into processes with CPU time and both memory figures", () => {
  const all = parseSnapshot(FIXTURE);
  assert.equal(all.size, 9);
  const renderer = all.get(102);
  assert.equal(renderer.ppid, 100);
  assert.equal(renderer.cpu, 50000000, "kernel + user, in 100 ns units");
  assert.equal(renderer.workingSet, 151000000, "from the performance counter row");
  assert.equal(renderer.privateWorkingSet, 100000000);
  assert.equal(all.get(104).privateWorkingSet, null, "no counter row: unmeasured, not zero");
  assert.equal(all.get(104).workingSet, 5000000, "falls back to the process's own working set");
  assert.equal(all.get(4).cmdline, "System", "a null command line falls back to the name");
});

test("a snapshot with one process (a bare object), a BOM and an empty perf list still parses", () => {
  const one = parseSnapshot(`\uFEFF${JSON.stringify({ processes: { ProcessId: 7, ParentProcessId: 1, Name: "a.exe", CommandLine: "a.exe", KernelModeTime: "5", UserModeTime: "6", WorkingSetSize: 10 }, perf: null })}\r\n`);
  assert.equal(one.size, 1);
  assert.equal(one.get(7).cpu, 11, "numeric strings are numbers");
  assert.equal(one.get(7).privateWorkingSet, null);
});

test("the tree under the main process sums to the app, leaving out the agent CLI and what it started", () => {
  const all = parseSnapshot(FIXTURE);
  const { processes, excluded } = processTree(all, 100, { exclude: /fake-agent\.mjs/ });
  assert.deepEqual(processes.map((p) => [p.pid, p.kind]), [[100, "main"], [101, "gpu"], [102, "renderer"], [103, "NetworkService"], [104, "git"]]);
  assert.deepEqual(excluded.map((e) => e.pid), [105], "its child 106 is under it, so it is not walked at all");
  const priv = processes.reduce((s, p) => s + (p.privateWorkingSet ?? 0), 0);
  const ws = processes.reduce((s, p) => s + p.workingSet, 0);
  assert.equal(priv, 240000000);
  assert.equal(ws, 121000000 + 91000000 + 151000000 + 41000000 + 5000000);
});

test("CPU between two snapshots is a percentage of one core, from 100 ns units", () => {
  const before = new Map([[100, { cpu: 50000000, kind: "main" }], [102, { cpu: 50000000, kind: "renderer" }]]);
  // Over 10 s: the main process used 1 s more, the renderer 2 s more, a new helper 0.5 s.
  const after = new Map([[100, { cpu: 60000000, kind: "main" }], [102, { cpu: 70000000, kind: "renderer" }], [110, { cpu: 5000000, kind: "helper" }]]);
  const r = cpuPercent(before, after, 10_000);
  assert.equal(r.percent, 35);
  assert.deepEqual(r.byKind, { main: 10, renderer: 20, helper: 5 });
  assert.equal(CPU_HZ, 1e7);
  assert.equal(percentOfCore(new Map(), new Map([[1, { cpu: 100, kind: "main" }]]), 1000, 100).percent, 100, "the same arithmetic as Linux's clock ticks");
});

test("Windows names its memory figures for what they are, never PSS", () => {
  assert.equal(MEMORY.primary, "privateWorkingSet");
  assert.equal(MEMORY.primaryMB, "privateWorkingSetMB");
  assert.equal(MEMORY.secondaryMB, "workingSetMB");
  assert.ok(!/pss/i.test(JSON.stringify(Object.values(MEMORY).filter((v) => v !== MEMORY.note))));
  const names = memoryNames({ machine: { memory: MEMORY } });
  assert.equal(names.primaryLabel, "private working set");
  assert.equal(names.peak, "peakPrivateWorkingSetMB");
  // Results from before the harness knew Windows are Linux's.
  assert.equal(memoryNames({ machine: {} }).primaryMB, "pssMB");
});

test("the PowerShell script asks only for the two read-only counter classes", () => {
  assert.match(SNAPSHOT_SCRIPT, /Win32_Process/);
  assert.match(SNAPSHOT_SCRIPT, /Win32_PerfRawData_PerfProc_Process/);
  assert.doesNotMatch(SNAPSHOT_SCRIPT, /Invoke-|Start-|Stop-|Set-|Remove-|New-Object|Net\./);
});

test("process kinds read from a command line", () => {
  assert.equal(kindOf('"C:\\x\\Sochen Board.exe" --type=zygote'), "zygote");
  assert.equal(kindOf('"C:\\Program Files\\Git\\cmd\\git.exe" log'), "git");
  assert.equal(kindOf("/usr/bin/git status"), "git");
  assert.equal(kindOf("something --flag", "git.exe"), "git");
  assert.equal(kindOf('"C:\\tools\\digit.exe" x'), "helper", "only git itself");
  assert.equal(kindOf("--type=renderer"), "renderer");
});

test("a parent id that loops back does not hang the walk", () => {
  const all = new Map([
    [1, { pid: 1, ppid: 2, cmdline: "a" }],
    [2, { pid: 2, ppid: 1, cmdline: "b" }],
  ]);
  assert.equal(processTree(all, 1).processes.length, 2);
});
