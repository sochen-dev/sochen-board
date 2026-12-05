/**
 * What the Linux and Windows process readers share: the kind of a process
 * from its command line, the tree under the app's main process, and CPU use
 * as a percentage of one core. Plain functions on plain data, so tests feed
 * them recorded output instead of a live machine.
 */

/** renderer, gpu, a utility's sub type, zygote, git, or "helper" for anything else the app started. */
export function kindOf(cmdline, name = "") {
  const type = /--type=([\w-]+)/.exec(cmdline)?.[1];
  if (type === "renderer") return "renderer";
  if (type === "gpu-process") return "gpu";
  if (type === "utility") return /--utility-sub-type=([\w.]+)/.exec(cmdline)?.[1]?.split(".").pop() ?? "utility";
  if (type === "zygote") return "zygote";
  if (type) return type;
  // `git`, or `git.exe` on Windows, whether it is the process name or the first word of the command line.
  const trimmed = cmdline.trim();
  const first = (trimmed.match(/^"([^"]*)"/)?.[1] ?? trimmed.split(/\s/)[0] ?? "").split(/[\\/]/).pop();
  if (/^git(\.exe)?$/i.test(name) || /^git(\.exe)?$/i.test(first)) return "git";
  return "helper";
}

/**
 * The process tree under `root` from `all`, a Map of pid to { pid, ppid, cmdline, ... },
 * without the subtrees whose command line matches `exclude` (the agent CLIs are not the
 * app's cost). Returns { processes, excluded }; each process gets a `kind`.
 */
export function processTree(all, root, { exclude = null } = {}) {
  const children = new Map();
  for (const s of all.values()) {
    if (!children.has(s.ppid)) children.set(s.ppid, []);
    children.get(s.ppid).push(s.pid);
  }
  const out = [];
  const excluded = [];
  const seen = new Set();
  const walk = (pid, depth) => {
    const s = all.get(pid);
    // A parent id can be reused by the system once its process has gone: never walk a loop.
    if (!s || seen.has(pid)) return;
    seen.add(pid);
    const cmdline = s.cmdline ?? "";
    if (depth > 0 && exclude && exclude.test(cmdline)) {
      excluded.push({ pid, cmdline: cmdline.slice(0, 160) });
      return;
    }
    out.push({ ...s, cmdline, kind: depth === 0 ? "main" : kindOf(cmdline, s.name) });
    for (const c of children.get(pid) ?? []) walk(c, depth + 1);
  };
  walk(root, 0);
  return { processes: out, excluded };
}

/**
 * CPU use between two cpuTicks() samples (Maps of pid to { cpu, kind }, `cpu` in units of
 * 1 / `hz` second) as a percentage of one core. A process that ended in between is missed;
 * one that started counts from 0.
 */
export function percentOfCore(before, after, ms, hz) {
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
