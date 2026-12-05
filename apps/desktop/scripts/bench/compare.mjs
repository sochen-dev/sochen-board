/**
 * Compare two benchmark result folders, A (before) and B (after), measured by the
 * same harness on the same kind of machine:
 *
 *   pnpm --filter desktop bench -- --compare DIR_A DIR_B [--out DIR]
 *
 * For each metric: the median and the range (min and max) of A and of B, the change in
 * percent, and whether the two ranges overlap. A change whose ranges overlap is "within
 * noise", and is never eligible for the release card (release-card.mjs). So is a change
 * with fewer than two rounds on either side: one run is a sample, not a result (sizes,
 * which no run changes, are the exception). Writes compare.md and compare.json.
 *
 * The values come from every round in results.json (`rounds`), not from the combined
 * medians; the start-up figures are pooled over every warm start of every round, so their
 * range is the honest one. A run that used `--repeat 5 --runs 5` has 5 values for most
 * metrics and 25 for the warm start.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { memoryNames } from "./report.mjs";

const APP = fileURLToPath(new URL("../../", import.meta.url));

/**
 * The metrics a comparison reads. `path` is a dotted path into one round's results; `*`
 * steps through every item of an array. `id` is the same on every OS (so a Linux and a
 * Windows comparison can be set side by side); `field` is the figure's own name there, and
 * `measure` what it is called on that OS: Windows has no PSS, so its memory is never labelled so.
 * `better` is the direction that counts as an improvement.
 */
export function metricList(M) {
  const m = (id, label, path, unit, extra = {}) => ({ id, label, path, unit, better: "lower", ...extra });
  const mem = (scenario, what) => [
    m(`${scenario}.memory.primary`, `${what}: ${M.primaryLabel}`, `${scenario}.memory.${M.primaryMB}`, "MB", { measure: M.primaryLabel, memory: true }),
    m(`${scenario}.memory.secondary`, `${what}: ${M.secondaryLabel}`, `${scenario}.memory.${M.secondaryMB}`, "MB", { measure: M.secondaryLabel, memory: true }),
  ];
  return [
    m("startup.fcp", "Warm start: first contentful paint", "startup.warm.*.fcpMs", "ms", { pooled: true }),
    m("startup.input", "Warm start: first key taken", "startup.warm.*.inputMs", "ms", { pooled: true }),
    m("startup.timeline", "Warm start: timeline drawn", "startup.warm.*.timelineMs", "ms", { pooled: true }),
    m("startup.ready", "Warm start: main process ready", "startup.warm.*.mainReadyMs", "ms", { pooled: true }),
    ...mem("idle0", "Idle, no tasks"),
    m("idle0.cpu", "Idle, no tasks: CPU", "idle0.cpu.percent", "% of a core"),
    m("idle0.lag", "Idle, no tasks: main loop lag p99", "idle0.mainLoopLagMs.p99", "ms"),
    ...mem("idle50x5", "45 past + 5 live tasks"),
    m("idle50x5.cpu", "45 past + 5 live tasks: CPU", "idle50x5.cpu.percent", "% of a core"),
    ...mem("busy5", "5 live tasks working"),
    m("busy5.cpu", "5 live tasks working: CPU", "busy5.cpu.percent", "% of a core"),
    m("stream.dropped", "Streaming: main-thread frames missed", "stream.page.droppedPct", "%"),
    m("stream.key", "Streaming: key to next frame p95", "stream.page.inputToFrameMs.p95", "ms"),
    m("stream.longtasks", "Streaming: long tasks, total", "stream.page.longTasks.totalMs", "ms"),
    m("stream.cpu", "Streaming: CPU", "stream.cpu.percent", "% of a core"),
    m("stream.peak", `Streaming: peak ${M.primaryLabel}`, `stream.cpu.${M.peak}`, "MB", { measure: M.primaryLabel, memory: true }),
    m("history.timeline", "2,000 tasks: timeline shown", "history.startup.timelineMs", "ms"),
    m("history.ctrlk", "2,000 tasks: Ctrl K open", "history.ctrlKOpenMs", "ms"),
    m("history.search", "2,000 tasks: Ctrl K search", "history.ctrlKSearchMs", "ms"),
    m("history.threads", "2,000 tasks: Threads page", "history.threadsMs", "ms"),
    m("history.state", "2,000 tasks: state() round trip p50", "history.api.stateMs.p50", "ms"),
    m("workspace.thread", "Workspace: thread shown", "workspace.openMs.thread", "ms"),
    m("workspace.diff", "Workspace: diff shown", "workspace.openMs.diff", "ms"),
    m("workspace.heap", "Workspace: page JS heap", "workspace.open.jsHeapMB", "MB"),
    m("workspace.blank.slow", "Workspace: blank samples, diff wheel 3,000 px/s", "workspace.diffWheel.slow.blank", "samples"),
    m("workspace.blank.fast", "Workspace: blank samples, diff wheel 8,000 px/s", "workspace.diffWheel.fast.blank", "samples"),
    m("store.single", "Store: appends per second, one at a time", "store.write.singlePerSecond", "/s", { better: "higher" }),
    m("store.batched", "Store: appends per second, batched", "store.write.batchedPerSecond", "/s", { better: "higher" }),
    m("size.js.raw", "Renderer JavaScript, raw", "size.renderer.js.rawKB", "KB", { deterministic: true }),
    m("size.js.gzip", "Renderer JavaScript, gzip", "size.renderer.js.gzipKB", "KB", { deterministic: true }),
    m("size.main", "Main-process code", "size.main.rawKB", "KB", { deterministic: true }),
  ];
}

