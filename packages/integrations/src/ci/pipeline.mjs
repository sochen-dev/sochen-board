/**
 * A run's jobs as a pipeline: one node per job of the workflow (a matrix
 * job's variants grouped under it), edges from each job's `needs`, and a
 * column per stage, so the page can draw it as a graph and as a list.
 *
 * The jobs come from the provider; the `needs` come from the workflow file
 * at the pushed commit. Only the `jobs:` map is read from that file, with a
 * small reader for the plain block YAML workflows are written in. When the
 * file cannot be read or is written some other way, there are no edges and
 * every job is its own stage: the jobs and their states are still right.
 */
import { combine, stateOf } from "./status.mjs";

const unquote = (s) => String(s ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
const indentOf = (line) => line.length - line.trimStart().length;

/** A line without its comment: a # that starts the line or follows a space, outside quotes. */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
  }
  return line.trimEnd();
}

/** `a`, `[a, b]` or `"a"`: the names in an inline value. */
function inlineList(value) {
  const v = value.trim();
  if (!v) return [];
  if (v.startsWith("[")) {
    return v.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean);
  }
  return [unquote(v)];
}

/**
 * The jobs a workflow file declares: id → { name, needs, matrix }. Null
 * when there is no block-style `jobs:` map to read.
 */
export function workflowJobs(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n").map(stripComment);
  const start = lines.findIndex((l) => /^["']?jobs["']?\s*:\s*$/.test(l));
  if (start < 0) return null;
  const jobs = {};
  let jobIndent = null;
  let current = null;
  let propIndent = null;
  let listFor = null; // collecting a block list for `needs`
  let strategyIndent = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = indentOf(line);
    if (indent === 0) break; // the next top-level key
    const body = line.trim();
    if (jobIndent === null) jobIndent = indent;
    if (indent === jobIndent) {
      const m = /^["']?([A-Za-z_][\w-]*)["']?\s*:\s*$/.exec(body);
      if (!m) return Object.keys(jobs).length ? jobs : null;
      current = m[1];
      jobs[current] = { name: null, needs: [], matrix: false };
      propIndent = null;
      listFor = null;
      strategyIndent = null;
      continue;
    }
    if (!current || indent < jobIndent) continue;
    if (propIndent === null) propIndent = indent;
    // A block list, indented or not ("needs:\n  - build" and "needs:\n- build" are both YAML).
    if (listFor && indent >= propIndent && body.startsWith("- ")) {
      jobs[current][listFor].push(unquote(body.slice(2)));
      continue;
    }
    if (indent === propIndent) {
      listFor = null;
      strategyIndent = null;
      const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(body);
      if (!m) continue;
      const [, key, value] = m;
      if (key === "name") jobs[current].name = unquote(value) || null;
      else if (key === "needs") {
        if (value.trim()) jobs[current].needs = inlineList(value);
        else listFor = "needs";
      } else if (key === "strategy") {
        strategyIndent = indent;
        if (/\bmatrix\s*:/.test(value)) jobs[current].matrix = true;
      }
      continue;
    }
    if (strategyIndent !== null && indent > strategyIndent && /^matrix\s*:/.test(body)) jobs[current].matrix = true;
  }
  for (const job of Object.values(jobs)) job.needs = [...new Set(job.needs)].filter((n) => n in jobs);
  return Object.keys(jobs).length ? jobs : null;
}

/** "test (ubuntu-latest, 22)" → "test": how GitHub names a matrix job's variant. */
export const baseName = (name) => String(name ?? "").replace(/\s+\([^()]*\)$/, "");

/** A job name a workflow job's `name` would give: `${{ … }}` matches anything. */
function nameMatcher(label) {
  if (!label.includes("${{")) return null;
  const pattern = label.split(/\$\{\{[^}]*\}\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${pattern}$`);
}

/** Which workflow job a provider's job belongs to, or null. */
function keyFor(jobName, workflow) {
  if (!workflow) return null;
  const candidates = [jobName, baseName(jobName), jobName.split(" / ")[0]];
  for (const [id, w] of Object.entries(workflow)) {
    const label = w.name ?? id;
    if (candidates.includes(label) || candidates.includes(id)) return id;
    const m = nameMatcher(label);
    if (m && candidates.some((c) => m.test(c))) return id;
  }
  return null;
}

const ms = (a, b) => (a && b ? Math.max(0, Date.parse(b) - Date.parse(a)) : null);

/**
 * One attempt's jobs as a pipeline.
 * @param {{ name: string, status: string|null, conclusion: string|null, startedAt: string|null, completedAt: string|null, url: string|null, id: number }[]} jobs
 * @param {Record<string, { name: string|null, needs: string[], matrix: boolean }> | null} workflow
 * @param {{ complete?: boolean }} [o] the run has finished: jobs it never made were skipped
 */
export function buildPipeline(jobs, workflow = null, { complete = false } = {}) {
  const groups = new Map(); // key → { label, members }
  const declared = workflow ? Object.keys(workflow) : [];
  for (const id of declared) groups.set(id, { label: workflow[id].name && !workflow[id].name.includes("${{") ? workflow[id].name : id, members: [], declared: true });
  for (const job of jobs) {
    const key = keyFor(job.name, workflow) ?? `job:${baseName(job.name)}`;
    if (!groups.has(key)) groups.set(key, { label: baseName(job.name), members: [], declared: false });
    groups.get(key).members.push(job);
  }
  const nodes = [];
  for (const [id, g] of groups) {
    const members = [...g.members].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const states = members.map((j) => stateOf(j.status, j.conclusion));
    // A declared job with nothing yet waits for the jobs it needs; once the run is over, it was skipped.
    const state = members.length ? combine(states) : complete ? "skipped" : "queued";
    const starts = members.map((j) => j.startedAt).filter(Boolean).sort();
    const ends = members.map((j) => j.completedAt).filter(Boolean).sort();
    const allDone = members.length > 0 && members.every((j) => j.status === "completed");
    const failed = members.find((j) => stateOf(j.status, j.conclusion) === "failure");
    nodes.push({
      id,
      label: g.label,
      state,
      matrix: members.length > 1 || Boolean(workflow?.[id]?.matrix),
      jobs: members.map((j, i) => ({ id: j.id, name: j.name, state: states[i], startedAt: j.startedAt, completedAt: j.completedAt, durationMs: ms(j.startedAt, j.completedAt), url: j.url })),
      startedAt: starts[0] ?? null,
      completedAt: allDone ? ends.at(-1) ?? null : null,
      durationMs: allDone ? ms(starts[0], ends.at(-1)) : null,
      url: (failed ?? members[0])?.url ?? null,
      needs: (workflow?.[id]?.needs ?? []).filter((n) => groups.has(n)),
    });
  }
  // Stages: a job's column is one more than the furthest job it needs.
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = new Map();
  const columnOf = (n, seen = new Set()) => {
    if (depth.has(n.id)) return depth.get(n.id);
    if (seen.has(n.id)) return 0; // a cycle: not a valid workflow, drawn flat
    seen.add(n.id);
    const d = n.needs.length ? 1 + Math.max(...n.needs.map((x) => columnOf(byId.get(x), seen))) : 0;
    depth.set(n.id, d);
    return d;
  };
  for (const n of nodes) n.column = columnOf(n);
  // Within a stage: the workflow's order, then the order jobs started.
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  nodes.sort((a, b) => a.column - b.column || order.get(a.id) - order.get(b.id));
  const edges = nodes.flatMap((n) => n.needs.map((from) => ({ from, to: n.id })));
  return { nodes, edges, columns: nodes.length ? Math.max(...nodes.map((n) => n.column)) + 1 : 0, edgesKnown: Boolean(workflow) };
}

/**
 * Every attempt of a run as its own pipeline, oldest first: a re-run keeps
 * the earlier attempts, and the page can show them.
 */
export function attemptsOf(run, jobs, workflow = null) {
  const byAttempt = new Map();
  for (const j of jobs) {
    const a = j.attempt ?? 1;
    if (!byAttempt.has(a)) byAttempt.set(a, []);
    byAttempt.get(a).push(j);
  }
  if (!byAttempt.has(run.attempt ?? 1)) byAttempt.set(run.attempt ?? 1, []);
  return [...byAttempt.keys()].sort((a, b) => a - b).map((attempt) => {
    const latest = attempt === (run.attempt ?? 1);
    const complete = latest ? run.status === "completed" : true;
    const pipeline = buildPipeline(byAttempt.get(attempt), workflow, { complete });
    return { attempt, latest, state: latest ? stateOf(run.status, run.conclusion) : combine(pipeline.nodes.map((n) => n.state)), pipeline };
  });
}