const get = (value, parts) => {
  if (!parts.length) return [value];
  if (value === null || value === undefined) return [];
  const [head, ...rest] = parts;
  if (head === "*") return Array.isArray(value) ? value.flatMap((x) => get(x, rest)) : [];
  return get(value[head], rest);
};

/** Every number at `path` in each round of a results file (the single run counts as one round). */
export function valuesOf(report, path) {
  const rounds = Array.isArray(report.rounds) && report.rounds.length ? report.rounds : [report.results ?? {}];
  const parts = path.split(".");
  return rounds.flatMap((round) => get(round, parts)).filter((v) => typeof v === "number" && Number.isFinite(v));
}

export function summarize(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  const median = sorted.length % 2 ? sorted[Math.floor(mid)] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { n: sorted.length, median, min: sorted[0], max: sorted.at(-1) };
}

const round = (x, digits = 1) => (x === null ? null : Math.round(x * 10 ** digits) / 10 ** digits);

/** One metric, A against B. */
export function compareMetric(metric, a, b) {
  const out = { id: metric.id, label: metric.label, field: metric.path, unit: metric.unit, better: metric.better, ...(metric.measure ? { measure: metric.measure } : {}), a, b };
  if (!a || !b) return { ...out, changePct: null, overlap: null, verdict: "not in both", eligibleForCard: false, why: !a && !b ? "not measured in either run" : `not measured in ${a ? "B" : "A"}` };
  const overlap = a.min <= b.max && b.min <= a.max;
  const changePct = a.median === 0 ? null : round(((b.median - a.median) / Math.abs(a.median)) * 100, 1);
  const enough = metric.deterministic || (a.n >= 2 && b.n >= 2);
  const base = { ...out, changePct, overlap, delta: round(b.median - a.median, 2) };
  if (!enough) return { ...base, verdict: "too few rounds", eligibleForCard: false, why: "fewer than two rounds on a side: one run is a sample (use --repeat 5)" };
  // A deterministic figure (a size) has no spread: any difference is real.
  if (overlap && !(metric.deterministic && a.median !== b.median)) return { ...base, verdict: "within noise", eligibleForCard: false, why: "the ranges overlap" };
  if (changePct === null) return { ...base, verdict: "no percentage", eligibleForCard: false, why: "A's median is 0, so there is no percentage" };
  const better = metric.better === "lower" ? b.median < a.median : b.median > a.median;
  return { ...base, verdict: better ? "improved" : "worse", eligibleForCard: better };
}

function load(path) {
  const file = existsSync(path) && statSync(path).isDirectory() ? join(path, "results.json") : path;
  if (!existsSync(file)) throw new Error(`no results.json in ${path}`);
  return { file, report: JSON.parse(readFileSync(file, "utf8")) };
}

const label = (x) => `${x.source?.ref ?? "?"}${x.source?.commit ? ` ${x.source.commit.slice(0, 9)}` : ""}`;
const side = (dir, file, r) => ({
  dir,
  file,
  ref: r.source?.ref ?? null,
  commit: r.source?.commit ?? null,
  version: r.source?.version ?? null,
  startedAt: r.startedAt ?? null,
  machine: r.machine,
  profile: r.profile,
  quick: !!r.quick,
  repeat: r.options?.repeat ?? 1,
  runs: r.options?.runs ?? null,
  scenarios: Object.keys(r.results ?? {}),
  // What to type to measure again: the recorded options, or (older results) rebuilt from what they hold.
  args: r.options?.args ?? [...(r.quick ? ["--quick"] : []), ...(r.options?.repeat > 1 ? ["--repeat", String(r.options.repeat)] : []), ...(r.options?.runs ? ["--runs", String(r.options.runs)] : []), "--only", Object.keys(r.results ?? {}).join(",")],
  harness: label(r),
});

/** The whole comparison as data (compare.json). */
export function compare(dirA, dirB) {
  const A = load(dirA);
  const B = load(dirB);
  const ra = A.report;
  const rb = B.report;
  const platformA = ra.machine?.platform ?? "linux";
  const platformB = rb.machine?.platform ?? "linux";
  if (platformA !== platformB) throw new Error(`A ran on ${platformA} and B on ${platformB}: compare runs from the same OS (memory is measured differently on each)`);
  const M = memoryNames(ra);
  const Mb = memoryNames(rb);
  if (M.primary !== Mb.primary) throw new Error("the two runs name their memory figure differently; they cannot be compared");
  const warnings = [];
  const ma = ra.machine ?? {};
  const mb = rb.machine ?? {};
  if (ma.cpu !== mb.cpu || ma.cpus !== mb.cpus) warnings.push(`A and B ran on different CPUs (${ma.cpus} × ${ma.cpu} against ${mb.cpus} × ${mb.cpu}): the comparison is not valid`);
  if (ma.runner !== mb.runner) warnings.push(`A and B name different runners (${ma.runner ?? "unnamed"} against ${mb.runner ?? "unnamed"}): a shared runner differs from one run to the next`);
  if (ma.os !== mb.os) warnings.push(`A and B ran on different OS builds (${ma.os} against ${mb.os})`);
  if (!!ra.quick !== !!rb.quick) warnings.push("one run was --quick and the other was not: windows of different length");
  if (ra.profile !== rb.profile) warnings.push(`profiles differ (${ra.profile} against ${rb.profile})`);
  if (JSON.stringify(ra.options?.settings ?? null) !== JSON.stringify(rb.options?.settings ?? null)) warnings.push("the app settings differ between the runs");
  if (ra.options?.throttle !== rb.options?.throttle || ra.options?.cores !== rb.options?.cores) warnings.push("CPU throttling or pinning differs between the runs");
  if ((ra.options?.repeat ?? 1) < 5 || (rb.options?.repeat ?? 1) < 5) warnings.push("fewer than 5 rounds in a run: ranges this narrow can hide noise; publish figures from --repeat 5 or more");
  if (platformA === "win32") warnings.push(...(ma.memory?.note ? [`Memory is the ${M.primaryLabel}, not PSS: ${ma.memory.note}`] : []));
  for (const n of ra.options?.limitNotes ?? []) warnings.push(`A: ${n}`);
  for (const n of rb.options?.limitNotes ?? []) warnings.push(`B: ${n}`);
  const metrics = metricList(M).map((metric) => compareMetric(metric, summarize(valuesOf(ra, metric.path)), summarize(valuesOf(rb, metric.path))));
  return {
    generatedBy: "pnpm --filter desktop bench -- --compare",
    os: ma.osName ?? (platformA === "win32" ? "Windows" : "Linux"),
    platform: platformA,
    memoryMeasure: { primary: M.primaryLabel, secondary: M.secondaryLabel },
    a: side(dirA, A.file, ra),
    b: side(dirB, B.file, rb),
    rule: "A change is within noise when the min-max ranges of A and B overlap; only a change beyond noise, in the better direction, with at least 2 rounds a side, is eligible for the release card.",
    warnings,
    metrics,
  };
}

const f = (x) => (x === null || x === undefined ? "–" : Number.isInteger(x) ? String(x) : String(round(x, Math.abs(x) < 10 ? 2 : 1)));
const cell = (s, unit) => (s ? `${f(s.median)} ${unit} (${f(s.min)}–${f(s.max)}, n=${s.n})` : "–");
const row = (cells) => `| ${cells.join(" | ")} |`;

/** compare.md. */
export function markdown(c) {
  const out = [`# Benchmark comparison: ${c.os}`, ""];
  out.push(`**A (before)** ${c.a.ref ?? ""} ${c.a.commit?.slice(0, 9) ?? ""} · ${c.a.machine?.runner ?? `${c.a.machine?.cpus} × ${c.a.machine?.cpu}`} · ${c.a.repeat} rounds`);
  out.push(`**B (after)**  ${c.b.ref ?? ""} ${c.b.commit?.slice(0, 9) ?? ""} · ${c.b.machine?.runner ?? `${c.b.machine?.cpus} × ${c.b.machine?.cpu}`} · ${c.b.repeat} rounds`, "");
  out.push(`${c.rule} Each cell is the median, then the range (min–max) and the number of values.`, "");
  for (const w of c.warnings) out.push(`> ${w}`, "");
  out.push(row(["metric", "A (before)", "B (after)", "change", "result"]), row(["---", "---", "---", "---", "---"]));
  for (const m of c.metrics) {
    if (m.verdict === "not in both" && !m.a && !m.b) continue;
    const change = m.changePct === null ? "–" : `${m.changePct > 0 ? "+" : ""}${m.changePct} %`;
    const verdict = m.verdict === "within noise" ? "within noise" : m.verdict === "improved" ? "**improved**" : m.verdict === "worse" ? "**worse**" : `${m.verdict}`;
    out.push(row([`${m.label}${m.better === "higher" ? " (higher is better)" : ""}`, cell(m.a, m.unit), cell(m.b, m.unit), change, verdict]));
  }
  const counts = (v) => c.metrics.filter((m) => m.verdict === v).length;
  out.push("", `${counts("improved")} improved beyond noise, ${counts("worse")} worse beyond noise, ${counts("within noise")} within noise, ${c.metrics.filter((m) => ["too few rounds", "not in both"].includes(m.verdict)).length} not judged.`, "");
  return out.join("\n");
}

/** The `--compare` command: writes compare.md and compare.json, prints the paths, returns the exit code. */
export function compareCommand(dirs, { out = null } = {}) {
  if (dirs.length !== 2) {
    console.error("usage: pnpm --filter desktop bench -- --compare <dirA> <dirB> [--out DIR]   (A before, B after; each a results folder or results.json)");
    return 2;
  }
  try {
    const result = compare(resolve(dirs[0]), resolve(dirs[1]));
    const where = resolve(out ?? join(APP, "bench-results", `compare-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`));
    mkdirSync(where, { recursive: true });
    writeFileSync(join(where, "compare.json"), JSON.stringify(result, null, 2));
    writeFileSync(join(where, "compare.md"), markdown(result));
    console.log(markdown(result));
    console.log(`[bench] comparison in ${where} (compare.md, compare.json)`);
    return 0;
  } catch (err) {
    console.error(`[bench] ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  const at = args.indexOf("--out");
  process.exit(compareCommand(args.filter((a, i) => !a.startsWith("--") && i !== at + 1), { out: at >= 0 ? args[at + 1] : null }));
}
